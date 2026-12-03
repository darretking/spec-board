// Rejecting proposals (m3-contracts §2, §6; D-10, R3-5, R3-9).
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ServiceError } from '../src/core/project-service.js';
import { getSection } from '../src/model/markdown.js';
import { buildApp } from '../src/server/app.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { cleanupDirs, gitIn, makeGitRepo, makeRuntime, makeService, proposedRequest, specBase, type Runtime } from './helpers.js';

let ctx: ReturnType<typeof makeService> | null = null;
let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  if (rt) await rt.close();
  if (ctx) await ctx.close();
  ctx = null;
  rt = null;
  app = null;
  cleanupDirs();
});

describe('rejectProposal', () => {
  it('planning proposal → request back to clarifying, drafts deleted, log entry, confidence reset, flag cleared', async () => {
    ctx = makeService();
    const { svc, store, root } = ctx;
    const { rid, pid, drafts } = await proposedRequest(svc, [{ path: 'api.md', content: '# API\n\nnew\n' }]);
    const doc = svc.getRequest(rid);
    doc.frontmatter.confidence = 93;
    svc.repo.writeRequest(doc);
    expect(() => svc.rejectProposal('user', pid, '   ')).toThrow(ServiceError);
    expect(() => svc.rejectProposal('agent', pid, 'no')).toThrow(/user|actor/i);

    svc.rejectProposal('user', pid, 'Split avatars into their own request');
    const p = svc.getProposal(pid);
    expect(p.frontmatter.status).toBe('rejected');
    expect(p.frontmatter.rejection_reason).toBe('Split avatars into their own request');
    const req = svc.getRequest(rid);
    expect(req.frontmatter.status).toBe('clarifying');
    expect(req.frontmatter.confidence).toBeNull();
    expect(req.frontmatter.clarification_skipped).toBe(false);
    expect(getSection(req.sections, 'Clarification log')).toMatch(/Rejected: Split avatars into their own request/);
    expect(req.frontmatter.tasks).toEqual([]);
    for (const t of drafts) expect(svc.repo.readTask(t)).toBeNull();
    expect(store.openNeedsYou('p')).toEqual([]);
    expect(gitIn(root, 'show', 'HEAD:spec/api.md')).not.toContain('new');
    await svc.committer.flush();
    expect(gitIn(root, 'log', '-1', '--format=%s')).toMatch(/^board: /);
    expect(gitIn(root, 'status', '--porcelain')).toBe('');
    // a rejected proposal can't be rejected or accepted again
    expect(() => svc.rejectProposal('user', pid, 'again')).toThrow(ServiceError);
  });

  it('drift proposal → request status unchanged, reason posted to the origin task, only its flag cleared', async () => {
    ctx = makeService();
    const { svc, store } = ctx;
    const rid = svc.createRequest('user', { text: 'Work' }).frontmatter.id;
    svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'x' });
    const tid = svc.createTask('user', { request: rid, title: 'T' }).frontmatter.id;
    const a = svc.createProposal({ actor: 'agent', callerTaskId: tid }, { title: 'a', summary: 'A', rationale: 'r', files: [{ path: 'api.md', content: '# A\n', base: specBase(svc, 'api.md') }] });
    const b = svc.createProposal(
      { actor: 'agent', callerTaskId: tid },
      { title: 'b', summary: 'B', rationale: 'r', files: [{ path: 'glossary.md', content: '# B\n', base: specBase(svc, 'glossary.md') }] },
    );
    expect(store.openNeedsYou('p').map((n) => [n.entityId, n.reason])).toEqual([
      [rid, 'proposal'],
      [rid, 'proposal'],
    ]);
    svc.rejectProposal('user', a.frontmatter.id, 'The spec is right; fix the code');
    expect(svc.getRequest(rid).frontmatter.status).toBe('active');
    expect(svc.getTask(tid).frontmatter.status).toBe('planned');
    const msgs = store.messagesFor('p', tid);
    expect(msgs.at(-1)).toMatchObject({ role: 'system', kind: 'text' });
    expect((msgs.at(-1)!.content as { text: string }).text).toContain('The spec is right; fix the code');
    expect(store.openNeedsYou('p').map((n) => n.detail)).toEqual([`${b.frontmatter.id}: b`]);
  });
});

describe('R3-5: accept_proposal / reject_proposal are not routable', () => {
  it('service refuses them unless internal; the HTTP events route refuses them; proposal routes work', async () => {
    const root = makeGitRepo({ init: true });
    rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 0 }), { root });
    const svc = rt.svc;
    const { rid, pid } = await proposedRequest(svc, [{ path: 'api.md', content: '# API\n\nv2\n' }]);
    expect(svc.requestEvent('user', rid, { type: 'accept_proposal' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    expect(svc.requestEvent('user', rid, { type: 'reject_proposal', reason: 'x' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    expect(svc.getRequest(rid).frontmatter.status).toBe('proposed');

    const PORT = 4998;
    const TOKEN = 'c'.repeat(64);
    app = await buildApp({
      store: rt.store,
      bus: rt.bus,
      registry: rt.registry,
      orchestrator: rt.orch,
      token: TOKEN,
      port: () => PORT,
      webRoot: path.join(rt.home, 'no-web'),
    });
    const headers = { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    for (const event of [{ type: 'accept_proposal' }, { type: 'reject_proposal', reason: 'x' }]) {
      const r = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/requests/${rid}/events`, headers, payload: { event } });
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe('event_not_routable');
    }
    const empty = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/proposals/${pid}/reject`, headers, payload: { reason: '  ' } });
    expect(empty.statusCode).toBe(400);
    const rej = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/proposals/${pid}/reject`, headers, payload: { reason: 'No' } });
    expect(rej.statusCode).toBe(200);
    expect(svc.getRequest(rid).frontmatter.status).toBe('clarifying');
    const again = await app.inject({ method: 'POST', url: `/api/projects/${rt.pid}/proposals/${pid}/accept`, headers, payload: {} });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('invalid_transition');
  });
});

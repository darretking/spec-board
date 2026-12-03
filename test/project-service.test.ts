import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { openDb, type Db } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { EventBus } from '../src/core/bus.js';
import { ProjectRegistry } from '../src/core/registry.js';
import { ProjectService, RepoStateError, ServiceError, normalizeEmbeddedMarkdown, type RuntimeHooks } from '../src/core/project-service.js';
import { newProposal } from '../src/model/proposal.js';
import { getSection } from '../src/model/markdown.js';
import type { SeqEvent } from '../src/server/events.js';
import { cleanupDirs, gitIn, makeGitRepo, tmpHome, waitFor } from './helpers.js';

let db: Db;
let svc: ProjectService;
let root: string;
let events: SeqEvent[];
let stopped: string[];

beforeEach(() => {
  tmpHome();
  root = makeGitRepo({ init: true });
  db = openDb(':memory:');
  const store = new Store(db);
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  const reg = new ProjectRegistry(store, bus, { commitDelayMs: 0 });
  stopped = [];
  const hooks: RuntimeHooks = {
    isRunning: () => false,
    queuePosition: () => null,
    runningCount: () => 0,
    maxAgents: () => 3,
    stopEntity: (_p, e) => void stopped.push(e),
  };
  reg.setHooks(hooks);
  svc = reg.get(reg.add(root).id);
});

afterEach(async () => {
  svc.unwatch();
  await svc.committer.flush();
  db.close();
  cleanupDirs();
});

const status = (id: string) => svc.getTask(id).frontmatter.status;
const rawTask = (id: string) => fs.readFileSync(svc.repo.findFile(id)!.absPath, 'utf8');

function activeRequest(text = 'Add login\nwith details'): string {
  const r = svc.createRequest('user', { text });
  expect(svc.requestEvent('user', r.frontmatter.id, { type: 'activate_direct', reason: 'test' }).ok).toBe(true);
  return r.frontmatter.id;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe('requests and tasks', () => {
  it('createRequest defaults title to the first line (max 80) and status intake', () => {
    const long = 'x'.repeat(100);
    const r = svc.createRequest('user', { text: `${long}\nsecond line` });
    expect(r.frontmatter.title).toBe('x'.repeat(80));
    expect(r.frontmatter.status).toBe('intake');
    expect(r.frontmatter.created_by).not.toBe('agent');
    const a = svc.createRequest('agent', { text: 'from agent', title: 'Custom' });
    expect(a.frontmatter.title).toBe('Custom');
    expect(a.frontmatter.created_by).toBe('agent');
    expect(codeOf(() => svc.createRequest('user', { text: '   ' }))).toBe('invalid');
  });

  it('agent tasks under a non-active request are drafts; the user is refused; activate_direct approves drafts', () => {
    const rid = svc.createRequest('user', { text: 'Profile page' }).frontmatter.id;
    const draft = svc.createTask('agent', { request: rid, title: 'Draft one' });
    expect(draft.frontmatter.status).toBe('draft');
    expect(svc.getRequest(rid).frontmatter.tasks).toEqual([draft.frontmatter.id]);
    expect(codeOf(() => svc.createTask('user', { request: rid, title: 'Mine' }))).toBe('request_not_active');
    const res = svc.requestEvent('user', rid, { type: 'activate_direct', reason: 'go' });
    expect(res.ok).toBe(true);
    expect(svc.getRequest(rid).frontmatter.status).toBe('active');
    expect(status(draft.frontmatter.id)).toBe('planned');
    const mine = svc.createTask('user', { request: rid, title: 'Mine' });
    expect(mine.frontmatter.status).toBe('planned');
    expect(mine.frontmatter.created_via).toBe('user');
    expect(svc.getRequest(rid).frontmatter.tasks).toEqual([draft.frontmatter.id, mine.frontmatter.id]);
  });

  it('refuses tasks on a cancelled request (request_closed)', () => {
    const rid = activeRequest();
    expect(svc.requestEvent('user', rid, { type: 'cancel' }).ok).toBe(true);
    expect(codeOf(() => svc.createTask('agent', { request: rid, title: 'Late' }))).toBe('request_closed');
  });

  it('createdVia todo forces plan_first', () => {
    const rid = activeRequest();
    const t = svc.createTask('agent', { request: rid, title: 'Todo', createdVia: 'todo', plan_first: false });
    expect(t.frontmatter.plan_first).toBe(true);
  });
});

describe('taskEvent', () => {
  it('runs the state machine; an agent cannot confirm a plan and nothing is written', () => {
    const rid = activeRequest();
    const tid = svc.createTask('user', { request: rid, title: 'Planned', plan_first: true }).frontmatter.id;
    expect(svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    expect(svc.taskEvent('system', tid, { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'planning' });
    expect(svc.taskEvent('system', tid, { type: 'plan_ready' })).toMatchObject({ ok: true, to: 'awaiting_plan_confirm' });
    const before = rawTask(tid);
    const nEvents = events.length;
    const r = svc.taskEvent('agent', tid, { type: 'confirm_plan' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('forbidden_actor');
    expect(rawTask(tid)).toBe(before);
    expect(events.length).toBe(nEvents);
    const ok = svc.taskEvent('user', tid, { type: 'confirm_plan' });
    expect(ok).toMatchObject({ ok: true, to: 'in_progress' });
    expect(svc.getTask(tid).frontmatter.plan_confirmed_at).toBeTruthy();
    expect(events.some((e) => e.type === 'board_changed' && e.entityIds.includes(tid))).toBe(true);
  });

  it('an invalid transition fails without writing', () => {
    const rid = activeRequest();
    const tid = svc.createTask('user', { request: rid, title: 'T' }).frontmatter.id;
    const before = rawTask(tid);
    const r = svc.taskEvent('user', tid, { type: 'turn_finished' });
    expect(r.ok).toBe(false);
    expect(rawTask(tid)).toBe(before);
  });

  it('moving to/from a closed status re-derives the request status', () => {
    const rid = activeRequest();
    const tid = svc.createTask('user', { request: rid, title: 'Only', plan_first: false }).frontmatter.id;
    const other = svc.createTask('user', { request: rid, title: 'Other' }).frontmatter.id;
    expect(svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
    expect(svc.taskEvent('system', tid, { type: 'slot_acquired' })).toMatchObject({ ok: true, to: 'in_progress' });
    expect(svc.taskEvent('system', tid, { type: 'turn_finished' })).toMatchObject({ ok: true, to: 'review' });
    expect(svc.taskEvent('user', tid, { type: 'merged', into: 'feature' }).ok).toBe(false);
    expect(svc.taskEvent('user', tid, { type: 'merged', into: 'main' })).toMatchObject({ ok: true, to: 'done' });
    expect(svc.getRequest(rid).frontmatter.status).toBe('active'); // `other` is still open
    expect(svc.taskEvent('user', other, { type: 'abandon' }).ok).toBe(true);
    expect(svc.getRequest(rid).frontmatter.status).toBe('done');
  });
});

describe('requestEvent side effects', () => {
  it('cancel stops via hooks, abandons open tasks, deletes drafts and supersedes pending proposals', () => {
    const rid = activeRequest();
    const t1 = svc.createTask('user', { request: rid, title: 'Planned one' }).frontmatter.id;
    const t2 = svc.createTask('user', { request: rid, title: 'Queued one' }).frontmatter.id;
    expect(svc.taskEvent('user', t2, { type: 'start' }).ok).toBe(true);
    const t3 = svc.createTask('agent', { request: rid, title: 'Will be draft' }).frontmatter.id;
    const d = svc.getTask(t3);
    d.frontmatter.status = 'draft';
    svc.repo.writeTask(d);
    const draftPath = svc.repo.findFile(t3)!.absPath;
    svc.repo.writeProposal(
      newProposal({ id: 'PROP-001', request: rid, summary: 'Spec change', rationale: 'because', files: [{ path: 'api.md', content: '# API\n' }] }),
    );
    svc.raiseNeedsYou(t2, 'error', 'x');

    const r = svc.requestEvent('user', rid, { type: 'cancel' });
    expect(r).toMatchObject({ ok: true, to: 'cancelled' });
    expect(status(t1)).toBe('abandoned');
    expect(status(t2)).toBe('abandoned');
    expect(fs.existsSync(draftPath)).toBe(false);
    expect(svc.getRequest(rid).frontmatter.tasks).toEqual([t1, t2]);
    expect(svc.repo.listProposals().find((p) => p.frontmatter.id === 'PROP-001')!.frontmatter.status).toBe('superseded');
    expect(stopped).toEqual(expect.arrayContaining([t1, t2, rid]));
    expect(stopped).not.toContain(t3);
    expect(svc.needsYouCount()).toBe(0);
  });

  it('reject_proposal resets confidence/skip fields, logs the reason and deletes drafts', () => {
    const rid = svc.createRequest('user', { text: 'Profile' }).frontmatter.id;
    expect(svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear enough' }).ok).toBe(true);
    expect(svc.getRequest(rid).frontmatter.clarification_skipped).toBe(true);
    const doc = svc.getRequest(rid);
    doc.frontmatter.confidence = 93;
    svc.repo.writeRequest(doc);
    expect(svc.requestEvent('system', rid, { type: 'propose', proposal: 'PROP-001' }).ok).toBe(true);
    const draft = svc.createTask('agent', { request: rid, title: 'Draft' }).frontmatter.id;
    expect(status(draft)).toBe('draft');

    expect(svc.requestEvent('user', rid, { type: 'reject_proposal', reason: 'not routable' })).toMatchObject({ ok: false, code: 'forbidden_actor' }); // R3-5
    expect(svc.requestEvent('user', rid, { type: 'reject_proposal', reason: '   ' }, { internal: true }).ok).toBe(false);
    const r = svc.requestEvent('user', rid, { type: 'reject_proposal', reason: 'Too big, split it' }, { internal: true });
    expect(r).toMatchObject({ ok: true, to: 'clarifying' });
    const after = svc.getRequest(rid);
    expect(after.frontmatter.confidence).toBeNull();
    expect(after.frontmatter.clarification_skipped).toBe(false);
    expect(getSection(after.sections, 'Clarification log')).toMatch(/Rejected: Too big, split it/);
    expect(after.frontmatter.tasks).toEqual([]);
    expect(svc.repo.readTask(draft)).toBeNull();
  });
});

describe('patchTask and deleteDraftTask', () => {
  it('detects dependency cycles and self-dependencies', () => {
    const rid = activeRequest();
    const a = svc.createTask('user', { request: rid, title: 'A' }).frontmatter.id;
    const b = svc.createTask('user', { request: rid, title: 'B' }).frontmatter.id;
    const c = svc.createTask('user', { request: rid, title: 'C' }).frontmatter.id;
    svc.patchTask(a, { depends_on: [b] });
    svc.patchTask(b, { depends_on: [c] });
    expect(codeOf(() => svc.patchTask(c, { depends_on: [a] }))).toBe('invalid');
    expect(codeOf(() => svc.patchTask(c, { depends_on: [c] }))).toBe('invalid');
    expect(codeOf(() => svc.patchTask(c, { depends_on: ['TASK-999'] }))).toBe('invalid');
    expect(svc.getTask(c).frontmatter.depends_on).toEqual([]);
    expect(svc.getTask(a).frontmatter.depends_on).toEqual([b]);
  });

  it('edits title/description; todo keeps plan_first; only draft/planned', () => {
    const rid = activeRequest();
    const t = svc.createTask('user', { request: rid, title: 'Old', description: 'old desc' }).frontmatter.id;
    const doc = svc.patchTask(t, { title: 'New title', description: 'new desc', plan_first: false, review_rounds: 2, review_at: ['plan', 'plan'] });
    expect(doc.frontmatter.title).toBe('New title');
    expect(doc.frontmatter.plan_first).toBe(false);
    expect(doc.frontmatter.review_at).toEqual(['plan']);
    expect(getSection(svc.getTask(t).sections, 'Description')).toBe('new desc');
    expect(rawTask(t)).toContain('# New title');
    expect(codeOf(() => svc.patchTask(t, { review_rounds: 9 }))).toBe('invalid');

    const todo = svc.createTask('agent', { request: rid, title: 'Todo', createdVia: 'todo' }).frontmatter.id;
    expect(svc.patchTask(todo, { plan_first: false }).frontmatter.plan_first).toBe(true);

    expect(svc.taskEvent('user', t, { type: 'start' }).ok).toBe(true);
    expect(codeOf(() => svc.patchTask(t, { title: 'Nope' }))).toBe('not_editable');
  });

  it('deleteDraftTask removes a draft and refuses non-drafts', () => {
    const rid = svc.createRequest('user', { text: 'R' }).frontmatter.id;
    const d = svc.createTask('agent', { request: rid, title: 'Draft' }).frontmatter.id;
    const p = svc.repo.findFile(d)!.absPath;
    svc.deleteDraftTask(d);
    expect(fs.existsSync(p)).toBe(false);
    expect(svc.getRequest(rid).frontmatter.tasks).toEqual([]);
    const rid2 = activeRequest();
    const planned = svc.createTask('user', { request: rid2, title: 'P' }).frontmatter.id;
    expect(codeOf(() => svc.deleteDraftTask(planned))).toBe('not_draft');
    expect(codeOf(() => svc.deleteDraftTask('TASK-999'))).toBe('not_found');
  });
});

describe('synchronous mutators (D-28)', () => {
  it('no mutator returns a Promise', () => {
    const isThenable = (v: unknown) => v !== null && typeof v === 'object' && typeof (v as { then?: unknown }).then === 'function';
    const results: unknown[] = [];
    const r = svc.createRequest('user', { text: 'Sync' });
    results.push(r);
    results.push(svc.requestEvent('user', r.frontmatter.id, { type: 'activate_direct', reason: 'x' }));
    const t = svc.createTask('user', { request: r.frontmatter.id, title: 'T' });
    results.push(t);
    results.push(svc.patchTask(t.frontmatter.id, { title: 'T2' }));
    results.push(svc.taskEvent('user', t.frontmatter.id, { type: 'start' }));
    results.push(svc.setTaskPlan(t.frontmatter.id, 'plan'));
    results.push(svc.setTaskBranch(t.frontmatter.id, 'specboard/x'));
    const r2 = svc.createRequest('user', { text: 'Other' });
    const d = svc.createTask('agent', { request: r2.frontmatter.id, title: 'D' });
    results.push(svc.deleteDraftTask(d.frontmatter.id));
    results.push(svc.appendMessage({ entityId: t.frontmatter.id, role: 'user', kind: 'text', content: { text: 'hi' } }));
    results.push(svc.setStatusLine(t.frontmatter.id, 'working'));
    results.push(svc.raiseNeedsYou(t.frontmatter.id, 'review', 'x'));
    results.push(svc.clearNeedsYou(t.frontmatter.id));
    const r3 = svc.createRequest('user', { text: 'Proposal' }).frontmatter.id;
    svc.requestEvent('user', r3, { type: 'skip_clarification', reason: 'x' });
    const prop = svc.createProposal({ actor: 'system' }, { request: r3, title: 't', summary: 's', rationale: 'r', files: [{ path: 'new.md', content: 'x\n' }] });
    results.push(prop);
    results.push(svc.rejectProposal('user', prop.frontmatter.id, 'no'));
    for (const v of results) expect(isThenable(v)).toBe(false);
  });
});

describe('checkout guard', () => {
  it('off base → RepoStateError(repo_not_on_base); reads still work; back on base → writable', () => {
    const rid = activeRequest();
    gitIn(root, 'checkout', '-q', '-b', 'feature');
    let err: unknown;
    try {
      svc.createRequest('user', { text: 'blocked' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RepoStateError);
    expect((err as RepoStateError).code).toBe('repo_not_on_base');
    expect(() => svc.createTask('user', { request: rid, title: 'x' })).toThrow(RepoStateError);
    expect(() => svc.requestEvent('user', rid, { type: 'cancel' })).toThrow(RepoStateError);
    expect(events.some((e) => e.type === 'repo_state' && e.state === 'off_base')).toBe(true);
    const snap = svc.snapshot();
    expect(snap.repoState).toEqual({ state: 'off_base', branch: 'feature' });
    expect(snap.requests.map((r) => r.id)).toContain(rid);
    gitIn(root, 'checkout', '-q', 'main');
    expect(svc.createRequest('user', { text: 'ok again' }).frontmatter.status).toBe('intake');
  });

  it('mid-merge → repo_not_on_base', () => {
    fs.writeFileSync(path.join(root, '.git', 'MERGE_HEAD'), 'x\n');
    expect(codeOf(() => svc.createRequest('user', { text: 'blocked' }))).toBe('repo_not_on_base');
    fs.rmSync(path.join(root, '.git', 'MERGE_HEAD'));
  });

  it('ServiceError is used for not-found', () => {
    expect(() => svc.getTask('TASK-404')).toThrow(ServiceError);
  });
});

describe('BoardCommitter', () => {
  it('commits only board/ and spec/_proposals/, leaving unrelated changes untouched', async () => {
    // Unrelated work: a modified tracked file, a staged new file and a modified spec file.
    fs.writeFileSync(path.join(root, 'README.md'), '# changed by the user\n');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'staged\n');
    gitIn(root, 'add', 'notes.txt');
    fs.appendFileSync(path.join(root, 'spec', 'api.md'), '\nuser edit\n');

    const rid = activeRequest();
    svc.createTask('user', { request: rid, title: 'Commit me' });
    svc.repo.writeProposal(newProposal({ id: 'PROP-001', request: rid, summary: 's', rationale: 'r', files: [{ path: 'api.md', content: '# API\n' }] }));
    svc.committer.touch('proposal');
    await svc.committer.flush();

    const subjects = gitIn(root, 'log', '--format=%s');
    expect(subjects.split('\n')[0]).toMatch(/^board: /);
    const files = gitIn(root, 'log', '--name-only', '--format=', 'HEAD~1..HEAD')
      .split('\n')
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f.startsWith('board/') || f.startsWith('spec/_proposals/')).toBe(true);
    expect(files.some((f) => f.startsWith('spec/_proposals/'))).toBe(true);

    const st = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    expect(st).toMatch(/^ M README\.md$/m);
    expect(st).toMatch(/^A  notes\.txt$/m);
    expect(st).toMatch(/^ M spec\/api\.md$/m);
    expect(st).not.toMatch(/board\//);
  });

  it('does not commit while off base and catches up when back', async () => {
    gitIn(root, 'checkout', '-q', '-b', 'side');
    gitIn(root, 'checkout', '-q', 'main');
    const head0 = gitIn(root, 'rev-parse', 'HEAD');
    svc.createRequest('user', { text: 'first' });
    gitIn(root, 'checkout', '-q', 'side');
    await svc.committer.flush();
    expect(gitIn(root, 'rev-parse', 'side')).toBe(head0);
    gitIn(root, 'checkout', '-q', 'main');
    await svc.committer.flush();
    expect(gitIn(root, 'log', '-1', '--format=%s')).toMatch(/^board: add REQ-/);
  });
});

describe('normalizeEmbeddedMarkdown', () => {
  it('drops a leading heading that repeats the section name', () => {
    expect(normalizeEmbeddedMarkdown('## Plan\n\n1. Do it', 'Plan')).toBe('1. Do it');
    expect(normalizeEmbeddedMarkdown('# plan\n1. x', 'Plan')).toBe('1. x');
    expect(normalizeEmbeddedMarkdown('## Planning notes\n1. x', 'Plan')).toBe('### Planning notes\n1. x');
  });

  it('demotes # and ## headings to ### outside fences, leaving fenced code untouched', () => {
    const input = ['# Title', 'text', '## Step', '### Kept', '```md', '# not a heading', '## also not', '```', '## After', '~~~', '# tilde fence', '~~~'].join(
      '\r\n',
    );
    const out = normalizeEmbeddedMarkdown(input, 'Plan');
    expect(out.split('\n')).toEqual([
      '### Title',
      'text',
      '### Step',
      '### Kept',
      '```md',
      '# not a heading',
      '## also not',
      '```',
      '### After',
      '~~~',
      '# tilde fence',
      '~~~',
    ]);
  });

  it('round-trips through setTaskPlan without splitting the task file', () => {
    const rid = activeRequest();
    const t = svc.createTask('user', { request: rid, title: 'P' }).frontmatter.id;
    svc.setTaskPlan(t, '## Plan\n\n## Step one\nDo it\n\n```\n## code\n```');
    const doc = svc.getTask(t);
    const plan = getSection(doc.sections, 'Plan')!;
    expect(plan).toContain('### Step one');
    expect(plan).toContain('## code');
    expect(doc.sections.filter((s) => s.heading === 'Step one')).toHaveLength(0);
  });
});

describe('review regressions', () => {
  it('#9: the HEAD watch emits repo_state and commits pending board changes on return to base', async () => {
    gitIn(root, 'checkout', '-q', '-b', 'side');
    gitIn(root, 'checkout', '-q', 'main');
    await svc.committer.flush();
    const head0 = gitIn(root, 'rev-parse', 'HEAD');
    svc.createRequest('user', { text: 'pending while off base' });
    gitIn(root, 'checkout', '-q', 'side'); // before the debounced commit ran
    await waitFor(() => events.some((e) => e.type === 'repo_state' && e.state === 'off_base'), 'off_base event');
    await svc.committer.flush();
    expect(gitIn(root, 'rev-parse', 'side')).toBe(head0);
    gitIn(root, 'checkout', '-q', 'main');
    await waitFor(() => events.some((e) => e.type === 'repo_state' && e.state === 'ok'), 'ok event');
    await waitFor(() => gitIn(root, 'log', '-1', '--format=%s').startsWith('board: add REQ-'), 'catch-up commit (no manual flush)');
  });

  it('#11: a failed board commit is reported and retried with its summary', async () => {
    await svc.committer.flush();
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    svc.createRequest('user', { text: 'Blocked commit' });
    await svc.committer.flush();
    expect(events.some((e) => e.type === 'board_commit_failed')).toBe(true);
    fs.rmSync(lock);
    await svc.committer.flush();
    expect(gitIn(root, 'log', '-1', '--format=%s')).toBe(`board: add REQ-001 Blocked commit`);
  });

  it('#20: a project in a subfolder of a repo gets the checkout guard and board commits', async () => {
    const repo = makeGitRepo();
    const sub = path.join(repo, 'apps', 'web');
    fs.mkdirSync(sub, { recursive: true });
    const store = new Store(db);
    const bus = new EventBus();
    const reg = new ProjectRegistry(store, bus, { commitDelayMs: 0, watch: false });
    const p = reg.get(reg.add(sub, { init: true }).id);
    expect(p.gitDir).not.toBeNull();
    expect(p.repoState()).toEqual({ state: 'ok', branch: 'main' });
    p.createRequest('user', { text: 'Sub' });
    await p.committer.flush();
    const files = gitIn(repo, 'log', '-1', '--name-only', '--format=').split('\n');
    expect(files.every((f) => f.startsWith('apps/web/board/') || f.startsWith('apps/web/spec/_proposals/'))).toBe(true);
    gitIn(repo, 'checkout', '-q', '-b', 'x');
    expect(codeOf(() => p.createRequest('user', { text: 'blocked' }))).toBe('repo_not_on_base');
  });
});

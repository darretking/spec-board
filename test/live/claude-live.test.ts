// Opt-in live check of the real Claude Code runner (m4-contracts §9): SPECBOARD_LIVE=1 npx vitest run test/live
// One plan-mode turn (plan via the plans directory), confirm → one edit turn that creates a file
// (commit "TASK-xxx: …"), then a resumed turn that must remember the earlier work.
// M5: a second test clarifies and plans a trivial request end to end over HTTP.
// Uses the user's own Claude login and a cheap model (SPECBOARD_LIVE_MODEL, default "haiku").
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeAgentRunner } from '../../src/agent/claude.js';
import { startServer } from '../../src/server/start.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, tmpHome, waitFor, type Runtime } from '../helpers.js';

const LIVE = process.env.SPECBOARD_LIVE === '1';
/** key output: to SPECBOARD_LIVE_LOG when set (vitest hides console output of passing tests) */
const log = (s: string) => (process.env.SPECBOARD_LIVE_LOG ? fs.appendFileSync(process.env.SPECBOARD_LIVE_LOG, s + '\n') : console.log(s));
const MODEL = process.env.SPECBOARD_LIVE_MODEL ?? 'haiku';

let rt: Runtime | null = null;
afterAll(async () => {
  if (rt) {
    await rt.orch.shutdown().catch(() => undefined);
    await rt.close().catch(() => undefined);
  }
  cleanupDirs();
});

function dump(r: Runtime, tid: string): string {
  return r.store
    .messagesFor(r.pid, tid)
    .map((m) => `[${m.role}/${m.kind}] ${JSON.stringify(m.content).slice(0, 400)}`)
    .join('\n');
}

describe.skipIf(!LIVE)('live Claude Code session', () => {
  it(
    'plans (plan file), implements with a TASK commit, and resumes the same session',
    async () => {
      const root = makeGitRepo({ init: true });
      let runner!: ClaudeAgentRunner;
      rt = makeRuntime(
        {
          name: 'claude',
          start: (o) => runner.start(o),
        },
        { root, worktrees: true },
      );
      const r = rt;
      runner = new ClaudeAgentRunner({ home: r.home, settings: () => ({ model: MODEL }) });
      const rid = activeRequest(r.svc, 'Live test');
      const tid = r.svc.createTask('user', {
        request: rid,
        title: 'Create hello.txt',
        description: 'Create a file named hello.txt in the repository root containing exactly the text: hello from specboard\nDo nothing else.',
        plan_first: true,
      }).frontmatter.id;
      const status = () => r.svc.getTask(tid).frontmatter.status;
      const flags = () => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === tid);
      expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
      r.orch.enqueue(r.pid, tid, 'implementer');

      // 1. plan turn
      await waitFor(() => status() === 'awaiting_plan_confirm' || flags().some((f) => f.reason === 'error'), 'plan or error', 240_000).catch((e) => {
        throw new Error(`${(e as Error).message}\n${dump(r, tid)}`);
      });
      if (status() !== 'awaiting_plan_confirm') throw new Error(`planning failed: ${JSON.stringify(flags())}\n${dump(r, tid)}`);
      const plan = r.svc.getTask(tid).sections.find((s) => s.heading === 'Plan')?.content ?? '';
      log(`[live] plan (${plan.length} chars):\n${plan.slice(0, 600)}`);
      expect(plan.trim().length).toBeGreaterThan(0);
      const planSession = r.store.latestSessionFor(r.pid, tid)!;
      log(`[live] plan session ${planSession.claudeSessionId}; plans dir: ${(runner.started[0]!.planDir ?? '?') + ' → ' + fs.readdirSync(runner.started[0]!.planDir!).join(', ') || '(empty)'}`);
      await r.orch.idle(60_000);

      // 2. confirm → edit turn → commit
      expect(r.svc.taskEvent('user', tid, { type: 'confirm_plan' }).ok).toBe(true);
      r.orch.afterConfirmPlan(r.pid, tid);
      await waitFor(() => status() === 'review' || flags().some((f) => f.reason === 'error'), 'review or error', 300_000).catch((e) => {
        throw new Error(`${(e as Error).message}\n${dump(r, tid)}`);
      });
      if (status() !== 'review') throw new Error(`implementing failed: ${JSON.stringify(flags())}\n${dump(r, tid)}`);
      const cwd = r.store.latestSessionFor(r.pid, tid)!.cwd;
      const subjects = gitIn(cwd, 'log', '--format=%s', '-5');
      log(`[live] worktree ${cwd}\n[live] git log:\n${subjects}`);
      expect(subjects.split(/\r?\n/)[0]).toMatch(new RegExp(`^${tid}: `));
      expect(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8').trim()).toBe('hello from specboard');
      const editSession = r.store.latestSessionFor(r.pid, tid)!;
      expect(editSession.claudeSessionId).toBeTruthy();
      const turns = r.store.turnsForEntity(r.pid, tid);
      log(`[live] turns: ${JSON.stringify(turns.map((t) => ({ s: t.status, cost: t.costUsd, in: t.inputTokens, out: t.outputTokens, before: t.commitBefore?.slice(0, 8), after: t.commitAfter?.slice(0, 8) })))}`);
      await r.orch.idle(60_000);

      // 3. resume the same Claude session
      const before = r.store.messagesFor(r.pid, tid).length;
      await r.orch.sendMessage(r.pid, tid, 'Without using any tools: what is the name of the file you just created? Answer with only the file name.');
      await waitFor(() => (status() === 'review' && r.orch.runningCount() === 0 && r.store.messagesFor(r.pid, tid).length > before + 1) || flags().some((f) => f.reason === 'error'), 'resumed turn', 240_000);
      const resumed = runner.started[runner.started.length - 1]!;
      expect(resumed.resumeSessionId).toBe(editSession.claudeSessionId);
      const reply = r.store
        .messagesFor(r.pid, tid)
        .slice(before)
        .filter((m) => m.role === 'assistant' && m.kind === 'text')
        .map((m) => (m.content as { text: string }).text)
        .join('\n');
      log(`[live] resumed session ${resumed.resumeSessionId} → ${r.store.latestSessionFor(r.pid, tid)!.claudeSessionId}; reply: ${reply}`);
      expect(reply).toMatch(/hello\.txt/i);
    },
    15 * 60_000,
  );
});

describe.skipIf(!LIVE)('live clarifier + planner (M5)', () => {
  it(
    'clarifies a trivial request (questions answered via the answers route), plans it and ends in proposed with draft tasks',
    async () => {
      const home = tmpHome();
      const root = makeGitRepo({ init: true });
      const srv = await startServer({
        home,
        port: 0,
        runner: ({ home: h }) => new ClaudeAgentRunner({ home: h, settings: () => ({ model: MODEL }) }),
        commitDelayMs: 0,
        webRoot: path.join(home, 'no-web'),
      });
      try {
        const http = async <T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> => {
          const res = await fetch(`${srv.url}${url}`, {
            method,
            headers: { authorization: `Bearer ${srv.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
          return { status: res.status, data: (res.status === 204 ? undefined : await res.json()) as T };
        };
        const pid = (await http('POST', '/api/projects', { path: root })).data.id as string;
        const created = await http('POST', `/api/projects/${pid}/requests`, {
          text: 'Add a short "Health check" section to spec/api.md describing a GET /health endpoint that returns the plain text "ok". Nothing else.',
        });
        expect(created.data.status).toBe('clarifying'); // auto_clarify
        const rid = created.data.id as string;
        const dumpReq = async () =>
          ((await http('GET', `/api/projects/${pid}/entities/${rid}/messages`)).data as { role: string; kind: string; content: unknown }[])
            .map((m) => `[${m.role}/${m.kind}] ${JSON.stringify(m.content).slice(0, 400)}`)
            .join('\n');
        const t0 = Date.now();
        let rounds = 0;
        for (;;) {
          if (Date.now() - t0 > 12 * 60_000) throw new Error(`timed out\n${await dumpReq()}`);
          const b = (await http('GET', `/api/projects/${pid}/board`)).data;
          const r = b.requests.find((x: { id: string }) => x.id === rid);
          if (r.status === 'proposed' && !r.running) break;
          const err = b.needsYou.find((n: { entityId: string; reason: string }) => n.entityId === rid && n.reason === 'error');
          if (err) throw new Error(`request error: ${err.detail}\n${await dumpReq()}`);
          const qs = (b.questions as { id: number; entityId: string; text: string; options: string[] | null }[]).filter((q) => q.entityId === rid);
          if (qs.length && !r.running && r.queuePosition === null) {
            rounds++;
            if (rounds > 4) throw new Error(`too many question rounds\n${await dumpReq()}`);
            const answers = qs.map((q) => ({ id: q.id, answer: q.options?.[0] ?? 'Keep it minimal: exactly what the request says, nothing else. Use your best judgement.' }));
            log(`[live] round ${rounds}: ${qs.map((q) => `${q.text} → ${answers.find((a) => a.id === q.id)!.answer}`).join(' | ')}`);
            const res = await http('POST', `/api/projects/${pid}/entities/${rid}/answers`, { answers });
            expect(res.status).toBe(200);
          }
          await new Promise((res) => setTimeout(res, 1000));
        }
        const b = (await http('GET', `/api/projects/${pid}/board`)).data;
        const r = b.requests.find((x: { id: string }) => x.id === rid);
        const drafts = b.tasks.filter((t: { parent: string; status: string }) => t.parent === rid && t.status === 'draft');
        log(`[live] ${rid} proposed after ${rounds} question round(s); confidence ${r.confidence}; skipped ${r.clarification_skipped}; ${drafts.length} draft task(s): ${drafts.map((t: { title: string }) => t.title).join(' / ')}`);
        expect(drafts.length).toBeGreaterThanOrEqual(1);
        expect(r.proposal).toMatch(/^PROP-\d+$/);
        const prop = (await http('GET', `/api/projects/${pid}/proposals/${r.proposal}`)).data;
        log(`[live] ${r.proposal}: ${prop.frontmatter.title} · files: ${prop.files.map((f: { path: string; change: string }) => `${f.path} (${f.change})`).join(', ') || 'none'}`);
        expect(b.needsYou.some((n: { entityId: string; reason: string }) => n.entityId === rid && n.reason === 'approve')).toBe(true);
      } finally {
        await srv.close();
      }
    },
    15 * 60_000,
  );
});

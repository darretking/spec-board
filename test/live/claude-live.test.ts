// Opt-in live check of the real Claude Code runner (m4-contracts §9): SPECBOARD_LIVE=1 npx vitest run test/live
// One plan-mode turn (plan via the plans directory), confirm → one edit turn that creates a file
// (commit "TASK-xxx: …"), then a resumed turn that must remember the earlier work.
// Uses the user's own Claude login and a cheap model (SPECBOARD_LIVE_MODEL, default "haiku").
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeAgentRunner } from '../../src/agent/claude.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, waitFor, type Runtime } from '../helpers.js';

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

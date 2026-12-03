// Opt-in live check of M12 (independent plan review): SPECBOARD_LIVE=1 npx vitest run test/live/plan-review-live.test.ts
// A trivial request is planned by a real Claude planner, then reviewed by a separate real reviewer
// session (role reviewer, fresh session, model "haiku" unless SPECBOARD_LIVE_MODEL says otherwise).
// Asserts that a verdict is recorded, the reviewer never shared the planner's session (§0), and the
// request ends proposed. Uses the user's own Claude login.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { ClaudeAgentRunner } from '../../src/agent/claude.js';
import { cleanupDirs, makeGitRepo, makeRuntime, waitFor, type Runtime } from '../helpers.js';

const LIVE = process.env.SPECBOARD_LIVE === '1';
const MODEL = process.env.SPECBOARD_LIVE_MODEL ?? 'haiku';
const log = (s: string) => (process.env.SPECBOARD_LIVE_LOG ? fs.appendFileSync(process.env.SPECBOARD_LIVE_LOG, s + '\n') : console.log(s));

let rt: Runtime | null = null;
afterAll(async () => {
  if (rt) {
    await rt.orch.shutdown().catch(() => undefined);
    await rt.close().catch(() => undefined);
  }
  cleanupDirs();
});

function dump(r: Runtime, id: string): string {
  return r.store
    .messagesFor(r.pid, id)
    .map((m) => `[${m.role}/${m.kind}] ${JSON.stringify(m.content).slice(0, 400)}`)
    .join('\n');
}

describe.skipIf(!LIVE)('live independent plan review (M12)', () => {
  it(
    'a trivial request is planned by Claude, plan-reviewed by a separate Claude reviewer, and ends proposed',
    async () => {
      // plan review on (rounds 1 keeps the run short); task plans off (not exercised here)
      const root = makeGitRepo({ init: true, planReview: { rounds: 1, tasks: false } });
      let runner!: ClaudeAgentRunner;
      rt = makeRuntime({ name: 'claude', start: (o) => runner.start(o) }, { root, worktrees: true });
      const r = rt;
      runner = new ClaudeAgentRunner({ home: r.home, settings: () => ({ model: MODEL, model_plan_reviewer: MODEL }) });
      const rid = r.svc.createRequest('user', { text: 'Add a CONTRIBUTING.md file that says "Pull requests welcome." Nothing else.' }).frontmatter.id;
      expect(r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'Trivial: one small docs file.' }).ok).toBe(true);
      const status = () => r.svc.getRequest(rid).frontmatter.status;
      const errors = () => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === rid && n.reason === 'error');
      await waitFor(() => status() === 'proposed' || errors().length > 0, 'proposed or error', 900_000).catch((e) => {
        throw new Error(`${(e as Error).message}\n${dump(r, rid)}`);
      });
      if (status() !== 'proposed') throw new Error(`plan review flow failed: ${JSON.stringify(errors())}\n${dump(r, rid)}`);
      await r.orch.idle(120_000);

      const reviews = r.store.planReviews(r.pid, rid);
      log(`[live] plan reviews: ${JSON.stringify(reviews.map((x) => ({ round: x.round, verdict: x.verdict, summary: x.summary, findings: x.findings.length })))}`);
      expect(reviews.length).toBeGreaterThanOrEqual(1);
      expect(reviews.at(-1)!.proposalId).toBe(r.svc.getRequest(rid).frontmatter.proposal);
      // §0: the reviewer ran in its own fresh session (never the planner's)
      const planner = runner.started.find((o) => o.role === 'planner')!;
      const reviewer = runner.started.find((o) => o.role === 'reviewer')!;
      expect(reviewer.resumeSessionId).toBeUndefined();
      expect(reviewer.forkSession).toBeFalsy();
      expect(reviewer.planReview).toBe(true);
      const sessions = r.store.db.all<{ role: string; c: string | null }>('SELECT role, claude_session_id AS c FROM sessions WHERE entity_id = ? ORDER BY created_at', rid);
      const p = sessions.find((x) => x.role === 'planner')!.c;
      const v = sessions.find((x) => x.role === 'reviewer')!.c;
      expect(v).toBeTruthy();
      expect(v).not.toBe(p);
      expect(planner.cwd).toBe(reviewer.cwd);
      expect(r.store.openNeedsYou(r.pid).some((n) => n.entityId === rid && n.reason === 'approve')).toBe(true);
    },
    1_000_000,
  );
});

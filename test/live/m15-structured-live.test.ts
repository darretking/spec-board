// Opt-in live check of M15 (structured plans): SPECBOARD_LIVE=1 npx vitest run test/live/m15-structured-live.test.ts
// A tiny sample repo (one source file, one test) gets a small request; the real planner (Sonnet or
// Haiku only: SPECBOARD_LIVE_MODEL, default "sonnet") plans it with its real prompt and tools.
// Asserts a structured header, a file map, test-first steps (or a valid no-tests reason) and no
// error-level plan checks. Plan review is off to keep the run short. Uses the user's Claude login.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeAgentRunner } from '../../src/agent/claude.js';
import { planChecks } from '../../src/core/plan-checks.js';
import type { TaskDoc } from '../../src/model/types.js';
import { cleanupDirs, gitIn, makeGitRepo, makeRuntime, waitFor, type Runtime } from '../helpers.js';

const LIVE = process.env.SPECBOARD_LIVE === '1';
const MODEL = process.env.SPECBOARD_LIVE_MODEL === 'haiku' ? 'haiku' : 'sonnet';
const log = (s: string) => (process.env.SPECBOARD_LIVE_LOG ? fs.appendFileSync(process.env.SPECBOARD_LIVE_LOG, s + '\n') : console.log(s));

let rt: Runtime | null = null;
afterAll(async () => {
  if (rt) {
    await rt.orch.shutdown().catch(() => undefined);
    await rt.close().catch(() => undefined);
  }
  cleanupDirs();
});

describe.skipIf(!LIVE)('live structured plan (M15)', () => {
  it(
    'the real planner produces a structured plan that passes the checks on a tiny sample repo',
    async () => {
      const root = makeGitRepo({ init: true, planReview: { rounds: 0, tasks: false }, m14: { perTask: true, minConfidence: 0, verify: false }, m15: true });
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'test'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'sample', type: 'module', scripts: { test: 'node --test test/' } }, null, 2) + '\n');
      fs.writeFileSync(path.join(root, 'src', 'math.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
      fs.writeFileSync(path.join(root, 'test', 'math.test.js'), "import test from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../src/math.js';\n\ntest('add', () => assert.equal(add(2, 3), 5));\n");
      gitIn(root, 'add', '-A');
      gitIn(root, 'commit', '-q', '-m', 'sample');
      let runner!: ClaudeAgentRunner;
      rt = makeRuntime({ name: 'claude', start: (o) => runner.start(o) }, { root, worktrees: true });
      const r = rt;
      runner = new ClaudeAgentRunner({ home: r.home });
      // Sonnet or Haiku only: every role and tier resolves to MODEL
      r.store.patchSettings({ model_tiers: { haiku: MODEL, sonnet: MODEL, opus: MODEL }, model_planner: MODEL, model_clarifier: MODEL, model_reviewer: MODEL, model_plan_reviewer: MODEL, model_implementer: MODEL });
      const rid = r.svc.createRequest('user', { text: 'Add a subtract(a, b) function to src/math.js next to add, with a test in test/math.test.js. Nothing else.' }).frontmatter.id;
      expect(r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'Small and clear.' }).ok).toBe(true);
      const status = () => r.svc.getRequest(rid).frontmatter.status;
      const errors = () => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === rid && n.reason === 'error');
      await waitFor(() => status() === 'proposed' || errors().length > 0, 'proposed or error', 900_000);
      const dump = r.store.messagesFor(r.pid, rid).map((m) => `[${m.kind}] ${JSON.stringify(m.content).slice(0, 300)}`).join('\n');
      if (status() !== 'proposed') throw new Error(`planning failed: ${JSON.stringify(errors())}\n${dump}`);
      await r.orch.idle(120_000);
      const req = r.svc.getRequest(rid);
      const drafts = req.frontmatter.tasks.map((t) => r.svc.repo.readTask(t)).filter((t): t is TaskDoc => t?.frontmatter.status === 'draft');
      const view = r.svc.snapshot().requests.find((x) => x.id === rid)!;
      const checks = planChecks({ req: { ...req, frontmatter: { ...req.frontmatter, status: 'clarifying' } }, drafts });
      log(`[live m15] model=${MODEL} tasks=${drafts.length} files=${view.fileMap.length} focus=${view.reviewFocus.length} checks=${JSON.stringify(checks)}`);
      log(`[live m15] header=${JSON.stringify(view.planHeader)}`);
      for (const t of drafts) log(`[live m15] ${t.frontmatter.id} files=${JSON.stringify(t.frontmatter.files)} steps=${JSON.stringify(t.frontmatter.steps)} no_tests=${t.frontmatter.no_tests ?? ''}`);
      expect(view.planHeader?.goal).toBeTruthy();
      expect(view.fileMap.length).toBeGreaterThan(0);
      expect(checks.filter((c) => c.level === 'error')).toEqual([]);
      for (const t of drafts) {
        const steps = t.frontmatter.steps ?? [];
        if (t.frontmatter.no_tests === undefined) {
          expect(steps.some((s) => s.kind === 'run' && s.expect === 'fail')).toBe(true);
          expect(steps.some((s) => s.kind === 'run' && s.expect === 'pass')).toBe(true);
        } else expect(t.frontmatter.no_tests.length).toBeGreaterThanOrEqual(10);
      }
    },
    1_000_000,
  );
});

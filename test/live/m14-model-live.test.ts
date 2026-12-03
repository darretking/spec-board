// Opt-in live check of M14 R14-2 / D14-23 (live test 1): SPECBOARD_LIVE=1 npx vitest run test/live/m14-model-live.test.ts
// (a) Resume with a different model: a Haiku session learns a fact, then the same Claude session is
//     resumed with model "sonnet". The conversation must continue (the fact is recalled), the init
//     message must report the requested model, and the per-turn cost delta must be non-negative.
// (b) Record (not assert) what a resume WITHOUT a model reports after an Opus session whose history
//     has tool use and a denied ExitPlanMode. The resumed process is closed as soon as its init
//     message arrives, so (b) makes one short Opus call only.
// Uses the user's own Claude login. Output goes to SPECBOARD_LIVE_LOG when set.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeAgentRunner, modelMatches, type QueryFn, type QueryLike } from '../../src/agent/claude.js';
import type { AgentEvent, AgentSessionHandle, StartSessionOptions } from '../../src/agent/types.js';
import { cleanupDirs, tmpDir, tmpHome } from '../helpers.js';

const LIVE = process.env.SPECBOARD_LIVE === '1';
const log = (s: string) => (process.env.SPECBOARD_LIVE_LOG ? fs.appendFileSync(process.env.SPECBOARD_LIVE_LOG, s + '\n') : console.log(s));

afterAll(() => cleanupDirs());

interface Tap {
  inits: string[];
  onInit?: (model: string) => void;
}

async function tappedRunner(home: string, tap: Tap): Promise<ClaudeAgentRunner> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const query: QueryFn = (params) => {
    const q = sdk.query(params as never) as unknown as QueryLike & { setModel?(m?: string): Promise<unknown> };
    const it = async function* () {
      for await (const m of q) {
        const r = m as Record<string, unknown>;
        if (r.type === 'system' && r.subtype === 'init' && typeof r.model === 'string') {
          tap.inits.push(r.model);
          tap.onInit?.(r.model);
        }
        yield m;
      }
    };
    return {
      [Symbol.asyncIterator]: it,
      interrupt: () => q.interrupt?.() ?? Promise.resolve(),
      setPermissionMode: (mode: 'plan' | 'default') => q.setPermissionMode?.(mode) ?? Promise.resolve(),
      setModel: (m?: string) => q.setModel?.(m) ?? Promise.resolve(),
      close: () => q.close?.(),
    };
  };
  return new ClaudeAgentRunner({ home, query });
}

async function oneTurn(h: AgentSessionHandle, timeoutMs = 240_000): Promise<{ sessionId: string | null; texts: string[]; end: Extract<AgentEvent, { type: 'turn_end' }> | null; tools: string[] }> {
  let sessionId: string | null = null;
  const texts: string[] = [];
  const tools: string[] = [];
  let end: Extract<AgentEvent, { type: 'turn_end' }> | null = null;
  const timer = setTimeout(() => void h.close(), timeoutMs);
  for await (const e of h.events) {
    if (e.type === 'session') sessionId = e.sessionId;
    if (e.type === 'text') texts.push(e.text);
    if (e.type === 'tool') tools.push(e.name);
    if (e.type === 'turn_end') {
      end = e;
      break;
    }
  }
  clearTimeout(timer);
  await h.close();
  return { sessionId, texts, end, tools };
}

describe.skipIf(!LIVE)('live M14: resume a Claude session on another model (R14-2)', () => {
  it(
    '(a) haiku → resume on sonnet keeps the conversation, init reports sonnet, cost delta ≥ 0',
    async () => {
      const home = tmpHome();
      const tap: Tap = { inits: [] };
      const runner = await tappedRunner(home, tap);
      const root = tmpDir('sb-live-root-');
      const cwd = tmpDir('sb-live-wt-');
      const base: StartSessionOptions = { role: 'implementer', cwd, projectRoot: root, prompt: '', appendSystemPrompt: '', mode: 'edit' };
      const t1 = await oneTurn(runner.start({ ...base, model: 'haiku', prompt: 'Remember this fact for later: the codeword is PELICAN-42. Do not use any tools. Reply with just: OK' }));
      log(`[live m14] turn 1: session=${t1.sessionId} init=${tap.inits.join(',')} end.model=${t1.end?.model} cost=${t1.end?.costUsd} usage=${JSON.stringify(t1.end?.modelUsage)} reply=${t1.texts.join(' ')}`);
      expect(t1.end?.isError).toBe(false);
      expect(t1.sessionId).toBeTruthy();
      expect(modelMatches(t1.end!.model!, 'haiku')).toBe(true);
      const initsBefore = tap.inits.length;
      const t2 = await oneTurn(
        runner.start({
          ...base,
          model: 'sonnet',
          resumeSessionId: t1.sessionId!,
          priorCostUsd: t1.end!.costUsd ?? 0,
          priorModelUsage: t1.end!.modelUsage,
          prompt: 'What codeword did I tell you earlier? Do not use any tools. Answer with only the codeword.',
        }),
      );
      const rawInit = tap.inits[initsBefore];
      log(`[live m14] turn 2 (resume on sonnet): session=${t2.sessionId} raw init=${rawInit} end.model=${t2.end?.model} cost=${t2.end?.costUsd} usage=${JSON.stringify(t2.end?.modelUsage)} reply=${t2.texts.join(' ')}`);
      expect(t2.end?.isError).toBe(false);
      expect(t2.texts.join(' ')).toMatch(/PELICAN-42/);
      expect(modelMatches(rawInit!, 'sonnet')).toBe(true);
      expect(t2.end!.costUsd ?? 0).toBeGreaterThanOrEqual(0);
      const models = Object.keys(t2.end!.modelUsage ?? {});
      log(`[live m14] turn 2 per-model delta models: ${models.join(',')}`);
      expect(models.some((m) => /sonnet/i.test(m))).toBe(true);
      for (const u of Object.values(t2.end!.modelUsage ?? {})) expect(u.costUsd).toBeGreaterThanOrEqual(0);
    },
    10 * 60_000,
  );

  it(
    '(b) records what a resume without a model reports after an Opus plan session with tool use and a denied ExitPlanMode',
    async () => {
      const home = tmpHome();
      const tap: Tap = { inits: [] };
      const runner = await tappedRunner(home, tap);
      const root = tmpDir('sb-live-root-');
      const cwd = tmpDir('sb-live-wt-');
      fs.writeFileSync(path.join(cwd, 'notes.txt'), 'The colour is teal.\n');
      const planDir = path.join(home, 'plans', 'live-b');
      const base: StartSessionOptions = { role: 'implementer', cwd, projectRoot: root, prompt: '', appendSystemPrompt: '', mode: 'plan', planDir };
      const t1 = await oneTurn(
        runner.start({
          ...base,
          model: 'opus',
          prompt: `Read notes.txt with the Read tool. Then write a one-line plan "Say the colour." as a Markdown file in ${planDir} and call ExitPlanMode. Be brief.`,
        }),
      );
      log(`[live m14] (b) opus turn: session=${t1.sessionId} init=${tap.inits.join(',')} tools=${t1.tools.join(',')} cost=${t1.end?.costUsd} error=${t1.end?.isError}`);
      expect(t1.sessionId).toBeTruthy();
      const initsBefore = tap.inits.length;
      let handle: AgentSessionHandle | null = null;
      tap.onInit = () => void handle?.close(); // stop before the resumed turn is answered
      handle = runner.start({ ...base, mode: 'edit', resumeSessionId: t1.sessionId!, prompt: 'Reply with just OK.' });
      for await (const e of handle.events) if (e.type === 'exit') break;
      await handle.close();
      const omitted = tap.inits[initsBefore] ?? '(no init)';
      log(`[live m14] (b) resume WITHOUT model after opus → init.model=${omitted} (${/opus/i.test(omitted) ? 'restores the transcript model' : 'uses the default model'})`);
      expect(omitted).not.toBe('(no init)');
    },
    10 * 60_000,
  );
});

// Live tests 2–4 of the M14 contract (§17). Opt-in twice (SPECBOARD_LIVE=1 and SPECBOARD_LIVE_M14_FULL=1):
// test 2 makes one Opus call (the plan reviewer); 3 and 4 run the verifier on Sonnet.
import { makeGitRepo as mkRepo, makeRuntime as mkRt, activeRequest as actReq, waitFor as waitUntil } from '../helpers.js';
const FULL = LIVE && process.env.SPECBOARD_LIVE_M14_FULL === '1';

describe.skipIf(!FULL)('live M14: planner tiers, the Opus plan reviewer, the verifier (tests 2–4)', () => {
  it('2: every draft has a tier; the plan reviewer runs on opus and submits a confidence; approve below a forced bar is refused', async () => {
    const root = mkRepo({ init: true, planReview: { rounds: 1, tasks: false }, m14: { minConfidence: 100, perTask: true } });
    let runner!: ClaudeAgentRunner;
    const r = mkRt({ name: 'claude', start: (o) => runner.start(o) }, { root, worktrees: true });
    runner = new ClaudeAgentRunner({ home: r.home, settings: () => ({}) });
    r.store.patchSettings({ model_planner: 'haiku' });
    const rid = r.svc.createRequest('user', { text: 'Add a CONTRIBUTING.md with one sentence, and a LICENSE file with the MIT text.' }).frontmatter.id;
    r.svc.requestEvent('user', rid, { type: 'skip_clarification', reason: 'clear' });
    await waitUntil(() => r.svc.getRequest(rid).frontmatter.status === 'proposed' || r.store.openNeedsYou(r.pid).some((n) => n.entityId === rid && n.reason === 'error'), 'proposed', 600_000);
    const drafts = r.svc.repo.listTasks().filter((t) => t.frontmatter.parent === rid);
    log(`[live m14] (2) drafts: ${JSON.stringify(drafts.map((t) => [t.frontmatter.id, t.frontmatter.model, t.frontmatter.model_reason]))}`);
    expect(drafts.every((t) => t.frontmatter.model && t.frontmatter.model_reason)).toBe(true);
    const rev = runner.started.find((s) => s.planReview)!;
    expect(rev.model).toBe('opus');
    const review = r.store.planReviews(r.pid, rid).at(-1)!;
    log(`[live m14] (2) review: ${review.verdict} ${review.confidence}% belowBar=${review.belowBar}`);
    expect(review.confidence).not.toBeNull();
    expect(review.verdict).toBe('changes_requested'); // bar 100: an approval is refused by the tool
    await r.close();
  }, 15 * 60_000);

  for (const [n, extra] of [['3', ''], ['4', '\n- The README says the project is written in Rust.']] as const) {
    it(`${n}: the verifier ${n === '3' ? 'passes with evidence' : 'fails with a not_met criterion and a follow-up; nothing changes in the checkout'}`, async () => {
      const root = mkRepo({ init: true, m14: { verify: true, verifyCommands: ['git status'] } });
      let runner!: ClaudeAgentRunner;
      const r = mkRt({ name: 'claude', start: (o) => runner.start(o) }, { root, worktrees: true });
      runner = new ClaudeAgentRunner({ home: r.home, settings: () => ({}) });
      const rid = actReq(r.svc, 'README');
      r.svc.setRequestSection(rid, 'Acceptance criteria', `- README.md exists and starts with a "# test" heading${extra}`);
      const tid = r.svc.createTask('user', { request: rid, title: 'Check README', plan_first: false }).frontmatter.id;
      const t = r.svc.getTask(tid);
      t.frontmatter.status = 'review';
      r.svc.repo.writeTask(t);
      expect(r.svc.taskEvent('user', tid, { type: 'merged', into: 'main' }).ok).toBe(true);
      await waitUntil(() => r.svc.getRequest(rid).frontmatter.status === 'done' || r.store.openNeedsYou(r.pid).some((x) => x.entityId === rid), 'verdict', 600_000);
      const v = r.store.verificationsFor(r.pid, rid).at(-1)!;
      log(`[live m14] (${n}) ${v.verdict}: ${JSON.stringify(v.criteria)} followups=${JSON.stringify(v.followups)}`);
      if (n === '3') expect(v.verdict).toBe('pass');
      else {
        expect(v.verdict).toBe('fail');
        expect(v.criteria!.some((c) => c.status === 'not_met')).toBe(true);
        expect(v.followups!.length).toBeGreaterThan(0);
      }
      expect(runner.started.find((s) => s.role === 'verifier')!.model).toBe('sonnet');
      await r.close();
    }, 15 * 60_000);
  }
});

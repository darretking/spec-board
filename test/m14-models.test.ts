// M14 unit tests: model resolution (§1, R14-6, R14-11, R14-13), tierOf, config (§8), settings (§9),
// task files (§2.1), the state machine (§10), the runner's error classification (R14-5) and model
// reporting (R14-10), migration 12, the verifier policy (R14-8) and the verification helpers.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CLI_DEFAULT_ID, escalationLevel, resolveModel, resumeModel, tierOf, type ModelSettings } from '../src/agent/models.js';
import { classifyTurnError, ClaudeAgentRunner, modelMatches, modelUsageDelta, type QueryLike } from '../src/agent/claude.js';
import { decide, disallowedTools, READ_ONLY, type PolicyContext } from '../src/agent/policy.js';
import { DEFAULT_CONFIG, parseConfig, serializeConfig } from '../src/model/config.js';
import { newTask, parseTask, serializeTask } from '../src/model/task.js';
import { parseRequest, serializeRequest, newRequest } from '../src/model/request.js';
import { allowedRequestEvents, deriveRequestStatusFromTasks, transitionRequest, transitionTask, REQUEST_TRANSITIONS, TASK_TRANSITIONS } from '../src/state/machine.js';
import { MIGRATIONS, openDb } from '../src/db/db.js';
import { Store, validateSettingsPatch, type EscalationRow } from '../src/db/store.js';
import { parseCriteria, resolveVerifyCommands, verificationProblem } from '../src/core/verify.js';
import { validateProject as validateBoard } from '../src/validate/validate.js';
import type { ProjectConfig, RequestFrontmatter, TaskFrontmatter } from '../src/model/types.js';
import { cleanupDirs, tmpDir } from './helpers.js';

afterAll(() => cleanupDirs());

const S = (o: Partial<ModelSettings> = {}): ModelSettings => ({ model: null, model_tiers: { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' }, ...o });
const C = (o: Partial<ProjectConfig['models']> = {}): Pick<ProjectConfig, 'models'> => ({ models: { per_task: true, default: null, max_tier: 'opus', ...o } });

describe('resolveModel (§1 precedence, R14-6, R14-11, R14-13)', () => {
  it('walks the layers: user task tier > global role > planner task tier > built-in > project default > global default > Claude Code', () => {
    const userTask = { model: 'haiku' as const, model_set_by: 'user' as const };
    const plannerTask = { model: 'haiku' as const, model_set_by: 'planner' as const };
    // 1 a user-set task tier wins over the global role id
    expect(resolveModel({ settings: S({ model_implementer: 'opus' }), config: C(), role: 'implementer', task: userTask })).toMatchObject({ model: 'haiku', tier: 'haiku', source: 'task' });
    // R14-6: a planner-set tier sits below the user's global role setting
    expect(resolveModel({ settings: S({ model_implementer: 'opus' }), config: C(), role: 'implementer', task: plannerTask })).toMatchObject({ model: 'opus', source: 'global_role' });
    expect(resolveModel({ settings: S(), config: C(), role: 'implementer', task: plannerTask })).toMatchObject({ model: 'haiku', source: 'task' });
    // per_task off ignores the task tier
    expect(resolveModel({ settings: S(), config: C({ per_task: false }), role: 'implementer', task: userTask })).toMatchObject({ source: 'builtin_role', model: 'sonnet' }); // W17: the suggested Sonnet
    // built-in role defaults: plan reviewer and planner on Opus, verifier on Sonnet (R14-11)
    expect(resolveModel({ settings: S({ model: 'sonnet' }), config: C(), role: 'reviewer', planReview: true })).toMatchObject({ model: 'opus', source: 'builtin_role' });
    expect(resolveModel({ settings: S({ model: 'sonnet' }), config: C(), role: 'verifier' })).toMatchObject({ model: 'sonnet', source: 'builtin_role' });
    expect(resolveModel({ settings: S(), config: C(), role: 'planner' })).toMatchObject({ model: 'opus', source: 'builtin_role' });
    // the task reviewer keeps the reviewer role's model (R14-9), no built-in default
    expect(resolveModel({ settings: S({ model_reviewer: 'haiku' }), config: C(), role: 'reviewer' })).toMatchObject({ model: 'haiku', source: 'global_role' });
    // the M12 fallback model_plan_reviewer → model_reviewer is gone (D14-3)
    expect(resolveModel({ settings: S({ model_reviewer: 'haiku' }), config: C(), role: 'reviewer', planReview: true })).toMatchObject({ model: 'opus', source: 'builtin_role' });
    // project default, then global default, then Claude Code
    expect(resolveModel({ settings: S({ model: 'opus' }), config: C({ default: 'haiku' }), role: 'outside' })).toMatchObject({ model: 'haiku', source: 'project_default' }); // W17: every board role has a suggested model, so layers 5–7 serve sessions outside the role table
    expect(resolveModel({ settings: S({ model: 'claude-sonnet-x' }), config: C(), role: 'outside' })).toMatchObject({ model: 'claude-sonnet-x', tier: 'sonnet', source: 'global_default' });
    expect(resolveModel({ settings: S(), config: C(), role: 'clarifier' })).toMatchObject({ model: 'sonnet', source: 'builtin_role' });
    expect(resolveModel({ settings: S(), config: C(), role: 'outside' })).toMatchObject({ model: null, tier: null, source: 'cli_default' });
    // "Claude Code default" chosen for a role: no --model
    expect(resolveModel({ settings: S({ model_planner: CLI_DEFAULT_ID }), config: C(), role: 'planner' })).toMatchObject({ model: null, source: 'global_role' });
  });

  it('maps tiers through model_tiers (a bare tier name in a role setting too)', () => {
    const s = S({ model_tiers: { haiku: 'claude-haiku-9', sonnet: 'claude-sonnet-9', opus: 'claude-opus-9' }, model_clarifier: 'haiku' });
    expect(resolveModel({ settings: s, config: C(), role: 'reviewer', planReview: true }).model).toBe('claude-opus-9');
    expect(resolveModel({ settings: s, config: C(), role: 'clarifier' }).model).toBe('claude-haiku-9');
  });

  it('max_tier caps task tiers, built-in defaults and escalation, never an explicit setting (D14-4)', () => {
    const cap = C({ max_tier: 'sonnet' });
    expect(resolveModel({ settings: S(), config: cap, role: 'reviewer', planReview: true })).toMatchObject({ model: 'sonnet', clamped: true, requestedTier: 'opus' });
    expect(resolveModel({ settings: S(), config: cap, role: 'implementer', task: { model: 'opus', model_set_by: 'planner' } })).toMatchObject({ model: 'sonnet', clamped: true });
    expect(resolveModel({ settings: S({ model_reviewer: 'opus' }), config: cap, role: 'reviewer' })).toMatchObject({ model: 'opus', clamped: false });
    expect(resolveModel({ settings: S(), config: cap, role: 'implementer', task: { model: 'haiku', model_set_by: 'planner' }, escalation: 2 })).toMatchObject({ tier: 'sonnet', clamped: true, escalated: true });
  });

  it('escalation applies to author roles only; a custom id never escalates; a Claude Code default counts as sonnet', () => {
    expect(resolveModel({ settings: S(), config: C(), role: 'implementer', task: { model: 'haiku', model_set_by: 'planner' }, escalation: 1 })).toMatchObject({ tier: 'sonnet', model: 'sonnet', level: 1, escalated: true });
    expect(resolveModel({ settings: S(), config: C(), role: 'reviewer', escalation: 2 })).toMatchObject({ level: 0, model: 'sonnet' });
    const custom = resolveModel({ settings: S({ model_implementer: 'my-model' }), config: C(), role: 'implementer', escalation: 1 });
    expect(custom).toMatchObject({ model: 'my-model', escalated: false });
    expect(custom.note).toMatch(/custom id/);
    expect(resolveModel({ settings: S(), config: C(), role: 'implementer', escalation: 1 })).toMatchObject({ tier: 'opus', model: 'opus', escalated: true });
    expect(resolveModel({ settings: S(), config: C(), role: 'implementer', task: { model: 'opus', model_set_by: 'planner' }, escalation: 3 })).toMatchObject({ tier: 'opus', escalated: false });
  });

  it('subtasks inherit the lead tier via the task input; R14-2 resumes always pass a model', () => {
    expect(resolveModel({ settings: S(), config: C(), role: 'implementer', task: { model: 'opus', model_set_by: 'planner' } }).model).toBe('opus');
    expect(resumeModel(null, 'claude-opus-5', S())).toBe('claude-opus-5');
    expect(resumeModel(null, null, S({ model_tiers: { haiku: 'h', sonnet: 's9', opus: 'o' } }))).toBe('s9');
    expect(resumeModel('haiku', 'x', S())).toBe('haiku');
  });

  it('tierOf', () => {
    expect(tierOf('claude-haiku-5-5')).toBe('haiku');
    expect(tierOf('SONNET')).toBe('sonnet');
    expect(tierOf('claude-opus-5-5[1m]')).toBe('opus');
    expect(tierOf('gpt-x')).toBeNull();
    expect(tierOf(null)).toBeNull();
  });

  it('escalationLevel: latest applied row; a pending step after it; planner rows per epoch', () => {
    const row = (id: number, o: Partial<EscalationRow>): EscalationRow => ({ id, projectId: 'p', entityId: 'TASK-001', role: 'implementer', level: 1, fromTier: 'haiku', toTier: 'sonnet', reason: 'failed_turn', state: 'applied', detail: null, sessionId: null, planEpoch: null, createdAt: '', ...o });
    expect(escalationLevel([row(1, {}), row(2, { level: 2, state: 'pending' })], 'implementer')).toMatchObject({ level: 1, pending: { id: 2 } });
    expect(escalationLevel([row(1, {}), row(2, { level: 0, reason: 'user_reset' })], 'implementer')).toMatchObject({ level: 0, pending: null });
    expect(escalationLevel([row(1, { role: 'planner', planEpoch: 0 })], 'planner', 1).level).toBe(0);
  });
});

describe('project config (§8) and settings (§9)', () => {
  it('defaults, missing keys, validation, default > max_tier, round-trip', () => {
    const c = parseConfig('name: A\n');
    expect(c.models).toEqual({ per_task: true, default: null, max_tier: 'opus' });
    expect(c.escalation).toEqual({ on_error: true, after_changes_requested: 1 });
    expect(c.plan_review.min_confidence).toBe(90);
    expect(c.verify).toEqual({ enabled: true, commands: [], command_timeout_s: 900 });
    expect(c.auto).toEqual({ confirm_plans: true, confirm_unreviewed_plans: false });
    expect(() => parseConfig('models:\n  max_tier: gpt\n')).toThrow(/models.max_tier/);
    expect(() => parseConfig('models:\n  default: opus\n  max_tier: sonnet\n')).toThrow(/models.default is above models.max_tier/);
    expect(() => parseConfig('models:\n  roles:\n    planner: opus\n')).toThrow(/models.roles/);
    expect(() => parseConfig('escalation:\n  after_changes_requested: 6\n')).toThrow(/after_changes_requested/);
    expect(() => parseConfig('plan_review:\n  min_confidence: 101\n')).toThrow(/min_confidence/);
    expect(() => parseConfig('verify:\n  commands: ["npm test && rm -rf /"]\n')).toThrow(/verify.commands\[0\]/);
    expect(() => parseConfig('verify:\n  commands: [a, b, c, d, e, f]\n')).toThrow(/at most 5/);
    expect(() => parseConfig('verify:\n  command_timeout_s: 10\n')).toThrow(/command_timeout_s/);
    expect(parseConfig('verify:\n  commands: ["npm run test:unit"]\n').verify.commands).toEqual(['npm run test:unit']);
    const cfg = DEFAULT_CONFIG('X');
    cfg.models = { per_task: false, default: 'haiku', max_tier: 'sonnet' };
    cfg.verify.commands = ['pytest -q'];
    const text = serializeConfig(cfg);
    expect(parseConfig(text)).toEqual(cfg);
  });

  it('validateSettingsPatch: model_tiers, model_verifier, limits', () => {
    expect(validateSettingsPatch({ model_tiers: { haiku: 'h', sonnet: 's', opus: 'o' } })).toEqual({ model_tiers: { haiku: 'h', sonnet: 's', opus: 'o' } });
    expect(() => validateSettingsPatch({ model_tiers: { haiku: 'h', sonnet: 's' } })).toThrow(/exactly/);
    expect(() => validateSettingsPatch({ model_tiers: { haiku: 'h', sonnet: 's', opus: '' } })).toThrow(/opus/);
    expect(() => validateSettingsPatch({ model_tiers: { haiku: 'h', sonnet: 's', opus: 'a b' } })).toThrow(/opus/);
    expect(validateSettingsPatch({ model_verifier: 'sonnet' })).toEqual({ model_verifier: 'sonnet' });
    expect(validateSettingsPatch({ limits: { auto_resume: false } })).toEqual({ limits: { auto_resume: false } });
    expect(() => validateSettingsPatch({ limits: { auto_resume: 'no' } })).toThrow(/limits/);
  });
});

describe('task and request files (§2.1, §7)', () => {
  const base = () => newTask({ id: 'TASK-001', parent: 'REQ-001', title: 'T', now: () => new Date('2026-12-03T00:00:00Z') });
  it('a task without a tier is written without the model fields; with one, all three round-trip', () => {
    const plain = serializeTask(base());
    expect(plain).not.toMatch(/model/);
    expect(parseTask(plain).frontmatter.model).toBeNull();
    const t = base();
    t.frontmatter.model = 'opus';
    t.frontmatter.model_reason = 'risky migration';
    t.frontmatter.model_set_by = 'planner';
    const text = serializeTask(t);
    expect(text).toMatch(/model: opus\nmodel_reason: risky migration\nmodel_set_by: planner/);
    expect(serializeTask(parseTask(text))).toBe(text);
    expect(() => parseTask(text.replace('model: opus', 'model: gpt'))).toThrow(/model/);
  });

  it('request verification frontmatter round-trips; validate warns on a tier without a reason', () => {
    const r = newRequest({ id: 'REQ-001', title: 'R', text: 'x', now: () => new Date('2026-12-03T00:00:00Z') });
    r.frontmatter.status = 'verifying';
    r.frontmatter.verification = { result: 'fail', run: 2, base_commit: 'abc', at: '2026-12-03T00:00:00Z' };
    const text = serializeRequest(r);
    expect(parseRequest(text).frontmatter.verification).toEqual(r.frontmatter.verification);
    expect(parseRequest(text).frontmatter.status).toBe('verifying');
    expect(() => parseRequest(text.replace('result: fail', 'result: maybe'))).toThrow(/verification/);
  });

  it('validate: tier without reason → warning; a multi-line or long reason → error', () => {
    const root = tmpDir('sb-m14-val-');
    fs.mkdirSync(path.join(root, 'board', 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(root, 'board', 'requests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'board', 'proposals'), { recursive: true });
    fs.mkdirSync(path.join(root, 'spec'), { recursive: true });
    fs.writeFileSync(path.join(root, 'board', 'config.yml'), 'name: V\n');
    const r = newRequest({ id: 'REQ-001', title: 'R', text: 'x' });
    r.frontmatter.status = 'active';
    r.frontmatter.tasks = ['TASK-001', 'TASK-002'];
    fs.writeFileSync(path.join(root, 'board', 'requests', 'REQ-001.md'), serializeRequest(r));
    const t1 = base();
    t1.frontmatter.model = 'sonnet';
    fs.writeFileSync(path.join(root, 'board', 'tasks', 'TASK-001.md'), serializeTask(t1));
    const t2 = newTask({ id: 'TASK-002', parent: 'REQ-001', title: 'U' });
    t2.frontmatter.model = 'haiku';
    t2.frontmatter.model_reason = 'x'.repeat(201);
    fs.writeFileSync(path.join(root, 'board', 'tasks', 'TASK-002.md'), serializeTask(t2));
    const issues = validateBoard(root);
    expect(issues.some((i) => i.severity === 'warning' && /TASK-001/.test(i.path) && /model_reason/.test(i.message))).toBe(true);
    expect(issues.some((i) => i.severity === 'error' && /TASK-002/.test(i.path) && /model_reason/.test(i.message))).toBe(true);
  });
});

describe('state machine (§10)', () => {
  const req = (status: RequestFrontmatter['status']): RequestFrontmatter => ({ id: 'REQ-001', title: 'R', status, confidence: null, tasks: ['TASK-001'], proposal: null, created: '', updated: '' });
  it('deriveRequestStatusFromTasks with verify', () => {
    expect(deriveRequestStatusFromTasks('active', ['done'], true)).toBe('verifying');
    expect(deriveRequestStatusFromTasks('active', ['done'], false)).toBe('done');
    expect(deriveRequestStatusFromTasks('done', ['done'], true)).toBe('done');
    expect(deriveRequestStatusFromTasks('verifying', ['done'], true)).toBe('verifying');
    expect(deriveRequestStatusFromTasks('verifying', ['done', 'planned'], true)).toBe('active');
    expect(deriveRequestStatusFromTasks('active', ['abandoned'], true)).toBe('active');
  });
  it('verification_passed is system-only; override_verification is user-only with a reason; cancel from verifying', () => {
    const ctx = (actor: 'user' | 'system' | 'agent') => ({ actor, request: req('verifying'), taskStatuses: ['done' as const] });
    expect(transitionRequest(ctx('system'), { type: 'verification_passed' })).toMatchObject({ ok: true, to: 'done' });
    expect(transitionRequest(ctx('user'), { type: 'verification_passed' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    expect(transitionRequest(ctx('user'), { type: 'override_verification', reason: 'shipped' })).toMatchObject({ ok: true, to: 'done' });
    expect(transitionRequest(ctx('user'), { type: 'override_verification', reason: ' ' })).toMatchObject({ ok: false, code: 'guard_failed' });
    expect(transitionRequest(ctx('system'), { type: 'override_verification', reason: 'x' })).toMatchObject({ ok: false, code: 'forbidden_actor' });
    expect(transitionRequest(ctx('user'), { type: 'cancel' })).toMatchObject({ ok: true, to: 'cancelled' });
    expect(transitionRequest({ actor: 'system', request: req('active'), taskStatuses: ['done'], verify: true }, { type: 'tasks_changed' })).toMatchObject({ ok: true, to: 'verifying' });
    expect(allowedRequestEvents(ctx('user'))).toEqual(expect.arrayContaining(['override_verification', 'cancel']));
    expect(allowedRequestEvents(ctx('system'))).toEqual(expect.arrayContaining(['verification_passed', 'tasks_changed']));
  });
  it('invariant: no transition reachable by system or agent fires confirm_plan, accept_proposal or override_verification (D14-12)', () => {
    const guarded = new Set(['confirm_plan', 'accept_proposal', 'override_verification']);
    for (const r of [...REQUEST_TRANSITIONS, ...TASK_TRANSITIONS]) {
      if (!guarded.has(r.event)) continue;
      expect(r.who.includes('system'), r.event).toBe(false);
      expect(r.who.includes('agent'), r.event).toBe(false);
    }
    // Addendum B: confirm_plan by 'auto' exists only for the orchestrator's guarded path
    const task = newTask({ id: 'TASK-001', parent: 'REQ-001', title: 'T' }).frontmatter as TaskFrontmatter;
    task.status = 'awaiting_plan_confirm';
    const tctx = (actor: 'user' | 'system' | 'agent' | 'auto') => ({ actor, task, dependencyStatuses: {}, requestStatus: 'active' as const, subtaskStatuses: [], mergeTarget: 'main', callerTaskId: null });
    expect(transitionTask(tctx('auto'), { type: 'confirm_plan' }).ok).toBe(true);
    expect(transitionTask(tctx('system'), { type: 'confirm_plan' }).ok).toBe(false);
    expect(transitionTask(tctx('agent'), { type: 'confirm_plan' }).ok).toBe(false);
  });
});

describe('runner: error classification (R14-5) and the model per turn (R14-10)', () => {
  it('structured SDK errors are infra; agent prose mentioning 403 or 529 is the agent', () => {
    for (const code of ['rate_limit', 'overloaded', 'server_error', 'authentication_failed', 'billing_error', 'model_not_found', 'invalid_request']) {
      expect(classifyTurnError({ errorCode: code, sawAssistant: true }), code).toBe('infra');
    }
    expect(classifyTurnError({ rateLimited: true, sawAssistant: true })).toBe('infra');
    expect(classifyTurnError({ sawAssistant: false })).toBe('infra'); // no assistant message in the turn
    expect(classifyTurnError({ sawAssistant: true, errors: ['API Error: 529 overloaded'] })).toBe('infra');
    expect(classifyTurnError({ sawAssistant: true, errors: ['connect ECONNRESET'] })).toBe('infra');
    // agent prose (assistant text, the result text) never goes through the regex
    expect(classifyTurnError({ sawAssistant: true, errors: [] })).toBe('agent');
    expect(classifyTurnError({ errorCode: 'max_output_tokens', sawAssistant: true })).toBe('agent');
  });

  it('modelUsageDelta subtracts per-model baselines; modelMatches accepts aliases', () => {
    const z = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(modelUsageDelta({ a: { costUsd: 0.5, ...z, outputTokens: 10 }, b: { costUsd: 0.2, ...z } }, { a: { costUsd: 0.3, ...z, outputTokens: 4 } })).toEqual({
      a: { costUsd: 0.2, ...z, outputTokens: 6 },
      b: { costUsd: 0.2, ...z },
    });
    expect(modelMatches('claude-sonnet-5-5', 'sonnet')).toBe(true);
    expect(modelMatches('claude-haiku-5-5', 'sonnet')).toBe(false);
  });

  it('opts.model is used as given (null = no --model); turn_end carries the init model, errorKind and per-model usage', async () => {
    const home = tmpDir('sb-m14-home-');
    const root = tmpDir('sb-m14-root-');
    const cwd = tmpDir('sb-m14-wt-');
    let seen: Record<string, unknown> = {};
    const mk = (msgs: Record<string, unknown>[]) => (p: { options: Record<string, unknown> }) => {
      seen = p.options;
      return { async *[Symbol.asyncIterator]() { for (const m of msgs) yield m; } } as QueryLike;
    };
    const run = async (model: string | null, msgs: Record<string, unknown>[]) => {
      const runner = new ClaudeAgentRunner({ home, query: mk(msgs) as never, executable: null, settings: () => ({ model: 'ignored', model_implementer: 'ignored' }) });
      const h = runner.start({ role: 'implementer', cwd, projectRoot: root, prompt: 'p', appendSystemPrompt: '', mode: 'edit', model });
      for await (const e of h.events) if (e.type === 'turn_end') return e;
      return null;
    };
    const ok = await run('haiku', [
      { type: 'system', subtype: 'init', model: 'claude-haiku-5-5', session_id: 's1' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] }, session_id: 's1' },
      { type: 'result', subtype: 'success', result: 'hi', total_cost_usd: 0.01, usage: {}, modelUsage: { 'claude-haiku-5-5': { costUSD: 0.01, inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }, session_id: 's1' },
    ]);
    expect(seen.model).toBe('haiku');
    expect(ok).toMatchObject({ model: 'claude-haiku-5-5', isError: false, modelUsage: { 'claude-haiku-5-5': { costUsd: 0.01, outputTokens: 2 } } });
    const err = await run(null, [
      { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', session_id: 's2' },
      { type: 'assistant', message: { content: [] }, error: 'rate_limit', session_id: 's2' },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['limit'], usage: {}, session_id: 's2' },
    ]);
    expect('model' in seen).toBe(false);
    expect(err).toMatchObject({ isError: true, errorKind: 'infra', errorCode: 'rate_limit' });
    const agent = await run(null, [
      { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', session_id: 's3' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'I give up; the 403 test fails' }] }, session_id: 's3' },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], usage: {}, session_id: 's3' },
    ]);
    expect(agent).toMatchObject({ isError: true, errorKind: 'agent' });
  });
});

describe('migration 12 (§7)', () => {
  it('v11 → v12 keeps existing rows; new columns default as listed', () => {
    const dir = tmpDir('sb-m14-db-');
    const file = path.join(dir, 'specboard.db');
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    raw.prepare('INSERT INTO schema_version (version) VALUES (11)').run();
    for (const m of MIGRATIONS.slice(0, 11)) raw.exec(m);
    raw.exec("INSERT INTO sessions (id, project_id, entity_id, role, status, cwd, mode, created_at, updated_at) VALUES ('s1', 'p', 'TASK-001', 'implementer', 'ended', 'x', 'edit', 't', 't')");
    raw.exec("INSERT INTO turns (session_id, idx, status, started_at, cost_usd) VALUES ('s1', 1, 'done', 't', 0.5)");
    raw.exec("INSERT INTO reviews (project_id, task_id, stage, round, verdict, summary, findings, session_id, created_at) VALUES ('p', 'TASK-001', 'plan', 1, 'approve', 'ok', '[]', 's9', 't')");
    raw.close();
    const db = openDb(file);
    expect(db.schemaVersion).toBe(12);
    const store = new Store(db);
    const s = store.getSession('s1')!;
    expect(s).toMatchObject({ role: 'implementer', model: null, modelTier: null, modelSource: null, escalationLevel: 0, limitWaitAt: null });
    const t = store.turnsForSession('s1')[0]!;
    expect(t).toMatchObject({ costUsd: 0.5, model: null, modelUsage: null });
    const r = store.reviewForSession('s9')!;
    expect(r).toMatchObject({ verdict: 'approve', confidence: null, belowBar: false });
    expect(store.escalations('p', 'TASK-001')).toEqual([]);
    expect(store.verificationsFor('p', 'REQ-001')).toEqual([]);
    expect(store.getLimitPause()).toBeNull();
    db.close();
  });
});

describe('verifier policy (R14-8)', () => {
  const ctx = (): PolicyContext => {
    const cwd = tmpDir('sb-m14-vwt-');
    return { cwd, projectRoot: tmpDir('sb-m14-proj-'), secretDir: path.join(tmpDir('sb-m14-h-'), 'secret'), dbPath: 'x.db', verifierBashAllow: ['npm test', 'pytest -q'], platform: 'win32', homeDir: tmpDir('sb-m14-home2-'), claudeConfigDir: null };
  };
  it('is read-only: Write/Edit/MultiEdit/NotebookEdit removed and denied; Bash only for the verify commands and read-only git', () => {
    const c = ctx();
    expect(READ_ONLY).toContain('verifier');
    expect(disallowedTools('verifier', 'edit')).toEqual(expect.arrayContaining(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'AskUserQuestion']));
    for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) expect(decide('verifier', 'edit', t, { file_path: path.join(c.cwd, 'a.ts') }, c).allow, t).toBe(false);
    expect(decide('verifier', 'edit', 'Read', { file_path: path.join(c.cwd, 'a.ts') }, c).allow).toBe(true);
    expect(decide('verifier', 'edit', 'Bash', { command: 'npm test' }, c).allow).toBe(true);
    expect(decide('verifier', 'edit', 'Bash', { command: 'pytest -q tests/test_a.py' }, c).allow).toBe(true);
    expect(decide('verifier', 'edit', 'Bash', { command: 'git diff HEAD~1' }, c).allow).toBe(true);
    expect(decide('verifier', 'edit', 'Bash', { command: 'cargo test' }, c).allow).toBe(false);
    expect(decide('verifier', 'edit', 'Bash', { command: 'ls' }, c).allow).toBe(false);
    expect(decide('verifier', 'edit', 'Bash', { command: 'git commit -m x' }, c).allow).toBe(false);
    expect(decide('verifier', 'edit', 'Bash', { command: 'npm test; rm -rf .' }, c).allow).toBe(false);
    expect(decide('verifier', 'edit', 'mcp__specboard__submit_verification', {}, c).allow).toBe(true);
  });
});

describe('verification helpers (§5.2, §12, R14-4)', () => {
  it('parseCriteria: list items, continuation lines; no list = one criterion', () => {
    expect(parseCriteria('- GET /health returns 200\n- the body is JSON\n  with a status key\n1. docs updated')).toEqual(['GET /health returns 200', 'the body is JSON with a status key', 'docs updated']);
    expect(parseCriteria('It works.')).toEqual(['It works.']);
    expect(parseCriteria('')).toHaveLength(1);
  });
  it('resolveVerifyCommands: config is binding; detection skips npm without node_modules (note)', () => {
    const dir = tmpDir('sb-m14-det-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module x\n');
    const cfg = (commands: string[]) => ({ verify: { enabled: true, commands, command_timeout_s: 900 } });
    expect(resolveVerifyCommands(cfg(['make check']), dir)).toEqual({ commands: [{ cmd: 'make check', source: 'config' }], notes: [] });
    const det = resolveVerifyCommands(cfg([]), dir);
    expect(det.commands).toEqual([{ cmd: 'go test ./...', source: 'detected' }]);
    expect(det.notes.join(' ')).toMatch(/node_modules is missing/);
    fs.mkdirSync(path.join(dir, 'node_modules'));
    expect(resolveVerifyCommands(cfg([]), dir).commands.map((c) => c.cmd)).toEqual(['npm test', 'go test ./...']);
  });
  it('verificationProblem: index coverage, pass refused on a binding failure or not_met, fail needs a follow-up; detected failures are evidence only', () => {
    const met = (i: number) => ({ index: i, status: 'met' as const, evidence: 'e' });
    const fu = [{ title: 't', description: 'd', acceptance: '', model: 'haiku', model_reason: 'r' }];
    const passed = [{ cmd: 'npm test', source: 'config' as const, exit: 0, timedOut: false, durationMs: 1, outputTail: '', binding: true }];
    const failedCfg = [{ ...passed[0]!, exit: 1 }];
    const failedDetected = [{ ...passed[0]!, exit: 1, source: 'detected' as const, binding: false }];
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1)], followups: [] }, 2, passed)).toMatch(/1..2/);
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1), met(1)], followups: [] }, 2, passed)).toMatch(/1..2/);
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1), met(2)], followups: [] }, 2, passed)).toBeNull();
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1), met(2)], followups: [] }, 2, failedCfg)).toMatch(/pass is refused/);
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1), met(2)], followups: [] }, 2, failedDetected)).toBeNull();
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1), { index: 2, status: 'not_met', evidence: 'x' }], followups: [] }, 2, passed)).toMatch(/not_met/);
    expect(verificationProblem({ verdict: 'pass', summary: 's', criteria: [met(1), { index: 2, status: 'unverifiable', evidence: 'x' }], followups: [] }, 2, passed)).toBeNull();
    expect(verificationProblem({ verdict: 'fail', summary: 's', criteria: [met(1), met(2)], followups: fu }, 2, passed)).toMatch(/at least one not_met/);
    expect(verificationProblem({ verdict: 'fail', summary: 's', criteria: [met(1), met(2)], followups: [] }, 2, failedCfg)).toMatch(/follow-up/);
    expect(verificationProblem({ verdict: 'fail', summary: 's', criteria: [met(1), met(2)], followups: fu }, 2, failedCfg)).toBeNull();
  });
});

import { rolePrompt, CONCISE_STYLE } from '../src/agent/roles.js';
import { defaultSettings } from '../src/db/store.js';

describe('Addendum F: concise agent messages', () => {
  it('the block is in every role prompt when concise (the default) and absent when normal; the setting validates', () => {
    expect(defaultSettings().agent_style).toBe('concise');
    const variants: [Parameters<typeof rolePrompt>[0], Parameters<typeof rolePrompt>[1]][] = [
      ['clarifier', {}],
      ['planner', {}],
      ['reviewer', { entityKind: 'request', requestId: 'REQ-001' }],
      ['implementer', { taskId: 'TASK-001' }],
      ['reviewer', { taskId: 'TASK-001' }],
      ['verifier', { requestId: 'REQ-001' }],
    ];
    for (const [role, ctx] of variants) {
      expect(rolePrompt(role, ctx), role).toContain(CONCISE_STYLE);
      expect(rolePrompt(role, { ...ctx, style: 'concise' }), role).toContain(CONCISE_STYLE);
      expect(rolePrompt(role, { ...ctx, style: 'normal' }), role).not.toContain(CONCISE_STYLE);
    }
    expect(CONCISE_STYLE).toMatch(/Plans, acceptance criteria, review findings, spec proposals and tool arguments stay complete/);
    expect(validateSettingsPatch({ agent_style: 'normal' })).toEqual({ agent_style: 'normal' });
    expect(() => validateSettingsPatch({ agent_style: 'terse' })).toThrow(/agent_style/);
  });
});

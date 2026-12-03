import YAML from 'yaml';
import { ModelError } from './errors.js';
import { normalizeNewlines, stringifyYaml } from './markdown.js';
import { MODEL_TIERS } from './types.js';
import type { MergeStrategy, ModelTier, ProjectConfig } from './types.js';

export const MERGE_STRATEGIES: readonly MergeStrategy[] = ['squash', 'merge', 'rebase'];
const REVIEW_AT = ['plan', 'changes'] as const;

export function DEFAULT_CONFIG(name: string): ProjectConfig {
  return {
    name,
    base_branch: 'main',
    defaults: {
      plan_first: true,
      review_rounds: 0,
      review_at: ['changes'],
      auto_pickup: false,
    },
    merge_strategy: 'squash',
    board_autocommit: true,
    confidence_threshold: 90,
    auto_clarify: true,
    plan_review: { rounds: DEFAULT_PLAN_REVIEW_ROUNDS, tasks: true, min_confidence: DEFAULT_MIN_CONFIDENCE },
    models: { per_task: true, default: null, max_tier: 'opus' },
    escalation: { on_error: true, after_changes_requested: DEFAULT_ESCALATE_AFTER },
    verify: { enabled: true, commands: [], command_timeout_s: DEFAULT_VERIFY_TIMEOUT_S },
    auto: { confirm_plans: true, confirm_unreviewed_plans: false },
    plans: { structured: true },
  };
}

/** M14 (§4): the plan confidence bar (0 = off). */
export const DEFAULT_MIN_CONFIDENCE = 90;
/** M14 (R14-1): escalate after K changes-requested verdicts that led to a revision (0 = off). */
export const DEFAULT_ESCALATE_AFTER = 1;
export const MAX_ESCALATE_AFTER = 5;
/** M14 (§8): per verify command timeout. */
export const DEFAULT_VERIFY_TIMEOUT_S = 900;
export const MAX_VERIFY_COMMANDS = 5;

/** M14 (§8): tier order (haiku < sonnet < opus). */
export function tierRank(t: ModelTier): number {
  return MODEL_TIERS.indexOf(t);
}

/**
 * M14 (§8, same rule as reviewer_bash_allow): why a verify command is invalid, or null. No shell
 * operators: ; | & < > backtick $( or newlines. Non-empty, ≤ 300 chars.
 */
export function verifyCommandProblem(c: unknown): string | null {
  if (typeof c !== 'string' || !c.trim()) return 'must be a non-empty string';
  if (c.length > 300) return 'must be at most 300 characters';
  if (/[;|&<>`\r\n]|\$\(/.test(c)) return 'must not contain shell operators (; | & < > ` $( or newlines)';
  return null;
}

/** M12 (R12-8): maximum plan reviews per planning round (0 disables request plan review). */
export const DEFAULT_PLAN_REVIEW_ROUNDS = 2;
export const MAX_PLAN_REVIEW_ROUNDS = 3;

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Parse board/config.yml, filling missing keys with defaults. Throws ModelError (with `path`) on
 * invalid YAML, wrong types, or an unknown merge_strategy. `defaultName` is used if `name` is missing.
 */
export function parseConfig(text: string, path?: string, defaultName = ''): ProjectConfig {
  let data: unknown;
  try {
    data = YAML.parse(normalizeNewlines(text));
  } catch (e) {
    throw new ModelError(`invalid YAML: ${(e as Error).message.split('\n')[0]}`, path);
  }
  data ??= {};
  if (!isObj(data)) throw new ModelError('config must be a YAML mapping', path);
  const fail = (msg: string): never => {
    throw new ModelError(msg, path);
  };
  const cfg = DEFAULT_CONFIG(defaultName);

  const str = (v: unknown, key: string): string => (typeof v === 'string' && v.trim() ? v : fail(`"${key}" must be a non-empty string`));
  const bool = (v: unknown, key: string): boolean => (typeof v === 'boolean' ? v : fail(`"${key}" must be true or false`));
  const int = (v: unknown, key: string, min: number, max: number): number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : fail(`"${key}" must be an integer from ${min} to ${max}`);
  const tier = (v: unknown, key: string): ModelTier =>
    typeof v === 'string' && (MODEL_TIERS as readonly string[]).includes(v) ? (v as ModelTier) : fail(`"${key}" must be one of: ${MODEL_TIERS.join(', ')}`);

  if (data.name !== undefined && data.name !== null) cfg.name = typeof data.name === 'number' ? String(data.name) : str(data.name, 'name');
  if (data.base_branch !== undefined && data.base_branch !== null) cfg.base_branch = str(data.base_branch, 'base_branch');
  if (data.merge_strategy !== undefined && data.merge_strategy !== null) {
    const m = data.merge_strategy;
    if (typeof m !== 'string' || !(MERGE_STRATEGIES as readonly string[]).includes(m)) {
      fail(`unknown merge_strategy ${JSON.stringify(m)} (expected one of: ${MERGE_STRATEGIES.join(', ')})`);
    }
    cfg.merge_strategy = m as MergeStrategy;
  }
  if (data.board_autocommit !== undefined && data.board_autocommit !== null) {
    cfg.board_autocommit = bool(data.board_autocommit, 'board_autocommit');
  }
  if (data.confidence_threshold !== undefined && data.confidence_threshold !== null) {
    const t = data.confidence_threshold;
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > 100) fail('"confidence_threshold" must be an integer from 1 to 100');
    cfg.confidence_threshold = t as number;
  }
  if (data.auto_clarify !== undefined && data.auto_clarify !== null) cfg.auto_clarify = bool(data.auto_clarify, 'auto_clarify');
  // M12 (R12-9): a missing plan_review key means ON (rounds 2, task plans reviewed)
  const pr = data.plan_review;
  if (pr !== undefined && pr !== null) {
    if (!isObj(pr)) fail('"plan_review" must be a mapping');
    const p = pr as Record<string, unknown>;
    if (p.rounds != null) {
      const r = p.rounds;
      if (typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r > MAX_PLAN_REVIEW_ROUNDS) fail(`"plan_review.rounds" must be an integer from 0 to ${MAX_PLAN_REVIEW_ROUNDS}`);
      cfg.plan_review.rounds = r as number;
    }
    if (p.tasks != null) cfg.plan_review.tasks = bool(p.tasks, 'plan_review.tasks');
    if (p.min_confidence != null) cfg.plan_review.min_confidence = int(p.min_confidence, 'plan_review.min_confidence', 0, 100);
  }
  // M14 (§8): a missing key means its default
  const mo = data.models;
  if (mo !== undefined && mo !== null) {
    if (!isObj(mo)) fail('"models" must be a mapping');
    const m = mo as Record<string, unknown>;
    if (m.per_task != null) cfg.models.per_task = bool(m.per_task, 'models.per_task');
    if (m.default !== undefined && m.default !== null) cfg.models.default = tier(m.default, 'models.default');
    if (m.max_tier != null) cfg.models.max_tier = tier(m.max_tier, 'models.max_tier');
    if (m.roles !== undefined) fail('"models.roles" is not supported (project role overrides were removed); use the model settings in Specboard');
    if (cfg.models.default && tierRank(cfg.models.default) > tierRank(cfg.models.max_tier)) fail('models.default is above models.max_tier');
  }
  const es = data.escalation;
  if (es !== undefined && es !== null) {
    if (!isObj(es)) fail('"escalation" must be a mapping');
    const e = es as Record<string, unknown>;
    if (e.on_error != null) cfg.escalation.on_error = bool(e.on_error, 'escalation.on_error');
    if (e.after_changes_requested != null) cfg.escalation.after_changes_requested = int(e.after_changes_requested, 'escalation.after_changes_requested', 0, MAX_ESCALATE_AFTER);
  }
  const vf = data.verify;
  if (vf !== undefined && vf !== null) {
    if (!isObj(vf)) fail('"verify" must be a mapping');
    const v = vf as Record<string, unknown>;
    if (v.enabled != null) cfg.verify.enabled = bool(v.enabled, 'verify.enabled');
    if (v.commands != null) {
      if (!Array.isArray(v.commands)) fail('"verify.commands" must be a list of strings');
      const list = v.commands as unknown[];
      if (list.length > MAX_VERIFY_COMMANDS) fail(`"verify.commands" may list at most ${MAX_VERIFY_COMMANDS} commands`);
      list.forEach((c, i) => {
        const pr = verifyCommandProblem(c);
        if (pr) fail(`"verify.commands[${i}]" ${pr}`);
      });
      cfg.verify.commands = (list as string[]).map((c) => c.trim());
    }
    if (v.command_timeout_s != null) cfg.verify.command_timeout_s = int(v.command_timeout_s, 'verify.command_timeout_s', 30, 7200);
  }
  const d = data.defaults;
  if (d !== undefined && d !== null) {
    if (!isObj(d)) fail('"defaults" must be a mapping');
    const dd = d as Record<string, unknown>;
    if (dd.plan_first != null) cfg.defaults.plan_first = bool(dd.plan_first, 'defaults.plan_first');
    if (dd.auto_pickup != null) cfg.defaults.auto_pickup = bool(dd.auto_pickup, 'defaults.auto_pickup');
    if (dd.review_rounds != null) {
      const r = dd.review_rounds;
      if (typeof r !== 'number' || !Number.isInteger(r) || r < 0) fail('"defaults.review_rounds" must be an integer >= 0');
      cfg.defaults.review_rounds = r as number;
    }
    if (dd.review_at != null) {
      const ra = dd.review_at;
      if (!Array.isArray(ra) || !ra.every((x) => (REVIEW_AT as readonly unknown[]).includes(x))) {
        fail('"defaults.review_at" must be a list of "plan" / "changes"');
      }
      cfg.defaults.review_at = [...(ra as ('plan' | 'changes')[])];
    }
  }
  const au = data.auto;
  if (au !== undefined && au !== null) {
    if (!isObj(au)) fail('"auto" must be a mapping');
    const a = au as Record<string, unknown>;
    if (a.confirm_plans != null) cfg.auto.confirm_plans = bool(a.confirm_plans, 'auto.confirm_plans');
    if (a.confirm_unreviewed_plans != null) cfg.auto.confirm_unreviewed_plans = bool(a.confirm_unreviewed_plans, 'auto.confirm_unreviewed_plans');
  }
  // M15 (D15-9): a missing key means structured plans on (R15-9: no max_ratio setting)
  const pl = data.plans;
  if (pl !== undefined && pl !== null) {
    if (!isObj(pl)) fail('"plans" must be a mapping');
    const p = pl as Record<string, unknown>;
    if (p.structured != null) cfg.plans.structured = bool(p.structured, 'plans.structured');
  }
  return cfg;
}

/** YAML text for board/config.yml (key order as in ProjectConfig, LF, trailing newline). */
export function serializeConfig(cfg: ProjectConfig): string {
  return stringifyYaml({
    name: cfg.name,
    base_branch: cfg.base_branch,
    defaults: {
      plan_first: cfg.defaults.plan_first,
      review_rounds: cfg.defaults.review_rounds,
      review_at: [...cfg.defaults.review_at],
      auto_pickup: cfg.defaults.auto_pickup,
    },
    merge_strategy: cfg.merge_strategy,
    board_autocommit: cfg.board_autocommit,
    confidence_threshold: cfg.confidence_threshold,
    auto_clarify: cfg.auto_clarify,
    plan_review: { rounds: cfg.plan_review.rounds, tasks: cfg.plan_review.tasks, min_confidence: cfg.plan_review.min_confidence },
    models: { per_task: cfg.models.per_task, default: cfg.models.default, max_tier: cfg.models.max_tier },
    escalation: { on_error: cfg.escalation.on_error, after_changes_requested: cfg.escalation.after_changes_requested },
    verify: { enabled: cfg.verify.enabled, commands: [...cfg.verify.commands], command_timeout_s: cfg.verify.command_timeout_s },
    auto: { confirm_plans: cfg.auto.confirm_plans, confirm_unreviewed_plans: cfg.auto.confirm_unreviewed_plans },
    plans: { structured: cfg.plans.structured },
  });
}

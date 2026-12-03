import YAML from 'yaml';
import { ModelError } from './errors.js';
import { normalizeNewlines, stringifyYaml } from './markdown.js';
import type { MergeStrategy, ProjectConfig } from './types.js';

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
    plan_review: { rounds: DEFAULT_PLAN_REVIEW_ROUNDS, tasks: true },
  };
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
    plan_review: { rounds: cfg.plan_review.rounds, tasks: cfg.plan_review.tasks },
  });
}

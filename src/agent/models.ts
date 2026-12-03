// M14 model resolution (m14 contract §1, D14-2…D14-5, R14-2, R14-6, R14-11, R14-13): one pure resolver,
// owned by the orchestrator. The runner passes the result to the SDK exactly as given.
import { MODEL_TIERS, type ModelSetBy, type ModelTier, type ProjectConfig } from '../model/types.js';
import type { EscalationRow, Settings } from '../db/store.js';

/** §1: role keys of the precedence table (a request plan review resolves as plan_reviewer). */
export type ModelRole = 'clarifier' | 'planner' | 'implementer' | 'reviewer' | 'plan_reviewer' | 'verifier';
/** §0: author roles are the only ones that escalate (D14-5). */
export const AUTHOR_ROLES: readonly string[] = ['implementer', 'planner'];

export type ModelSource = 'task' | 'global_role' | 'builtin_role' | 'project_default' | 'global_default' | 'cli_default';

export interface ResolvedModel {
  /** model id for the SDK; null = no --model (Claude Code's default) */
  model: string | null;
  /** resolved tier after escalation and clamp; null = custom id / unknown */
  tier: ModelTier | null;
  source: ModelSource;
  /** tier before escalation (layer 7 counts as sonnet; a custom id is null) */
  baseTier: ModelTier | null;
  /** escalation level applied (0 = none) */
  level: number;
  escalated: boolean;
  /** max_tier lowered a Specboard-chosen tier */
  clamped: boolean;
  /** the tier that was asked for before the clamp (for "Opus requested, capped at Sonnet") */
  requestedTier: ModelTier | null;
  /** a note for the conversation (custom id not escalated, …) */
  note: string | null;
}

/** §0: `/haiku/i → haiku`, `/sonnet/i → sonnet`, `/opus/i → opus`, else null (a custom id). */
/** Settings value of a role meaning "Claude Code default" (no --model), distinct from null = Suggested. */
export const CLI_DEFAULT_ID = 'default';

export function tierOf(id: string | null | undefined): ModelTier | null {
  if (!id) return null;
  if (/haiku/i.test(id)) return 'haiku';
  if (/sonnet/i.test(id)) return 'sonnet';
  if (/opus/i.test(id)) return 'opus';
  return null;
}

export function tierIndex(t: ModelTier): number {
  return MODEL_TIERS.indexOf(t);
}
export function minTier(a: ModelTier, b: ModelTier): ModelTier {
  return tierIndex(a) <= tierIndex(b) ? a : b;
}
export function nextTier(t: ModelTier): ModelTier | null {
  return MODEL_TIERS[tierIndex(t) + 1] ?? null;
}
export function tierLabel(t: string | null | undefined): string {
  return t ? t[0]!.toUpperCase() + t.slice(1) : 'Default';
}

/**
 * §1 layer 4 — the "Suggested" models (user request 2026-12-03, W17): clarifier, implementer (when
 * the task has no tier), reviewer and verifier on Sonnet; planner and plan reviewer on Opus.
 * max_tier clamps them like any Specboard choice.
 */
const BUILTIN_ROLE: Partial<Record<ModelRole, ModelTier>> = { clarifier: 'sonnet', planner: 'opus', plan_reviewer: 'opus', implementer: 'sonnet', reviewer: 'sonnet', verifier: 'sonnet' };
/** Settings "Suggested" choice per role (the built-in layer; others fall through to the defaults). */
export const SUGGESTED_ROLE_TIERS = BUILTIN_ROLE;

export type ModelSettings = Pick<Settings, 'model' | 'model_tiers'> & Partial<Pick<Settings, 'model_clarifier' | 'model_planner' | 'model_implementer' | 'model_reviewer' | 'model_plan_reviewer' | 'model_verifier'>>;

export interface ResolveInput {
  settings: ModelSettings;
  config: Pick<ProjectConfig, 'models'>;
  role: string;
  /** a request plan review (resolves as plan_reviewer) */
  planReview?: boolean;
  /** the task's tier (implementer only); subtasks pass the lead's tier */
  task?: { model?: ModelTier | null; model_set_by?: ModelSetBy | null } | null;
  /** escalation level to apply (author roles only) */
  escalation?: number;
}

export function modelRoleOf(role: string, planReview?: boolean): ModelRole {
  if (planReview) return 'plan_reviewer';
  return role as ModelRole;
}

function tiersOf(s: ModelSettings): Record<ModelTier, string> {
  const d = { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' };
  return { ...d, ...(s.model_tiers ?? {}) };
}

/**
 * §1 precedence (first set wins), as amended by R14-6 and R14-13:
 * 1 a user-set task tier · 2 the global role id · 2b a planner/verifier-set task tier ·
 * 3 the built-in role default · 4 the project default tier · 5 the global default id · 6 Claude Code.
 * max_tier caps task tiers, built-in defaults and escalation, never a global/project setting.
 */
export function resolveModel(i: ResolveInput): ResolvedModel {
  const tiers = tiersOf(i.settings);
  const max = i.config.models.max_tier;
  const role = modelRoleOf(i.role, i.planReview);
  const s = i.settings as Record<string, unknown>;
  const roleId = typeof s[`model_${role}`] === 'string' && (s[`model_${role}`] as string) ? (s[`model_${role}`] as string) : null;
  const taskTier = role === 'implementer' && i.config.models.per_task && i.task?.model ? i.task.model : null;
  const userTask = taskTier && i.task?.model_set_by === 'user';

  let source: ModelSource;
  let baseTier: ModelTier | null;
  let id: string | null;
  let capped = false; // whether max_tier applies to this layer
  let cliRole = false;
  if (taskTier && userTask) {
    source = 'task';
    baseTier = taskTier;
    id = null;
    capped = true;
  } else if (roleId) {
    source = 'global_role';
    if (roleId === CLI_DEFAULT_ID) {
      // Settings "Claude Code default": no --model (counts as sonnet for escalation)
      baseTier = 'sonnet';
      id = null;
      cliRole = true;
    } else {
      baseTier = tierOf(roleId);
      // a bare tier name ("haiku") maps through model_tiers like any Specboard tier
      id = (MODEL_TIERS as readonly string[]).includes(roleId) ? tiers[roleId as ModelTier] : roleId;
    }
  } else if (taskTier) {
    source = 'task';
    baseTier = taskTier;
    id = null;
    capped = true;
  } else if (BUILTIN_ROLE[role]) {
    source = 'builtin_role';
    baseTier = BUILTIN_ROLE[role]!;
    id = null;
    capped = true;
  } else if (i.config.models.default) {
    source = 'project_default';
    baseTier = i.config.models.default;
    id = null;
  } else if (i.settings.model) {
    source = 'global_default';
    baseTier = tierOf(i.settings.model);
    // S9: a bare tier ("opus") maps through model_tiers like every other layer
    id = (MODEL_TIERS as readonly string[]).includes(i.settings.model) ? tiers[i.settings.model as ModelTier] : i.settings.model;
  } else {
    source = 'cli_default';
    baseTier = 'sonnet'; // §1: a layer-7 result counts as sonnet for escalation
    id = null;
  }

  let tier: ModelTier | null = baseTier;
  let clamped = false;
  let requestedTier: ModelTier | null = baseTier;
  let note: string | null = null;
  if (capped && tier && tierIndex(tier) > tierIndex(max)) {
    tier = max;
    clamped = true;
  }
  const want = AUTHOR_ROLES.includes(role) ? Math.max(0, i.escalation ?? 0) : 0;
  const startTier = tier;
  let level = 0;
  if (want > 0) {
    if (id && !tierOf(id)) {
      note = 'The model ' + id + ' is a custom id: it is not escalated.';
    } else if (tier) {
      const target = MODEL_TIERS[Math.min(tierIndex(tier) + want, MODEL_TIERS.length - 1)]!;
      requestedTier = target;
      const capTo = tierIndex(target) > tierIndex(max) ? max : target;
      if (tierIndex(target) > tierIndex(max)) clamped = true;
      if (tierIndex(capTo) > tierIndex(tier)) {
        tier = capTo;
        id = null;
      }
      level = want;
    }
  }
  const escalated = level > 0 && tier !== startTier;
  // a tier chosen by Specboard (or escalated / clamped) maps to an id through model_tiers
  const cli = source === 'cli_default' || cliRole;
  if (id === null && tier && (!cli || escalated)) id = tiers[tier];
  if (cli && !escalated) tier = null; // unknown: Claude Code decides
  return { model: id, tier, source, baseTier, level, escalated, clamped, requestedTier, note };
}

/**
 * R14-2: a resume always passes an explicit model — the resolved one, else the previous session
 * row's model, else model_tiers.sonnet.
 */
export function resumeModel(resolved: string | null, previous: string | null | undefined, settings: ModelSettings): string {
  return resolved ?? previous ?? tiersOf(settings).sonnet;
}

// ------------------------------------------------------------------ escalation level (§7)

export interface EscalationLevel {
  /** level of the latest applied row (0 = none) */
  level: number;
  /** a pending step (failed attempt), applied at the next launch */
  pending: EscalationRow | null;
}

/**
 * §7: the current level of an entity and role is the `level` of its latest applied row; a pending
 * row after it is applied at the next launch. Planner rows count only within `planEpoch` (a new
 * epoch starts at 0, §3.4).
 */
export function escalationLevel(rows: readonly EscalationRow[], role: string, planEpoch?: number): EscalationLevel {
  const mine = rows.filter((r) => r.role === role && (planEpoch === undefined || (r.planEpoch ?? 0) === planEpoch));
  let level = 0;
  let pending: EscalationRow | null = null;
  for (const r of mine) {
    if (r.state === 'applied') {
      level = r.level;
      pending = null;
    } else if (r.state === 'pending') pending = r;
    else if (r.state === 'declined' && pending?.id === r.id) pending = null;
  }
  return { level, pending };
}

import { ModelError, withPath } from './errors.js';
import { FieldReader, parseMarkdownDoc, serializeMarkdownDoc } from './markdown.js';
import { REQUEST_SECTIONS, REQUEST_STATUSES } from './types.js';
import { readReviewFocus } from './plan.js';
import type { Actor, EntityId, RequestDoc, RequestFrontmatter, RequestVerification, ReviewStage, TaskDefaults } from './types.js';

/** Frontmatter keys in interface order (write order). */
export const REQUEST_KEYS = [
  'id',
  'title',
  'status',
  'confidence',
  'tasks',
  'proposal',
  'clarification_skipped',
  'skip_reason',
  'proposal_skipped',
  'created_by',
  'created_via',
  'terminal_label',
  'task_defaults',
  'verification',
  'review_focus',
  'created',
  'updated',
] as const satisfies readonly (keyof RequestFrontmatter)[];

/** TaskDefaults keys in interface order (write order). */
export const TASK_DEFAULTS_KEYS = [
  'plan_first',
  'lead',
  'review_rounds',
  'review_at',
  'start_now',
] as const satisfies readonly (keyof TaskDefaults)[];

const ACTORS: readonly Actor[] = ['user', 'agent', 'system'];
const REVIEW_STAGES: readonly ReviewStage[] = ['plan', 'changes'];
export const MAX_REVIEW_ROUNDS = 5;

/** Order frontmatter keys as in types.ts; drop undefined optionals; keep unknown keys last. */
export function orderKeys(obj: object, keys: readonly string[]): Record<string, unknown> {
  const src = obj as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  for (const [k, v] of Object.entries(src)) if (!keys.includes(k) && v !== undefined) out[k] = v;
  return out;
}

/**
 * Why `v` is not a valid TaskDefaults value, or null if it is (D-13): a mapping with exactly the
 * TaskDefaults keys; booleans; review_rounds an integer 0..5; review_at a duplicate-free subset of
 * plan/changes that is non-empty when review_rounds > 0.
 */
export function taskDefaultsProblem(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'must be a mapping';
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(TASK_DEFAULTS_KEYS as readonly string[]).includes(k)) return `has unknown key "${k}"`;
  }
  for (const k of ['plan_first', 'lead', 'start_now'] as const) {
    if (typeof o[k] !== 'boolean') return `"${k}" must be true or false`;
  }
  const rounds = o.review_rounds;
  if (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 0 || rounds > MAX_REVIEW_ROUNDS) {
    return `"review_rounds" must be an integer from 0 to ${MAX_REVIEW_ROUNDS}`;
  }
  const at = o.review_at;
  if (!Array.isArray(at) || !at.every((x) => typeof x === 'string' && (REVIEW_STAGES as readonly string[]).includes(x))) {
    return '"review_at" must be a list of plan/changes';
  }
  if (new Set(at).size !== at.length) return '"review_at" must not repeat a stage';
  if (rounds > 0 && at.length === 0) return '"review_at" must name at least one stage when review_rounds > 0';
  return null;
}

function readTaskDefaults(v: unknown, path?: string): TaskDefaults {
  const problem = taskDefaultsProblem(v);
  if (problem) throw new ModelError(`field "task_defaults" ${problem}`, path);
  const o = v as TaskDefaults;
  return {
    plan_first: o.plan_first,
    lead: o.lead,
    review_rounds: o.review_rounds,
    review_at: [...o.review_at],
    start_now: o.start_now,
  };
}

/** M14 (§7): request frontmatter `verification`. */
function readVerification(v: unknown, path?: string): RequestVerification {
  const bad = (m: string): never => {
    throw new ModelError(`field "verification" ${m}`, path);
  };
  if (v === null || typeof v !== 'object' || Array.isArray(v)) bad('must be a mapping');
  const o = v as Record<string, unknown>;
  if (!['pass', 'fail', 'overridden'].includes(o.result as string)) bad('"result" must be pass, fail or overridden');
  if (typeof o.run !== 'number' || !Number.isInteger(o.run) || o.run < 0) bad('"run" must be an integer >= 0');
  if (o.base_commit !== null && o.base_commit !== undefined && typeof o.base_commit !== 'string') bad('"base_commit" must be a string or null');
  if (typeof o.at !== 'string') bad('"at" must be a string');
  const out: RequestVerification = { result: o.result as RequestVerification['result'], run: o.run as number, base_commit: (o.base_commit as string | null | undefined) ?? null, at: o.at as string };
  if (o.reason !== undefined && o.reason !== null) {
    if (typeof o.reason !== 'string') bad('"reason" must be a string');
    out.reason = o.reason as string;
  }
  return out;
}

/** Validate/normalize request frontmatter data (throws ModelError with `path`). */
export function readRequestFrontmatter(data: unknown, path?: string): RequestFrontmatter {
  const f = new FieldReader(data, path);
  const fm: RequestFrontmatter = {
    id: f.id('id', 'REQ'),
    title: f.nonEmptyString('title'),
    status: f.oneOf('status', REQUEST_STATUSES),
    confidence: f.numberOrNull('confidence', { min: 0, max: 100 }),
    tasks: f.idArray('tasks', 'TASK'),
    proposal: f.idOrNull('proposal', 'PROP'),
    created: f.string('created'),
    updated: f.string('updated'),
  };
  const skipped = f.optBoolean('clarification_skipped');
  if (skipped !== undefined) fm.clarification_skipped = skipped;
  const reason = f.optStringOrNull('skip_reason');
  if (reason !== undefined) fm.skip_reason = reason;
  const proposalSkipped = f.optBoolean('proposal_skipped');
  if (proposalSkipped !== undefined) fm.proposal_skipped = proposalSkipped;
  if (f.has('created_by')) fm.created_by = f.oneOf('created_by', ACTORS);
  if (f.has('created_via')) fm.created_via = f.oneOf('created_via', ['terminal'] as const);
  if (f.has('terminal_label')) fm.terminal_label = f.string('terminal_label');
  if (f.has('task_defaults')) fm.task_defaults = readTaskDefaults(f.obj.task_defaults, path);
  if (f.has('verification')) fm.verification = readVerification(f.obj.verification, path);
  // M15 (R15-4): read leniently — an invalid value is kept as an extra and reported by validate
  // (the raw value is kept, null included, and written back while the field is unchanged)
  let focus: { raw: unknown; typed: string[] | undefined } | undefined;
  if (f.has('review_focus')) {
    const rf = f.obj.review_focus === null ? undefined : readReviewFocus(f.obj.review_focus);
    focus = { raw: f.obj.review_focus, typed: rf };
    if (rf) fm.review_focus = rf;
  }
  const out = orderKeys({ ...fm, ...f.extras(REQUEST_KEYS) }, REQUEST_KEYS) as unknown as RequestFrontmatter;
  if (focus) RAW_FOCUS.set(out, focus);
  return out;
}

const RAW_FOCUS = new WeakMap<object, { raw: unknown; typed: string[] | undefined }>();
/** M15 (R15-4): a review_focus value read with the wrong (non-null) shape (undefined when none). */
export function invalidReviewFocus(fm: object): unknown {
  const r = RAW_FOCUS.get(fm);
  return r && r.typed === undefined && r.raw !== null ? r.raw : undefined;
}

/** Parse a board/requests/REQ-*.md file. Throws ModelError (with `path`) on bad data. */
export function parseRequest(text: string, path?: string): RequestDoc {
  try {
    const { data, preamble, sections } = parseMarkdownDoc(text, path);
    return { frontmatter: readRequestFrontmatter(data, path), preamble, sections };
  } catch (e) {
    throw withPath(e, path);
  }
}

export function serializeRequest(doc: RequestDoc): string {
  const src = doc.frontmatter;
  const fm: Record<string, unknown> = src.task_defaults ? { ...src, task_defaults: orderKeys(src.task_defaults, TASK_DEFAULTS_KEYS) } : { ...src };
  // R15-4: an unchanged review_focus is written back exactly as it was read
  const r = RAW_FOCUS.get(src);
  if (r && src.review_focus === r.typed) fm.review_focus = r.raw;
  return serializeMarkdownDoc(orderKeys(fm, REQUEST_KEYS), doc.preamble, doc.sections);
}

export interface NewRequestInput {
  id: EntityId;
  title: string;
  /** the user's original request text */
  text: string;
  now?: () => Date;
}

/** A fresh request in `intake` with the "Original request" section filled in. */
export function newRequest({ id, title, text, now = () => new Date() }: NewRequestInput): RequestDoc {
  const ts = now().toISOString();
  return {
    frontmatter: {
      id,
      title,
      status: 'intake',
      confidence: null,
      tasks: [],
      proposal: null,
      created: ts,
      updated: ts,
    },
    preamble: `# ${title}`,
    sections: [{ heading: REQUEST_SECTIONS[0], content: text.trim() }],
  };
}

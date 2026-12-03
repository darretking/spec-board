import { withPath } from './errors.js';
import { FieldReader, parseMarkdownDoc, serializeMarkdownDoc, setSection } from './markdown.js';
import { normalizeStep, readInterfaces, readPlanFiles, readSteps, renderSteps } from './plan.js';
import { orderKeys } from './request.js';
import { CREATED_VIA, MODEL_SET_BY, MODEL_TIERS, TASK_SECTIONS, TASK_STATUSES } from './types.js';
import type { Actor, CreatedVia, EntityId, ModelSetBy, ModelTier, ProjectConfig, ReviewStage, TaskDoc, TaskFrontmatter } from './types.js';

export const TASK_KEYS = [
  'id',
  'parent',
  'title',
  'status',
  'order',
  'branch',
  'spec_refs',
  'parent_task',
  'depends_on',
  'plan_first',
  'lead',
  'review_rounds',
  'review_at',
  'plan_confirmed_at',
  'created_by',
  'created_via',
  'model',
  'model_reason',
  'model_set_by',
  'files',
  'interfaces',
  'no_tests',
  'steps',
  'created',
  'updated',
] as const satisfies readonly (keyof TaskFrontmatter)[];

/**
 * M15 (R15-4): new frontmatter keys whose value had the wrong shape. They are dropped from the
 * typed view, kept here so a write preserves them, and reported by validate as warnings.
 */
/** The M15 keys of this frontmatter that were read with an invalid (non-null) value (R15-4). */
export function invalidPlanKeys(fm: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(RAW_KEYS.get(fm) ?? {})) if (v.typed === undefined && v.raw !== null) out[k] = v.raw;
  return out;
}

export const ACTORS: readonly Actor[] = ['user', 'agent', 'system'];
export const REVIEW_STAGES: readonly ReviewStage[] = ['plan', 'changes'];

/** Validate/normalize task frontmatter data (throws ModelError with `path`). */
export function readTaskFrontmatter(data: unknown, path?: string): TaskFrontmatter {
  const f = new FieldReader(data, path);
  const fm: TaskFrontmatter = {
    id: f.id('id', 'TASK'),
    parent: f.id('parent', 'REQ'),
    title: f.nonEmptyString('title'),
    status: f.oneOf('status', TASK_STATUSES),
    order: f.number('order', { integer: true, min: 1 }),
    branch: f.stringOrNull('branch'),
    spec_refs: f.stringArray('spec_refs'),
    parent_task: f.idOrNull('parent_task', 'TASK'),
    depends_on: f.idArray('depends_on', 'TASK'),
    plan_first: f.boolean('plan_first'),
    lead: f.boolean('lead'),
    review_rounds: f.number('review_rounds', { integer: true, min: 0 }),
    review_at: f.enumArray('review_at', REVIEW_STAGES),
    plan_confirmed_at: f.stringOrNull('plan_confirmed_at'),
    created_by: f.oneOf('created_by', ACTORS),
    created_via: f.oneOf('created_via', CREATED_VIA),
    // M14 (§2.1): absent reads as null, so older files stay valid
    model: f.has('model') && f.obj.model !== null ? f.oneOf('model', MODEL_TIERS) : null,
    model_reason: f.has('model_reason') ? f.stringOrNull('model_reason') : null,
    model_set_by: f.has('model_set_by') && f.obj.model_set_by !== null ? f.oneOf('model_set_by', MODEL_SET_BY) : null,
    created: f.string('created'),
    updated: f.string('updated'),
  };
  // M15 (R15-4): the new keys are read leniently; the raw value is kept so an unchanged field is
  // written back byte for byte (null and invalid values included)
  const raw: Record<string, RawPlanValue> = {};
  const lenient = <T>(key: PlanKey, read: (v: unknown) => T | undefined) => {
    if (!f.has(key)) return;
    const v = f.obj[key] === null ? undefined : read(f.obj[key]);
    raw[key] = { raw: f.obj[key], typed: v };
    if (v !== undefined) (fm as unknown as Record<string, unknown>)[key] = v;
  };
  lenient('files', readPlanFiles);
  lenient('interfaces', readInterfaces);
  lenient('no_tests', (v) => (typeof v === 'string' ? v : undefined));
  lenient('steps', readSteps);
  const out = orderKeys({ ...fm, ...f.extras(TASK_KEYS) }, TASK_KEYS) as unknown as TaskFrontmatter;
  if (Object.keys(raw).length) RAW_KEYS.set(out, raw);
  return out;
}

type PlanKey = 'files' | 'interfaces' | 'no_tests' | 'steps';
const PLAN_KEYS: readonly PlanKey[] = ['files', 'interfaces', 'no_tests', 'steps'];
interface RawPlanValue {
  raw: unknown;
  /** the typed value handed out when read (the same reference while the field is unchanged) */
  typed: unknown;
}
const RAW_KEYS = new WeakMap<object, Record<string, RawPlanValue>>();

/** Parse a board/tasks/TASK-*.md file. Throws ModelError (with `path`) on bad data. */
export function parseTask(text: string, path?: string): TaskDoc {
  try {
    const { data, preamble, sections } = parseMarkdownDoc(text, path);
    return { frontmatter: readTaskFrontmatter(data, path), preamble, sections };
  } catch (e) {
    throw withPath(e, path);
  }
}

/** Stored spec_refs use forward slashes and no leading "./" (contract: Windows-safe paths). */
export function normalizeSpecRef(ref: string): string {
  return ref.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

export function serializeTask(doc: TaskDoc): string {
  const fm: Record<string, unknown> = { ...doc.frontmatter, spec_refs: doc.frontmatter.spec_refs.map(normalizeSpecRef) };
  // M14 (§2.1): the model fields are written only when a tier is set (old files are not rewritten)
  if (!doc.frontmatter.model) {
    delete fm.model;
    delete fm.model_reason;
    delete fm.model_set_by;
  } else {
    fm.model_reason ??= null;
    fm.model_set_by ??= null;
  }
  // M15: written only when set (old files are not rewritten); invalid values survive (R15-4)
  const f = doc.frontmatter;
  if (f.interfaces) fm.interfaces = { consumes: f.interfaces.consumes.map((c) => ({ name: c.name, signature: c.signature, from: c.from })), produces: f.interfaces.produces.map((c) => ({ name: c.name, signature: c.signature })) };
  if (f.steps) fm.steps = f.steps.map(normalizeStep);
  if (f.files) fm.files = f.files.map((x) => ({ path: x.path, action: x.action, role: x.role }));
  // R15-4: a field nobody changed since it was read is written back exactly as it was
  const raw = RAW_KEYS.get(f) ?? {};
  for (const k of PLAN_KEYS) {
    const r = raw[k];
    if (r && (f as unknown as Record<string, unknown>)[k] === r.typed) fm[k] = r.raw;
  }
  // R15-2: `## Steps` is regenerated from frontmatter on every write
  let sections = doc.sections;
  if (f.steps || f.no_tests !== undefined) sections = setSection(sections, 'Steps', renderSteps(f.steps ?? [], f.no_tests), TASK_SECTIONS);
  return serializeMarkdownDoc(orderKeys(fm, TASK_KEYS), doc.preamble, sections);
}

export interface NewTaskInput {
  id: EntityId;
  parent: EntityId;
  title: string;
  description?: string;
  acceptance?: string;
  order?: number;
  created_by?: Actor;
  /** how the task is being created (D-3); default 'user' */
  created_via?: CreatedVia;
  /** ignored (forced true) when created_via is 'todo' */
  plan_first?: boolean;
  lead?: boolean;
  parent_task?: EntityId | null;
  depends_on?: EntityId[];
  spec_refs?: string[];
  review_rounds?: number;
  review_at?: ReviewStage[];
  /** M14: model tier (null/absent = inherit), its reason and who set it */
  model?: ModelTier | null;
  model_reason?: string | null;
  model_set_by?: ModelSetBy | null;
  /** project defaults (board/config.yml `defaults`) used for unspecified fields */
  defaults?: Partial<ProjectConfig['defaults']>;
  now?: () => Date;
}

/**
 * A fresh `planned` task (callers creating planner tasks set status `draft` themselves).
 * Tasks created via 'todo' always get plan_first: true (D-3); plan_confirmed_at starts null.
 */
export function newTask(input: NewTaskInput): TaskDoc {
  const now = input.now ?? (() => new Date());
  const ts = now().toISOString();
  const d = input.defaults ?? {};
  const createdVia = input.created_via ?? 'user';
  const planFirst = createdVia === 'todo' ? true : (input.plan_first ?? d.plan_first ?? true);
  const sections = [];
  if (input.description !== undefined) sections.push({ heading: TASK_SECTIONS[0], content: input.description.trim() });
  if (input.acceptance !== undefined) sections.push({ heading: TASK_SECTIONS[1], content: input.acceptance.trim() });
  return {
    frontmatter: {
      id: input.id,
      parent: input.parent,
      title: input.title,
      status: 'planned',
      order: input.order ?? 1,
      branch: null,
      spec_refs: (input.spec_refs ?? []).map(normalizeSpecRef),
      parent_task: input.parent_task ?? null,
      depends_on: [...(input.depends_on ?? [])],
      plan_first: planFirst,
      lead: input.lead ?? false,
      review_rounds: input.review_rounds ?? d.review_rounds ?? 0,
      review_at: [...(input.review_at ?? d.review_at ?? ['changes'])],
      plan_confirmed_at: null,
      created_by: input.created_by ?? 'user',
      created_via: createdVia,
      model: input.model ?? null,
      model_reason: input.model ? (input.model_reason ?? null) : null,
      model_set_by: input.model ? (input.model_set_by ?? null) : null,
      created: ts,
      updated: ts,
    },
    preamble: `# ${input.title}`,
    sections,
  };
}

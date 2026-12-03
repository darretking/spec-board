import { withPath } from './errors.js';
import { FieldReader, parseMarkdownDoc, serializeMarkdownDoc } from './markdown.js';
import { orderKeys } from './request.js';
import { TASK_SECTIONS, TASK_STATUSES } from './types.js';
import type { Actor, EntityId, ProjectConfig, TaskDoc, TaskFrontmatter } from './types.js';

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
  'review_stage',
  'created_by',
  'created',
  'updated',
] as const satisfies readonly (keyof TaskFrontmatter)[];

const ACTORS: readonly Actor[] = ['user', 'agent', 'system'];
const REVIEW_AT = ['plan', 'changes'] as const;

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
    review_at: f.enumArray('review_at', REVIEW_AT),
    review_stage: !f.has('review_stage') ? undefined : f.obj.review_stage === null ? null : f.oneOf('review_stage', REVIEW_AT),
    created_by: f.oneOf('created_by', ACTORS),
    created: f.string('created'),
    updated: f.string('updated'),
  };
  return orderKeys({ ...fm, ...f.extras(TASK_KEYS) }, TASK_KEYS) as unknown as TaskFrontmatter;
}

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
  const fm = { ...doc.frontmatter, spec_refs: doc.frontmatter.spec_refs.map(normalizeSpecRef) };
  return serializeMarkdownDoc(orderKeys(fm, TASK_KEYS), doc.preamble, doc.sections);
}

export interface NewTaskInput {
  id: EntityId;
  parent: EntityId;
  title: string;
  description?: string;
  acceptance?: string;
  order?: number;
  created_by?: Actor;
  /** ignored (forced true) when created_by is 'agent' */
  plan_first?: boolean;
  lead?: boolean;
  parent_task?: EntityId | null;
  depends_on?: EntityId[];
  spec_refs?: string[];
  review_rounds?: number;
  review_at?: ('plan' | 'changes')[];
  /** project defaults (board/config.yml `defaults`) used for unspecified fields */
  defaults?: Partial<ProjectConfig['defaults']>;
  now?: () => Date;
}

/** A fresh `planned` task. Agent-created tasks always get plan_first: true. */
export function newTask(input: NewTaskInput): TaskDoc {
  const now = input.now ?? (() => new Date());
  const ts = now().toISOString();
  const d = input.defaults ?? {};
  const createdBy = input.created_by ?? 'user';
  const planFirst = createdBy === 'agent' ? true : (input.plan_first ?? d.plan_first ?? true);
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
      created_by: createdBy,
      created: ts,
      updated: ts,
    },
    preamble: `# ${input.title}`,
    sections,
  };
}

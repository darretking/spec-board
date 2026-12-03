import { describe, it, expect } from 'vitest';
import { ModelError } from '../src/model/errors.js';
import { newTask, parseTask, serializeTask } from '../src/model/task.js';

const now = () => new Date('2026-03-04T05:06:07.000Z');

describe('task', () => {
  it('newTask creates a planned task with defaults', () => {
    const t = newTask({ id: 'TASK-001', parent: 'REQ-001', title: 'Do it', description: 'desc', now });
    expect(t.frontmatter).toMatchObject({
      status: 'planned',
      order: 1,
      branch: null,
      plan_first: true,
      lead: false,
      review_rounds: 0,
      review_at: ['changes'],
      created_by: 'user',
      created: '2026-03-04T05:06:07.000Z',
    });
    expect(t.sections).toEqual([{ heading: 'Description', content: 'desc' }]);
  });

  it("forces plan_first for created_by 'agent'", () => {
    const t = newTask({ id: 'TASK-002', parent: 'REQ-001', title: 'x', created_by: 'agent', plan_first: false, now });
    expect(t.frontmatter.plan_first).toBe(true);
    const u = newTask({ id: 'TASK-003', parent: 'REQ-001', title: 'x', created_by: 'user', plan_first: false, now });
    expect(u.frontmatter.plan_first).toBe(false);
    const d = newTask({ id: 'TASK-004', parent: 'REQ-001', title: 'x', defaults: { plan_first: false }, now });
    expect(d.frontmatter.plan_first).toBe(false);
  });

  it('round-trips', () => {
    const t = newTask({
      id: 'TASK-005',
      parent: 'REQ-002',
      title: 'Sub',
      description: 'd',
      acceptance: '- works',
      parent_task: 'TASK-001',
      depends_on: ['TASK-003'],
      spec_refs: ['features/auth.md'],
      review_rounds: 2,
      review_at: ['plan', 'changes'],
      now,
    });
    t.frontmatter.branch = 'specboard/TASK-005-sub';
    t.sections.push({ heading: 'Custom', content: '```\n## x\n```' });
    const text = serializeTask(t);
    const parsed = parseTask(text);
    expect(parsed).toEqual(t);
    expect(serializeTask(parsed)).toBe(text);
    expect(text).toContain('created: "2026-03-04T05:06:07.000Z"');
    expect(text).toContain('review_at: [plan, changes]');
  });

  it('rejects bad types', () => {
    const t = serializeTask(newTask({ id: 'TASK-006', parent: 'REQ-001', title: 'x', now }));
    expect(() => parseTask(t.replace('order: 1', 'order: "one"'), 'p.md')).toThrow(ModelError);
    expect(() => parseTask(t.replace('review_at: [changes]', 'review_at: [later]'))).toThrow(/review_at/);
    expect(() => parseTask(t.replace('plan_first: true\n', ''))).toThrow(/plan_first/);
    expect(() => parseTask(t.replace('parent: REQ-001', 'parent: nope'))).toThrow(/parent/);
  });

  it('writes frontmatter keys in TaskFrontmatter interface order, whatever the input order', () => {
    const shuffled = [
      '---',
      'updated: "2026-01-01T00:00:00.000Z"',
      'created_by: user',
      'review_at: [changes]',
      'lead: false',
      'depends_on: []',
      'spec_refs: []',
      'order: 1',
      'title: T',
      'id: TASK-009',
      'created: "2026-01-01T00:00:00.000Z"',
      'review_stage: changes',
      'review_rounds: 1',
      'plan_first: true',
      'parent_task: null',
      'branch: null',
      'status: ai_review',
      'parent: REQ-001',
      '---',
      '',
    ].join('\n');
    const out = serializeTask(parseTask(shuffled));
    const keys = out
      .split('---')[1]!
      .trim()
      .split('\n')
      .map((l) => l.split(':')[0]);
    expect(keys).toEqual([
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
    ]);
  });

  it('review_stage is optional, round-trips, and rejects unknown values', () => {
    const t = newTask({ id: 'TASK-010', parent: 'REQ-001', title: 'x', now });
    expect(serializeTask(t)).not.toContain('review_stage');
    t.frontmatter.review_stage = 'plan';
    const text = serializeTask(t);
    expect(text).toContain('review_at: [changes]\nreview_stage: plan\ncreated_by: user');
    expect(parseTask(text).frontmatter.review_stage).toBe('plan');
    expect(parseTask(text.replace('review_stage: plan', 'review_stage: null')).frontmatter.review_stage).toBeNull();
    expect(() => parseTask(text.replace('review_stage: plan', 'review_stage: later'))).toThrow(/review_stage/);
  });

  it('stores spec_refs with forward slashes', () => {
    const t = newTask({ id: 'TASK-011', parent: 'REQ-001', title: 'x', spec_refs: [String.raw`features\a.md`, './api.md'], now });
    expect(t.frontmatter.spec_refs).toEqual(['features/a.md', 'api.md']);
    const text = serializeTask(t);
    expect(text).toContain('spec_refs: [features/a.md, api.md]');
    // A backslash that reaches serialize some other way is still written with forward slashes.
    t.frontmatter.spec_refs = [String.raw`decisions\ADR-001.md`];
    expect(serializeTask(t)).toContain('spec_refs: [decisions/ADR-001.md]');
  });
});

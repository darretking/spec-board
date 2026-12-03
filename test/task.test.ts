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
      plan_confirmed_at: null,
      created_by: 'user',
      created_via: 'user',
      created: '2026-03-04T05:06:07.000Z',
    });
    expect(t.sections).toEqual([{ heading: 'Description', content: 'desc' }]);
  });

  it("forces plan_first only for created_via 'todo' (D-3)", () => {
    const todo = newTask({ id: 'TASK-002', parent: 'REQ-001', title: 'x', created_via: 'todo', plan_first: false, defaults: { plan_first: false }, now });
    expect(todo.frontmatter.plan_first).toBe(true);
    expect(todo.frontmatter.created_via).toBe('todo');
    // The old created_by rule is gone: an agent-created subtask may skip planning.
    const sub = newTask({ id: 'TASK-003', parent: 'REQ-001', title: 'x', created_by: 'agent', created_via: 'subtask', plan_first: false, now });
    expect(sub.frontmatter).toMatchObject({ plan_first: false, created_by: 'agent', created_via: 'subtask' });
    const agent = newTask({ id: 'TASK-004', parent: 'REQ-001', title: 'x', created_by: 'agent', plan_first: false, now });
    expect(agent.frontmatter).toMatchObject({ plan_first: false, created_via: 'user' });
    const d = newTask({ id: 'TASK-005', parent: 'REQ-001', title: 'x', defaults: { plan_first: false }, now });
    expect(d.frontmatter.plan_first).toBe(false);
  });

  it('plan_confirmed_at and created_via are required; plan_confirmed_at round-trips a timestamp', () => {
    const t = newTask({ id: 'TASK-012', parent: 'REQ-001', title: 'x', created_via: 'planner', now });
    t.frontmatter.status = 'in_progress';
    t.frontmatter.plan_confirmed_at = '2026-03-05T00:00:00.000Z';
    const text = serializeTask(t);
    expect(text).toContain(
      'review_at: [changes]\nplan_confirmed_at: "2026-03-05T00:00:00.000Z"\ncreated_by: user\ncreated_via: planner\n',
    );
    expect(parseTask(text)).toEqual(t);
    expect(() => parseTask(text.replace(/plan_confirmed_at: .*\n/, ''))).toThrow(/missing required field "plan_confirmed_at"/);
    expect(() => parseTask(text.replace('created_via: planner\n', ''))).toThrow(/missing required field "created_via"/);
    expect(() => parseTask(text.replace('created_via: planner', 'created_via: robot'))).toThrow(/created_via/);
    expect(() => parseTask(text.replace(/plan_confirmed_at: .*\n/, 'plan_confirmed_at: 5\n'))).toThrow(/plan_confirmed_at/);
    for (const status of ['draft', 'ai_review_plan', 'ai_review_changes']) {
      expect(parseTask(text.replace('status: in_progress', `status: ${status}`)).frontmatter.status).toBe(status);
    }
    expect(() => parseTask(text.replace('status: in_progress', 'status: ai_review'))).toThrow(/status/);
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
      'created_via: user',
      'review_at: [changes]',
      'lead: false',
      'depends_on: []',
      'spec_refs: []',
      'order: 1',
      'title: T',
      'id: TASK-009',
      'created: "2026-01-01T00:00:00.000Z"',
      'plan_confirmed_at: null',
      'review_rounds: 1',
      'plan_first: true',
      'parent_task: null',
      'branch: null',
      'status: ai_review_changes',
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
      'plan_confirmed_at',
      'created_by',
      'created_via',
      'created',
      'updated',
    ]);
  });

  it('review_stage is gone: an old file keeps it only as an unknown key', () => {
    const t = newTask({ id: 'TASK-010', parent: 'REQ-001', title: 'x', now });
    const text = serializeTask(t);
    expect(text).not.toContain('review_stage');
    const old = parseTask(text.replace('created_via: user\n', 'created_via: user\nreview_stage: plan\n'));
    expect((old.frontmatter as unknown as Record<string, unknown>).review_stage).toBe('plan');
    expect(serializeTask(old)).toMatch(/updated: .*\nreview_stage: plan\n---/);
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

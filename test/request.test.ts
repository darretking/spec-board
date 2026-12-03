import { describe, it, expect } from 'vitest';
import { ModelError } from '../src/model/errors.js';
import { setSection } from '../src/model/markdown.js';
import { newRequest, parseRequest, serializeRequest } from '../src/model/request.js';
import { REQUEST_SECTIONS } from '../src/model/types.js';

const now = () => new Date('2026-03-04T05:06:07.000Z');

describe('request', () => {
  it('newRequest creates an intake request', () => {
    const r = newRequest({ id: 'REQ-001', title: 'Add login', text: 'Users should log in.', now });
    expect(r.frontmatter).toMatchObject({ id: 'REQ-001', status: 'intake', confidence: null, tasks: [], proposal: null });
    expect(r.frontmatter.created).toBe('2026-03-04T05:06:07.000Z');
    expect(r.sections).toEqual([{ heading: 'Original request', content: 'Users should log in.' }]);
  });

  it('round-trips', () => {
    let r = newRequest({ id: 'REQ-002', title: 'Thing', text: 'Do it\n\n```\n## inside\n```', now });
    r.frontmatter.tasks = ['TASK-001', 'TASK-002'];
    r.frontmatter.clarification_skipped = true;
    r.frontmatter.skip_reason = 'trivial';
    r = { ...r, sections: setSection(r.sections, 'Plan', 'step', REQUEST_SECTIONS) };
    const text = serializeRequest(r);
    const parsed = parseRequest(text);
    expect(parsed).toEqual(r);
    expect(serializeRequest(parsed)).toBe(text);
    expect(typeof parsed.frontmatter.created).toBe('string');
  });

  it('writes keys in interface order', () => {
    const text = serializeRequest(
      parseRequest(
        '---\nupdated: "2026-01-01T00:00:00Z"\ncreated: "2026-01-01T00:00:00Z"\nproposal: null\ntasks: []\nconfidence: 50\nstatus: clarifying\ntitle: T\nid: REQ-003\n---\n',
      ),
    );
    const keys = text.split('\n').slice(1, 9).map((l) => l.split(':')[0]);
    expect(keys).toEqual(['id', 'title', 'status', 'confidence', 'tasks', 'proposal', 'created', 'updated']);
  });

  it('optional proposal_skipped, created_by, task_defaults: omitted when absent, round-trip in interface order', () => {
    const r = newRequest({ id: 'REQ-006', title: 'T', text: 'x', now });
    const plain = serializeRequest(r);
    expect(plain).not.toMatch(/proposal_skipped|created_by|task_defaults/);
    expect(parseRequest(plain).frontmatter).not.toHaveProperty('task_defaults');

    r.frontmatter.status = 'active';
    r.frontmatter.skip_reason = 'tiny';
    r.frontmatter.proposal_skipped = true;
    r.frontmatter.created_by = 'agent';
    // Keys deliberately out of order: written in TaskDefaults interface order.
    r.frontmatter.task_defaults = { start_now: true, review_at: ['plan'], review_rounds: 2, lead: true, plan_first: false };
    const text = serializeRequest(r);
    expect(text).toContain(
      'skip_reason: tiny\nproposal_skipped: true\ncreated_by: agent\ntask_defaults:\n  plan_first: false\n  lead: true\n  review_rounds: 2\n  review_at: [plan]\n  start_now: true\ncreated: ',
    );
    const parsed = parseRequest(text);
    expect(parsed.frontmatter.task_defaults).toEqual({ plan_first: false, lead: true, review_rounds: 2, review_at: ['plan'], start_now: true });
    expect(Object.keys(parsed.frontmatter.task_defaults!)).toEqual(['plan_first', 'lead', 'review_rounds', 'review_at', 'start_now']);
    expect(serializeRequest(parsed)).toBe(text);
  });

  it('rejects bad optional fields', () => {
    const base = serializeRequest(newRequest({ id: 'REQ-007', title: 'T', text: 'x', now }));
    const withExtra = (extra: string) => base.replace('created: ', `${extra}\ncreated: `);
    expect(() => parseRequest(withExtra('proposal_skipped: "yes"'))).toThrow(/proposal_skipped/);
    expect(() => parseRequest(withExtra('created_by: robot'))).toThrow(/created_by/);
    const td = (body: string) => withExtra(`task_defaults: ${body}`);
    const good = '{plan_first: true, lead: false, review_rounds: 1, review_at: [changes], start_now: false}';
    expect(parseRequest(td(good)).frontmatter.task_defaults?.review_rounds).toBe(1);
    expect(() => parseRequest(td(good.replace('review_rounds: 1', 'review_rounds: 6')))).toThrow(/review_rounds.*0 to 5/);
    expect(() => parseRequest(td(good.replace('[changes]', '[]')))).toThrow(/review_at.*at least one/);
    expect(parseRequest(td(good.replace('review_rounds: 1', 'review_rounds: 0').replace('[changes]', '[]'))).frontmatter.task_defaults?.review_at).toEqual([]);
    expect(() => parseRequest(td(good.replace('[changes]', '[code]')))).toThrow(/review_at/);
    expect(() => parseRequest(td(good.replace('start_now: false', 'start_now: 1')))).toThrow(/start_now/);
    expect(() => parseRequest(td('7'), 'board/requests/REQ-007-t.md')).toThrow(/board\/requests\/REQ-007-t\.md: field "task_defaults" must be a mapping/);
  });

  it('parses CRLF and unquoted dates as strings', () => {
    const text = '---\r\nid: REQ-004\r\ntitle: T\r\nstatus: intake\r\nconfidence: null\r\ntasks: []\r\nproposal: null\r\ncreated: 2026-01-01T00:00:00+02:00\r\nupdated: 2026-01-01T00:00:00+02:00\r\n---\r\n\r\n## Original request\r\n\r\nhi\r\n';
    const r = parseRequest(text);
    expect(r.frontmatter.created).toBe('2026-01-01T00:00:00+02:00');
    expect(r.sections[0]).toEqual({ heading: 'Original request', content: 'hi' });
  });

  it('rejects bad data with the path', () => {
    const bad = '---\nid: REQ-005\ntitle: T\nstatus: bogus\nconfidence: null\ntasks: []\nproposal: null\ncreated: x\nupdated: x\n---\n';
    try {
      parseRequest(bad, 'board/requests/REQ-005-t.md');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ModelError);
      expect((e as ModelError).path).toBe('board/requests/REQ-005-t.md');
      expect((e as ModelError).message).toMatch(/status/);
    }
    expect(() => parseRequest(bad.replace('status: bogus\n', 'status: intake\n').replace('tasks: []\n', ''))).toThrow(/tasks/);
  });
});

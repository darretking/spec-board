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

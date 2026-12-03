import { describe, it, expect } from 'vitest';
import { fileNameFor, formatId, idFromFileName, nextId, parseId, slugify } from '../src/model/ids.js';

describe('ids', () => {
  it('formats ids with 3-digit padding', () => {
    expect(formatId('REQ', 1)).toBe('REQ-001');
    expect(formatId('TASK', 12)).toBe('TASK-012');
    expect(formatId('PROP', 1234)).toBe('PROP-1234');
    expect(() => formatId('ADR', 0)).toThrow();
  });

  it('parses ids', () => {
    expect(parseId('TASK-012')).toEqual({ kind: 'TASK', n: 12 });
    expect(parseId('ADR-1000')).toEqual({ kind: 'ADR', n: 1000 });
    expect(parseId('REQ-01')).toBeNull();
    expect(parseId('FOO-001')).toBeNull();
    expect(parseId('REQ-000')).toBeNull();
    expect(parseId('req-001')).toBeNull();
  });

  it('slugifies titles', () => {
    expect(slugify('Add user login')).toBe('add-user-login');
    expect(slugify('  Héllo, Wörld!! ')).toBe('hello-world');
    expect(slugify('!!!')).toBe('untitled');
    const long = slugify('a very long title that keeps going and going and going forever');
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith('-')).toBe(false);
    expect(slugify('abc def', 4)).toBe('abc');
  });

  it('computes the next id from existing ids of the same kind', () => {
    expect(nextId('REQ', [])).toBe('REQ-001');
    expect(nextId('REQ', ['REQ-001', 'REQ-007', 'TASK-099', 'junk'])).toBe('REQ-008');
  });

  it('builds and reads file names', () => {
    expect(fileNameFor('REQ-001', 'Add user login')).toBe('REQ-001-add-user-login.md');
    expect(idFromFileName('REQ-001-add-user-login.md')).toBe('REQ-001');
    expect(idFromFileName('REQ-001.md')).toBe('REQ-001');
    expect(idFromFileName('.gitkeep')).toBeNull();
    expect(idFromFileName('REQ-001-x.txt')).toBeNull();
    expect(idFromFileName('notes.md')).toBeNull();
    expect(idFromFileName('REQ-0012x.md')).toBeNull();
  });
});

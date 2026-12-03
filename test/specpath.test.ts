import { describe, it, expect } from 'vitest';
import { ModelError } from '../src/model/errors.js';
import { normalizeSpecPath, specPathProblem } from '../src/model/specpath.js';

describe('specpath (D-15)', () => {
  const rejections: [string, string, string[]][] = [
    ['empty', 'path is empty', ['']],
    ['backslash', 'path must use forward slashes, not backslashes', ['a\\b.md', '\\a.md', 'features\\x.md']],
    ['colon', 'path must not contain ":" (drive letters and streams are not allowed)', ['C:/x.md', 'c:x.md', 'a.md:stream', 'a/b:c.md']],
    [
      'control characters',
      'path contains a control character',
      ['a\0.md', 'a\n.md', 'a\r.md', 'a\t.md', 'a\u001f.md', 'a\u007f.md'],
    ],
    ['leading slash', 'path must be relative to spec/ (starts with /)', ['/etc/x.md', '/a.md']],
    ['empty segment', 'path has an empty segment', ['a//b.md', 'a/', 'features/']],
    ['"." segment', 'path must not contain a "." segment', ['./a.md', 'a/./b.md']],
    ['".." segment', 'path must not contain a ".." segment', ['../a.md', 'a/../b.md', '..']],
    ['_proposals first segment', 'path must not target _proposals/', ['_proposals/PROP-001.md', '_PROPOSALS/x.md', '_Proposals/a/b.md']],
    ['non-.md file', 'path must name a .md file', ['a.txt', 'a', 'features/a.MD', 'a.md.txt', 'a.markdown']],
  ];

  for (const [label, message, paths] of rejections) {
    it(`rejects ${label}`, () => {
      for (const p of paths) {
        expect(specPathProblem(p), JSON.stringify(p)).toBe(message);
        expect(() => normalizeSpecPath(p), JSON.stringify(p)).toThrow(ModelError);
        expect(() => normalizeSpecPath(p)).toThrow(message);
      }
    });
  }

  it('rejects Windows reserved device names, with or without extension, in any segment and case', () => {
    for (const name of ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM9', 'LPT1', 'LPT9']) {
      for (const seg of [name, name.toLowerCase(), `${name}.md`, `${name.toLowerCase()}.txt.md`]) {
        for (const p of [`${seg}.md`, `features/${seg}.md`, `${seg}/a.md`]) {
          expect(specPathProblem(p), p).toMatch(/is a reserved Windows device name$/);
        }
      }
    }
    expect(specPathProblem('features/con.md')).toBe('path segment "con.md" is a reserved Windows device name');
    // Not reserved: longer names, COM0/LPT0, names that merely contain a device name.
    for (const p of ['console.md', 'COM10.md', 'COM0.md', 'LPT0.md', 'auxiliary/a.md', 'my-nul.md', 'icon.md']) {
      expect(specPathProblem(p), p).toBeNull();
    }
  });

  it('rejects segments ending in "." or a space', () => {
    expect(specPathProblem('features./a.md')).toBe('path segment "features." must not end with "." or a space');
    expect(specPathProblem('features /a.md')).toBe('path segment "features " must not end with "." or a space');
    expect(specPathProblem('a.md.')).toBe('path segment "a.md." must not end with "." or a space');
    expect(specPathProblem('a.md ')).toBe('path segment "a.md " must not end with "." or a space');
    expect(specPathProblem('a/b../c.md')).toBe('path segment "b.." must not end with "." or a space');
  });

  it('rejects non-strings', () => {
    expect(specPathProblem(undefined as unknown as string)).toBe('path must be a string');
    expect(() => normalizeSpecPath(42 as unknown as string)).toThrow(ModelError);
  });

  it('accepts valid spec paths and returns them unchanged', () => {
    for (const p of [
      'overview.md',
      'features/profile.md',
      'decisions/ADR-001-use-specboard.md',
      'a/b/c/d.md',
      'features/a..b.md',
      'features/user profile.md',
      'proposals/x.md', // only the first segment "_proposals" is reserved
      'features/_proposals/x.md',
      '.hidden/x.md',
      'Ünïcode/ñ.md',
    ]) {
      expect(specPathProblem(p), p).toBeNull();
      expect(normalizeSpecPath(p)).toBe(p);
    }
  });

  it('error messages carry the offending path', () => {
    expect(() => normalizeSpecPath('../x.md')).toThrow('invalid spec path "../x.md": path must not contain a ".." segment');
  });
});

// Spec paths (D-15): one rule set for every path that names a file under spec/ — proposal
// files, task spec_refs, accepting proposals (M3) and read_spec (M7).

import { ModelError } from './errors.js';

/** Windows device names, reserved with or without an extension ("con", "Nul.md", "COM1.txt.md"). */
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Why `p` is not an acceptable spec path, or null when it is. A spec path is relative to
 * spec/, uses forward slashes, names a `.md` file, never escapes spec/ and never targets
 * spec/_proposals/. It must also be a valid file name on Windows.
 */
export function specPathProblem(p: string): string | null {
  if (typeof p !== 'string') return 'path must be a string';
  if (p === '') return 'path is empty';
  if (p.includes('\\')) return 'path must use forward slashes, not backslashes';
  if (p.includes(':')) return 'path must not contain ":" (drive letters and streams are not allowed)';
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'path contains a control character';
  // R3-8: characters Windows does not allow in file names.
  if (/[*?<>|"]/.test(p)) return 'path must not contain * ? < > | or "';
  if (p.includes('#')) return 'path must not contain "#" (use path#section only in spec_refs)';
  if (p.startsWith('/')) return 'path must be relative to spec/ (starts with /)';
  const segs = p.split('/');
  for (const s of segs) {
    if (s === '') return 'path has an empty segment';
    if (s === '.' || s === '..') return `path must not contain a "${s}" segment`;
  }
  if (segs[0]!.toLowerCase() === '_proposals') return 'path must not target _proposals/';
  for (const s of segs) {
    // Windows 8.3 short names ("PROGRA~1") can alias other files; never accept them.
    if (/~\d/.test(s)) return `path segment "${s}" looks like a Windows short (8.3) name`;
    const base = s.split('.')[0]!.trimEnd();
    if (RESERVED_NAME_RE.test(base)) return `path segment "${s}" is a reserved Windows device name`;
    if (s.endsWith('.') || s.endsWith(' ')) return `path segment "${s}" must not end with "." or a space`;
  }
  if (!p.endsWith('.md')) return 'path must name a .md file';
  return null;
}

/** Return `p` if it is a valid spec path; otherwise throw a ModelError explaining why. */
export function normalizeSpecPath(p: string): string {
  const problem = specPathProblem(p);
  if (problem !== null) throw new ModelError(`invalid spec path ${JSON.stringify(p)}: ${problem}`);
  return p;
}

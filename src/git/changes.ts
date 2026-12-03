// M9 Changes tab (A1, R9-6): the task diff as structured files and hunks, and Revert of one hunk
// or a whole file as a new commit. Raw diff bytes are handled as latin1 strings (one char per
// byte), so a reverse patch is written back byte-for-byte; display text is decoded as UTF-8.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_TIMEOUT_MS } from './git.js';

export interface DiffLine {
  /** ' ' context, '+' added, '-' deleted, '\\' "No newline at end of file" */
  t: ' ' | '+' | '-' | '\\';
  text: string;
}

export interface Hunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface FileChange {
  /** repository-relative path (new path for renames), forward slashes */
  path: string;
  oldPath?: string;
  change: ChangeKind;
  additions: number;
  deletions: number;
  binary: boolean;
  /** R9-6: binary, mode, symlink and submodule changes support whole-file revert only */
  wholeFileOnly: boolean;
  /** file mode change / symlink / submodule note for display */
  note?: string;
  /** > LARGE_FILE_LINES changed lines: hunks omitted until expanded ("Show anyway") */
  large: boolean;
  /** under <prefix>spec/ or <prefix>board/ (merge-block, R9-7) */
  blocked: boolean;
  hunks: Hunk[];
}

export const LARGE_FILE_LINES = 5000;

/** Internal: one parsed file block with its raw (latin1) parts. */
export interface RawFile {
  view: Omit<FileChange, 'blocked' | 'large'>;
  oldPath: string | null;
  newPath: string | null;
  rawHunks: string[];
  /** review #10: the raw `index <a>..<b> [mode]` line (blob ids let `git apply --3way` find the base) */
  indexLine: string | null;
}

export interface GitBufResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** git with Buffer stdout (no shell, no prompts). */
export function gitBuf(cwd: string, args: string[], input?: Buffer): Promise<GitBufResult> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-c', 'core.longpaths=true', ...args],
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'buffer', windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout)), stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr) });
      },
    );
    if (input) child.stdin?.end(input);
  });
}

/** R9-6: pinned flags so the raw diff is stable whatever the user's config says. */
export const DIFF_PINNED = [
  '-c',
  'core.quotepath=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.relative=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--find-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

const utf8 = (latin1: string) => Buffer.from(latin1, 'latin1').toString('utf8');

/** Unquote a git C-style quoted path (latin1 in, latin1 out). */
export function unquoteGitPath(s: string): string {
  if (!s.startsWith('"')) return s;
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"') break;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = s[++i]!;
    if (/[0-7]/.test(n)) {
      const oct = s.slice(i, i + 3);
      out += String.fromCharCode(parseInt(oct, 8));
      i += 2;
    } else out += ({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[n] ?? n;
  }
  return out;
}

/** Quote a path for a patch header when git would (latin1 in/out). */
export function quoteGitPath(p: string): string {
  if (!/[\t\n"\\\x00-\x1f]/.test(p)) return p;
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\t/g, '\\t').replace(/\n/g, '\\n')}"`;
}

function stripPrefix(p: string, prefix: 'a/' | 'b/'): string | null {
  if (p === '/dev/null') return null;
  const u = unquoteGitPath(p.replace(/\t.*$/, '')); // `--- a/x\t` (trailing tab for paths with spaces)
  return u.startsWith(prefix) ? u.slice(2) : u;
}

/** Parse `git diff` output (latin1 string) into file blocks. */
export function parseDiff(raw: string): RawFile[] {
  const files: RawFile[] = [];
  const blocks = raw.split(/^(?=diff --git )/m).filter((b) => b.startsWith('diff --git '));
  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    let oldPath: string | null = null;
    let newPath: string | null = null;
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    let oldMode: string | null = null;
    let newMode: string | null = null;
    let created = false;
    let deleted = false;
    let binary = false;
    let indexLine: string | null = null;
    let i = 1;
    for (; i < lines.length && !lines[i]!.startsWith('@@'); i++) {
      const l = lines[i]!;
      if (l.startsWith('old mode ')) oldMode = l.slice(9).trim();
      else if (l.startsWith('new mode ')) newMode = l.slice(9).trim();
      else if (l.startsWith('deleted file mode ')) {
        deleted = true;
        oldMode = l.slice(18).trim();
      } else if (l.startsWith('new file mode ')) {
        created = true;
        newMode = l.slice(14).trim();
      } else if (l.startsWith('rename from ')) renameFrom = unquoteGitPath(l.slice(12));
      else if (l.startsWith('rename to ')) renameTo = unquoteGitPath(l.slice(10));
      else if (l.startsWith('index ')) {
        indexLine = l;
        const m = / (\d{6})$/.exec(l);
        if (m && !oldMode) oldMode = newMode = m[1]!;
      } else if (l.startsWith('Binary files ') || l === 'GIT binary patch') binary = true;
      else if (l.startsWith('--- ')) oldPath = stripPrefix(l.slice(4), 'a/');
      else if (l.startsWith('+++ ')) newPath = stripPrefix(l.slice(4), 'b/');
    }
    // paths from the `diff --git a/X b/Y` line when no ---/+++ (binary, pure mode change, pure rename)
    const head = lines[0]!.slice('diff --git '.length);
    let gitA: string | null = null;
    let gitB: string | null = null;
    if (head.startsWith('"')) {
      const m = /^("(?:[^"\\]|\\.)*")\s+(.*)$/.exec(head);
      if (m) {
        gitA = unquoteGitPath(m[1]!).replace(/^a\//, '');
        gitB = (m[2]!.startsWith('"') ? unquoteGitPath(m[2]!) : m[2]!).replace(/^b\//, '');
      }
    } else if (head.endsWith('"')) {
      const j = head.lastIndexOf(' "');
      gitA = head.slice(0, j).replace(/^a\//, '');
      gitB = unquoteGitPath(head.slice(j + 1)).replace(/^b\//, '');
    } else {
      const half = (head.length - 1) / 2;
      if (Number.isInteger(half) && head[half] === ' ' && head.slice(2, half) === head.slice(half + 3)) gitA = gitB = head.slice(2, half);
      else {
        const j = head.indexOf(' b/');
        gitA = head.slice(2, j);
        gitB = head.slice(j + 3);
      }
    }
    if (renameFrom) oldPath = renameFrom;
    if (renameTo) newPath = renameTo;
    if (!created && oldPath === null) oldPath = gitA;
    if (!deleted && newPath === null) newPath = gitB;
    if (created) oldPath = null;
    if (deleted) newPath = null;

    const rawHunks: string[] = [];
    const hunks: Hunk[] = [];
    let additions = 0;
    let deletions = 0;
    while (i < lines.length) {
      const h = lines[i]!;
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(h);
      if (!m) {
        i++;
        continue;
      }
      const body: string[] = [h];
      const dl: DiffLine[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('@@')) {
        const l = lines[i]!;
        const t = l[0] as DiffLine['t'];
        if (t === '+' || t === '-' || t === ' ' || t === '\\') {
          body.push(l);
          if (t === '+') additions++;
          if (t === '-') deletions++;
          dl.push({ t, text: utf8(l.slice(1)).replace(/\r$/, '') });
        } else if (l === '') {
          // an empty context line some tools emit without the leading space
          body.push(' ');
          dl.push({ t: ' ', text: '' });
        }
        i++;
      }
      rawHunks.push(body.join('\n') + '\n');
      hunks.push({
        index: hunks.length,
        header: utf8(h),
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: dl,
      });
    }
    const change: ChangeKind = created ? 'added' : deleted ? 'deleted' : renameFrom || (oldPath && newPath && oldPath !== newPath) ? 'renamed' : 'modified';
    const special = (mode: string | null) => (mode === '120000' ? 'symlink' : mode === '160000' ? 'submodule' : null);
    const kindNote = special(newMode) ?? special(oldMode);
    const modeChanged = !!oldMode && !!newMode && oldMode !== newMode && !created && !deleted;
    const note = kindNote ? `${kindNote}` : modeChanged ? `mode ${oldMode} → ${newMode}` : undefined;
    const display = utf8(newPath ?? oldPath ?? '');
    files.push({
      oldPath,
      newPath,
      rawHunks,
      indexLine,
      view: {
        path: display,
        ...(change === 'renamed' && oldPath ? { oldPath: utf8(oldPath) } : {}),
        change,
        additions,
        deletions,
        binary,
        wholeFileOnly: binary || modeChanged || !!kindNote,
        ...(note ? { note } : {}),
        hunks,
      },
    });
  }
  return files;
}

/** Paths under `<prefix>spec/` or `<prefix>board/` (case-insensitive, R9-7). */
export function blockedPaths(paths: readonly string[], prefix: string): string[] {
  const low = (s: string) => s.toLowerCase();
  const spec = low(`${prefix}spec/`);
  const board = low(`${prefix}board/`);
  return paths.filter((p) => low(p).startsWith(spec) || low(p).startsWith(board));
}

/** Changed files of `mergeBase..head` (raw parse kept for revert). */
export async function diffFiles(cwd: string, mergeBase: string, head: string): Promise<RawFile[]> {
  const r = await gitBuf(cwd, [...DIFF_PINNED, `${mergeBase}..${head}`]);
  if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
  return parseDiff(r.stdout.toString('latin1'));
}

/** The view of parsed files (large files collapsed unless expanded). */
export function toView(files: RawFile[], prefix: string, expand: readonly string[] = []): FileChange[] {
  return files.map((f) => {
    const large = f.view.additions + f.view.deletions > LARGE_FILE_LINES;
    const shown = !large || expand.includes(f.view.path);
    const paths = [f.view.path, ...(f.view.oldPath ? [f.view.oldPath] : [])];
    return { ...f.view, large, blocked: blockedPaths(paths, prefix).length > 0, hunks: shown ? f.view.hunks : [] };
  });
}

const tmpFile = (ext: string) => path.join(os.tmpdir(), `sb-revert-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);

/**
 * R9-6: the reverse-applicable patch of one hunk. Renamed files use `a/<new> b/<new>` headers
 * (the hunk applies to the file as it is now, at its new path).
 */
export function hunkPatch(f: RawFile, hunkIndex: number): string {
  const p = f.newPath ?? f.oldPath ?? '';
  const q = quoteGitPath;
  const rawHunk = f.rawHunks[hunkIndex];
  if (rawHunk === undefined) throw new Error(`hunk ${hunkIndex} does not exist`);
  const index = f.indexLine ? `${f.indexLine}\n` : '';
  return `diff --git ${q(`a/${p}`)} ${q(`b/${p}`)}\n${index}--- ${q(`a/${p}`)}\n+++ ${q(`b/${p}`)}\n${rawHunk}`;
}

export type RevertOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Apply the revert of one hunk (or the whole file when `hunkIndex` is null) in the worktree `top`,
 * staging the result. The caller commits and serializes (git.serial). A failed `--3way` is
 * cleaned with `git reset --hard HEAD`.
 */
export async function applyRevert(top: string, f: RawFile, mergeBase: string, hunkIndex: number | null): Promise<RevertOutcome> {
  const lit = ['--literal-pathspecs'];
  const fail = async (reason: string): Promise<RevertOutcome> => {
    await gitBuf(top, ['reset', '-q', '--hard', 'HEAD']);
    return { ok: false, reason };
  };
  const pathArg = (p: string) => Buffer.from(p, 'latin1').toString('utf8');
  if (hunkIndex === null || f.view.wholeFileOnly || f.view.change === 'added' || f.view.change === 'deleted') {
    const steps: string[][] = [];
    if (f.view.change === 'added' && f.newPath) steps.push([...lit, 'rm', '-q', '-f', '--', pathArg(f.newPath)]);
    else if (f.view.change === 'deleted' && f.oldPath) steps.push([...lit, 'checkout', mergeBase, '--', pathArg(f.oldPath)]);
    else if (f.view.change === 'renamed' && f.oldPath && f.newPath) {
      steps.push([...lit, 'rm', '-q', '-f', '--', pathArg(f.newPath)]);
      steps.push([...lit, 'checkout', mergeBase, '--', pathArg(f.oldPath)]);
    } else if (f.newPath) steps.push([...lit, 'checkout', mergeBase, '--', pathArg(f.newPath)]);
    for (const s of steps) {
      const r = await gitBuf(top, s);
      if (r.code !== 0) return fail(r.stderr.trim() || `git ${s[1]} failed`);
    }
    return { ok: true };
  }
  const tf = tmpFile('.patch');
  fs.writeFileSync(tf, Buffer.from(hunkPatch(f, hunkIndex), 'latin1'));
  try {
    const a = await gitBuf(top, ['apply', '--reverse', '--index', '--whitespace=nowarn', tf]);
    if (a.code === 0) return { ok: true };
    const b = await gitBuf(top, ['apply', '--reverse', '--index', '--3way', '--whitespace=nowarn', tf]);
    if (b.code === 0) {
      // --3way may succeed with conflicts left in the index
      const u = await gitBuf(top, ['diff', '--name-only', '--diff-filter=U']);
      if (!u.stdout.toString('utf8').trim()) return { ok: true };
    }
    return fail((b.stderr || a.stderr).trim().split('\n').slice(0, 3).join(' ') || 'the change no longer applies');
  } finally {
    fs.rmSync(tf, { force: true });
  }
}

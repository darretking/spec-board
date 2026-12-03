// Role tool policy (D-22; m4-contracts §2, R4-2…R4-5, R4-13, R4-14, M4 review #2–#5). Pure
// decision function used by the ClaudeAgentRunner's PreToolUse hook (authoritative) and
// canUseTool. Defence in depth (D-20): agents run as the same OS user, so shell checks are
// best-effort parsing; the server re-verifies whatever matters.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentMode, AgentRole } from './types.js';

export interface PolicyContext {
  /** the session's working directory (a worktree) */
  cwd: string;
  /** the user's checkout */
  projectRoot: string;
  /** SPECBOARD_HOME/secret */
  secretDir: string;
  /** SPECBOARD_HOME/specboard.db */
  dbPath: string;
  /** R4-1: plan files directory (writes allowed there in plan mode) */
  planDir?: string;
  /** setting reviewer_bash_allow (token-exact prefixes) */
  reviewerBashAllow?: string[];
  /**
   * M14 (R14-8): the verifier's shell allowlist — exactly the resolved verify commands (read-only
   * git is added by the policy). Absent for other roles.
   */
  verifierBashAllow?: string[];
  /** M12 review #9: what the session works on — a request's plan reviewer gets no shell */
  entityKind?: 'task' | 'request';
  /** test hook: platform for case folding / path forms (default process.platform) */
  platform?: NodeJS.Platform;
  /** test hook: the user's home directory for ~ / $HOME expansion (default os.homedir()) */
  homeDir?: string;
  /** R9-13: Claude Code's config dir (default env CLAUDE_CONFIG_DIR); null = not set */
  claudeConfigDir?: string | null;
}

export type Decision = { allow: true } | { allow: false; message: string };

export const DEFAULT_REVIEWER_BASH_ALLOW = ['npm test', 'npm run test', 'npm run lint', 'pnpm test', 'yarn test', 'pytest', 'cargo test', 'go test'];

export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/**
 * Review #3: allowed for every role (sub-agents inherit the hook). Anything not listed here or in
 * the read/write/shell sets, other than the Specboard MCP tools and the plan-mode tools, is denied.
 * Names reviewed against the SDK's tool list (sdk-tools.d.ts).
 */
export const SAFE_TOOLS = new Set([
  'Agent',
  'Task',
  'TodoWrite',
  'ToolSearch',
  'Skill',
  'Monitor',
  'WebFetch',
  'WebSearch',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'BashOutput',
  'KillShell',
  'KillBash',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
]);
/** Review #3: tools that act outside the turn or the worktree — denied for every role. */
export const DENIED_TOOLS = new Set([
  'EnterWorktree',
  'ExitWorktree',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
  'PushNotification',
  'Workflow',
]);

/** Roles that never modify files (M14 R14-8: the verifier too). */
export const READ_ONLY: AgentRole[] = ['clarifier', 'planner', 'reviewer', 'verifier'];
/** M14 (R14-8): read-only git that the verifier may run besides the verify commands. */
export const VERIFIER_GIT_READ = ['git status', 'git diff', 'git log', 'git show'];

const allow: Decision = { allow: true };
const deny = (message: string): Decision => ({ allow: false, message });

/** Tools removed from the model's context per role and mode (disallowedTools, R4-4). */
export function disallowedTools(role: AgentRole, mode: AgentMode): string[] {
  const out = ['AskUserQuestion', ...DENIED_TOOLS];
  if (role === 'clarifier' || role === 'planner') out.push('Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit');
  if (role === 'reviewer' || role === 'verifier') out.push('Write', 'Edit', 'MultiEdit', 'NotebookEdit');
  if (mode === 'edit') out.push('EnterPlanMode');
  return out;
}

// ------------------------------------------------------------------ paths

const isWin = (ctx: PolicyContext) => (ctx.platform ?? process.platform) === 'win32';

/** Git-Bash `/d/x` → `D:/x`, `\\?\D:\x` → `D:\x`, `\\?\UNC\s\x` → `\\s\x` (R4-14). */
export function platformPath(p: string, win: boolean): string {
  let s = p.trim();
  if (win) {
    if (/^\\\\\?\\UNC\\/i.test(s)) s = '\\\\' + s.slice(8);
    else if (/^\\\\\?\\/.test(s) || /^\/\/\?\//.test(s)) s = s.slice(4);
    const m = /^\/([a-zA-Z])(\/.*|)$/.exec(s);
    if (m) s = `${m[1]!.toUpperCase()}:${m[2] || '/'}`;
    const cyg = /^\/cygdrive\/([a-zA-Z])(\/.*|)$/i.exec(s);
    if (cyg) s = `${cyg[1]!.toUpperCase()}:${cyg[2] || '/'}`;
  }
  return s;
}

/** Review #2: expand ~, $HOME, ${HOME}, $env:USERPROFILE / $env:HOME, %USERPROFILE% / %HOME%. */
export function expandHome(p: string, home: string): string {
  let s = p;
  if (s === '~' || /^~[\\/]/.test(s)) s = home + s.slice(1);
  s = s.replace(/\$\{HOME\}|\$HOME\b|\$env:(USERPROFILE|HOME)\b|%(USERPROFILE|HOME)%/gi, home);
  return s;
}

/**
 * Canonical comparable form: resolved against `base`, the nearest existing ancestor realpath'd
 * (expands 8.3 names and symlinks/junctions), forward slashes, case-folded on win32.
 */
export function canonical(p: string, base: string, win: boolean): string {
  const pp = win ? path.win32 : path.posix;
  const abs = pp.resolve(platformPath(base, win), platformPath(p, win));
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      head = fs.realpathSync.native(head);
      break;
    } catch {
      const parent = pp.dirname(head);
      if (parent === head) break;
      tail.unshift(pp.basename(head));
      head = parent;
    }
  }
  let out = (tail.length ? pp.join(head, ...tail) : head).replace(/\\/g, '/');
  if (out.length > 1 && out.endsWith('/') && !/^[a-zA-Z]:\/$/.test(out)) out = out.slice(0, -1);
  return win ? out.toLowerCase() : out;
}

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/');

/** R4-13: protected names anywhere in the path (case-insensitive). */
function protectedPath(canon: string): string | null {
  const segs = canon.toLowerCase().split('/');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s === '.git') return '.git';
    if (s === '.claude') return '.claude';
    if (s === '.husky') return '.husky';
    if (s === '.mcp.json') return '.mcp.json';
    if (s === '.gitattributes') return '.gitattributes';
    if (s === '.vscode' && segs[i + 1] === 'settings.json') return '.vscode/settings.json';
  }
  return null;
}

/** Static prefix of a glob (up to the last separator before the first metacharacter). */
function globPrefix(pat: string): string {
  const i = pat.search(/[*?[{]/);
  const prefix = i < 0 ? pat : pat.slice(0, i);
  return prefix.replace(/[^/\\]*$/, '') || (i < 0 ? prefix : '.');
}

/** Path-valued fields of a tool input (R4-14; review #2: Glob/Grep glob prefixes too). */
function pathFields(tool: string, input: Record<string, unknown>, win: boolean, home: string): string[] {
  const out: string[] = [];
  for (const k of ['file_path', 'notebook_path', 'path']) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) out.push(expandHome(v, home));
  }
  const base = typeof input.path === 'string' && input.path.trim() ? expandHome(input.path, home) : '.';
  const pp = win ? path.win32 : path.posix;
  const under = (g: string) => {
    const pre = globPrefix(platformPath(expandHome(g, home), win));
    return pp.isAbsolute(pre) ? pre : pp.join(base, pre);
  };
  if (tool === 'Glob' && typeof input.pattern === 'string') out.push(under(input.pattern));
  if (tool === 'Grep' && typeof input.glob === 'string') out.push(under(input.glob));
  return out;
}

/** The secret dirs / DB files to protect: this home's and the default ~/.specboard. */
function secretTargets(ctx: PolicyContext, win: boolean): { secret: string[]; db: string[] } {
  const home = ctx.homeDir ?? os.homedir();
  const secret = new Set([canonical(ctx.secretDir, ctx.cwd, win), canonical(path.join(home, '.specboard', 'secret'), ctx.cwd, win)]);
  const db = new Set([canonical(ctx.dbPath, ctx.cwd, win), canonical(path.join(home, '.specboard', 'specboard.db'), ctx.cwd, win)]);
  return { secret: [...secret], db: [...db] };
}

/** R9-13: ~/.claude.json (MCP server entries incl. terminal tokens) and the CLAUDE_CONFIG_DIR tree. */
function claudeConfigTargets(ctx: PolicyContext, win: boolean): { files: string[]; dirs: string[] } {
  const home = ctx.homeDir ?? os.homedir();
  const dir = ctx.claudeConfigDir === undefined ? (process.env.CLAUDE_CONFIG_DIR ?? null) : ctx.claudeConfigDir;
  const files = [canonical(path.join(home, '.claude.json'), ctx.cwd, win)];
  const dirs: string[] = [];
  if (dir && dir.trim()) {
    dirs.push(canonical(expandHome(dir, home), ctx.cwd, win));
    files.push(canonical(path.join(expandHome(dir, home), '.claude.json'), ctx.cwd, win));
  }
  return { files, dirs };
}

function secretHit(canon: string, ctx: PolicyContext, win: boolean): string | null {
  const cc = claudeConfigTargets(ctx, win);
  if (cc.files.some((f) => canon === f || canon.startsWith(f + '.')) || cc.dirs.some((d) => inside(canon, d)))
    return 'Access to Claude Code\'s configuration (~/.claude.json, CLAUDE_CONFIG_DIR) is not allowed.';
  const t = secretTargets(ctx, win);
  if (t.secret.some((s) => inside(canon, s))) return 'Access to Specboard secrets is not allowed.';
  for (const db of t.db) {
    if (canon === db || canon === db + '-wal' || canon === db + '-shm' || canon === db + '-journal') return 'Access to the Specboard database is not allowed.';
  }
  return null;
}

// ------------------------------------------------------------------ shell parsing

/** Split a command line into simple-command segments (best effort; quotes respected). */
export function segments(cmd: string): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let tok = '';
  let quote: string | null = null;
  let hasTok = false;
  const endTok = () => {
    if (hasTok) cur.push(tok);
    tok = '';
    hasTok = false;
  };
  const endSeg = () => {
    endTok();
    if (cur.length) out.push(cur);
    cur = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else tok += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasTok = true;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '`' || ch === '{' || ch === '}') {
      endSeg();
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      endSeg();
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      endTok();
      continue;
    }
    tok += ch;
    hasTok = true;
  }
  endSeg();
  return out;
}

const exeName = (t: string) =>
  (t ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()!
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com)$/, '');

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell']);
const WRAPPERS = new Set(['env', 'sudo', 'xargs', 'npx', 'nohup', 'time', 'command', 'exec', 'nice', 'call', 'start', 'doas', 'timeout', 'stdbuf']);
const WRAPPER_VALUE_FLAGS = new Set(['-u', '-I', '-n', '-L', '-P', '-d', '-E', '-s', '-p', '-c', '-g', '-C', '-k']);

/** Review #5: nested command strings (shell -c / -Command / -EncodedCommand, cmd /c, iex). */
function nestedCommands(tokens: string[]): string[] {
  const exe = exeName(tokens[0] ?? '');
  const out: string[] = [];
  if (SHELLS.has(exe)) {
    for (let i = 1; i < tokens.length; i++) {
      const f = tokens[i]!.toLowerCase();
      if (f === '-c' || f === '-command' || f === '/c' || f === '-commandwithargs' || f === '-cwa' || (f.startsWith('-comm') && '-command'.startsWith(f))) {
        out.push(tokens.slice(i + 1).join(' '));
        break;
      }
      if (f === '-encodedcommand' || f === '-enc' || f === '-e' || f === '-ec') {
        try {
          out.push(Buffer.from(tokens[i + 1] ?? '', 'base64').toString('utf16le'));
        } catch {
          out.push('git commit'); // undecodable → treat as dangerous
        }
        break;
      }
      // `bash script.sh` / `pwsh -File x.ps1`: not inspectable (best effort)
    }
  } else if (exe === 'cmd') {
    const i = tokens.findIndex((t, k) => k > 0 && /^\/[ck]$/i.test(t));
    if (i > 0) out.push(tokens.slice(i + 1).join(' '));
  } else if (exe === 'iex' || exe === 'invoke-expression') {
    out.push(tokens.slice(1).join(' '));
  }
  return out;
}

/** Strip leading wrappers (env VAR=x, sudo, xargs -n1, npx -y, …) to get the real command. */
function stripWrappers(tokens: string[]): string[] {
  let t = tokens;
  for (let guard = 0; guard < 8; guard++) {
    let i = 0;
    while (i < t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[i]!)) i++;
    if (i > 0) {
      t = t.slice(i);
      continue;
    }
    if (!t.length || !WRAPPERS.has(exeName(t[0]!))) return t;
    i = 1;
    while (i < t.length && (t[i]!.startsWith('-') || t[i]!.startsWith('/') && exeName(t[0]!) === 'start' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[i]!) || (exeName(t[0]!) === 'timeout' && /^\d/.test(t[i]!)))) {
      if (WRAPPER_VALUE_FLAGS.has(t[i]!) && exeName(t[0]!) !== 'npx') i++;
      i++;
    }
    t = t.slice(i);
  }
  return t;
}

/** Every simple command in `cmd`, including nested shell strings and wrapped commands. */
export function flatten(cmd: string, depth = 0): { segments: string[][]; raws: string[] } {
  const segs: string[][] = [];
  const raws = [cmd];
  if (depth > 5) return { segments: [['git', 'commit']], raws }; // pathological nesting → deny
  for (const s of segments(cmd)) {
    segs.push(s);
    const real = stripWrappers(s);
    if (real !== s && real.length) segs.push(real);
    for (const n of [...nestedCommands(s), ...(real !== s ? nestedCommands(real) : [])]) {
      const f = flatten(n, depth + 1);
      segs.push(...f.segments);
      raws.push(...f.raws);
    }
  }
  return { segments: segs, raws };
}

const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const GIT_ALWAYS_WRITE = new Set([
  'commit',
  'push',
  'switch',
  'update-ref',
  'symbolic-ref',
  'worktree',
  'remote',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'am',
  'pull',
  'fetch',
  'filter-branch',
  'replace',
  'notes',
]);

/** A git argument that names files rather than a ref (review #5): `.`, contains a separator, or has an extension. */
const pathLike = (a: string) => a === '.' || /[/\\]/.test(a) || (/\.[A-Za-z0-9]+$/.test(a) && !/^v?\d+(\.\d+)*$/.test(a));
const revLike = (a: string) => /[~^@]/.test(a) || /^[0-9a-f]{7,40}$/i.test(a);

/** R4-14 / review #5: is this git invocation a ref/config/remote-changing ("write") form? */
export function gitWriteForm(tokens: string[]): string | null {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  if (exeName(tokens[i] ?? '') !== 'git') return null;
  i++;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (GIT_GLOBAL_WITH_VALUE.has(t)) {
      i += 2;
      continue;
    }
    if (t.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }
  const sub = tokens[i];
  if (!sub) return null;
  const args = tokens.slice(i + 1);
  const has = (...f: string[]) => args.some((a) => f.includes(a));
  const positional = args.filter((a) => !a.startsWith('-'));
  if (GIT_ALWAYS_WRITE.has(sub)) {
    if (sub === 'notes' && (args.length === 0 || args[0] === 'list' || args[0] === 'show')) return null;
    if (sub === 'worktree' && args[0] === 'list') return null;
    if (sub === 'remote' && (args.length === 0 || args[0] === '-v' || args[0] === 'show' || args[0] === 'get-url')) return null;
    if (sub === 'symbolic-ref' && positional.length <= 1 && !has('-d', '--delete')) return null;
    return `git ${sub}`;
  }
  switch (sub) {
    case 'checkout': {
      if (args.includes('--')) return has('-b', '-B', '--orphan') ? 'git checkout -b' : null; // checkout [<rev>] -- <files>
      if (has('-b', '-B', '--orphan', '--detach')) return 'git checkout -b';
      if (positional.length && positional.every(pathLike)) return null; // checkout <pathspec>
      return 'git checkout <branch>';
    }
    case 'reset': {
      if (has('--hard', '--soft', '--merge', '--keep', '--mixed')) return 'git reset (moves the branch)';
      if (args.includes('--')) return null;
      if (positional.length === 0) return null; // unstage all
      const rest = positional[0] === 'HEAD' ? positional.slice(1) : positional;
      if (rest.length === 0) return null; // git reset HEAD
      if (positional.length >= 2) return null; // reset <rev> <paths> — index only
      return pathLike(rest[0]!) && !revLike(rest[0]!) ? null : 'git reset <commit>';
    }
    case 'branch': {
      if (has('--list', '-l', '--show-current')) return null;
      const bad = args.some(
        (a) =>
          !a.startsWith('-') ||
          ['-d', '-D', '-m', '-M', '-c', '-C', '-f', '-u', '--delete', '--move', '--copy', '--force', '--unset-upstream', '--edit-description', '--track', '--no-track'].includes(a) ||
          a.startsWith('--set-upstream-to') ||
          /^-[a-zA-Z]*[dDmMcCfu][a-zA-Z]*$/.test(a),
      );
      return bad ? 'git branch (create/delete/rename)' : null;
    }
    case 'tag':
      if (args.length === 0 || has('-l', '--list', '-v', '--verify') || args.every((a) => a.startsWith('-n') || a.startsWith('--contains') || a.startsWith('--points-at') || a.startsWith('--sort') || a.startsWith('--format'))) return null;
      return 'git tag';
    case 'stash':
      if (args[0] === 'list' || args[0] === 'show') return null;
      return 'git stash';
    case 'config':
      if (args.some((a) => a.startsWith('--get') || a === '--list' || a === '-l')) return null;
      return 'git config';
    case 'clean':
      if (args.some((a) => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a))) return 'git clean -f';
      return null;
    case 'gc':
    case 'prune':
      return `git ${sub}`;
    case 'reflog':
      if (args.length === 0 || args[0] === 'show' || args[0] === 'list') return null;
      return 'git reflog';
    default:
      return null;
  }
}

/** Commands whose path arguments are written / deleted (review #5: protected names only matter there). */
const WRITE_CMDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'cp',
  'del',
  'erase',
  'rd',
  'move',
  'copy',
  'xcopy',
  'robocopy',
  'ren',
  'rename',
  'touch',
  'chmod',
  'chown',
  'ln',
  'tee',
  'truncate',
  'install',
  'mkdir',
  'md',
  'remove-item',
  'ri',
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
  'new-item',
  'ni',
  'move-item',
  'mi',
  'copy-item',
  'cpi',
  'rename-item',
  'rni',
  'clear-content',
  'clc',
  'set-itemproperty',
]);

/** Paths a simple command writes (best effort): args of write commands, sed/perl -i targets, dd of=. */
function writeTargets(tokens: string[]): string[] {
  const exe = exeName(tokens[0] ?? '');
  const args = tokens.slice(1);
  if (WRITE_CMDS.has(exe)) return args.filter((a) => !/^-{1,2}[A-Za-z]/.test(a) || a.includes('=')).map((a) => (a.includes('=') && a.startsWith('-') ? a.slice(a.indexOf('=') + 1) : a));
  if ((exe === 'sed' || exe === 'perl') && args.some((a) => /^-[a-zA-Z]*i/.test(a))) return args.filter((a) => !a.startsWith('-'));
  if (exe === 'dd') return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
  return [];
}

const REDIRECT_RE = /(?:^|[^<>&|0-9])(?:[0-9*&])?>{1,2}\|?\s*("[^"]*"|'[^']*'|[^\s;|&<>()]+)/g;
function redirectTargets(raw: string): string[] {
  const out: string[] = [];
  for (const m of raw.matchAll(REDIRECT_RE)) out.push(m[1]!.replace(/^["']|["']$/g, ''));
  return out.filter((t) => !/^(&\d|\$null|nul|\/dev\/null)$/i.test(t));
}

/** Candidate paths in a token: the token and any value after `=` (`--file=x`, `of=x`). */
function tokenPaths(t: string): string[] {
  if (!t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return [];
  const out = [t];
  const eq = t.indexOf('=');
  if (eq >= 0 && eq < t.length - 1) out.push(t.slice(eq + 1));
  return out;
}

/** Review #4: tokens a read-only command may contain (or quoted simple strings). */
const SAFE_TOKEN = /^[\w./\\:=+,-]+$/;
const SAFE_QUOTED = /^(["'])[^()[\]{}@$`;|<>&'"\r\n%!*?~^]*\1$/;
const UNSAFE_CHARS = /[()[\]{}@$`;|<>&\r\n%!*?~^]|--output/;

/** R4-14 / review #4: token-exact allowlist for read-only shells (reviewer, and everyone in plan mode). */
export function readOnlyCommandAllowed(cmd: string, allowList: string[], base: readonly string[] = READONLY_BASE): boolean {
  const raw = cmd.trim();
  if (/[\r\n]/.test(raw)) return false;
  const tokens = raw.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  if (!tokens.length) return false;
  const gitRead = tokens[0] === 'git' && ['diff', 'log', 'show'].includes(tokens[1] ?? '');
  for (const t of tokens) {
    if (gitRead && GIT_REV_TOKEN.test(t)) continue;
    if (/^["']/.test(t)) {
      if (!SAFE_QUOTED.test(t)) return false;
    } else if (!SAFE_TOKEN.test(t) || UNSAFE_CHARS.test(t)) return false;
  }
  if (tokens.join(' ').length !== raw.replace(/\s+/g, ' ').length) return false; // stray characters between tokens
  for (const entry of [...base, ...allowList]) {
    const et = entry.trim().split(/\s+/).filter(Boolean);
    if (!et.length || et.length > tokens.length) continue;
    if (et.every((t, i) => tokens[i] === t)) return true;
  }
  return false;
}
const READONLY_BASE = ['git status', 'git diff', 'git log', 'git show', 'ls', 'cat', 'pwd', 'node --test'];

/** The worktree (or checkout) root of a session cwd: the nearest ancestor with a `.git` entry. */
function worktreeRootOf(cwd: string): string {
  let d = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return path.resolve(cwd);
    d = up;
  }
}

/**
 * Dry-run fix: the harmless wrappers Claude Code puts around read-only commands, removed before
 * the allowlist check — a leading `cd <path inside the session's worktree> &&` and a trailing
 * `2>&1`. Returns null when the cd leaves the worktree (or uses expansions). Anything else
 * (other operators, pipes, redirections) is left in place and rejected by the allowlist.
 */
export function readOnlyCore(cmd: string, ctx: PolicyContext, home: string, win: boolean): string | null {
  let c = cmd.trim();
  const m = /^cd\s+("[^"$`\\]*"|'[^']*'|[^\s"'`$;&|<>()]+)\s*&&\s*([^\r\n]+)$/.exec(c);
  if (m) {
    const p = m[1]!.replace(/^["']|["']$/g, '');
    if (!p || /[$`%!*?]/.test(p)) return null;
    const target = canonical(expandHome(p, home), ctx.cwd, win);
    const root = canonical(worktreeRootOf(ctx.cwd), ctx.cwd, win);
    if (!inside(target, root)) return null;
    c = m[2]!.trim();
  }
  return c.replace(/\s+2>&1$/, '');
}

/** git revisions (`HEAD~2`, `main^`, `origin/main...HEAD`) are harmless in git diff/log/show. */
const GIT_REV_TOKEN = /^[\w./-]+(?:[~^]\d*)*(?:\.{2,3}[\w./-]+(?:[~^]\d*)*)?$/;

function commandNames(cmd: string, needle: string, win: boolean): boolean {
  const c = win ? cmd.toLowerCase() : cmd;
  const set = new Set<string>();
  const add = (x: string) => {
    const fwd = x.replace(/\\/g, '/').replace(/\/+$/, '');
    set.add(fwd);
    set.add(fwd.replace(/\//g, '\\'));
    set.add(fwd.replace(/\//g, '\\\\'));
    const m = /^([a-zA-Z]):\/(.*)$/.exec(fwd);
    if (m) set.add(`/${m[1]!.toLowerCase()}/${m[2]}`);
  };
  add(needle);
  try {
    add(fs.realpathSync.native(needle));
  } catch {
    /* missing */
  }
  return [...set].map((v) => (win ? v.toLowerCase() : v)).some((v) => v.length > 2 && c.includes(v));
}

function shellDecision(role: AgentRole, mode: AgentMode, cmd: string, ctx: PolicyContext, win: boolean): Decision {
  if (role === 'clarifier' || role === 'planner') return deny(`The ${role} cannot run shell commands.`);
  const home = ctx.homeDir ?? os.homedir();
  const { segments: segs, raws } = flatten(cmd);
  const cwdCanon = canonical(ctx.cwd, ctx.cwd, win);
  const rootCanon = canonical(ctx.projectRoot, ctx.cwd, win);
  const guardRoot = !inside(cwdCanon, rootCanon);

  // Review #2: every token is canonicalized against cwd (with ~ / $HOME expansion).
  if (commandNames(cmd, ctx.secretDir, win)) return deny('Commands may not reference the Specboard secrets directory.');
  if (commandNames(cmd, ctx.dbPath, win)) return deny('Commands may not reference the Specboard database.');
  {
    const cc = claudeConfigTargets(ctx, win);
    if ([...cc.files, ...cc.dirs].some((x) => commandNames(cmd, x, win)) || /(^|[\s'"=/\\])\.claude\.json\b/i.test(cmd))
      return deny('Commands may not reference Claude Code\'s configuration (~/.claude.json, CLAUDE_CONFIG_DIR).');
  }
  if (guardRoot && (commandNames(cmd, ctx.projectRoot, win) || commandNames(cmd, rootCanon, win))) return deny("Commands may not reference the user's checkout; work in your worktree.");
  for (const s of segs) {
    for (const t of s) {
      for (const p of tokenPaths(t)) {
        const c = canonical(expandHome(p, home), ctx.cwd, win);
        const hit = secretHit(c, ctx, win);
        if (hit) return deny(hit.includes('secrets') ? 'Commands may not touch the Specboard secrets directory.' : 'Commands may not touch the Specboard database.');
        if (guardRoot && inside(c, rootCanon) && /[/\\~$%]|^\.\.?$/.test(p)) return deny("Commands may not reference the user's checkout; work in your worktree.");
      }
    }
  }
  // R4-13 / review #5: protected paths only in write forms (redirections, write commands).
  const writes = [...raws.flatMap(redirectTargets), ...segs.flatMap(writeTargets)];
  for (const w of writes) {
    const prot = protectedPath(canonical(expandHome(w, home), ctx.cwd, win));
    if (prot) return deny(`Commands may not modify ${prot} (protected path).`);
  }

  if (role === 'verifier') {
    // R14-8: exactly the resolved verify commands plus read-only git
    const inner = readOnlyCore(cmd, ctx, home, win);
    if (inner !== null && readOnlyCommandAllowed(inner, ctx.verifierBashAllow ?? [], VERIFIER_GIT_READ)) return allow;
    return deny('The verifier may run only the project verify commands and read-only git (status, diff, log, show).');
  }
  if (role === 'reviewer' || mode === 'plan') {
    const inner = readOnlyCore(cmd, ctx, home, win);
    if (inner !== null && readOnlyCommandAllowed(inner, ctx.reviewerBashAllow ?? DEFAULT_REVIEWER_BASH_ALLOW)) return allow;
    return deny(
      mode === 'plan'
        ? 'Plan mode is read-only: only simple read-only commands (git status/diff/log/show, ls, cat, test runners) are allowed.'
        : 'The reviewer may run only simple read-only commands (git status/diff/log/show, ls, cat, configured test/lint runners).',
    );
  }
  for (const seg of segs) {
    const w = gitWriteForm(seg);
    if (w) return deny(`${w} is not allowed: Specboard owns git (it commits your work after each turn).`);
  }
  return allow;
}

// ------------------------------------------------------------------ decide

export function decide(role: AgentRole, mode: AgentMode, toolName: string, input: unknown, ctx: PolicyContext): Decision {
  const win = isWin(ctx);
  const home = ctx.homeDir ?? os.homedir();
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

  if (toolName.startsWith('mcp__specboard__')) return allow;
  if (toolName === 'AskUserQuestion') return deny('Ask questions in your reply text (or with ask_user) and end your turn; Specboard relays them to the user.');
  if (toolName === 'ExitPlanMode') return mode === 'plan' ? allow : deny('You are not in plan mode.');
  if (toolName === 'EnterPlanMode') return mode === 'plan' ? allow : deny('Plan mode is controlled by Specboard.');
  if (DENIED_TOOLS.has(toolName)) return deny(`${toolName} is not available in Specboard sessions.`);
  if ((toolName === 'Agent' || toolName === 'Task') && inp.isolation !== undefined && inp.isolation !== null && inp.isolation !== '')
    return deny('Sub-agents run in this worktree; the isolation option is not available.');
  // M12 review #9: the plan reviewer reads files and the spec; it never runs commands
  if (role === 'reviewer' && ctx.entityKind === 'request' && (toolName === 'Bash' || toolName === 'PowerShell' || toolName === 'BashOutput' || toolName === 'KillShell'))
    return deny('The plan reviewer reads the plan with read_staged_plan, read_spec and the file tools; it does not run commands.');
  if (SAFE_TOOLS.has(toolName)) return allow;

  if (READ_TOOLS.has(toolName)) {
    for (const p of pathFields(toolName, inp, win, home)) {
      const hit = secretHit(canonical(p, ctx.cwd, win), ctx, win);
      if (hit) return deny(hit);
    }
    return allow;
  }

  if (WRITE_TOOLS.has(toolName)) {
    const targets = pathFields(toolName, inp, win, home);
    if (!targets.length) return deny('Write target is missing.');
    for (const p of targets) {
      const t = canonical(p, ctx.cwd, win);
      if (mode === 'plan') {
        // R4-1: the only writable place in plan mode; the message tells the model where to save it
        if (ctx.planDir && inside(t, canonical(ctx.planDir, ctx.cwd, win)) && !secretHit(t, ctx, win)) continue;
        return deny(
          ctx.planDir
            ? `Plan mode is read-only. Save your plan as a Markdown file in ${ctx.planDir.replace(/\\/g, '/')} (for example ${path.join(ctx.planDir, 'plan.md').replace(/\\/g, '/')}), then call ExitPlanMode.`
            : 'Plan mode is read-only: write your plan and call ExitPlanMode.',
        );
      }
      const prot = protectedPath(t);
      if (prot) return deny(`Writing ${prot} is not allowed (protected path).`);
      const hit = secretHit(t, ctx, win);
      if (hit) return deny(hit);
      if (role !== 'implementer' || READ_ONLY.includes(role)) return deny(`The ${role} may not modify files.`);
      const cwd = canonical(ctx.cwd, ctx.cwd, win);
      if (!inside(t, cwd)) return deny('Writes are allowed only inside your worktree.');
      const rel = t.slice(cwd.length).replace(/^\//, '');
      const first = rel.split('/')[0]!.toLowerCase();
      if (first === 'spec' || first === 'board')
        return deny(`Never edit files under ${first}/. Propose spec changes with propose_spec_change instead.`);
      const root = canonical(ctx.projectRoot, ctx.cwd, win);
      if (!inside(cwd, root) && inside(t, root)) return deny("Writes to the user's checkout are not allowed.");
    }
    return allow;
  }

  if (SHELL_TOOLS.has(toolName)) {
    const cmd = typeof inp.command === 'string' ? inp.command : '';
    return shellDecision(role, mode, cmd, ctx, win);
  }

  // Review #3: everything else (other MCP servers, new or host-only tools) is denied for every role.
  return deny(`${toolName} is not on Specboard's list of allowed tools.`);
}

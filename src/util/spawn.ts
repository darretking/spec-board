// spawnTool (D-34): launch user-configured or npm-shim commands safely on every platform.
import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Substitute `{path}` (and other `{name}` placeholders) in an argv array. */
export function substituteArgv(argv: readonly string[], vars: Record<string, string>): string[] {
  return argv.map((a) => a.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m)));
}

/** Find an executable on PATH, honouring PATHEXT on Windows. Returns null if not found. */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (cmd.includes('/') || cmd.includes('\\')) return fs.existsSync(cmd) ? cmd : null;
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  // win32: try the PATHEXT extensions first (an extensionless `foo` next to `foo.cmd` is usually a
  // POSIX shell script for Git Bash, not something Windows can run); the bare name only when the
  // command already carries an extension.
  let exts = [''];
  if (process.platform === 'win32') {
    const pathext = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase());
    exts = path.extname(cmd) ? ['', ...pathext] : pathext;
  }
  for (const d of dirs) {
    for (const e of exts) {
      const full = path.join(d, cmd + e);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

/** Quote one argument for cmd.exe (used only for .cmd/.bat shims). */
export function quoteCmdArg(arg: string): string {
  // BatBadBut-safe quoting (CVE-2024-24576 / CVE-2024-27980), following Rust's std approach:
  // - CR/LF/NUL cannot be passed safely to a batch file at all → refuse.
  // - Plain arguments pass through; anything else is wrapped in quotes with `"` doubled, so cmd.exe
  //   never sees an unbalanced quote and every metacharacter stays inside a quoted run.
  // - `%` becomes `%%cd:~,%`: on a cmd command line `%%` is not an escape, but `%cd:~,%` always
  //   expands to the empty string, so the result is a literal `%` that cannot start a variable.
  // - Trailing backslashes are doubled so they do not escape the closing quote for the callee.
  if (/[\r\n\0]/.test(arg)) throw new Error('arguments for .cmd/.bat commands cannot contain line breaks or NUL characters');
  if (arg === '') return '""';
  if (/^[A-Za-z0-9_\-+.:/\\@]+$/.test(arg)) return arg;
  const body = arg.replace(/"/g, '""').replace(/%/g, '%%cd:~,%').replace(/(\\+)$/, '$1$1');
  return `"${body}"`;
}

/**
 * Build the [file, args] pair to actually execute. On win32, .cmd/.bat shims run through
 * `cmd.exe /d /s /c` with each argument quoted; everything else runs directly (no shell).
 */
export function resolveSpawn(argv: readonly string[]): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (argv.length === 0) throw new Error('empty command');
  const [cmd, ...rest] = argv as [string, ...string[]];
  const resolved = which(cmd) ?? cmd;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    const line = [quoteCmdArg(resolved), ...rest.map(quoteCmdArg)].join(' ');
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
  }
  return { file: resolved, args: rest };
}

/** Fire-and-forget launch (editor, terminal, browser). Resolves once the process has spawned. */
export function spawnTool(argv: readonly string[], opts: SpawnOptions = {}): Promise<void> {
  const r = resolveSpawn(argv);
  return new Promise((resolve, reject) => {
    const child = spawn(r.file, r.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: r.windowsVerbatimArguments,
      ...opts,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** Run a command to completion and capture output (no shell). */
export function runTool(
  argv: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = resolveSpawn(argv);
  return new Promise((resolve) => {
    execFile(
      r.file,
      r.args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs ?? 60_000,
        windowsHide: true,
        windowsVerbatimArguments: r.windowsVerbatimArguments,
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err && !stderr ? err.message : '') });
      },
    );
  });
}

/** Open a URL (http/https only) in the default browser. */
export function openUrl(url: string): Promise<void> {
  if (!/^https?:\/\/[^\s"^&|<>%]+$/.test(url)) return Promise.reject(new Error(`refusing to open unsafe URL: ${url}`));
  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  }
  return spawnTool(process.platform === 'darwin' ? ['open', url] : ['xdg-open', url]);
}

export function defaultTerminalArgv(): string[] {
  if (process.platform === 'win32') return ['wt', '-d', '{path}'];
  if (process.platform === 'darwin') return ['open', '-a', 'Terminal', '{path}'];
  return ['x-terminal-emulator', '--working-directory={path}'];
}

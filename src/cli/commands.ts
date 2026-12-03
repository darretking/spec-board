// Server-backed CLI commands: start, request, list, doctor, demo-seed (R2-14, D-26).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Command } from 'commander';
import { CommanderError } from 'commander';
import { canonicalRoot, dbPath, ensureHome, loadOrCreateToken, serverJsonPath, specboardHome } from '../config/paths.js';
import { openDb } from '../db/db.js';
import { Store } from '../db/store.js';
import { EventBus } from '../core/bus.js';
import { ProjectRegistry, isSpecboardRepo } from '../core/registry.js';
import { FakeAgentRunner } from '../agent/fake.js';
import { ClaudeAgentRunner, bundledClaudePath, installedClaudePath, resolveClaudeExecutable, sessionEnv } from '../agent/claude.js';
import { gitBashPath } from '../git/worktree.js';
import { AlreadyRunning, clearStaleLock, liveServer, portFree, startServer } from '../server/start.js';
import { openUrl, which } from '../util/spawn.js';
import { seedDemo } from './seed.js';
import { DemoService, type DemoInstallResult } from '../core/demo.js';

/** M13 §2: the first-run hint of `specboard start` with no projects registered. */
export const FIRST_RUN_HINT = 'No projects yet — open the board and click Try the demo project, or run `specboard demo`.';

type Line = (s: string) => void;
const fail = (code: number, reason: string): never => {
  throw new CommanderError(code, `specboard.${reason}`, '');
};

async function api<T>(port: number, token: string, method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
  return data;
}

/** Run `fn` with an in-process registry while holding the server lock briefly (no live server). */
async function withLocalRegistry<T>(home: string, fn: (reg: ProjectRegistry, store: Store) => T | Promise<T>): Promise<T> {
  ensureHome(home);
  const lock = serverJsonPath(home);
  const info = JSON.stringify({ pid: process.pid, port: 0, instanceId: 'cli', startedAt: new Date().toISOString() });
  try {
    fs.writeFileSync(lock, info, { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    clearStaleLock(home); // throws if the owner is still alive
    fs.writeFileSync(lock, info, { flag: 'wx' });
  }
  const db = openDb(dbPath(home));
  try {
    const store = new Store(db);
    const reg = new ProjectRegistry(store, new EventBus(), { commitDelayMs: 0, watch: false });
    const out = await fn(reg, store);
    for (const s of reg.all()) await s.committer.flush();
    return out;
  } finally {
    db.close();
    fs.rmSync(lock, { force: true });
  }
}

function findProjectId(reg: ProjectRegistry, root: string): string {
  const key = canonicalRoot(root).key;
  const row = reg.list().find((p) => p.rootKey === key);
  if (row) return row.id;
  if (!isSpecboardRepo(root)) throw new Error(`${root} is not a Specboard repo. Run \`specboard init\` first.`);
  return reg.add(root).id;
}

export function registerServerCommands(program: Command, io: { out: Line; err: Line; cwd: string }): void {
  const { out, err, cwd } = io;

  program
    .command('start')
    .description('run the server and open the browser')
    .option('--port <n>', 'port (default: setting, 4317; 0 = any free port)')
    .option('--no-open', 'do not open the browser')
    .option('--fake', 'use the fake agent runner (no Claude Code)')
    .action(async (opts: { port?: string; open: boolean; fake?: boolean }) => {
      const home = specboardHome();
      const live = await liveServer(home);
      const token = loadOrCreateToken(home);
      if (live) {
        if (isSpecboardRepo(cwd)) await api(live.port, token, 'POST', '/api/projects', { path: cwd }).catch(() => undefined);
        const url = `http://127.0.0.1:${live.port}/?token=${token}`;
        out(`Specboard is already running: ${url}`);
        if (opts.open) await openUrl(url).catch(() => undefined);
        return;
      }
      // M4: the Claude Code runner by default; --fake keeps the scripted stand-in (tests, demos).
      const runner = opts.fake
        ? new FakeAgentRunner({ requestFlow: true })
        : ({ store, home: h }: { store: Store; home: string }) => {
            const s = store.getSettings();
            const exe = resolveClaudeExecutable(s.claude_path);
            if ('error' in exe) err(`Warning: ${exe.error} Agent sessions will fail until this is fixed (see \`specboard doctor\`).`);
            return new ClaudeAgentRunner({ home: h, settings: () => store.getSettings() });
          };
      let srv;
      try {
        srv = await startServer({ home, port: opts.port !== undefined ? Number(opts.port) : undefined, runner });
      } catch (e) {
        if (e instanceof AlreadyRunning) {
          out(`Specboard is already running on port ${e.info.port}.`);
          return;
        }
        err(`specboard start: ${(e as Error).message}`);
        return fail(1, 'start');
      }
      if (isSpecboardRepo(cwd)) {
        try {
          srv.registry.add(cwd);
        } catch {
          /* ignore */
        }
      }
      const url = `${srv.url}/?token=${srv.token}`;
      out(`Specboard is running at ${url}`);
      if (srv.registry.list().length === 0) out(FIRST_RUN_HINT);
      out('Press Ctrl+C to stop.');
      if (opts.open) await openUrl(url).catch((e) => err(`Could not open the browser: ${(e as Error).message}`));
      // A failure in background work must be visible, not fatal (sessions keep running).
      process.on('unhandledRejection', (e) => err(`specboard: unhandled rejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
      process.on('uncaughtException', (e) => err(`specboard: uncaught exception: ${e.stack ?? e.message}`));
      const stop = async () => {
        await srv.close();
        process.exit(0);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });

  program
    .command('request')
    .description('file a request on the board of the project in the current folder')
    .argument('<text>', 'what you want')
    .action(async (text: string) => {
      const home = specboardHome();
      const live = await liveServer(home);
      if (live) {
        const token = loadOrCreateToken(home);
        const projects = await api<{ id: string; root: string }[]>(live.port, token, 'GET', '/api/projects');
        const key = canonicalRoot(cwd).key;
        let p = projects.find((x) => canonicalRoot(x.root).key === key);
        if (!p) p = await api<{ id: string; root: string }>(live.port, token, 'POST', '/api/projects', { path: cwd });
        const r = await api<{ id: string; title: string }>(live.port, token, 'POST', `/api/projects/${p.id}/requests`, { text });
        out(`${r.id} ${r.title}`);
        return;
      }
      const r = await withLocalRegistry(home, (reg) => reg.get(findProjectId(reg, cwd)).createRequest('user', { text }));
      out(`${r.frontmatter.id} ${r.frontmatter.title}`);
    });

  program
    .command('list')
    .description('print the board of the project in the current folder')
    .option('--json', 'print JSON {requests, tasks}')
    .action(async (opts: { json?: boolean }) => {
      const home = specboardHome();
      const live = await liveServer(home);
      let snap: { requests: { id: string; title: string; status: string }[]; tasks: { id: string; parent: string; title: string; status: string }[] };
      if (live) {
        const token = loadOrCreateToken(home);
        const projects = await api<{ id: string; root: string }[]>(live.port, token, 'GET', '/api/projects');
        const key = canonicalRoot(cwd).key;
        const p = projects.find((x) => canonicalRoot(x.root).key === key);
        if (!p) {
          err('This folder is not a registered Specboard project.');
          return fail(1, 'list');
        }
        snap = await api(live.port, token, 'GET', `/api/projects/${p.id}/board`);
      } else {
        snap = await withLocalRegistry(home, (reg) => reg.get(findProjectId(reg, cwd)).snapshot());
      }
      if (opts.json) {
        out(JSON.stringify({ requests: snap.requests, tasks: snap.tasks }, null, 2));
        return;
      }
      for (const r of snap.requests) {
        out(`${r.id}  ${r.status.padEnd(11)} ${r.title}`);
        for (const t of snap.tasks.filter((t) => t.parent === r.id)) out(`  ${t.id}  ${t.status.padEnd(22)} ${t.title}`);
      }
      if (snap.requests.length === 0) out('(no requests yet)');
    });

  program
    .command('doctor')
    .description('check git, gh, Claude Code, Node version and port availability')
    .option('--probe', 'also run one tiny headless Claude turn (costs a few tokens) to check login')
    .action(async (opts: { probe?: boolean }) => {
      const results: { name: string; ok: boolean; detail: string }[] = [];
      const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail });
      const ver = (cmd: string, args: string[]) => {
        try {
          return String(execFileSync(which(cmd) ?? cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000 })).trim().split(/\r?\n/)[0] ?? '';
        } catch {
          return null;
        }
      };
      const [maj, min] = process.versions.node.split('.').map(Number) as [number, number];
      check('node', maj > 22 || (maj === 22 && min >= 13), `v${process.versions.node} (need ≥ 22.13)`);
      const g = ver('git', ['--version']);
      check('git', !!g, g ?? 'not found on PATH');
      const gh = ver('gh', ['--version']);
      if (!gh) check('gh', false, 'not found — PR buttons will be disabled');
      else {
        let authed = true;
        try {
          execFileSync(which('gh') ?? 'gh', ['auth', 'status'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
        } catch {
          authed = false;
        }
        check('gh', authed, authed ? `${gh}, logged in` : `${gh}, NOT logged in — run \`gh auth login\``);
      }
      // M4 §8: SDK importable; executable resolved (bundled vs installed, both versions).
      let sdkOk = true;
      try {
        await import('@anthropic-ai/claude-agent-sdk');
      } catch (e) {
        sdkOk = false;
        check('sdk', false, `@anthropic-ai/claude-agent-sdk cannot be imported: ${(e as Error).message}`);
      }
      if (sdkOk) check('sdk', true, '@anthropic-ai/claude-agent-sdk importable');
      const exeVer = (p: string) => {
        try {
          const isJs = /\.(c|m)?js$/i.test(p);
          return String(
            execFileSync(isJs ? process.execPath : p, isJs ? [p, '--version'] : ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30000 }),
          ).trim().split(/\r?\n/)[0] ?? '';
        } catch {
          return null;
        }
      };
      const home = specboardHome();
      let claudePath: string | null = null;
      try {
        const db = openDb(dbPath(home));
        claudePath = new Store(db).getSettings().claude_path;
        db.close();
      } catch {
        /* defaults */
      }
      const resolved = resolveClaudeExecutable(claudePath);
      const bundled = bundledClaudePath();
      const installed = installedClaudePath();
      if ('error' in resolved) check('claude', false, resolved.error);
      else check('claude', !!exeVer(resolved.path), `using ${resolved.source}: ${resolved.path} (${exeVer(resolved.path) ?? 'does not run'})`);
      out(`      bundled:   ${bundled ? `${bundled} (${exeVer(bundled) ?? '?'})` : 'none'}`);
      out(`      installed: ${installed ? `${installed} (${exeVer(installed) ?? '?'})` : 'none on PATH'}`);
      if (process.platform === 'win32') {
        const bash = await gitBashPath();
        check('git bash', !!bash, bash ?? 'Git for Windows bash not found (needed for .specboard/setup.sh; setup.ps1 works without it)');
      }
      if (opts.probe && sdkOk && !('error' in resolved)) {
        const r = await probeClaude(resolved.path);
        check('probe', r.ok, r.detail);
      }
      let writable = true;
      try {
        ensureHome(home);
        fs.accessSync(home, fs.constants.W_OK);
      } catch {
        writable = false;
      }
      check('home', writable, `${home}${writable ? '' : ' is not writable'}`);
      const live = await liveServer(home);
      if (live) check('port', true, `Specboard is running on ${live.port}`);
      else {
        let port = 4317;
        try {
          const db = openDb(dbPath(home));
          port = new Store(db).getSettings().port;
          db.close();
        } catch {
          /* default */
        }
        const free = await portFree(port);
        check('port', free, free ? `${port} is free` : `${port} is in use by another program`);
      }
      for (const r of results) out(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name.padEnd(9)} ${r.detail}`);
      if (results.some((r) => !r.ok)) fail(1, 'doctor');
      out('All checks passed.');
    });

  program
    .command('demo')
    .description('install the demo project (a small sample app with one request through the whole flow)')
    .argument('[dir]', 'folder to create (default: ~/specboard-demo; -2, -3… if it exists)')
    .action(async (dir: string | undefined) => {
      const home = specboardHome();
      // R13-9: the folder is resolved here, so a running server gets an absolute path
      const abs = dir ? path.resolve(cwd, dir) : undefined;
      const live = await liveServer(home);
      let r: DemoInstallResult;
      try {
        if (live) {
          out('Installing the demo project (via the running server)…');
          r = await api<DemoInstallResult>(live.port, loadOrCreateToken(home), 'POST', '/api/projects/demo', abs ? { dir: abs } : {});
        } else {
          out('Installing the demo project…');
          r = await withLocalRegistry(home, (reg, store) => new DemoService({ registry: reg, store }).install({ dir: abs }));
        }
      } catch (e) {
        err(`specboard demo: ${(e as Error).message}`);
        return fail(1, 'demo');
      }
      if (r.existing) {
        out(`The demo project is already installed at ${r.dir} (project "${r.projectId}").`);
        out('Remove it in Settings → Remove this project to install it again.');
        return;
      }
      out(`Demo project ready at ${r.dir} (project "${r.projectId}").`);
      out('Next steps:');
      out(live ? '  Open the board and pick "Dream App (demo)" in the project menu.' : '  specboard start   # opens the board');
      out('  REQ-001 "Add user login" went through the whole flow: open its proposal, the done tasks and the spec.');
      out('  Start TASK-003 to watch an agent work. Remove the demo any time in Settings → Remove this project.');
    });

  program
    .command('demo-seed')
    .description('create the "Dream App" demo repo with sample board data')
    .argument('<dir>', 'folder to create (must not exist or be empty)')
    .action(async (dir: string) => {
      const root = path.resolve(cwd, dir);
      const seed = seedDemo(root);
      out(`Demo project created at ${root}`);
      const home = specboardHome();
      if (await liveServer(home)) {
        out('A Specboard server is running; add the project from the UI (Add project…).');
        return;
      }
      await withLocalRegistry(home, (reg, store) => {
        const pid = reg.add(root).id;
        for (const n of seed.needsYou) store.raiseNeedsYou(pid, n.entityId, n.reason, n.detail, n.key);
        for (const s of seed.statusLines) store.setStatusLine(pid, s.entityId, s.text);
        // M5: an answered round 1 and the open round 2 behind the question flag
        store.addQuestions(pid, 'REQ-014', null, null, [{ text: 'Which platforms first?', options: ['iOS and Android', 'Web'] }]);
        for (const q of store.openQuestions(pid, 'REQ-014')) store.answerQuestion(q.id, 'iOS and Android');
        store.addQuestions(pid, 'REQ-014', null, null, seed.questions.filter((q) => q.entityId === 'REQ-014').map((q) => ({ text: q.text, options: q.options })));
        out(`Registered as project "${pid}".`);
      });
    });
}

/** §8 `doctor --probe`: one tiny headless turn (a few tokens) to check login and the binary. */
async function probeClaude(exe: string): Promise<{ ok: boolean; detail: string }> {
  const os = await import('node:os');
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-probe-'));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90_000);
  try {
    const q = query({
      prompt: 'Reply with the single word OK.',
      options: {
        cwd,
        pathToClaudeCodeExecutable: exe,
        settingSources: [],
        tools: [],
        maxTurns: 1,
        permissionMode: 'default',
        env: sessionEnv(),
        abortController: abort,
      },
    });
    for await (const m of q) {
      const msg = m as { type: string; error?: string; subtype?: string; is_error?: boolean; result?: string; errors?: string[]; total_cost_usd?: number };
      if (msg.type === 'assistant' && msg.error) return { ok: false, detail: `assistant error: ${msg.error}` };
      if (msg.type === 'result') {
        const bad = msg.subtype !== 'success' || msg.is_error;
        const text = bad ? (msg.errors?.join('; ') || msg.result || msg.subtype || 'error') : (msg.result ?? '').trim().slice(0, 60);
        return { ok: !bad, detail: bad ? text : `headless turn ok ("${text}", $${(msg.total_cost_usd ?? 0).toFixed(4)})` };
      }
    }
    return { ok: false, detail: 'no result from Claude Code' };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  } finally {
    clearTimeout(timer);
    try {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may still hold a handle; the OS temp cleaner gets it */
    }
  }
}

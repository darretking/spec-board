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
import { AlreadyRunning, clearStaleLock, liveServer, portFree, startServer } from '../server/start.js';
import { openUrl, which } from '../util/spawn.js';
import { seedDemo } from './seed.js';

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
      if (!opts.fake) {
        err('The Claude Code runner arrives in milestone 4; starting with the fake runner (--fake).');
      }
      const runner = new FakeAgentRunner();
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
    .action(async () => {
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
      const claude = ver('claude', ['--version']);
      check('claude', !!claude, claude ?? 'Claude Code CLI not found on PATH');
      if (process.platform === 'win32') {
        const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].find((p) => fs.existsSync(p));
        check('git bash', !!bash, bash ?? 'Git for Windows bash not found (needed for .specboard/setup.sh; setup.ps1 works without it)');
      }
      const home = specboardHome();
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
    .command('demo-seed', { hidden: true })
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
        out(`Registered as project "${pid}".`);
      });
    });
}

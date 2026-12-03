// m4-contracts §3, §9, R4-9…R4-12: task/request worktrees, prep copy set, setup hook.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorktreeManager, SetupError, branchName, gitBashPath, redactLine } from '../src/git/worktree.js';
import { activeRequest, cleanupDirs, gitIn, makeService, tmpDir } from './helpers.js';

type Svc = ReturnType<typeof makeService>;
let env: Svc | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
  cleanupDirs();
});

function setup(opts: { setupTimeoutS?: number; platform?: NodeJS.Platform } = {}) {
  env = makeService();
  const wm = new WorktreeManager({ store: env.store, home: env.home, setupTimeoutS: () => opts.setupTimeoutS ?? 60, platform: opts.platform });
  return { ...env, wm };
}

function newTask(svc: Svc['svc'], title = 'Add a login page', extra: { parent_task?: string; lead?: boolean } = {}) {
  const rid = activeRequest(svc);
  return svc.createTask('user', { request: rid, title, ...extra }).frontmatter.id;
}

function commitFile(root: string, rel: string, content: string, msg = `add ${rel}`) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', msg);
}

const isWin = process.platform === 'win32';

describe('task worktrees', () => {
  it('creates the worktree on specboard/<TASK-id>-<slug> from base and records the branch', async () => {
    const { svc, wm, root, home, store } = setup();
    const tid = newTask(svc, 'Add a login page — with SSO & 2FA, plus a very long tail');
    await svc.committer.flush();
    const mainBefore = gitIn(root, 'rev-parse', 'main');
    const r = await wm.ensureTask(svc, tid);
    expect(r.path).toBe(path.join(home, 'worktrees', 'p', tid));
    expect(r.branch).toBe(branchName(tid, 'Add a login page — with SSO & 2FA, plus a very long tail'));
    expect(r.branch.length).toBeLessThanOrEqual(`specboard/${tid}-`.length + 30);
    expect(gitIn(r.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(r.branch);
    expect(gitIn(r.path, 'rev-parse', 'HEAD')).toBe(mainBefore);
    expect(svc.getTask(tid).frontmatter.branch).toBe(r.branch);
    expect(store.getWorktree('p', tid)).toMatchObject({ path: r.path, branch: r.branch, setupStatus: 'ok' });
  });

  it('reuses an existing valid worktree; re-adds from the existing branch when the folder is gone; renames a stray folder', async () => {
    const { svc, wm } = setup();
    const tid = newTask(svc);
    const a = await wm.ensureTask(svc, tid);
    fs.writeFileSync(path.join(a.path, 'work.txt'), 'wip');
    const b = await wm.ensureTask(svc, tid);
    expect(b.path).toBe(a.path);
    expect(fs.readFileSync(path.join(b.path, 'work.txt'), 'utf8')).toBe('wip');

    gitIn(a.path, 'add', '-A');
    gitIn(a.path, 'commit', '-q', '-m', 'wip');
    const tip = gitIn(a.path, 'rev-parse', 'HEAD');
    fs.rmSync(a.path, { recursive: true, force: true });
    const c = await wm.ensureTask(svc, tid);
    expect(gitIn(c.path, 'rev-parse', 'HEAD')).toBe(tip); // branch reused (R4-9), never recomputed

    // a non-worktree directory at the target is moved aside
    gitIn(svc.root, 'worktree', 'remove', '--force', c.path);
    fs.mkdirSync(c.path, { recursive: true });
    fs.writeFileSync(path.join(c.path, 'junk.txt'), 'x');
    const d = await wm.ensureTask(svc, tid);
    expect(gitIn(d.path, 'rev-parse', 'HEAD')).toBe(tip);
    const stale = fs.readdirSync(path.dirname(d.path)).filter((n) => n.startsWith(`${tid}.stale-`));
    expect(stale).toHaveLength(1);
  });

  it('subtasks start from the lead branch tip and refuse while the lead has no branch (R4-9)', async () => {
    const { svc, wm } = setup();
    const rid = activeRequest(svc);
    const lead = svc.createTask('user', { request: rid, title: 'Lead', lead: true }).frontmatter.id;
    const sub = svc.createTask('system', { request: rid, title: 'Sub', createdVia: 'subtask', parent_task: lead, plan_first: false }).frontmatter.id;
    await expect(wm.ensureTask(svc, sub)).rejects.toMatchObject({ code: 'lead_has_no_branch' });
    const l = await wm.ensureTask(svc, lead);
    commitFile(l.path, 'lead.txt', 'lead work');
    const tip = gitIn(l.path, 'rev-parse', 'HEAD');
    const s = await wm.ensureTask(svc, sub);
    expect(gitIn(s.path, 'rev-parse', 'HEAD')).toBe(tip);
  });

  it('a branch checked out elsewhere is reported with its path', async () => {
    const { svc, wm, root } = setup();
    const tid = newTask(svc, 'Busy branch');
    const branch = branchName(tid, 'Busy branch');
    const other = path.join(tmpDir('sb-other-'), 'co');
    gitIn(root, 'worktree', 'add', '-q', '-b', branch, other, 'main');
    svc.setTaskBranch(tid, branch);
    await expect(wm.ensureTask(svc, tid)).rejects.toMatchObject({ code: 'branch_checked_out' });
    try {
      await wm.ensureTask(svc, tid);
    } catch (e) {
      expect((e as Error).message).toMatch(/already checked out at/);
    }
  });
});

describe('request worktrees (D-21)', () => {
  it('detached at the base tip, refreshed before each launch, no prep', async () => {
    const { svc, wm, root, store } = setup();
    const rid = activeRequest(svc);
    const a = await wm.ensureRequest(svc, rid);
    expect(gitIn(a.path, 'rev-parse', 'HEAD')).toBe(gitIn(root, 'rev-parse', 'main'));
    expect(() => gitIn(a.path, 'symbolic-ref', '-q', 'HEAD')).toThrow(); // detached
    await svc.committer.flush();
    commitFile(root, 'new.txt', 'n');
    const b = await wm.ensureRequest(svc, rid);
    expect(b.path).toBe(a.path);
    expect(gitIn(b.path, 'rev-parse', 'HEAD')).toBe(gitIn(root, 'rev-parse', 'main'));
    expect(store.worktreeCopies('p', rid)).toEqual([]);
  });
});

describe('prep copy set (D-35, R4-12)', () => {
  it('copies .env* at any depth and .worktreeinclude matches (read from base only), never tracked or unignored files', async () => {
    const { svc, wm, root, store } = setup();
    commitFile(root, '.gitignore', '.env*\nnode_modules/\nlocal.cfg\nbuild/\n');
    commitFile(root, '.worktreeinclude', 'node_modules/\n');
    fs.writeFileSync(path.join(root, '.env'), 'A=1');
    fs.mkdirSync(path.join(root, 'sub', 'dir'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sub', 'dir', '.env.local'), 'B=2');
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'x');
    fs.writeFileSync(path.join(root, 'local.cfg'), 'secret-ish');
    fs.mkdirSync(path.join(root, 'build'));
    fs.writeFileSync(path.join(root, 'build', 'out.js'), 'o');
    fs.writeFileSync(path.join(root, 'untracked.txt'), 'not ignored');

    // A task branch that edits .worktreeinclude to also pull in local.cfg: ignored (base only).
    const tid = newTask(svc, 'Copy set');
    await svc.committer.flush();
    const branch = branchName(tid, 'Copy set');
    gitIn(root, 'branch', branch, 'main');
    const tmpWt = path.join(tmpDir('sb-edit-'), 'w');
    gitIn(root, 'worktree', 'add', '-q', tmpWt, branch);
    commitFile(tmpWt, '.worktreeinclude', 'node_modules/\nlocal.cfg\n');
    gitIn(root, 'worktree', 'remove', '--force', tmpWt);
    svc.setTaskBranch(tid, branch);

    const r = await wm.ensureTask(svc, tid);
    const has = (p: string) => fs.existsSync(path.join(r.path, p));
    expect(has('.env')).toBe(true);
    expect(has('sub/dir/.env.local')).toBe(true);
    expect(has('node_modules/pkg/index.js')).toBe(true);
    expect(has('local.cfg')).toBe(false);
    expect(has('build/out.js')).toBe(false);
    expect(has('untracked.txt')).toBe(false);
    expect(store.worktreeCopies('p', tid).sort()).toEqual(['.env', 'node_modules/', 'sub/dir/.env.local'].sort());
  });

  it('skips a symlink whose target is outside the repository', async () => {
    const { svc, wm, root } = setup();
    commitFile(root, '.gitignore', '.env*\n');
    const outside = path.join(tmpDir('sb-outside-'), 'secret.env');
    fs.writeFileSync(outside, 'S=1');
    try {
      fs.symlinkSync(outside, path.join(root, '.env.link'), 'file');
    } catch {
      return; // symlinks not permitted for this user (Windows without Developer Mode)
    }
    fs.writeFileSync(path.join(root, '.env'), 'A=1');
    const tid = newTask(svc);
    const r = await wm.ensureTask(svc, tid);
    expect(fs.existsSync(path.join(r.path, '.env'))).toBe(true);
    let linked = true;
    try {
      fs.lstatSync(path.join(r.path, '.env.link'));
    } catch {
      linked = false;
    }
    expect(linked).toBe(false);
    expect(env!.store.messagesFor('p', tid).some((m) => /Skipped symlink/.test(String((m.content as { text?: string }).text)))).toBe(true);
  });
});

describe('setup hook (D-34, R4-12)', () => {
  const kind = isWin ? 'ps1' : 'sh';
  const ok = isWin
    ? '$t = "héllo $env:SPECBOARD_TASK"\r\n[IO.File]::WriteAllText((Join-Path $env:SPECBOARD_WORKTREE "setup-ran.txt"), $t)\r\nWrite-Output "line one"\r\nWrite-Output "api_key=abc123secret"\r\nWrite-Output "source=$env:SPECBOARD_SOURCE"\r\n'
    : 'printf "h\\303\\251llo %s" "$SPECBOARD_TASK" > "$SPECBOARD_WORKTREE/setup-ran.txt"\necho "line one"\necho "api_key=abc123secret"\necho "source=$SPECBOARD_SOURCE"\n';
  const fail = isWin ? 'Write-Output "about to fail"\r\nexit 3\r\n' : 'echo "about to fail"\nexit 3\n';
  const slow = isWin ? 'Start-Sleep -Seconds 30\r\n' : 'sleep 30\n';

  it(`runs .specboard/setup.${kind} from the base branch in the worktree with SPECBOARD_* env; output is logged and redacted`, async () => {
    const { svc, wm, root, store } = setup();
    commitFile(root, `.specboard/setup.${kind}`, ok);
    const tid = newTask(svc);
    const r = await wm.ensureTask(svc, tid);
    expect(fs.readFileSync(path.join(r.path, 'setup-ran.txt'), 'utf8')).toBe(`héllo ${tid}`); // BOM'd .ps1 keeps UTF-8
    const logs = store.messagesFor('p', tid).filter((m) => m.kind === 'setup_log').map((m) => (m.content as { text: string }).text).join('\n');
    expect(logs).toMatch(/line one/);
    expect(logs).toMatch(/api_key=\*\*\*/);
    expect(logs).not.toMatch(/abc123secret/);
    expect(logs.replace(/\\/g, '/').toLowerCase()).toContain(`source=${root.replace(/\\/g, '/').toLowerCase()}`);
    expect(store.getWorktree('p', tid)!.setupStatus).toBe('ok');
    // prepared once: a second ensure does not re-run setup
    fs.rmSync(path.join(r.path, 'setup-ran.txt'));
    await wm.ensureTask(svc, tid);
    expect(fs.existsSync(path.join(r.path, 'setup-ran.txt'))).toBe(false);
  });

  it('a failing setup raises SetupError with the log tail and marks the worktree failed; retry re-runs it', async () => {
    const { svc, wm, root, store } = setup();
    commitFile(root, `.specboard/setup.${kind}`, fail);
    const tid = newTask(svc);
    const err = await wm.ensureTask(svc, tid).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect((err as SetupError).message).toMatch(/exit 3/);
    expect((err as SetupError).tail).toMatch(/about to fail/);
    expect(store.getWorktree('p', tid)!.setupStatus).toBe('failed');
    // not prepared → prepared again on the next launch
    await svc.committer.flush();
    commitFile(root, `.specboard/setup.${kind}`, isWin ? 'Write-Output fixed\r\n' : 'echo fixed\n');
    wm.resetSetup('p', tid);
    await wm.ensureTask(svc, tid);
    expect(store.getWorktree('p', tid)!.setupStatus).toBe('ok');
  });

  it('a setup that exceeds setup_timeout_s is killed (process tree) and reported', async () => {
    const { svc, wm, root } = setup({ setupTimeoutS: 2 });
    commitFile(root, `.specboard/setup.${kind}`, slow);
    const tid = newTask(svc);
    const t0 = Date.now();
    const err = await wm.ensureTask(svc, tid).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect((err as Error).message).toMatch(/timed out/);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  it.runIf(isWin)('win32 without setup.ps1: setup.sh runs through Git for Windows bash with CRs stripped', async () => {
    if (!(await gitBashPath())) return;
    const { svc, wm, root } = setup();
    commitFile(root, '.specboard/setup.sh', 'set -e\r\necho "from bash"\r\nprintf ok > "$SPECBOARD_WORKTREE/sh-ran.txt"\r\n');
    const tid = newTask(svc);
    const r = await wm.ensureTask(svc, tid);
    expect(fs.readFileSync(path.join(r.path, 'sh-ran.txt'), 'utf8')).toBe('ok');
  });

  it.runIf(!isWin)('setup.sh with CRLF line endings runs (CRs stripped)', async () => {
    const { svc, wm, root } = setup();
    commitFile(root, '.specboard/setup.sh', 'set -e\r\nprintf ok > "$SPECBOARD_WORKTREE/sh-ran.txt"\r\n');
    const tid = newTask(svc);
    const r = await wm.ensureTask(svc, tid);
    expect(fs.readFileSync(path.join(r.path, 'sh-ran.txt'), 'utf8')).toBe('ok');
  });
});

describe('copied paths are never committed', () => {
  it('a copied file that becomes stageable is force-unstaged with a warning', async () => {
    const { svc, wm, root } = setup();
    commitFile(root, '.gitignore', '.env*\n');
    fs.writeFileSync(path.join(root, '.env'), 'TOKEN=1');
    const tid = newTask(svc);
    const r = await wm.ensureTask(svc, tid);
    // the agent un-ignores .env on its branch and changes code
    fs.writeFileSync(path.join(r.path, '.gitignore'), '# nothing ignored\n');
    fs.writeFileSync(path.join(r.path, 'code.ts'), 'export {}\n');
    const res = await wm.commitTurn(svc, tid, r.cwd, 'Edit code');
    expect(res.commit).toBeTruthy();
    const files = gitIn(r.path, 'show', '--name-only', '--format=', 'HEAD').split(/\r?\n/).filter(Boolean);
    expect(files.sort()).toEqual(['.gitignore', 'code.ts']);
    expect(res.warnings.join(' ')).toMatch(/Copied file\(s\) were not committed: \.env/);
  });
});

describe('helpers', () => {
  it('redacts secrets in setup output', () => {
    expect(redactLine('TOKEN=abc')).toBe('TOKEN=***');
    expect(redactLine('Authorization: Bearer abcdefghijklmnop')).toBe('Authorization: Bearer ***');
    expect(redactLine('//registry.npmjs.org/:_authToken=npm_xyz')).toMatch(/_authToken=\*\*\*/);
    expect(redactLine('cloning https://user:pass@host/repo')).toBe('cloning https://user:***@host/repo');
    expect(redactLine('installed 42 packages')).toBe('installed 42 packages');
    expect(os.EOL).toBeTruthy();
  });
});

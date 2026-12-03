// Dry-run fix #1: a dependency merged on GitHub while the local base is behind origin.
// Real git: a bare "GitHub" remote; the GitHub squash merge is simulated as one commit on the
// remote's main (made from a clone). The local main has diverged with board: commits meanwhile.
//  (a) dependants are not startable (auto pickup skips with a card note; manual start → 409
//      base_behind) until the merge commit is an ancestor of the local base;
//  (b) a branch with no own commits is re-cut from the moved base before launching;
//  (c) the snapshot carries the base-behind entries (header banner) until the pull.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { FakeAgentRunner, type FakeStep } from '../src/agent/fake.js';
import { TaskGitOps } from '../src/core/git-ops.js';
import { buildApp } from '../src/server/app.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, tmpDir, waitFor, type Runtime } from './helpers.js';

const FAKE_GH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-gh.mjs');
const TOKEN = 'c'.repeat(64);
const HOST = '127.0.0.1:4998';

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  app = null;
  if (rt) {
    await rt.orch.idle(20_000).catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

function setup() {
  const root = makeGitRepo({ init: true });
  const bare = tmpDir('sb-bare-');
  gitIn(bare, 'init', '-q', '--bare', '-b', 'main');
  gitIn(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  gitIn(root, 'config', `url.${bare.replace(/\\/g, '/')}.pushInsteadOf`, 'https://github.com/acme/app.git');
  gitIn(root, 'push', '-q', 'origin', 'main');
  let n = 0;
  const runner = new FakeAgentRunner({
    stepDelayMs: 1,
    script: (ctx): FakeStep[] => {
      const i = ++n;
      return [
        { type: 'exec', fn: () => fs.writeFileSync(path.join(ctx.opts.cwd, `f${i}.txt`), `change ${i}\n`) },
        { type: 'turn_end', summary: `Turn ${i}`, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, isError: false, lastMessageId: `m${i}` },
      ];
    },
  });
  rt = makeRuntime(runner, { root, worktrees: true });
  const r = rt;
  const state = path.join(tmpDir('sb-gh-'), 'state.json');
  const write = (s: unknown) => fs.writeFileSync(state, JSON.stringify(s));
  const read = () => JSON.parse(fs.readFileSync(state, 'utf8')) as { prs: Record<string, unknown>[] };
  write({ auth: true, version: true, repo: { nameWithOwner: 'acme/app', isFork: false, parent: null }, prs: [] });
  r.store.patchSettings({ gh_command: [process.execPath, FAKE_GH, state] });
  const ops = new TaskGitOps({ registry: r.registry, store: r.store, orchestrator: r.orch, worktrees: r.worktrees, bus: r.bus, home: r.home });
  return { r, ops, root, bare, write, read };
}

/** GitHub's squash merge of `branch`: one new commit on the remote's main. Returns its sha. */
function squashOnRemote(bare: string, branch: string, title: string): string {
  const clone = tmpDir('sb-gh-clone-');
  gitIn(clone, 'clone', '-q', bare, '.');
  gitIn(clone, 'config', 'user.name', 'GitHub');
  gitIn(clone, 'config', 'user.email', 'noreply@github.invalid');
  gitIn(clone, 'config', 'commit.gpgsign', 'false');
  gitIn(clone, 'merge', '-q', '--squash', `origin/${branch}`);
  gitIn(clone, 'commit', '-q', '-m', title);
  gitIn(clone, 'push', '-q', 'origin', 'main');
  return gitIn(clone, 'rev-parse', 'HEAD');
}

async function toReview(r: Runtime, tid: string): Promise<void> {
  r.svc.taskEvent('user', tid, { type: 'start' });
  r.orch.enqueue(r.pid, tid, 'implementer');
  await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'review', 'review', 20_000);
  await r.orch.idle(20_000);
  await r.svc.committer.flush();
}

/** TASK-a merged on GitHub (squash on the remote), TASK-b depends on it; local main diverged. */
async function mergedOnGitHub() {
  const s = setup();
  const { r, ops, bare, read, write } = s;
  const rid = activeRequest(r.svc, 'Two-step feature');
  const t2 = r.svc.createTask('user', { request: rid, title: 'Step one', plan_first: false }).frontmatter.id;
  const t3 = r.svc.createTask('user', { request: rid, title: 'Step two', plan_first: false, depends_on: [t2] }).frontmatter.id;
  await toReview(r, t2);
  // the user keeps origin's main current; GitHub's main is the local main at this point
  gitIn(r.svc.root, 'push', '-q', 'origin', 'main');
  const pr = await ops.openPr(r.pid, t2);
  const squash = squashOnRemote(bare, pr.headRef, `${t2}: Step one (#${pr.number})`);
  const st = read();
  st.prs[0] = { ...st.prs[0], state: 'MERGED', headRefOid: gitIn(r.svc.root, 'rev-parse', pr.headRef), mergeCommit: { oid: squash } };
  write(st);
  await r.svc.committer.flush();
  return { ...s, rid, t2, t3, squash };
}

describe('#1 stale base after a GitHub merge', () => {
  it('(a)+(c) auto pickup skips the dependant with a card note, the snapshot shows the banner; after `git pull` both clear and pickup starts it from a base that has the merge', async () => {
    const { r, ops, root, bare, t2, t3, squash } = await mergedOnGitHub();
    r.store.updateProject(r.pid, { autoPickup: true });
    await ops.pollPrs();
    expect(r.svc.getTask(t2).frontmatter.status).toBe('done');
    expect(r.store.getPr(r.pid, t2)).toMatchObject({ state: 'merged', mergedSha: squash });
    await sleep(50);
    await r.orch.idle(20_000);
    await r.orch.pump();
    // (a) not started: the merge commit is not in the local main
    expect(r.svc.getTask(t3).frontmatter.status).toBe('planned');
    expect(r.store.statusLines(r.pid).get(t3)).toBe(`Waiting for you to pull main (${t2} merged on GitHub)`);
    // (c) the banner data
    expect(r.svc.snapshot().baseBehind).toEqual([{ taskId: t2, prNumber: 1, sha: squash, base: 'main' }]);
    expect(r.store.statusLines(r.pid).get(t2)).toBe('Merged on GitHub (PR #1) — your main is behind origin; pull to update.');
    // local main diverged meanwhile (board: commits); the user pulls (a merge)
    expect(gitIn(root, 'log', '-1', '--format=%s', 'main')).toMatch(/^board: /);
    gitIn(root, 'pull', '-q', '--no-rebase', '--no-edit', bare, 'main');
    const seen = r.events.length;
    await r.svc.onHeadChange();
    expect(r.svc.snapshot().baseBehind).toEqual([]);
    expect(r.events.slice(seen).some((e) => e.type === 'board_changed')).toBe(true);
    // M12 extra: the merge is in the local main now — the card's "pull to update" note is refreshed
    expect(r.store.statusLines(r.pid).get(t2)).toBe('Merged on GitHub (PR #1)');
    expect(r.events.slice(seen).some((e) => e.type === 'status_line' && e.entityId === t2 && e.text === 'Merged on GitHub (PR #1)')).toBe(true);
    // the HEAD watch re-pumped: auto pickup starts TASK-b now, cut from the pulled main
    await waitFor(() => r.svc.getTask(t3).frontmatter.status !== 'planned', 'picked up', 20_000);
    await waitFor(() => r.svc.getTask(t3).frontmatter.branch, 'branch');
    await r.orch.idle(20_000);
    const branch = r.svc.getTask(t3).frontmatter.branch!;
    expect(() => gitIn(root, 'merge-base', '--is-ancestor', squash, branch)).not.toThrow();
    expect(r.store.statusLines(r.pid).get(t3) ?? '').not.toMatch(/Waiting for you to pull/);
  });

  it('(a) manual start is refused with 409 base_behind and a clear message until the pull', async () => {
    const { r, ops, root, bare, t2, t3, squash } = await mergedOnGitHub();
    await ops.pollPrs();
    expect(r.svc.getTask(t2).frontmatter.status).toBe('done');
    const res = r.svc.taskEvent('user', t3, { type: 'start' });
    expect(res).toMatchObject({ ok: false, code: 'base_behind', reason: `${t2} was merged on GitHub but your main doesn't have it yet — pull, then start.` });
    expect(r.svc.getTask(t3).frontmatter.status).toBe('planned');
    app = await buildApp({ store: r.store, bus: r.bus, registry: r.registry, orchestrator: r.orch, token: TOKEN, port: () => 4998, webRoot: path.join(r.home, 'no-web'), instanceId: 'i', gitOps: ops, worktrees: r.worktrees, home: r.home });
    const http = await app.inject({
      method: 'POST',
      url: `/api/projects/${r.pid}/tasks/${t3}/events`,
      headers: { host: HOST, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      payload: { event: { type: 'start' } },
    });
    expect(http.statusCode).toBe(409);
    expect(http.json()).toMatchObject({ code: 'base_behind', error: expect.stringContaining("your main doesn't have it yet — pull, then start") });
    const board = await app.inject({ url: `/api/projects/${r.pid}/board`, headers: { host: HOST, authorization: `Bearer ${TOKEN}` } });
    expect(board.json().baseBehind).toEqual([{ taskId: t2, prNumber: 1, sha: squash, base: 'main' }]);
    // a fetch alone is not enough (fetch-free check against the local main)…
    gitIn(root, 'fetch', '-q', bare, 'main');
    expect(r.svc.taskEvent('user', t3, { type: 'start' })).toMatchObject({ ok: false, code: 'base_behind' });
    // …the pull is
    gitIn(root, 'pull', '-q', '--no-rebase', '--no-edit', bare, 'main');
    expect(r.svc.taskEvent('user', t3, { type: 'start' })).toMatchObject({ ok: true, to: 'queued' });
    expect(r.svc.snapshot().baseBehind).toEqual([]);
  });

  it('(b) a branch with no own commits is re-cut from the moved base before launching (worktree kept or not); own commits or a dirty worktree leave it alone', async () => {
    const { r, root } = setup();
    const wm = r.worktrees!;
    const rid = activeRequest(r.svc, 'Recut');
    const tid = r.svc.createTask('user', { request: rid, title: 'Later', plan_first: false }).frontmatter.id;
    const first = await wm.ensureTask(r.svc, tid, { recut: true });
    await r.svc.committer.flush();
    const cut = gitIn(root, 'rev-parse', first.branch);
    // the base moves (e.g. the user pulled a GitHub merge)
    fs.writeFileSync(path.join(root, 'dep.txt'), 'dependency code\n');
    gitIn(root, 'add', 'dep.txt');
    gitIn(root, 'commit', '-q', '-m', 'TASK-002: dependency (#1)');
    const main1 = gitIn(root, 'rev-parse', 'main');
    expect(cut).not.toBe(main1);
    // reused worktree, clean, zero own commits → re-cut (reset to the base tip)
    // a resume (not a start) keeps the branch
    expect(gitIn(root, 'rev-parse', (await wm.ensureTask(r.svc, tid)).branch)).toBe(cut);
    const again = await wm.ensureTask(r.svc, tid, { recut: true });
    expect(gitIn(root, 'rev-parse', again.branch)).toBe(main1);
    expect(fs.existsSync(path.join(again.path, 'dep.txt'))).toBe(true);
    expect(r.store.messagesFor(r.pid, tid).some((m) => /re-cut from main/.test(String((m.content as { text?: string }).text)))).toBe(true);
    // no worktree (removed), branch kept, base moved again → re-cut with branch -f
    await wm.removeWorktree(r.svc, tid, { deleteBranch: false });
    fs.writeFileSync(path.join(root, 'dep2.txt'), 'more\n');
    gitIn(root, 'add', 'dep2.txt');
    gitIn(root, 'commit', '-q', '-m', 'more');
    const main2 = gitIn(root, 'rev-parse', 'main');
    const third = await wm.ensureTask(r.svc, tid, { recut: true });
    expect(gitIn(root, 'rev-parse', third.branch)).toBe(main2);
    // a dirty worktree is left alone
    fs.writeFileSync(path.join(third.path, 'wip.txt'), 'uncommitted\n');
    fs.writeFileSync(path.join(root, 'dep3.txt'), 'x\n');
    gitIn(root, 'add', 'dep3.txt');
    gitIn(root, 'commit', '-q', '-m', 'x');
    await wm.ensureTask(r.svc, tid, { recut: true });
    expect(gitIn(root, 'rev-parse', third.branch)).toBe(main2);
    // own commits are left alone
    fs.rmSync(path.join(third.path, 'wip.txt'));
    fs.writeFileSync(path.join(third.path, 'own.txt'), 'mine\n');
    gitIn(third.path, 'add', 'own.txt');
    gitIn(third.path, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'own work');
    const own = gitIn(root, 'rev-parse', third.branch);
    fs.writeFileSync(path.join(root, 'dep4.txt'), 'y\n');
    gitIn(root, 'add', 'dep4.txt');
    gitIn(root, 'commit', '-q', '-m', 'y');
    await wm.ensureTask(r.svc, tid, { recut: true });
    expect(gitIn(root, 'rev-parse', third.branch)).toBe(own);
  });
});

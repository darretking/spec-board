// M9 pull requests (A3, R9-7 … R9-12) with a fake `gh` (a node script run through the `gh_command`
// setting) and a fake remote (a bare repo reached through `url.<bare>.pushInsteadOf`, so `origin`
// still looks like https://github.com/acme/app.git): availability, Open PR (push, body, spec links,
// neutralization), Update PR (appended update, force-with-lease after undo, remote moved), the
// batched PR-merged poller (done, stale head → error, wrong base, merge-block), cleanup.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeAgentRunner, type FakeStep } from '../src/agent/fake.js';
import { TaskGitOps } from '../src/core/git-ops.js';
import { buildPrBody, neutralize, parseRemote, PR_BODY_MAX, updateSection } from '../src/git/gh.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, tmpDir, waitFor, type Runtime } from './helpers.js';

const FAKE_GH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-gh.mjs');

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle(20_000).catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

interface GhState {
  auth?: boolean;
  version?: boolean;
  repo?: unknown;
  prs?: { number: number; state: string; headRefOid: string | null; baseRefName: string; mergeCommit: { oid: string } | null; head: string; body: string; title: string; edits?: number }[];
  calls?: { args: string[]; env: Record<string, string | null> }[];
}

function setup(opts: { remote?: boolean; spec?: boolean } = {}) {
  const root = makeGitRepo({ init: true });
  const bare = tmpDir('sb-bare-');
  gitIn(bare, 'init', '-q', '--bare');
  if (opts.remote !== false) {
    gitIn(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
    gitIn(root, 'config', `url.${bare.replace(/\\/g, '/')}.pushInsteadOf`, 'https://github.com/acme/app.git');
  }
  let n = 0;
  const runner = new FakeAgentRunner({
    stepDelayMs: 1,
    script: (ctx): FakeStep[] => {
      const i = ++n;
      return [
        { type: 'exec', fn: () => fs.writeFileSync(path.join(ctx.opts.cwd, opts.spec ? path.join('spec', 'overview.md') : `f${i}.txt`), `change ${i}\n`) },
        { type: 'turn_end', summary: `Turn ${i}: done, thanks @octocat — fixes #12`, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, isError: false, lastMessageId: `m${i}` },
      ];
    },
  });
  rt = makeRuntime(runner, { root, worktrees: true });
  const r = rt;
  const state = path.join(tmpDir('sb-gh-'), 'state.json');
  const write = (s: GhState) => fs.writeFileSync(state, JSON.stringify(s));
  const read = (): GhState => JSON.parse(fs.readFileSync(state, 'utf8')) as GhState;
  write({ auth: true, version: true, repo: { nameWithOwner: 'acme/app', isFork: false, parent: null }, prs: [] });
  r.store.patchSettings({ gh_command: [process.execPath, FAKE_GH, state] });
  const ops = new TaskGitOps({ registry: r.registry, store: r.store, orchestrator: r.orch, worktrees: r.worktrees, bus: r.bus, home: r.home });
  return { r, ops, root, bare, write, read };
}

async function reviewTask(r: Runtime, title = 'Profile page'): Promise<string> {
  const rid = activeRequest(r.svc, 'Please add a profile page for @alice');
  const tid = r.svc.createTask('user', { request: rid, title, plan_first: false, spec_refs: ['api.md'] }).frontmatter.id;
  r.svc.taskEvent('user', tid, { type: 'start' });
  r.orch.enqueue(r.pid, tid, 'implementer');
  await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'review', 'review', 20_000);
  await r.orch.idle(20_000);
  await r.svc.committer.flush();
  return tid;
}

async function anotherTurn(r: Runtime, tid: string): Promise<void> {
  await r.orch.sendMessage(r.pid, tid, 'one more thing');
  await waitFor(() => r.svc.getTask(tid).frontmatter.status === 'review', 'review again', 20_000);
  await r.orch.idle(20_000);
}

const tipOf = (r: Runtime, tid: string) => gitIn(r.svc.root, 'rev-parse', r.svc.getTask(tid).frontmatter.branch!);

describe('A3 gh availability', () => {
  it('gh missing, not logged in, or no origin remote → PR buttons disabled with the reason; Open PR refused', async () => {
    const { r, ops, write } = setup();
    const tid = await reviewTask(r);
    let info = await ops.prInfo(r.pid, tid);
    expect(info.gh).toMatchObject({ available: true, host: 'github.com' });
    expect(info.disabled).toBeNull();
    write({ auth: false });
    ops.gh.invalidate();
    info = await ops.prInfo(r.pid, tid);
    expect(info.gh.available).toBe(false);
    expect(info.disabled).toMatch(/not logged in to github\.com/);
    await expect(ops.openPr(r.pid, tid)).rejects.toMatchObject({ code: 'gh_unavailable' });
    r.store.patchSettings({ gh_command: ['sb-no-such-gh-command-xyz'] });
    ops.gh.invalidate();
    info = await ops.prInfo(r.pid, tid);
    expect(info.disabled).toMatch(/not installed/);
  });

  it('no origin remote → disabled', async () => {
    const { r, ops } = setup({ remote: false });
    const tid = await reviewTask(r);
    const info = await ops.prInfo(r.pid, tid);
    expect(info.gh.available).toBe(false);
    expect(info.disabled).toMatch(/no "origin" remote/);
  });

  it('parseRemote: https, scp-style ssh, ssh:// and Enterprise hosts', () => {
    expect(parseRemote('https://github.com/acme/app.git')).toMatchObject({ host: 'github.com', owner: 'acme', repo: 'app' });
    expect(parseRemote('git@github.com:acme/app.git')).toMatchObject({ host: 'github.com', owner: 'acme', repo: 'app' });
    expect(parseRemote('ssh://git@ghe.corp.example:2222/team/tool')).toMatchObject({ host: 'ghe.corp.example', owner: 'team', repo: 'tool' });
    expect(parseRemote('/local/path')).toBeNull();
  });
});

describe('A3 Open / Update PR', () => {
  it('Open PR pushes the branch, creates the PR with the body (asked, plan, summary + commits, absolute spec links, marker; agent text neutralized) and stores it', async () => {
    const { r, ops, bare, read, root } = setup();
    const tid = await reviewTask(r);
    const tip = tipOf(r, tid);
    const branch = r.svc.getTask(tid).frontmatter.branch!;
    const row = await ops.openPr(r.pid, tid);
    expect(row).toMatchObject({ number: 1, url: 'https://github.com/acme/app/pull/1', repo: 'acme/app', host: 'github.com', headRef: branch, base: 'main', headSha: tip, state: 'open' });
    expect(gitIn(bare, 'rev-parse', `refs/heads/${branch}`)).toBe(tip);
    const s = read();
    const pr = s.prs![0]!;
    expect(pr).toMatchObject({ head: branch, title: `${tid}: Profile page`, baseRefName: 'main' });
    expect(pr.body).toContain('## What was asked\n\nPlease add a profile page for @\u200balice'); // review #11: neutralized too
    expect(pr.body).toContain('## What the agent did');
    expect(pr.body).toContain('@​octocat');
    expect(pr.body).toContain('fixes​ #12');
    expect(pr.body).not.toMatch(/(^|[^​])@octocat/);
    expect(pr.body).toMatch(new RegExp(`- [0-9a-f]{7,} ${tid}: `)); // commit list
    const baseSha = gitIn(root, 'rev-parse', 'main');
    expect(pr.body).toContain(`[spec/api.md](https://github.com/acme/app/blob/${baseSha}/spec/api.md)`);
    expect(pr.body).toContain(`Specboard-Task: ${tid}`);
    // R9-8: non-interactive env, host from the remote
    const create = s.calls!.find((c) => c.args[0] === 'pr' && c.args[1] === 'create')!;
    expect(create.env).toMatchObject({ GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });
    expect(create.args).toEqual(expect.arrayContaining(['--repo', 'acme/app', '--head', branch, '--base', 'main']));
    await expect(ops.openPr(r.pid, tid)).rejects.toMatchObject({ code: 'pr_exists' });
  });

  it('a fork opens the PR in the parent with --head <owner>:<branch>', async () => {
    const { r, ops, write, read } = setup();
    write({ auth: true, repo: { nameWithOwner: 'me/app', isFork: true, parent: { name: 'app', owner: { login: 'acme' } } }, prs: [] });
    const tid = await reviewTask(r);
    const branch = r.svc.getTask(tid).frontmatter.branch!;
    const row = await ops.openPr(r.pid, tid);
    expect(row).toMatchObject({ repo: 'acme/app', headRef: `me:${branch}` });
    expect(read().calls!.find((c) => c.args[1] === 'create')!.args).toEqual(expect.arrayContaining(['--repo', 'acme/app', '--head', `me:${branch}`]));
  });

  it('Update PR appends an update; after Undo the push uses --force-with-lease; a remote that moved is refused', async () => {
    const { r, ops, bare, read, root } = setup();
    const tid = await reviewTask(r);
    await ops.openPr(r.pid, tid);
    await anotherTurn(r, tid);
    const tip2 = tipOf(r, tid);
    let row = await ops.updatePr(r.pid, tid);
    expect(row.headSha).toBe(tip2);
    expect(gitIn(bare, 'rev-parse', `refs/heads/${row.headRef}`)).toBe(tip2);
    let pr = read().prs![0]!;
    expect(pr.edits).toBe(1);
    expect(pr.body).toMatch(/## Update \d{4}-\d{2}-\d{2}/);
    expect(pr.body).toMatch(/Turn 2: done/);
    // undo rewrites the branch → force-with-lease against the last pushed sha
    await r.orch.undoTurn(r.pid, tid);
    const tip1 = tipOf(r, tid);
    expect(tip1).not.toBe(tip2);
    row = await ops.updatePr(r.pid, tid);
    expect(gitIn(bare, 'rev-parse', `refs/heads/${row.headRef}`)).toBe(tip1);
    pr = read().prs![0]!;
    expect(pr.body).toMatch(/branch was rewritten/);
    // someone else pushes to the PR branch → refused, pr_head_sha unchanged
    gitIn(root, 'push', '-q', '--force', bare.replace(/\\/g, '/'), `main:refs/heads/${row.headRef}`);
    await anotherTurn(r, tid);
    await expect(ops.updatePr(r.pid, tid)).rejects.toMatchObject({ code: 'remote_moved' });
    expect(r.store.getPr(r.pid, tid)!.headSha).toBe(tip1);
  });

  it('merge-block applies to every PR push', async () => {
    const { r, ops } = setup({ spec: true });
    const tid = await reviewTask(r);
    await expect(ops.openPr(r.pid, tid)).rejects.toMatchObject({ code: 'merge_blocked' });
  });
});

describe('A3 PR-merged detection (R9-10, R2-9, R9-7)', () => {
  it('merged with the pushed head into the target → pr_merged → done, worktree removed, branch deleted, "behind origin" note; polling is batched per repo', async () => {
    const { r, ops, read, write, root } = setup();
    const t1 = await reviewTask(r, 'One');
    const t2 = await reviewTask(r, 'Two');
    await ops.openPr(r.pid, t1);
    await ops.openPr(r.pid, t2);
    const s = read();
    const tip1 = tipOf(r, t1);
    s.prs![0] = { ...s.prs![0]!, state: 'MERGED', headRefOid: tip1, mergeCommit: { oid: 'f'.repeat(40) } };
    s.prs![1] = { ...s.prs![1]!, state: 'CLOSED', headRefOid: tipOf(r, t2) };
    write(s);
    const before = read().calls!.length;
    await ops.pollPrs();
    const listCalls = read().calls!.slice(before).filter((c) => c.args[0] === 'pr' && c.args[1] === 'list');
    expect(listCalls).toHaveLength(1);
    expect(r.svc.getTask(t1).frontmatter.status).toBe('done');
    expect(r.store.getPr(r.pid, t1)).toMatchObject({ state: 'merged', mergedSha: 'f'.repeat(40) });
    expect(r.store.getWorktree(r.pid, t1)).toBeUndefined();
    expect(gitIn(root, 'branch', '--list', `specboard/${t1}-one`)).toBe('');
    expect(r.store.statusLines(r.pid).get(t1)).toMatch(/behind origin/);
    // closed without merge: a note, no transition
    expect(r.svc.getTask(t2).frontmatter.status).toBe('review');
    expect(r.store.getPr(r.pid, t2)).toMatchObject({ state: 'closed' });
    expect(r.store.statusLines(r.pid).get(t2)).toMatch(/closed without merging/);
  });

  it('a merged head older than the branch tip keeps the status with a needs-you error (R2-9); a merge into another base does not count', async () => {
    const { r, ops, read, write } = setup();
    const t1 = await reviewTask(r, 'Stale');
    await ops.openPr(r.pid, t1);
    const pushed = tipOf(r, t1);
    await anotherTurn(r, t1);
    const t2 = await reviewTask(r, 'Elsewhere');
    await ops.openPr(r.pid, t2);
    const s = read();
    s.prs![0] = { ...s.prs![0]!, state: 'MERGED', headRefOid: pushed };
    s.prs![1] = { ...s.prs![1]!, state: 'MERGED', headRefOid: tipOf(r, t2), baseRefName: 'develop' };
    write(s);
    await ops.pollPrs();
    expect(r.svc.getTask(t1).frontmatter.status).toBe('review');
    const flag = r.store.openNeedsYou(r.pid).find((n) => n.entityId === t1 && n.reason === 'error')!;
    expect(flag.detail).toMatch(/PR #1 merged; 1 newer commit is not on main/);
    expect(r.svc.getTask(t2).frontmatter.status).toBe('review');
    expect(r.store.openNeedsYou(r.pid).find((n) => n.entityId === t2 && n.reason === 'error')!.detail).toMatch(/merged into develop, not main/);
    // the branch is never deleted in the R2-9 case
    await expect(ops.cleanupTask(r.pid, t1, { deleteBranch: true })).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('a merged range that touches spec/ raises needs-you error instead of Done (R9-7)', async () => {
    const { r, ops, write } = setup({ spec: true });
    const tid = await reviewTask(r);
    const tip = tipOf(r, tid);
    // the PR was opened outside the merge-block (e.g. by hand); Specboard only tracks it
    r.store.upsertPr({ projectId: r.pid, taskId: tid, number: 7, url: 'https://github.com/acme/app/pull/7', repo: 'acme/app', host: 'github.com', headRef: 'x', base: 'main', headSha: tip, state: 'open', body: '{}' });
    write({ auth: true, prs: Array.from({ length: 7 }, (_, i) => ({ number: i + 1, state: i === 6 ? 'MERGED' : 'OPEN', headRefOid: tip, baseRefName: 'main', mergeCommit: null, head: 'x', body: '', title: '' })) });
    await ops.pollPrs();
    expect(r.svc.getTask(tid).frontmatter.status).toBe('review');
    expect(r.store.openNeedsYou(r.pid).find((n) => n.entityId === tid && n.reason === 'error')!.detail).toMatch(/touch spec\/overview\.md/);
  });
});

describe('R9-12 PR body', () => {
  it('neutralizes mentions and closing keywords; caps at 60,000 chars by truncating old updates first', () => {
    expect(neutralize('thanks @bob, closes #3 and Fixes acme/app#4; email a@b.c')).toBe('thanks @​bob, closes​ #3 and Fixes​ acme/app#4; email a@b.c');
    const big = 'x'.repeat(9000);
    const body = buildPrBody({
      taskId: 'TASK-001',
      title: 'T',
      asked: 'ask',
      plan: 'plan',
      summary: 's',
      commits: ['abc1234 TASK-001: one'],
      specLinks: [],
      updates: Array.from({ length: 20 }, (_, i) => updateSection(`2026-01-${String(i + 1).padStart(2, '0')}`, [`c${i}`], `${i}:${big}`)),
    });
    expect(body.length).toBeLessThanOrEqual(PR_BODY_MAX);
    expect(body.includes('_(older updates truncated)_')).toBe(true);
    expect(body.includes('2026-01-20')).toBe(true); // the newest update is kept
    expect(body.includes('2026-01-01')).toBe(false);
    expect(body.trimEnd().endsWith('Specboard-Task: TASK-001')).toBe(true);
  });
});

// m4-contracts §4, §9, R2-10, R4-7: commit per turn in the task worktree.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { GateRunner, activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

let rt: Runtime | null = null;
afterEach(async () => {
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
    await sleep(20);
  }
  rt = null;
  cleanupDirs();
});

function setup() {
  const root = makeGitRepo({ init: true });
  const runner = new GateRunner();
  rt = makeRuntime(runner, { root, worktrees: true });
  return { runner, r: rt, root };
}

function startTask(r: Runtime, title: string): string {
  const rid = activeRequest(r.svc);
  const tid = r.svc.createTask('user', { request: rid, title, plan_first: false }).frontmatter.id;
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
  return tid;
}

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const log = (dir: string) => gitIn(dir, 'log', '--format=%s', '-5').split(/\r?\n/);

describe('commit per turn', () => {
  it('commits "<TASK-id>: <summary first line>" and records commit_before / commit_after', async () => {
    const { runner, r } = setup();
    const tid = startTask(r, 'Write a file');
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    expect(cwd).toBe(path.join(r.home, 'worktrees', r.pid, tid));
    const before = gitIn(cwd, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hi\n');
    const long = 'Added hello.txt with a greeting that is deliberately much longer than seventy-two characters in total\n\nDetails follow.';
    runner.sessions[0]!.endTurn({ summary: long });
    await waitFor(() => status(r, tid) === 'review', 'review');
    const turn = r.store.turnsForEntity(r.pid, tid)[0]!;
    expect(turn.commitBefore).toBe(before);
    expect(turn.commitAfter).toBe(gitIn(cwd, 'rev-parse', 'HEAD'));
    expect(turn.commitAfter).not.toBe(before);
    const subject = log(cwd)[0]!;
    expect(subject.startsWith(`${tid}: Added hello.txt`)).toBe(true);
    expect(subject.length).toBe(`${tid}: `.length + 72);
    expect(gitIn(cwd, 'status', '--porcelain')).toBe('');
  });

  it('nothing staged → no commit, commit_after = commit_before; "turn <n>" when the summary is empty', async () => {
    const { runner, r } = setup();
    const tid = startTask(r, 'No changes');
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    const before = gitIn(cwd, 'rev-parse', 'HEAD');
    runner.sessions[0]!.endTurn({ summary: 'Looked around' });
    await waitFor(() => status(r, tid) === 'review', 'review');
    const t1 = r.store.turnsForEntity(r.pid, tid)[0]!;
    expect(t1.commitAfter).toBe(before);
    expect(gitIn(cwd, 'rev-parse', 'HEAD')).toBe(before);

    await r.orch.idle();
    await r.orch.sendMessage(r.pid, tid, 'now change something');
    await waitFor(() => runner.sessions.length === 2, 'second session');
    fs.writeFileSync(path.join(cwd, 'x.txt'), 'x');
    runner.sessions[1]!.endTurn({ summary: '' });
    await waitFor(() => status(r, tid) === 'review' && r.store.turnsForEntity(r.pid, tid).length === 2 && !!r.store.turnsForEntity(r.pid, tid)[1]!.endedAt, 'review 2');
    expect(log(cwd)[0]).toBe(`${tid}: turn 1`);
    expect(r.store.turnsForEntity(r.pid, tid)[1]!.commitBefore).toBe(before);
  });

  it('changes under spec/ are committed with a merge-block warning', async () => {
    const { runner, r } = setup();
    const tid = startTask(r, 'Touch spec');
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    fs.writeFileSync(path.join(cwd, 'spec', 'sneaky.md'), '# x\n');
    runner.sessions[0]!.endTurn({ summary: 'Edited the spec' });
    await waitFor(() => status(r, tid) === 'review', 'review');
    expect(gitIn(cwd, 'show', '--name-only', '--format=', 'HEAD')).toContain('spec/sneaky.md');
    const warn = r.store.messagesFor(r.pid, tid).find((m) => /Merge will be blocked: this branch changes spec\//.test(String((m.content as { text?: string }).text)));
    expect(warn).toBeTruthy();
  });

  it('an errored turn is committed with " (error)" and stays in its status (R4-7)', async () => {
    const { runner, r } = setup();
    const tid = startTask(r, 'Fails');
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    fs.writeFileSync(path.join(cwd, 'partial.txt'), 'half');
    runner.sessions[0]!.endTurn({ summary: 'API error', isError: true });
    await waitFor(() => r.store.turnsForEntity(r.pid, tid)[0]?.status === 'error', 'error turn');
    await waitFor(() => !r.orch.runningCount(), 'released');
    expect(log(cwd)[0]).toBe(`${tid}: API error (error)`);
    expect(status(r, tid)).toBe('in_progress');
    expect(r.store.turnsForEntity(r.pid, tid)[0]!.commitAfter).toBe(gitIn(cwd, 'rev-parse', 'HEAD'));
  });

  it('a stopped (interrupted) turn is committed with " (interrupted)" (R4-7)', async () => {
    const { runner, r } = setup();
    const tid = startTask(r, 'Stopped');
    await waitFor(() => runner.sessions.length === 1, 'session');
    const cwd = runner.sessions[0]!.opts.cwd;
    fs.writeFileSync(path.join(cwd, 'wip.txt'), 'wip');
    expect(r.svc.taskEvent('user', tid, { type: 'stop' }).ok).toBe(true);
    await r.orch.stop(r.pid, tid);
    expect(log(cwd)[0]).toBe(`${tid}: turn 1 (interrupted)`);
    const t = r.store.turnsForEntity(r.pid, tid)[0]!;
    expect(t.status).toBe('interrupted');
    expect(t.commitAfter).toBe(gitIn(cwd, 'rev-parse', 'HEAD'));
  });
});

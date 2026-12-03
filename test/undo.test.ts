// m4-contracts §6, §9, R4-7, R4-8: undo turn (git reset + conversation rewind wiring).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { messageUuid } from '../src/agent/types.js';
import { UNDO_NOTE } from '../src/orchestrator/orchestrator.js';
import { GateRunner, activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';
import { startServer } from '../src/server/start.js';
import { tmpHome } from './helpers.js';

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

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;

/** Two implementer turns in one Claude session (gate-1): a.txt, then b.txt; the task is in review. */
async function twoTurns() {
  const root = makeGitRepo({ init: true });
  const runner = new GateRunner();
  rt = makeRuntime(runner, { root, worktrees: true });
  const r = rt;
  const rid = activeRequest(r.svc);
  const tid = r.svc.createTask('user', { request: rid, title: 'Undoable', plan_first: false }).frontmatter.id;
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
  await waitFor(() => runner.sessions.length === 1, 'session 1');
  const cwd = runner.sessions[0]!.opts.cwd;
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'a');
  runner.sessions[0]!.endTurn({ summary: 'Wrote a', lastMessageId: 'asst-1' });
  await waitFor(() => status(r, tid) === 'review', 'review 1');
  await r.orch.idle();
  await r.orch.sendMessage(r.pid, tid, 'also write b');
  await waitFor(() => runner.sessions.length === 2, 'session 2');
  expect(runner.started[1]!.resumeSessionId).toBe('gate-1');
  fs.writeFileSync(path.join(cwd, 'b.txt'), 'b');
  runner.sessions[1]!.push({ type: 'text', text: 'Writing b.txt' });
  runner.sessions[1]!.endTurn({ summary: 'Wrote b', lastMessageId: 'asst-2' });
  await waitFor(() => status(r, tid) === 'review' && !r.orch.runningCount(), 'review 2');
  await r.orch.idle();
  return { runner, r, tid, cwd };
}

describe('undo turn', () => {
  it('resets the worktree to commit_before, marks the turn undone, and the next launch rewinds to the previous turn', async () => {
    const { runner, r, tid, cwd } = await twoTurns();
    const turns = r.store.turnsForEntity(r.pid, tid);
    expect(turns.map((t) => t.status)).toEqual(['done', 'done']);
    const replyMsg = r.store.messagesFor(r.pid, tid).find((m) => m.role === 'user' && (m.content as { text: string }).text === 'also write b')!;
    expect(turns[1]!.firstUserUuid).toBe(messageUuid(replyMsg.id));

    const res = await r.orch.undoTurn(r.pid, tid);
    expect(res).toMatchObject({ turnId: turns[1]!.id, resetTo: turns[1]!.commitBefore, rewind: 'resume_at' });
    expect(fs.existsSync(path.join(cwd, 'b.txt'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'a.txt'))).toBe(true);
    expect(gitIn(cwd, 'rev-parse', 'HEAD')).toBe(turns[1]!.commitBefore);
    expect(r.store.getTurn(turns[1]!.id)!.status).toBe('undone');
    expect(status(r, tid)).toBe('review');
    expect(r.store.latestSessionFor(r.pid, tid)).toMatchObject({ resumeAt: 'asst-1', dropTurnUuid: messageUuid(replyMsg.id) });
    // its messages stay visible
    expect(r.store.messagesFor(r.pid, tid).some((m) => m.turnId === turns[1]!.id)).toBe(true);

    await r.orch.sendMessage(r.pid, tid, 'try b differently');
    await waitFor(() => runner.sessions.length === 3, 'session 3');
    expect(runner.started[2]).toMatchObject({ resumeSessionId: 'gate-1', resumeAtMessageId: 'asst-1', resumeDropsTurn: messageUuid(replyMsg.id) });
    // consumed on the session event
    await waitFor(() => r.store.latestSessionFor(r.pid, tid)!.resumeAt === null, 'rewind cleared');
    runner.sessions[2]!.endTurn({ summary: 'Wrote b2' });
    await waitFor(() => status(r, tid) === 'review' && !r.orch.runningCount(), 'review 3');
  });

  it('repeated undos walk back one turn each; with no earlier turn the next launch starts fresh with a recap', async () => {
    const { runner, r, tid, cwd } = await twoTurns();
    await r.orch.undoTurn(r.pid, tid);
    const second = await r.orch.undoTurn(r.pid, tid);
    expect(second.rewind).toBe('recap');
    expect(fs.existsSync(path.join(cwd, 'a.txt'))).toBe(false);
    expect(r.store.turnsForEntity(r.pid, tid).map((t) => t.status)).toEqual(['undone', 'undone']);
    await expect(r.orch.undoTurn(r.pid, tid)).rejects.toMatchObject({ code: 'nothing_to_undo' });

    await r.orch.sendMessage(r.pid, tid, 'start over');
    await waitFor(() => runner.sessions.length === 3, 'session 3');
    expect(runner.started[2]!.resumeSessionId).toBeUndefined();
    expect(runner.started[2]!.prompt).toContain(UNDO_NOTE);
    expect(runner.started[2]!.prompt).toContain('start over');
    expect(runner.started[2]!.prompt).toContain('Undoable');
    runner.sessions[2]!.endTurn();
    await waitFor(() => status(r, tid) === 'review' && !r.orch.runningCount(), 'review');
  });

  it('is refused while a session is running (busy) and when the worktree is dirty', async () => {
    const { runner, r, tid, cwd } = await twoTurns();
    fs.writeFileSync(path.join(cwd, 'uncommitted.txt'), 'u');
    await expect(r.orch.undoTurn(r.pid, tid)).rejects.toMatchObject({ code: 'dirty_worktree' });
    fs.rmSync(path.join(cwd, 'uncommitted.txt'));

    await r.orch.sendMessage(r.pid, tid, 'keep going');
    await waitFor(() => runner.sessions.length === 3, 'running');
    await expect(r.orch.undoTurn(r.pid, tid)).rejects.toMatchObject({ code: 'busy' });
    runner.sessions[2]!.endTurn();
    await waitFor(() => status(r, tid) === 'review' && !r.orch.runningCount(), 'review');
  });

  it('POST /undo-turn maps errors to 409', async () => {
    const home = tmpHome();
    const root = makeGitRepo({ init: true });
    const runner = new GateRunner();
    const srv = await startServer({ home, port: 0, runner, noLock: true, commitDelayMs: 0 });
    try {
      const p = srv.registry.add(root);
      const svc = srv.registry.get(p.id);
      const rid = activeRequest(svc);
      const tid = svc.createTask('user', { request: rid, title: 'Not yet', plan_first: false }).frontmatter.id;
      const res = await srv.app.inject({
        method: 'POST',
        url: `/api/projects/${p.id}/tasks/${tid}/undo-turn`,
        headers: { host: `127.0.0.1:${srv.port}`, authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' },
        payload: {},
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'invalid_transition' });
    } finally {
      await srv.close();
    }
  });
});

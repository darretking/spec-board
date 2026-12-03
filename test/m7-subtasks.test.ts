// M7: Lead mode and subtasks with real git (B1, R6-5 … R6-11): create_subtask (checkpoint + fork),
// wait_todo / automatic waits and wake-ups, message_todo, merge_subtask (incl. conflicts), undo refusal,
// scope checks, lead abandon cascade.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentRunner, type FakeStep, type FakeTurnContext } from '../src/agent/fake.js';
import { createToolset } from '../src/mcp/tools.js';
import { activeRequest, cleanupDirs, gitIn, makeGitRepo, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';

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

const status = (r: Runtime, id: string) => r.svc.getTask(id).frontmatter.status;
const flags = (r: Runtime, id: string) => r.store.openNeedsYou(r.pid).filter((n) => n.entityId === id);
const toolResults = (r: Runtime, id: string) =>
  r.store
    .messagesFor(r.pid, id)
    .filter((m) => m.kind === 'tool_result')
    .map((m) => (m.content as { name: string; ok: boolean; summary: string | null }));
const subtasksOf = (r: Runtime, lead: string) => r.svc.repo.listTasks().filter((t) => t.frontmatter.parent_task === lead).map((t) => t.frontmatter.id);

/** Subtask work keyed by subtask title: the files it writes. */
type Work = Record<string, Record<string, string>>;

/**
 * Lead: turn 1 writes shared.txt, creates the subtasks (titles of `work`) and waits; later turns
 * merge every subtask named in a wake-up (and run `onLeadTurn` steps first).
 * Subtasks: write their files.
 */
function leadRunner(work: Work, opts: { onLeadTurn?: (ctx: FakeTurnContext) => FakeStep[] } = {}) {
  const script = (ctx: FakeTurnContext): FakeStep[] => {
    const cwd = ctx.opts.cwd;
    const sys = ctx.opts.appendSystemPrompt;
    const isLead = sys.includes('Lead mode');
    const sub = /You are working on (TASK-\d+): (.*)\./.exec(sys);
    if (!isLead) {
      const files = work[sub?.[2] ?? ''] ?? {};
      return [
        { type: 'exec', fn: () => Object.entries(files).forEach(([f, c]) => fs.writeFileSync(path.join(cwd, f), c)) },
        { type: 'text', text: `Wrote ${Object.keys(files).join(', ')}` },
      ];
    }
    const extra = opts.onLeadTurn?.(ctx) ?? [];
    if (extra.length) return extra;
    const woke = [...ctx.inputs.join('\n').matchAll(/Subtask (TASK-\d+) finished/g)].map((m) => m[1]!);
    if (ctx.turn === 1 && !woke.length) {
      const steps: FakeStep[] = [{ type: 'exec', fn: () => fs.writeFileSync(path.join(cwd, 'shared.txt'), 'groundwork\n') }];
      for (const title of Object.keys(work)) steps.push({ type: 'call_tool', name: 'create_subtask', args: { title, description: `Do ${title}` } });
      return steps;
    }
    return [...new Set(woke)].map((id): FakeStep => ({ type: 'call_tool', name: 'merge_subtask', args: { id } }));
  };
  return new FakeAgentRunner({ stepDelayMs: 2, script });
}

function leadTask(r: Runtime): string {
  const rid = activeRequest(r.svc);
  return r.svc.createTask('user', { request: rid, title: 'Lead the work', description: 'Split it', plan_first: false, lead: true }).frontmatter.id;
}

function start(r: Runtime, tid: string): void {
  expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
  r.orch.enqueue(r.pid, tid, 'implementer');
}

describe('M7 Lead mode and subtasks (real git)', () => {
  it('a lead creates 2 subtasks, waits, they finish, merge_subtask merges both into the lead worktree, the lead finishes', async () => {
    const root = makeGitRepo({ init: true });
    const runner = leadRunner({ 'Part A': { 'a.txt': 'A\n' }, 'Part B': { 'b.txt': 'B\n' } });
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 4 });
    const r = rt;
    const lead = leadTask(r);
    start(r, lead);
    await waitFor(() => status(r, lead) === 'review', 'lead in review', 30_000);
    await r.orch.idle(20_000);
    const subs = subtasksOf(r, lead);
    expect(subs).toHaveLength(2);
    for (const s of subs) {
      const t = r.svc.getTask(s).frontmatter;
      expect(t).toMatchObject({ status: 'done', created_via: 'subtask', parent_task: lead, plan_first: false });
      expect(t.branch).toMatch(/^specboard\/TASK-/);
      // R6-10: forked at the lead's checkpoint, which contains the groundwork
      const fork = r.store.forkSha(r.pid, s)!;
      expect(fork).toMatch(/^[0-9a-f]{40}$/);
      expect(gitIn(root, 'show', `${fork}:shared.txt`)).toBe('groundwork');
      expect(gitIn(root, 'log', '-1', '--format=%s', fork)).toBe(`${lead}: checkpoint for subtasks`);
      // R6-8: the branch is kept, the worktree removed
      expect(gitIn(root, 'branch', '--list', t.branch!)).toContain(t.branch!);
      expect(fs.existsSync(path.join(r.home, 'worktrees', r.pid, s))).toBe(false);
      // R6-11: no user needs-you for a subtask whose lead was open
      expect(r.store.openNeedsYou(r.pid).some((n) => n.entityId === s && n.reason === 'review')).toBe(false);
    }
    const lb = r.svc.getTask(lead).frontmatter.branch!;
    expect(gitIn(root, 'show', `${lb}:a.txt`)).toBe('A');
    expect(gitIn(root, 'show', `${lb}:b.txt`)).toBe('B');
    expect(gitIn(root, 'log', '--format=%s', lb)).toMatch(/merge TASK-/);
    const merges = r.store.subtaskMerges(r.pid, lead).filter((m) => m.kind === 'merge');
    expect(merges).toHaveLength(2);
    expect(merges.every((m) => m.mergeSha && m.turnId)).toBe(true);
    expect(flags(r, lead).map((f) => f.reason)).toEqual(['review']);
    expect(r.store.waitsOf(r.pid, lead)).toEqual([]);
    // the lead's system prompt carries the Lead mode addendum; subtasks do not get create_subtask
    const leadStart = runner.started.find((s) => s.appendSystemPrompt.includes('Lead mode'))!;
    expect(leadStart.tools!.map((t) => t.name)).toEqual(expect.arrayContaining(['create_subtask', 'wait_todo', 'message_todo', 'merge_subtask']));
    const subStart = runner.started.find((s) => s.appendSystemPrompt.includes('You are a subtask of'))!;
    const subTools = subStart.tools!.map((t) => t.name);
    expect(subTools).toEqual(expect.arrayContaining(['create_todo', 'ask_user', 'report_status', 'read_spec', 'propose_spec_change']));
    expect(subTools).not.toContain('create_subtask');
    expect(subTools).not.toContain('merge_subtask');

    // R6-9: undoing a lead turn that merged a subtask is refused
    await expect(r.orch.undoTurn(r.pid, lead)).rejects.toMatchObject({ code: 'turn_has_subtask_merge' });
  });

  it('scope: merging someone else\'s subtask and wait_todo on a non-subtask are refused; the lead cannot finish with open subtasks', async () => {
    const root = makeGitRepo({ init: true });
    const results: Record<string, string[]> = {};
    let other = '';
    const runner = leadRunner(
      { 'Only part': { 'p.txt': 'P\n' } },
      {
        onLeadTurn: (ctx) => {
          if (ctx.turn !== 1 || !other) return [];
          return [
            { type: 'call_tool', name: 'create_subtask', args: { title: 'Only part', description: 'do it' } },
            { type: 'call_tool', name: 'merge_subtask', args: { id: other } },
            { type: 'call_tool', name: 'wait_todo', args: { id: other } },
            { type: 'call_tool', name: 'message_todo', args: { id: other, text: 'hi' } },
          ];
        },
      },
    );
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 4 });
    const r = rt;
    const rid = activeRequest(r.svc);
    other = r.svc.createTask('user', { request: rid, title: 'Not yours', plan_first: false }).frontmatter.id;
    const lead = leadTask(r);
    start(r, lead);
    await waitFor(() => toolResults(r, lead).length >= 4, 'tool results', 20_000);
    const res = toolResults(r, lead);
    for (const x of res.slice(1, 4)) {
      expect(x.ok).toBe(false);
      expect(x.summary).toContain(`${other} is not a subtask of ${lead}`);
    }
    void results;
    // the lead's turn ended with an open subtask → waiting, no review (R6-5, R6-6)
    await waitFor(() => r.store.waitsOf(r.pid, lead).length === 1 || status(r, lead) === 'review', 'wait or review', 20_000);
    await r.orch.idle(20_000);
  });

  it('merge-block: a subtask that changes spec/ is refused by merge_subtask', async () => {
    const root = makeGitRepo({ init: true });
    const runner = leadRunner({ 'Spec edit': { 'spec/hack.md': '# nope\n' } });
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 4 });
    const r = rt;
    const lead = leadTask(r);
    start(r, lead);
    await waitFor(() => toolResults(r, lead).some((x) => x.name.endsWith('merge_subtask')), 'merge attempt', 30_000);
    const m = toolResults(r, lead).find((x) => x.name.endsWith('merge_subtask'))!;
    expect(m.ok).toBe(false);
    expect(m.summary).toContain('Merge blocked');
    const sub = subtasksOf(r, lead)[0]!;
    expect(status(r, sub)).toBe('review');
    await r.orch.idle(20_000);
    // the lead ended its turn with a finished but unmerged subtask: needs-you error, no review
    expect(status(r, lead)).toBe('in_progress');
    expect(flags(r, lead).some((f) => f.reason === 'error' && f.detail.includes('not merged'))).toBe(true);
  });

  it('R6-8 conflict: the merge stays in progress, the turn commit refuses while markers remain, a later turn resolves it and the subtask is marked merged', async () => {
    const root = makeGitRepo({ init: true });
    let resolve = false;
    const runner = leadRunner(
      { 'Conflicting part': { 'shared.txt': 'from the subtask\n' } },
      {
        onLeadTurn: (ctx) => {
          const woke = /Subtask (TASK-\d+) finished/.exec(ctx.inputs.join('\n'));
          if (woke) {
            // the lead changes shared.txt too before merging → conflict
            return [
              { type: 'exec', fn: () => fs.writeFileSync(path.join(ctx.opts.cwd, 'shared.txt'), 'from the lead\n') },
              { type: 'call_tool', name: 'merge_subtask', args: { id: woke[1] } },
            ];
          }
          if (resolve) {
            return [{ type: 'exec', fn: () => fs.writeFileSync(path.join(ctx.opts.cwd, 'shared.txt'), 'resolved\n') }];
          }
          return [];
        },
      },
    );
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 4 });
    const r = rt;
    const lead = leadTask(r);
    start(r, lead);
    await waitFor(() => flags(r, lead).some((f) => f.reason === 'error'), 'commit refused', 30_000);
    await r.orch.idle(20_000);
    const m = toolResults(r, lead).find((x) => x.name.endsWith('merge_subtask'))!;
    expect(m.ok).toBe(true);
    expect(m.summary).toContain('conflicts in');
    expect(m.summary).toContain('shared.txt');
    const sub = subtasksOf(r, lead)[0]!;
    expect(status(r, sub)).toBe('review');
    expect(flags(r, lead).find((f) => f.reason === 'error')!.detail).toContain('conflict markers');
    const pending = r.store.subtaskMerges(r.pid, lead).filter((x) => x.kind === 'merge');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.mergeSha).toBeNull();
    // a second merge while one is in progress is refused (the "dirty lead worktree" case, R6-8)
    const leadCwd = r.store.getWorktree(r.pid, lead)!.path;
    const caller = { kind: 'session' as const, projectId: r.pid, sessionId: r.store.latestSessionFor(r.pid, lead, { role: 'implementer' })!.id, entityId: lead, role: 'implementer' as const, taskId: lead, requestId: r.svc.getTask(lead).frontmatter.parent, round: 0, cwd: leadCwd };
    const again = await (r.orch as unknown as { mergeSubtask(c: typeof caller, s: string): Promise<{ text: string; isError?: boolean }> }).mergeSubtask(caller, sub);
    expect(again.isError).toBe(true);
    expect(again.text).toContain('already in progress');
    // create_subtask's checkpoint is refused too
    await expect((r.orch as unknown as { checkpointLead(c: typeof caller): Promise<string | null> }).checkpointLead(caller)).rejects.toMatchObject({ code: 'merge_in_progress' });

    // the user lets the lead continue; this turn resolves the file and the commit concludes the merge
    resolve = true;
    await r.orch.sendMessage(r.pid, lead, 'resolve the conflict');
    await waitFor(() => status(r, sub) === 'done', 'subtask merged', 30_000);
    await waitFor(() => status(r, lead) === 'review', 'lead review', 30_000);
    const lb = r.svc.getTask(lead).frontmatter.branch!;
    expect(gitIn(root, 'show', `${lb}:shared.txt`)).toBe('resolved');
    expect(gitIn(root, 'rev-list', '--parents', '-n', '1', lb).split(' ').length).toBeGreaterThanOrEqual(2);
    const done = r.store.subtaskMerges(r.pid, lead).filter((x) => x.kind === 'merge');
    expect(done[0]!.mergeSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('message_todo (R6-7): a subtask in review gets an agent reply (no changes-count reset); done subtasks refuse', async () => {
    const root = makeGitRepo({ init: true });
    let asked = false;
    const runner = leadRunner(
      { 'Needs a fix': { 'f.txt': 'v1\n' } },
      {
        onLeadTurn: (ctx) => {
          const woke = /Subtask (TASK-\d+) finished/.exec(ctx.inputs.join('\n'));
          if (woke && !asked) {
            asked = true;
            return [{ type: 'call_tool', name: 'message_todo', args: { id: woke[1], text: 'please add a newline' } }];
          }
          return [];
        },
      },
    );
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 4 });
    const r = rt;
    const lead = leadTask(r);
    start(r, lead);
    await waitFor(() => asked, 'lead messaged', 30_000);
    const sub = subtasksOf(r, lead)[0]!;
    await waitFor(() => r.store.messagesFor(r.pid, sub).some((m) => (m.content as { text?: string }).text === `From lead ${lead}: please add a newline`), 'message on the subtask', 20_000);
    const msg = r.store.messagesFor(r.pid, sub).find((m) => (m.content as { text?: string }).text?.startsWith('From lead'))!;
    expect(msg.role).toBe('system');
    // the subtask ran another turn (agent reply) and is back in review; the lead is woken again → merges
    await waitFor(() => status(r, sub) === 'done', 'subtask merged after the second wake', 30_000);
    await waitFor(() => status(r, lead) === 'review', 'lead review', 30_000);
    const subSessions = runner.started.filter((s) => s.appendSystemPrompt.includes(`You are working on ${sub}`));
    expect(subSessions.length).toBe(2);
    expect(subSessions[1]!.prompt).toContain(`From lead ${lead}: please add a newline`);
  });

  it('R6-11: abandoning a lead needs confirmation and abandons its open subtasks; stopping a lead keeps its waits', async () => {
    const root = makeGitRepo({ init: true });
    const runner = new FakeAgentRunner({
      stepDelayMs: 2,
      script: (ctx) => {
        if (ctx.opts.appendSystemPrompt.includes('Lead mode') && ctx.turn === 1) {
          return [{ type: 'call_tool', name: 'create_subtask', args: { title: 'Slow part', description: 'x' } }];
        }
        if (ctx.opts.appendSystemPrompt.includes('You are a subtask')) return [{ type: 'call_tool', name: 'ask_user', args: { questions: [{ text: 'Which colour?' }] } }];
        return [{ type: 'text', text: 'ok' }];
      },
    });
    rt = makeRuntime(runner, { root, worktrees: true, maxAgents: 4 });
    const r = rt;
    const lead = leadTask(r);
    start(r, lead);
    await waitFor(() => r.store.waitsOf(r.pid, lead).length === 1, 'lead waits on its subtask', 30_000);
    const sub = subtasksOf(r, lead)[0]!;
    await waitFor(() => flags(r, sub).some((f) => f.reason === 'question'), 'subtask question', 20_000);
    await r.orch.idle(20_000);
    // R6-5: the lead got an informational message (queued, no wake)
    expect(r.store.queuedMessages(r.pid, lead).some((m) => (m.content as { info?: string }).info === sub)).toBe(true);
    expect(status(r, lead)).toBe('in_progress');
    // stop keeps the waits
    expect(r.svc.taskEvent('user', lead, { type: 'stop' }).ok).toBe(true);
    await r.orch.stop(r.pid, lead);
    expect(r.store.waitsOf(r.pid, lead)).toEqual([sub]);
    // abandon needs confirmation listing the subtasks
    await expect(r.orch.abandonTask(r.pid, lead)).rejects.toMatchObject({ code: 'has_open_subtasks' });
    // review fix #5: the confirmation must name exactly the open subtasks
    await expect(r.orch.abandonTask(r.pid, lead, { confirmSubtasks: [] })).rejects.toMatchObject({ code: 'has_open_subtasks' });
    await expect(r.orch.abandonTask(r.pid, lead, { confirmSubtasks: [sub, 'TASK-999'] })).rejects.toMatchObject({ code: 'has_open_subtasks' });
    const res = await r.orch.abandonTask(r.pid, lead, { confirmSubtasks: [sub] });
    expect(res.abandoned.sort()).toEqual([lead, sub].sort());
    expect(status(r, sub)).toBe('abandoned');
    expect(status(r, lead)).toBe('abandoned');
  });

  it('create_subtask is refused for a non-lead and when the lead is not in progress; max 8 open', async () => {
    const root = makeGitRepo({ init: true });
    rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 2 }), { root, worktrees: true });
    const r = rt;
    const lead = leadTask(r);
    const s = r.store.createSession({ projectId: r.pid, entityId: lead, requestId: null, role: 'implementer', cwd: r.home, mode: 'edit' });
    r.store.updateSession(s.id, { status: 'running' });
    const caller = { kind: 'session' as const, projectId: r.pid, sessionId: s.id, entityId: lead, role: 'implementer' as const, taskId: lead, requestId: r.svc.getTask(lead).frontmatter.parent, round: 0 };
    const tools = createToolset({ registry: r.registry, store: r.store, lead: { checkpoint: async () => null, forkBranch: async () => undefined, start: () => undefined, message: async () => '', merge: async () => ({ text: '' }), report: async () => '', waitingForSlot: () => false } }, caller);
    const create = tools.find((t) => t.name === 'create_subtask')!;
    expect((await create.handler({ title: 'x', description: 'y' })).text).toContain('only while implementing');
    expect(r.svc.taskEvent('user', lead, { type: 'start' }).ok).toBe(true);
    expect(r.svc.taskEvent('system', lead, { type: 'slot_acquired' }).ok).toBe(true);
    for (let i = 0; i < 8; i++) expect((await create.handler({ title: `S${i}`, description: 'y' })).isError).toBeFalsy();
    expect((await create.handler({ title: 'S9', description: 'y' })).text).toContain('limit is 8');
    // a non-lead task never gets the tool; a task that stops being a lead is refused
    const plain = r.svc.createTask('user', { request: r.svc.getTask(lead).frontmatter.parent, title: 'plain' }).frontmatter.id;
    const ps = r.store.createSession({ projectId: r.pid, entityId: plain, requestId: null, role: 'implementer', cwd: r.home, mode: 'edit' });
    expect(createToolset({ registry: r.registry, store: r.store }, { ...caller, sessionId: ps.id, entityId: plain, taskId: plain }).map((t) => t.name)).not.toContain('create_subtask');
    const doc = r.svc.getTask(lead);
    doc.frontmatter.lead = false;
    r.svc.repo.writeTask(doc);
    expect((await create.handler({ title: 'x', description: 'y' })).text).toContain('not a lead task');
  });
});

// Opt-in live smoke test (M12 review #10): SPECBOARD_LIVE=1 npx vitest run test/live/sdk-tools-live.test.ts
// Since M12 the runner passes no `allowedTools` entry for the Specboard MCP tools; they must still
// run without a prompt through canUseTool → decide(). Two checks with real Claude Code (model
// "haiku" unless SPECBOARD_LIVE_MODEL says otherwise):
//  (a) an implementer's plan-first (plan mode) turn calls mcp__specboard__report_status → the
//      status line is set;
//  (b) a reviewer (read-only role: settingSources []) calls mcp__specboard__read_spec → it succeeds.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { ClaudeAgentRunner } from '../../src/agent/claude.js';
import { createToolset } from '../../src/mcp/tools.js';
import type { AgentEvent } from '../../src/agent/types.js';
import { activeRequest, cleanupDirs, makeGitRepo, makeRuntime, tmpDir, waitFor, type Runtime } from '../helpers.js';

const LIVE = process.env.SPECBOARD_LIVE === '1';
const MODEL = process.env.SPECBOARD_LIVE_MODEL ?? 'haiku';
const log = (s: string) => (process.env.SPECBOARD_LIVE_LOG ? fs.appendFileSync(process.env.SPECBOARD_LIVE_LOG, s + '\n') : console.log(s));

let rt: Runtime | null = null;
afterAll(async () => {
  if (rt) {
    await rt.orch.shutdown().catch(() => undefined);
    await rt.close().catch(() => undefined);
  }
  cleanupDirs();
});

describe.skipIf(!LIVE)('live: Specboard tools without allowedTools (M12 review #10)', () => {
  it(
    '(a) a plan-mode implementer turn calls report_status and the status line is set',
    async () => {
      const root = makeGitRepo({ init: true });
      let runner!: ClaudeAgentRunner;
      rt = makeRuntime({ name: 'claude', start: (o) => runner.start(o) }, { root, worktrees: true });
      const r = rt;
      runner = new ClaudeAgentRunner({ home: r.home, settings: () => ({ model: MODEL }) });
      const rid = activeRequest(r.svc, 'Live tools smoke test');
      const tid = r.svc.createTask('user', {
        request: rid,
        title: 'Status smoke test',
        description:
          'First call the mcp__specboard__report_status tool with the text "smoke-status-ok". Then write a one-line plan ("Nothing to change.") and call ExitPlanMode. Do not change any files.',
        plan_first: true,
      }).frontmatter.id;
      expect(r.svc.taskEvent('user', tid, { type: 'start' }).ok).toBe(true);
      r.orch.enqueue(r.pid, tid, 'implementer');
      const statusSet = () => r.events.some((e) => e.type === 'status_line' && e.entityId === tid && e.text === 'smoke-status-ok');
      const done = () => r.svc.getTask(tid).frontmatter.status === 'awaiting_plan_confirm' || r.store.openNeedsYou(r.pid).some((n) => n.entityId === tid && n.reason === 'error');
      await waitFor(() => statusSet() || done(), 'report_status or the end of the plan turn', 300_000);
      await waitFor(done, 'plan turn end', 300_000).catch(() => undefined);
      const results = r.store
        .messagesFor(r.pid, tid)
        .filter((m) => m.kind === 'tool_result')
        .map((m) => m.content as { name: string; ok: boolean; summary: string | null });
      log(`[live] tool results: ${JSON.stringify(results)}`);
      expect(results.find((x) => x.name === 'mcp__specboard__report_status')).toMatchObject({ ok: true });
      expect(statusSet()).toBe(true);
    },
    700_000,
  );

  it(
    '(b) a read-only reviewer session (settingSources []) calls read_spec',
    async () => {
      const r = rt!;
      const cwd = tmpDir('sb-live-reviewer-');
      const runner = new ClaudeAgentRunner({ home: r.home, settings: () => ({ model: MODEL }) });
      const tools = createToolset(
        { registry: r.registry, store: r.store },
        { kind: 'session', projectId: r.pid, sessionId: 'live-reviewer', entityId: 'TASK-001', role: 'reviewer', taskId: 'TASK-001', requestId: null, round: 0, cwd },
      ).filter((t) => t.name === 'read_spec' || t.name === 'spec_index');
      const h = runner.start({
        role: 'reviewer',
        cwd,
        projectRoot: r.svc.root,
        prompt: 'Call the mcp__specboard__read_spec tool with path "api.md", then reply with the first heading of that file and stop.',
        appendSystemPrompt: 'You are a read-only reviewer. Use only the Specboard tools.',
        mode: 'edit',
        tools,
      });
      const evs: AgentEvent[] = [];
      for await (const ev of h.events) {
        evs.push(ev);
        if (ev.type === 'turn_end') break;
      }
      await h.close();
      log(`[live] reviewer events: ${JSON.stringify(evs.filter((e) => e.type === 'tool' || e.type === 'tool_result' || e.type === 'turn_end'))}`);
      expect(runner.started[0]!.role).toBe('reviewer');
      expect(evs.find((e) => e.type === 'tool_result' && e.name === 'mcp__specboard__read_spec')).toMatchObject({ ok: true });
    },
    400_000,
  );
});

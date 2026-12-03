// Opt-in live check of review #2 (R9-1 "Continue as task"): SPECBOARD_LIVE=1 npx vitest run test/live/fork-live.test.ts
// A real Claude Code session is created in folder A (one tiny turn), then forked with the SDK's
// forkSession(id, {dir: A}) (ClaudeAgentRunner.fork) and resumed from a different folder B (a git
// worktree). The fork must answer about turn 1, and the source session's transcript must not grow.
// Uses the user's own Claude login and a cheap model (SPECBOARD_LIVE_MODEL, default "haiku").
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeAgentRunner } from '../../src/agent/claude.js';
import type { AgentEvent } from '../../src/agent/types.js';
import { cleanupDirs, gitIn, makeGitRepo, tmpDir, tmpHome } from '../helpers.js';

const LIVE = process.env.SPECBOARD_LIVE === '1';
const MODEL = process.env.SPECBOARD_LIVE_MODEL ?? 'haiku';

afterAll(() => cleanupDirs());

async function oneTurn(runner: ClaudeAgentRunner, opts: Parameters<ClaudeAgentRunner['start']>[0]): Promise<{ sessionId: string; text: string; isError: boolean }> {
  const h = runner.start(opts);
  let sessionId = '';
  let text = '';
  for await (const ev of h.events as AsyncIterable<AgentEvent>) {
    if (ev.type === 'session') sessionId = ev.sessionId;
    if (ev.type === 'text') text += ev.text;
    if (ev.type === 'turn_end') {
      await h.close();
      return { sessionId, text, isError: ev.isError };
    }
    if (ev.type === 'exit') break;
  }
  return { sessionId, text, isError: true };
}

describe.skipIf(!LIVE)('live fork of an outside session into another folder', () => {
  it(
    'a session from folder A, forked and resumed from worktree folder B, remembers turn 1; the source is not appended to',
    async () => {
      const home = tmpHome();
      fs.mkdirSync(path.join(home, 'secret'), { recursive: true });
      const repo = makeGitRepo(); // folder A: the user's checkout
      const projectRoot = tmpDir('sb-live-proj-'); // unrelated, so neither A nor B is "inside the checkout"
      const runner = new ClaudeAgentRunner({ home, settings: () => ({ model: MODEL }) });
      const a = await oneTurn(runner, {
        role: 'clarifier',
        cwd: repo,
        projectRoot,
        prompt: 'Remember this code word: PINEAPPLE-42. Reply with just OK.',
        appendSystemPrompt: '',
        mode: 'edit',
      });
      expect(a.isError).toBe(false);
      expect(a.sessionId).toBeTruthy();
      const sdk = await import('@anthropic-ai/claude-agent-sdk');
      const before = await sdk.getSessionInfo(a.sessionId, { dir: repo });
      expect(before).toBeTruthy();
      const sizeBefore = before!.fileSize;
      const msgsBefore = (await sdk.getSessionMessages(a.sessionId, { dir: repo })).length;

      // folder B: a git worktree of A (what Continue as task uses)
      const b = path.join(tmpDir('sb-live-wt-'), 'wt');
      gitIn(repo, 'worktree', 'add', '-q', '--detach', b);
      const forkId = await runner.fork(a.sessionId, repo);
      expect(forkId).not.toBe(a.sessionId);
      const r = await oneTurn(runner, {
        role: 'clarifier',
        cwd: b,
        projectRoot,
        prompt: 'What code word did I ask you to remember? Answer with the word only.',
        appendSystemPrompt: '',
        mode: 'edit',
        resumeSessionId: forkId,
      });
      expect(r.isError).toBe(false);
      expect(r.text).toMatch(/PINEAPPLE-42/i);
      expect(r.sessionId).not.toBe(a.sessionId);
      const after = await sdk.getSessionInfo(a.sessionId, { dir: repo });
      expect(after!.fileSize).toBe(sizeBefore);
      expect((await sdk.getSessionMessages(a.sessionId, { dir: repo })).length).toBe(msgsBefore);
    },
    240_000,
  );
});

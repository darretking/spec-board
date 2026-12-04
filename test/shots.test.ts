// Images an agent's tool returns (screenshots): parsed from the SDK's tool_result blocks, saved
// under SPECBOARD_HOME/shots/<project>/ (newest SHOTS_PER_ENTITY per entity), named in the
// tool_result message, served by GET /api/projects/:pid/shots/:file, and nothing else is served.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { FakeAgentRunner, type FakeStep } from '../src/agent/fake.js';
import { imagesOf } from '../src/agent/claude.js';
import { SHOTS_PER_ENTITY, saveShots, shotPath, shotsDir } from '../src/core/shots.js';
import { activeRequest, cleanupDirs, makeGitRepo, makeRuntime, tmpDir, waitFor, type Runtime } from './helpers.js';

const TOKEN = 'f'.repeat(64);
const HOST = '127.0.0.1:4995';
const png = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([n])]).toString('base64');

let app: FastifyInstance | null = null;
let rt: Runtime | null = null;
afterEach(async () => {
  if (app) await app.close();
  if (rt) {
    await rt.orch.idle().catch(() => undefined);
    await rt.close();
  }
  app = null;
  rt = null;
  cleanupDirs();
});

describe('imagesOf', () => {
  it('returns the base64 image blocks of a tool result and ignores the rest', () => {
    expect(imagesOf('text')).toEqual([]);
    expect(
      imagesOf([
        { type: 'text', text: 'Screenshot taken' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'image', source: { type: 'url', url: 'https://x' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } },
      ]),
    ).toEqual([{ mime: 'image/png', data: 'AAAA' }]);
  });
});

describe('saveShots / shotPath', () => {
  it('saves valid images only, keeps the newest per entity, and serves only well-formed names', () => {
    const home = tmpDir('shots-home');
    expect(saveShots(home, 'p', 'TASK-001', [{ mime: 'image/png', data: png(1) }, { mime: 'image/png', data: Buffer.from('<svg/>').toString('base64') }, { mime: 'image/svg+xml', data: png(2) }])).toHaveLength(1);
    expect(saveShots(home, 'p', '../x', [{ mime: 'image/png', data: png(3) }])).toEqual([]);
    const dir = shotsDir(home, 'p');
    // pre-seed old names so pruning has something to drop
    for (let i = 0; i < SHOTS_PER_ENTITY + 5; i++) fs.writeFileSync(path.join(dir, `TASK-001-20200101-0000${String(i).padStart(2, '0')}-0000000${i % 10}.png`), 'x');
    fs.writeFileSync(path.join(dir, 'TASK-002-20200101-000000-00000000.png'), 'x');
    const [fresh] = saveShots(home, 'p', 'TASK-001', [{ mime: 'image/png', data: png(4) }]);
    const mine = fs.readdirSync(dir).filter((f) => f.startsWith('TASK-001-'));
    expect(mine).toHaveLength(SHOTS_PER_ENTITY);
    expect(mine).toContain(fresh);
    expect(fs.existsSync(path.join(dir, 'TASK-002-20200101-000000-00000000.png'))).toBe(true);
    expect(shotPath(home, 'p', fresh!)).toBe(path.join(dir, fresh!));
    expect(shotPath(home, 'p', '../../specboard.db')).toBeNull();
    expect(shotPath(home, 'p', 'TASK-001-20990101-000000-00000000.png')).toBeNull();
  });
});

describe('a screenshot from a tool reaches the conversation', () => {
  it('the tool_result message names the saved file and the API serves it as an image', async () => {
    const script = (): FakeStep[] => [
      { type: 'tool', name: 'browser_screenshot', input: {} },
      { type: 'tool_result', name: 'browser_screenshot', ok: true, summary: 'Screenshot taken', images: [{ mime: 'image/png', data: png(9) }] },
      { type: 'text', text: 'Looks right.' },
    ];
    const root = makeGitRepo({ init: true });
    rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 0, script }), { root });
    const rid = activeRequest(rt.svc, 'Check the page');
    const tid = rt.svc.createTask('user', { request: rid, title: 'Look at it', plan_first: false }).frontmatter.id;
    rt.svc.taskEvent('user', tid, { type: 'start' });
    rt.orch.enqueue(rt.pid, tid, 'implementer');
    const msg = await waitFor(() => rt!.store.messagesFor(rt!.pid, tid).find((m) => m.kind === 'tool_result'), 'tool_result message');
    const files = (msg.content as { images?: string[] }).images ?? [];
    expect(files).toHaveLength(1);
    expect(files[0]!.startsWith(`${tid}-`)).toBe(true);
    expect(files[0]).toMatch(/^[A-Z]+-\d+-\d{8}-\d{6}-[0-9a-f]{8}\.png$/);

    app = await buildApp({ store: rt.store, bus: rt.bus, registry: rt.registry, orchestrator: rt.orch, token: TOKEN, port: () => 4995, webRoot: path.join(rt.home, 'no-web') });
    const get = (f: string, auth = true) => app!.inject({ url: `/api/projects/${rt!.pid}/shots/${encodeURIComponent(f)}`, headers: { host: HOST, ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}) } });
    const ok = await get(files[0]!);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.rawPayload.equals(Buffer.from(png(9), 'base64'))).toBe(true);
    expect((await get(files[0]!, false)).statusCode).toBe(401);
    expect((await get('../specboard.db')).statusCode).toBe(404);
  });
});

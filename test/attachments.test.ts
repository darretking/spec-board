// Images pasted into the New request dialog: saved under board/attachments/ through the JSON
// API, only when the bytes really are the claimed image type, and within the size limit.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { ATTACHMENT_MAX_BYTES, imageExt } from '../src/core/project-service.js';
import { cleanupDirs, makeGitRepo, makeRuntime, type Runtime } from './helpers.js';

const TOKEN = 'e'.repeat(64);
const HOST = '127.0.0.1:4996';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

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

async function setup() {
  const root = makeGitRepo({ init: true });
  rt = makeRuntime(new FakeAgentRunner({ stepDelayMs: 0 }), { root });
  app = await buildApp({ store: rt.store, bus: rt.bus, registry: rt.registry, orchestrator: rt.orch, token: TOKEN, port: () => 4996, webRoot: path.join(rt.home, 'no-web') });
  return { rt, app, root };
}
const post = (a: FastifyInstance, pid: string, payload: unknown, ct = 'application/json') =>
  a.inject({ method: 'POST', url: `/api/projects/${pid}/attachments`, headers: { host: HOST, authorization: `Bearer ${TOKEN}`, 'content-type': ct }, payload: payload as string });

describe('imageExt', () => {
  it('accepts PNG, JPEG, GIF and WebP only when the bytes match the type', () => {
    expect(imageExt(PNG, 'image/png')).toBe('png');
    expect(imageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg')).toBe('jpg');
    expect(imageExt(Buffer.from('GIF89a'), 'image/gif')).toBe('gif');
    expect(imageExt(Buffer.from('RIFF\0\0\0\0WEBPVP8 '), 'image/webp')).toBe('webp');
    expect(imageExt(PNG, 'image/jpeg')).toBeNull();
    expect(imageExt(Buffer.from('<svg/>'), 'image/svg+xml')).toBeNull();
    expect(imageExt(Buffer.from('hello'), 'image/png')).toBeNull();
  });
});

describe('POST /api/projects/:pid/attachments', () => {
  it('saves the image under board/attachments/ and returns its repo path', async () => {
    const { rt, app, root } = await setup();
    const res = await post(app, rt.pid, { mime: 'image/png', data: PNG.toString('base64') });
    expect(res.statusCode).toBe(200);
    const { path: rel } = res.json() as { path: string };
    expect(rel).toMatch(/^board\/attachments\/\d{8}-\d{6}-[0-9a-f]{8}\.png$/);
    expect(fs.readFileSync(path.join(root, rel)).equals(PNG)).toBe(true);
  });

  it('refuses a mismatched or unsupported type, a missing body, an oversize image and non-JSON', async () => {
    const { rt, app, root } = await setup();
    expect((await post(app, rt.pid, { mime: 'image/png', data: Buffer.from('<svg/>').toString('base64') })).statusCode).toBe(400);
    expect((await post(app, rt.pid, { mime: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') })).statusCode).toBe(400);
    expect((await post(app, rt.pid, { mime: 'image/png' })).statusCode).toBe(400);
    const big = Buffer.concat([PNG, Buffer.alloc(ATTACHMENT_MAX_BYTES)]);
    expect((await post(app, rt.pid, { mime: 'image/png', data: big.toString('base64') })).statusCode).toBe(413);
    expect((await post(app, rt.pid, PNG.toString('binary'), 'image/png')).statusCode).toBe(415);
    expect(fs.existsSync(path.join(root, 'board', 'attachments')) ? fs.readdirSync(path.join(root, 'board', 'attachments')) : []).toEqual([]);
  });
});

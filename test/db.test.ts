import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { openDb, type Db } from '../src/db/db.js';
import { Store, defaultSettings, validateSettingsPatch } from '../src/db/store.js';
import { cleanupDirs, tmpDir } from './helpers.js';

const open: Db[] = [];
function mem(): Store {
  const db = openDb(':memory:');
  open.push(db);
  return new Store(db);
}
afterEach(() => {
  for (const d of open.splice(0)) d.close();
  cleanupDirs();
});

describe('openDb / migrations', () => {
  it('is idempotent: opening the same file twice keeps schema_version and data', () => {
    const file = path.join(tmpDir(), 'specboard.db');
    const a = openDb(file);
    expect(a.schemaVersion).toBe(11);
    new Store(a).insertProject('demo', 'Demo', 'C:/x', 'c:/x');
    a.close();
    const b = openDb(file);
    open.push(b);
    expect(b.schemaVersion).toBe(11);
    expect(b.all('SELECT version FROM schema_version')).toHaveLength(1);
    expect(new Store(b).listProjects().map((p) => p.id)).toEqual(['demo']);
  });

  it('creates every table from the contract', () => {
    const s = mem();
    const tables = s.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((r) => r.name)
      .sort();
    for (const t of ['projects', 'settings', 'sessions', 'turns', 'messages', 'queue', 'needs_you', 'questions', 'status_lines', 'schedules', 'pending_ops', 'schema_version'])
      expect(tables).toContain(t);
    const queueCols = s.db.all<{ name: string }>('PRAGMA table_info(queue)').map((c) => c.name);
    expect(queueCols).toEqual(expect.arrayContaining(['entity_id', 'project_id', 'role', 'kind', 'enqueued_at', 'recovery']));
  });
});

describe('settings', () => {
  it('returns defaults and stores patches', () => {
    const s = mem();
    const d = s.getSettings();
    expect(d).toEqual(defaultSettings());
    expect(d.port).toBe(4317);
    expect(d.max_agents).toBe(3);
    expect(d.editor_command).toEqual(['code', '{path}']);
    expect(d.terminal_command.some((a) => a.includes('{path}'))).toBe(true);
    expect(d.notifications).toBe(true);
    const after = s.patchSettings({ max_agents: 2, editor_command: ['subl', '{path}'] });
    expect(after.max_agents).toBe(2);
    expect(s.getSettings().editor_command).toEqual(['subl', '{path}']);
    expect(s.getSettings().port).toBe(4317);
  });

  it('validateSettingsPatch rejects bad values', () => {
    expect(() => validateSettingsPatch({ editor_command: ['code'] })).toThrow(/\{path\}/);
    expect(() => validateSettingsPatch({ terminal_command: 'wt -d {path}' })).toThrow();
    expect(() => validateSettingsPatch({ editor_command: [] })).toThrow();
    expect(() => validateSettingsPatch({ max_agents: 0 })).toThrow();
    expect(() => validateSettingsPatch({ max_agents: 2.5 })).toThrow();
    expect(() => validateSettingsPatch({ port: 70000 })).toThrow();
    expect(() => validateSettingsPatch({ notifications: 'yes' })).toThrow();
    expect(() => validateSettingsPatch({ shell: ['x'] })).toThrow(/unknown/);
    expect(validateSettingsPatch({ terminal_command: ['wt', '-d', '{path}'] })).toEqual({ terminal_command: ['wt', '-d', '{path}'] });
  });

  it('a rejected patch writes nothing', () => {
    const s = mem();
    expect(() => s.patchSettings({ max_agents: 2, editor_command: ['nope'] })).toThrow();
    expect(s.getSettings().max_agents).toBe(3);
  });
});

describe('queue', () => {
  it('orders recovery entries first, then FIFO, and keeps the kind', async () => {
    const s = mem();
    s.enqueue('p', 'TASK-001', 'implementer', 'start');
    await new Promise((r) => setTimeout(r, 2));
    s.enqueue('p', 'TASK-002', 'implementer', 'restart');
    await new Promise((r) => setTimeout(r, 2));
    s.enqueue('p', 'TASK-003', 'implementer', 'resume', true);
    s.enqueue('p', 'TASK-001', 'implementer', 'resume'); // duplicate: ignored
    const q = s.queue();
    expect(q.map((e) => e.entityId)).toEqual(['TASK-003', 'TASK-001', 'TASK-002']);
    expect(q.map((e) => e.kind)).toEqual(['resume', 'start', 'restart']);
    expect(q[0]!.recovery).toBe(true);
    expect(q[1]!.recovery).toBe(false);
    s.dequeue('p', 'TASK-003');
    expect(s.queue().map((e) => e.entityId)).toEqual(['TASK-001', 'TASK-002']);
  });

  it('is FIFO even within the same millisecond', () => {
    const s = mem();
    for (let i = 1; i <= 5; i++) s.enqueue('p', `TASK-00${i}`, 'implementer');
    expect(s.queue().map((e) => e.entityId)).toEqual(['TASK-001', 'TASK-002', 'TASK-003', 'TASK-004', 'TASK-005']);
  });
});

describe('needs_you', () => {
  it('raises, dedupes per reason, orders oldest first and clears', async () => {
    const s = mem();
    const a = s.raiseNeedsYou('p', 'TASK-001', 'plan', 'first');
    await new Promise((r) => setTimeout(r, 2));
    s.raiseNeedsYou('p', 'TASK-002', 'review', 'r');
    const again = s.raiseNeedsYou('p', 'TASK-001', 'plan', 'updated');
    expect(again.id).toBe(a.id);
    expect(again.detail).toBe('updated');
    s.raiseNeedsYou('p', 'TASK-001', 'error', 'boom');
    s.raiseNeedsYou('other', 'TASK-009', 'error', 'x');
    const open = s.openNeedsYou('p');
    expect(open.map((n) => [n.entityId, n.reason])).toEqual([
      ['TASK-001', 'plan'],
      ['TASK-002', 'review'],
      ['TASK-001', 'error'],
    ]);
    expect(s.openNeedsYou()).toHaveLength(4);
    expect(s.clearNeedsYou('p', 'TASK-001', 'error')).toBe(1);
    expect(s.openNeedsYou('p').map((n) => n.reason)).toEqual(['plan', 'review']);
    expect(s.clearNeedsYou('p', 'TASK-001')).toBe(1);
    expect(s.clearNeedsYou('p', 'TASK-001')).toBe(0);
    expect(s.openNeedsYou('p').map((n) => n.entityId)).toEqual(['TASK-002']);
    // a cleared flag can be raised again as a new row
    const b = s.raiseNeedsYou('p', 'TASK-001', 'plan', 'again');
    expect(b.id).not.toBe(a.id);
  });
});

describe('projects', () => {
  it('appends -2, -3 on slug collision and never recomputes the id', () => {
    const s = mem();
    expect(s.insertProject('app', 'App', 'C:/a', 'c:/a').id).toBe('app');
    expect(s.insertProject('app', 'App', 'C:/b', 'c:/b').id).toBe('app-2');
    expect(s.insertProject('app', 'App', 'C:/c', 'c:/c').id).toBe('app-3');
    s.updateProject('app', { name: 'Renamed', autoPickup: true });
    const p = s.getProject('app')!;
    expect(p.name).toBe('Renamed');
    expect(p.autoPickup).toBe(true);
    expect(s.getProjectByKey('c:/b')!.id).toBe('app-2');
    expect(() => s.insertProject('other', 'Other', 'C:/a', 'c:/a')).toThrow(); // root_key UNIQUE
  });
});

describe('messages', () => {
  it('round-trips JSON content and updates delivery', () => {
    const s = mem();
    const m = s.addMessage({ projectId: 'p', entityId: 'TASK-001', role: 'user', kind: 'text', content: { text: 'hi' }, delivery: 'queued' });
    s.addMessage({ projectId: 'p', entityId: 'TASK-001', role: 'assistant', kind: 'text', content: { text: 'hello' } });
    expect(m.content).toEqual({ text: 'hi' });
    expect(s.queuedMessages('p', 'TASK-001').map((x) => x.id)).toEqual([m.id]);
    const v = s.setDelivery(m.id, 'delivered')!;
    expect(v.delivery).toBe('delivered');
    expect(s.queuedMessages('p', 'TASK-001')).toEqual([]);
    const all = s.messagesFor('p', 'TASK-001');
    expect(all.map((x) => x.role)).toEqual(['user', 'assistant']);
    expect(all[1]!.delivery).toBeNull();
    expect(s.messagesFor('p', 'TASK-001', m.id)).toHaveLength(1);
  });
});

describe('sessions and turns', () => {
  it('tracks turns with usage and recovery helpers', () => {
    const s = mem();
    const sess = s.createSession({ projectId: 'p', entityId: 'TASK-001', requestId: 'REQ-001', role: 'implementer', cwd: '/tmp', mode: 'plan' });
    expect(sess.status).toBe('starting');
    s.updateSession(sess.id, { status: 'running', claudeSessionId: 'c1' });
    const t1 = s.startTurn(sess.id, 'c1');
    expect(t1.idx).toBe(1);
    s.endTurn(t1.id, { status: 'done', summary: 'ok', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0 }, costUsd: 0.01 });
    const t2 = s.startTurn(sess.id, 'c1');
    expect(t2.idx).toBe(2);
    expect(s.runningTurn(sess.id)!.id).toBe(t2.id);
    expect(s.markRunningTurnsInterrupted()).toBe(1);
    const turns = s.turnsForEntity('p', 'TASK-001');
    expect(turns.map((t) => t.status)).toEqual(['done', 'interrupted']);
    expect(turns[0]!.inputTokens).toBe(10);
    expect(turns[0]!.costUsd).toBeCloseTo(0.01);
    expect(s.sessionsWithStatus(['running']).map((x) => x.id)).toEqual([sess.id]);
    expect(s.latestSessionFor('p', 'TASK-001')!.claudeSessionId).toBe('c1');
  });
});

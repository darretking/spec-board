// M8 schedules (C2, D-38, R6-3, R6-4, R6-13): rules in the rule's tz with wall-clock DST semantics,
// catch-up once, exactly-once firing, skip while open, pause on a cancelled request, done requests,
// reserved task ids, Run now, and the HTTP routes.
import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { FakeAgentRunner } from '../src/agent/fake.js';
import { GateRunner, activeRequest, cleanupDirs, makeRuntime, sleep, waitFor, type Runtime } from './helpers.js';
import { Scheduler, latestDueSlot, localStamp, nextRunAfter, normalizeRule, ruleText, zonedTimeToUtc } from '../src/orchestrator/scheduler.js';
import { buildApp } from '../src/server/app.js';
import type { ScheduleRule } from '../src/db/store.js';

let rt: Runtime | null = null;
let app: FastifyInstance | null = null;
afterEach(async () => {
  if (app) await app.close();
  app = null;
  if (rt) await rt.close();
  await sleep(20);
  rt = null;
  cleanupDirs();
});

const iso = (s: string) => new Date(s).toISOString();
const rule = (r: Partial<ScheduleRule>): ScheduleRule => ({ kind: 'daily', time: '09:00', tz: 'UTC', ...r });

describe('schedule rules', () => {
  it('daily / weekdays / weekly / hourly in UTC', () => {
    expect(nextRunAfter(rule({}), new Date('2026-12-03T08:00:00Z')).toISOString()).toBe(iso('2026-12-03T09:00:00Z'));
    expect(nextRunAfter(rule({}), new Date('2026-12-03T09:00:00Z')).toISOString()).toBe(iso('2026-12-04T09:00:00Z'));
    // 2026-12-04 is a Friday → weekdays skip to Monday the 7th
    expect(nextRunAfter(rule({ kind: 'weekdays' }), new Date('2026-12-04T10:00:00Z')).toISOString()).toBe(iso('2026-12-07T09:00:00Z'));
    expect(nextRunAfter(rule({ kind: 'weekly', weekday: 3 }), new Date('2026-12-03T10:00:00Z')).toISOString()).toBe(iso('2026-12-09T09:00:00Z'));
    // R6-13: hourly uses the minute only
    expect(nextRunAfter(rule({ kind: 'hourly', time: '17:45' }), new Date('2026-12-03T08:50:00Z')).toISOString()).toBe(iso('2026-12-03T09:45:00Z'));
    expect(nextRunAfter(rule({ kind: 'hourly', time: '00:05' }), new Date('2026-12-03T08:04:00Z')).toISOString()).toBe(iso('2026-12-03T08:05:00Z'));
    expect(ruleText(rule({ kind: 'weekly', weekday: 1 }))).toBe('Every Monday at 09:00');
    expect(ruleText(rule({ kind: 'hourly', time: '07:15' }))).toBe('Every hour at :15');
  });

  it('a rule is evaluated in its own time zone (wall clock)', () => {
    const r = rule({ tz: 'Asia/Kolkata', time: '09:30' }); // UTC+05:30
    expect(nextRunAfter(r, new Date('2026-12-03T00:00:00Z')).toISOString()).toBe(iso('2026-12-03T04:00:00Z'));
    expect(localStamp(new Date('2026-12-03T04:00:00Z'), 'Asia/Kolkata')).toBe('2026-12-03 09:30');
  });

  it('DST: a skipped local time runs at the next valid minute; a repeated one runs once', () => {
    const tz = 'Europe/Berlin';
    // 2026-03-29: 02:00 → 03:00 local (UTC+1 → UTC+2)
    expect(new Date(zonedTimeToUtc(2026, 3, 29, 2, 30, tz)).toISOString()).toBe(iso('2026-03-29T01:00:00Z'));
    const spring = rule({ tz, time: '02:30' });
    expect(nextRunAfter(spring, new Date('2026-03-28T12:00:00Z')).toISOString()).toBe(iso('2026-03-29T01:00:00Z'));
    expect(nextRunAfter(spring, new Date('2026-03-29T01:00:00Z')).toISOString()).toBe(iso('2026-03-30T00:30:00Z'));
    // 2026-10-25: 03:00 → 02:00 local; 02:30 happens twice → only the first
    const fall = rule({ tz, time: '02:30' });
    const first = nextRunAfter(fall, new Date('2026-10-24T12:00:00Z'));
    expect(first.toISOString()).toBe(iso('2026-10-25T00:30:00Z'));
    expect(nextRunAfter(fall, first).toISOString()).toBe(iso('2026-10-26T01:30:00Z'));
  });

  it('latestDueSlot collapses missed slots; normalizeRule validates', () => {
    const r = rule({});
    expect(latestDueSlot(r, new Date('2026-11-20T09:00:00Z'), new Date('2026-12-03T10:00:00Z'))!.toISOString()).toBe(iso('2026-12-03T09:00:00Z'));
    expect(latestDueSlot(r, new Date('2026-12-04T09:00:00Z'), new Date('2026-12-03T10:00:00Z'))).toBeNull();
    expect(() => normalizeRule({ kind: 'yearly', time: '09:00' })).toThrow(/repeat must be/);
    expect(() => normalizeRule({ kind: 'daily', time: '25:00' })).toThrow(/HH:MM/);
    expect(() => normalizeRule({ kind: 'weekly', time: '09:00' })).toThrow(/weekday/);
    expect(() => normalizeRule({ kind: 'daily', time: '09:00', tz: 'Mars/Base' })).toThrow(/time zone/);
    expect(normalizeRule({ kind: 'daily', time: '9:05', tz: 'UTC' })).toEqual({ kind: 'daily', time: '09:05', tz: 'UTC' });
  });
});

describe('scheduler', () => {
  function setup(now: { t: Date }, runner = new FakeAgentRunner({ stepDelayMs: 1 })) {
    rt = makeRuntime(runner);
    const r = rt;
    const sch = new Scheduler({ store: r.store, registry: r.registry, orchestrator: r.orch, bus: r.bus, now: () => now.t });
    return { r, sch };
  }

  it('catch-up fires once for many missed slots; next_run_at moves past now; the task is created and started', async () => {
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const { r, sch } = setup(now);
    const rid = activeRequest(r.svc);
    const s = sch.create(r.pid, { request: rid, title: 'Nightly check', plan_first: false }, { kind: 'daily', time: '09:00', tz: 'UTC' });
    expect(s.nextRunAt).toBe(iso('2026-12-01T09:00:00Z'));
    expect(r.svc.repo.listTasks()).toHaveLength(0); // C2: no task until it fires
    now.t = new Date('2026-12-05T12:00:00Z'); // four slots missed
    sch.tick();
    const runs = r.store.scheduleRuns(s.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ slotAt: iso('2026-12-05T09:00:00Z'), kind: 'slot', state: 'created' });
    expect(r.store.getSchedule(s.id)!.nextRunAt).toBe(iso('2026-12-06T09:00:00Z'));
    const t = r.svc.getTask(runs[0]!.taskId!).frontmatter;
    expect(t).toMatchObject({ created_via: 'schedule', title: 'Nightly check (2026-12-05 09:00)', parent: rid });
    await waitFor(() => r.svc.getTask(t.id).frontmatter.status === 'review', 'scheduled task ran');
    sch.tick(); // nothing due
    expect(r.store.scheduleRuns(s.id)).toHaveLength(1);
  });

  it('exactly once: concurrent schedulers on the same DB fire a slot once (UNIQUE slot)', () => {
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const { r, sch } = setup(now, new GateRunner() as unknown as FakeAgentRunner);
    const rid = activeRequest(r.svc);
    const s = sch.create(r.pid, { request: rid, title: 'X', plan_first: false }, { kind: 'hourly', time: '00:30', tz: 'UTC' });
    const other = new Scheduler({ store: r.store, registry: r.registry, orchestrator: r.orch, now: () => now.t });
    now.t = new Date('2026-12-01T08:45:00Z');
    sch.tick();
    other.tick();
    expect(r.store.scheduleRuns(s.id)).toHaveLength(1);
    // and the UNIQUE constraint itself
    expect(r.store.insertScheduleRun({ scheduleId: s.id, projectId: r.pid, slotAt: iso('2026-12-01T08:30:00Z'), kind: 'slot', taskId: null, state: 'skipped' })).toBeNull();
  });

  it('R6-13: a slot is skipped while the previous run\'s task is open; R6-3: a done request still takes runs', async () => {
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const { r, sch } = setup(now, new GateRunner() as unknown as FakeAgentRunner);
    const rid = activeRequest(r.svc);
    const s = sch.create(r.pid, { request: rid, title: 'Daily', plan_first: false }, { kind: 'daily', time: '09:00', tz: 'UTC' });
    now.t = new Date('2026-12-01T09:01:00Z');
    sch.tick();
    const first = r.store.scheduleRuns(s.id)[0]!;
    expect(first.state).toBe('created');
    now.t = new Date('2026-12-02T09:01:00Z');
    sch.tick();
    const second = r.store.scheduleRuns(s.id)[0]!;
    expect(second).toMatchObject({ state: 'skipped', taskId: null });
    expect(second.error).toContain(first.taskId!);
    // the first task gets merged (done) → the request is done; the next run still fires
    await r.orch.stop(r.pid, first.taskId!);
    const doc = r.svc.getTask(first.taskId!);
    doc.frontmatter.status = 'done';
    r.svc.repo.writeTask(doc);
    const req = r.svc.getRequest(rid);
    req.frontmatter.status = 'done';
    r.svc.repo.writeRequest(req);
    now.t = new Date('2026-12-03T09:01:00Z');
    sch.tick();
    const third = r.store.scheduleRuns(s.id)[0]!;
    expect(third.state).toBe('created');
    expect(r.svc.getRequest(rid).frontmatter.status).toBe('active');
    expect(['queued', 'in_progress']).toContain(r.svc.getTask(third.taskId!).frontmatter.status);
    await r.orch.stop(r.pid, third.taskId!);
  });

  it('a cancelled request pauses the schedule with a needs-you error on the request', () => {
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const { r, sch } = setup(now);
    const rid = activeRequest(r.svc);
    const s = sch.create(r.pid, { request: rid, title: 'Daily', plan_first: false }, { kind: 'daily', time: '09:00', tz: 'UTC' });
    expect(r.svc.requestEvent('user', rid, { type: 'cancel' }).ok).toBe(true);
    now.t = new Date('2026-12-01T09:30:00Z');
    sch.tick();
    const run = r.store.scheduleRuns(s.id)[0]!;
    expect(run.state).toBe('error');
    expect(run.error).toContain('cancelled');
    expect(r.store.getSchedule(s.id)!.enabled).toBe(false);
    expect(r.store.openNeedsYou(r.pid).find((n) => n.entityId === rid && n.reason === 'error')!.detail).toContain('paused');
    expect(r.svc.repo.listTasks()).toHaveLength(0);
  });

  it('R6-4: a pending run reserves its TASK id; other creators skip it; creation is idempotent', () => {
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const { r, sch } = setup(now, new GateRunner() as unknown as FakeAgentRunner);
    const rid = activeRequest(r.svc);
    const s = sch.create(r.pid, { request: rid, title: 'Daily', plan_first: false }, { kind: 'daily', time: '09:00', tz: 'UTC' });
    const reserved = r.svc.nextTaskId();
    const run = r.store.insertScheduleRun({ scheduleId: s.id, projectId: r.pid, slotAt: iso('2026-12-01T09:00:00Z'), kind: 'slot', taskId: reserved, state: 'pending' })!;
    const other = r.svc.createTask('user', { request: rid, title: 'someone else' }).frontmatter.id;
    expect(other).not.toBe(reserved);
    sch.processPending();
    expect(r.store.getScheduleRun(run.id)).toMatchObject({ state: 'created', taskId: reserved });
    expect(r.svc.getTask(reserved).frontmatter.created_via).toBe('schedule');
    // idempotent on the reserved id
    expect(r.svc.createTask('system', { id: reserved, request: rid, title: 'dup', createdVia: 'schedule' }).frontmatter.title).toContain('Daily');
    void r.orch.stop(r.pid, reserved);
  });

  it('Run now records slot_at = now, kind manual', async () => {
    const now = { t: new Date('2026-12-01T08:00:00Z') };
    const { r, sch } = setup(now, new GateRunner() as unknown as FakeAgentRunner);
    const rid = activeRequest(r.svc);
    const s = sch.create(r.pid, { request: rid, title: 'Daily', plan_first: false }, { kind: 'daily', time: '09:00', tz: 'UTC' });
    const run = sch.runNow(s.id);
    expect(run).toMatchObject({ kind: 'manual', slotAt: now.t.toISOString(), state: 'created' });
    expect(r.store.getSchedule(s.id)!.nextRunAt).toBe(iso('2026-12-01T09:00:00Z'));
    await r.orch.stop(r.pid, run.taskId!);
  });
});

describe('schedules over HTTP', () => {
  const PORT = 4998;
  const auth = { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${'c'.repeat(64)}`, 'content-type': 'application/json' };

  it('POST /tasks with repeat stores a schedule (no task); list, run now, pause, switch tz, delete', async () => {
    rt = makeRuntime(new GateRunner());
    const r = rt;
    app = await buildApp({ store: r.store, bus: r.bus, registry: r.registry, orchestrator: r.orch, token: 'c'.repeat(64), port: () => PORT, webRoot: path.join(r.home, 'none') });
    const rid = activeRequest(r.svc);
    const created = await app.inject({ method: 'POST', url: `/api/projects/${r.pid}/tasks`, headers: auth, payload: { request: rid, title: 'Weekly report', repeat: { kind: 'weekly', time: '08:00', weekday: 1, tz: 'UTC' } } });
    expect(created.statusCode).toBe(200);
    const sched = created.json().schedule;
    expect(sched).toMatchObject({ ruleText: 'Every Monday at 08:00', enabled: true, template: { request: rid, title: 'Weekly report' } });
    expect(r.svc.repo.listTasks()).toHaveLength(0);
    const list = await app.inject({ url: `/api/projects/${r.pid}/schedules`, headers: auth });
    expect(list.json().schedules).toHaveLength(1);
    const run = await app.inject({ method: 'POST', url: `/api/projects/${r.pid}/schedules/${sched.id}/run`, headers: auth, payload: {} });
    expect(run.json().run).toMatchObject({ kind: 'manual', state: 'created' });
    expect(r.svc.repo.listTasks()).toHaveLength(1);
    const patched = await app.inject({ method: 'PATCH', url: `/api/projects/${r.pid}/schedules/${sched.id}`, headers: auth, payload: { enabled: false, tz: 'Europe/Berlin' } });
    expect(patched.json()).toMatchObject({ enabled: false, rule: { tz: 'Europe/Berlin' } });
    const del = await app.inject({ method: 'DELETE', url: `/api/projects/${r.pid}/schedules/${sched.id}`, headers: { host: auth.host, authorization: auth.authorization } });
    expect(del.statusCode).toBe(204);
    expect(r.store.schedules(r.pid)).toHaveLength(0);
    const bad = await app.inject({ method: 'POST', url: `/api/projects/${r.pid}/tasks`, headers: auth, payload: { request: rid, title: 'x', repeat: { kind: 'monthly', time: '08:00' } } });
    expect(bad.statusCode).toBe(400);
    await r.orch.stop(r.pid, r.svc.repo.listTasks()[0]!.frontmatter.id);
  });
});

// Schedules (D-38, m6-m8 C2, R6-3, R6-4, R6-13): repeat rules evaluated in the rule's time zone
// with wall-clock semantics, a ticker that fires each due schedule exactly once (missed slots
// collapse to one run), reserved TASK ids, and "Run now".
import type { Store, ScheduleRow, ScheduleRule, ScheduleRunRow, ScheduleTemplate } from '../db/store.js';
import type { ProjectRegistry } from '../core/registry.js';
import type { Orchestrator } from './orchestrator.js';
import { isDeferrable, ServiceError, type ProjectService } from '../core/project-service.js';
import type { EventBus } from '../core/bus.js';

const MIN = 60_000;
const DAY = 86_400_000;

// ------------------------------------------------------------------ time zone arithmetic

const formatters = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(tz, f);
  }
  return f;
}

export interface LocalParts {
  y: number;
  m: number; // 1–12
  d: number;
  h: number;
  min: number;
  /** 0 = Sunday … 6 = Saturday */
  wd: number;
}

/** Wall-clock parts of an instant in `tz`. */
export function localParts(instant: number, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(instant))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const h = p.hour === 24 ? 0 : p.hour!;
  return { y: p.year!, m: p.month!, d: p.day!, h, min: p.minute!, wd: new Date(Date.UTC(p.year!, p.month! - 1, p.day!)).getUTCDay() };
}

/** Offset (local − UTC, ms) of `tz` at an instant, at minute precision. */
export function tzOffsetMs(instant: number, tz: string): number {
  const t = Math.floor(instant / MIN) * MIN;
  const p = localParts(t, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - t;
}

/**
 * The instant a local wall-clock time occurs in `tz`. A repeated time (DST fall back) maps to its
 * first occurrence; a skipped time (spring forward) maps to the next valid minute (C2 DST rule).
 */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const o1 = tzOffsetMs(guess, tz);
  const c1 = guess - o1;
  const o2 = tzOffsetMs(c1, tz);
  const cands = [...new Set([guess - o1, guess - o2])].sort((a, b) => a - b);
  const want = (t: number) => {
    const p = localParts(t, tz);
    return p.y === y && p.m === m && p.d === d && p.h === h && p.min === min;
  };
  // a repeated wall time: try the earlier offset too (the larger one)
  const o3 = tzOffsetMs(guess - 3 * 3600_000, tz);
  const o4 = tzOffsetMs(guess + 3 * 3600_000, tz);
  for (const o of [o3, o4]) if (!cands.includes(guess - o)) cands.push(guess - o);
  cands.sort((a, b) => a - b);
  const hit = cands.find(want);
  if (hit !== undefined) return hit;
  // a skipped wall time: the first minute after the transition
  let lo = Math.min(...cands);
  let hi = Math.max(...cands);
  const offHi = tzOffsetMs(hi, tz);
  while (hi - lo > MIN) {
    const mid = Math.floor((lo + hi) / 2 / MIN) * MIN;
    if (mid <= lo) break;
    if (tzOffsetMs(mid, tz) === offHi) hi = mid;
    else lo = mid;
  }
  return hi;
}

function parseTime(time: string): { h: number; min: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) throw new ServiceError(`Time must be HH:MM, not "${time}".`, 'invalid', 400);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new ServiceError(`Time must be HH:MM, not "${time}".`, 'invalid', 400);
  return { h, min };
}

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Validate and normalize a rule (throws ServiceError 400). */
export function normalizeRule(input: unknown, defaultTz = systemTimeZone()): ScheduleRule {
  const r = (input ?? {}) as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== 'hourly' && kind !== 'daily' && kind !== 'weekdays' && kind !== 'weekly') throw new ServiceError('repeat must be hourly, daily, weekdays or weekly.', 'invalid', 400);
  const time = typeof r.time === 'string' ? r.time : '';
  const { h, min } = parseTime(time);
  const tz = typeof r.tz === 'string' && r.tz ? r.tz : defaultTz;
  try {
    fmt(tz);
  } catch {
    throw new ServiceError(`Unknown time zone "${tz}".`, 'invalid', 400);
  }
  const out: ScheduleRule = { kind, time: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`, tz };
  if (kind === 'weekly') {
    const wd = Number(r.weekday);
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) throw new ServiceError('A weekly rule needs a weekday (0 = Sunday … 6 = Saturday).', 'invalid', 400);
    out.weekday = wd;
  }
  return out;
}

/** The first slot of `rule` strictly after `after`. */
export function nextRunAfter(rule: ScheduleRule, after: Date): Date {
  const { h, min } = parseTime(rule.time);
  const a = after.getTime();
  if (rule.kind === 'hourly') {
    // R6-13: hourly rules use the minute only (local minute in the rule's tz)
    let t = Math.floor(a / MIN) * MIN + MIN;
    for (let i = 0; i < 200; i++) {
      const lm = localParts(t, rule.tz).min;
      if (lm === min) return new Date(t);
      t += ((min - lm + 60) % 60 || 60) * MIN;
    }
    throw new Error('no hourly slot found');
  }
  const lp = localParts(a, rule.tz);
  for (let i = 0; i < 10; i++) {
    const day = new Date(Date.UTC(lp.y, lp.m - 1, lp.d + i));
    const wd = day.getUTCDay();
    if (rule.kind === 'weekdays' && (wd === 0 || wd === 6)) continue;
    if (rule.kind === 'weekly' && wd !== rule.weekday) continue;
    const t = zonedTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, min, rule.tz);
    if (t > a) return new Date(t);
  }
  throw new Error('no slot found');
}

/** The latest slot at or before `now`, starting from the stored next_run_at (missed slots collapse). */
export function latestDueSlot(rule: ScheduleRule, nextRunAt: Date, now: Date): Date | null {
  if (nextRunAt.getTime() > now.getTime()) return null;
  let slot = nextRunAt;
  // every rule repeats at least weekly: start at most 8 days back
  if (slot.getTime() < now.getTime() - 8 * DAY) slot = nextRunAfter(rule, new Date(now.getTime() - 8 * DAY));
  for (;;) {
    const n = nextRunAfter(rule, slot);
    if (n.getTime() > now.getTime()) return slot;
    slot = n;
  }
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Human text for a rule ("Every day at 09:00"). */
export function ruleText(rule: ScheduleRule): string {
  switch (rule.kind) {
    case 'hourly':
      return `Every hour at :${rule.time.slice(3)}`;
    case 'daily':
      return `Every day at ${rule.time}`;
    case 'weekdays':
      return `Weekdays at ${rule.time}`;
    case 'weekly':
      return `Every ${WEEKDAYS[rule.weekday ?? 1]} at ${rule.time}`;
  }
}

/** "YYYY-MM-DD HH:MM" in the rule's time zone (R6-13 title suffix). */
export function localStamp(instant: Date, tz: string): string {
  const p = localParts(instant.getTime(), tz);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${z(p.m)}-${z(p.d)} ${z(p.h)}:${z(p.min)}`;
}

// ------------------------------------------------------------------ scheduler

/** The checkout is on base and the project takes board writes (ids are read from its board files). */
function onBase(svc: ProjectService): boolean {
  if (svc.busy) return false;
  const st = svc.repoState().state;
  return st !== 'off_base' && st !== 'mid_op';
}

export interface SchedulerOptions {
  store: Store;
  registry: ProjectRegistry;
  orchestrator: Orchestrator;
  bus?: EventBus;
  now?: () => Date;
}

export interface ScheduleView extends ScheduleRow {
  ruleText: string;
  lastRun: ScheduleRunRow | null;
  runs: ScheduleRunRow[];
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly o: SchedulerOptions) {}

  private now(): Date {
    return this.o.now ? this.o.now() : new Date();
  }

  /** Start the 30-second ticker (C2); the first tick runs now (startup catch-up). */
  start(intervalMs = 30_000): void {
    this.stop();
    this.safeTick();
    this.timer = setInterval(() => this.safeTick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private safeTick(): void {
    try {
      this.tick();
    } catch (e) {
      process.stderr.write(`specboard: schedule tick failed: ${e instanceof Error ? e.message : String(e)}\n`);
    }
    // auto pickup also re-checks on the ticker (R6-12)
    void this.o.orchestrator.pump();
  }

  private emit(projectId: string): void {
    this.o.bus?.emit({ type: 'board_changed', projectId, entityIds: [] });
  }

  /** Create a schedule from the New task dialog (C2). */
  create(projectId: string, template: ScheduleTemplate, ruleInput: unknown, opts: { startNow?: boolean } = {}): ScheduleRow {
    const svc = this.o.registry.get(projectId);
    const req = svc.getRequest(template.request);
    if (req.frontmatter.status === 'cancelled') throw new ServiceError(`${template.request} is cancelled.`, 'request_closed');
    if (!template.title?.trim()) throw new ServiceError('A scheduled task needs a title.', 'invalid', 400);
    const rule = normalizeRule(ruleInput);
    const row = this.o.store.createSchedule(projectId, template, rule, nextRunAfter(rule, this.now()).toISOString());
    if (opts.startNow) this.runNow(row.id);
    this.emit(projectId);
    return this.o.store.getSchedule(row.id)!;
  }

  list(projectId: string): ScheduleView[] {
    return this.o.store.schedules(projectId).map((s) => {
      const runs = this.o.store.scheduleRuns(s.id, 10);
      return { ...s, ruleText: ruleText(s.rule), lastRun: runs[0] ?? null, runs };
    });
  }

  update(id: number, patch: { enabled?: boolean; tz?: string }): ScheduleRow {
    const s = this.o.store.getSchedule(id);
    if (!s) throw new ServiceError(`Schedule ${id} not found.`, 'not_found', 404);
    if (patch.tz !== undefined) {
      const rule = normalizeRule({ ...s.rule, tz: patch.tz });
      this.o.store.updateSchedule(id, { rule, nextRunAt: nextRunAfter(rule, this.now()).toISOString() });
    }
    if (patch.enabled !== undefined) {
      this.o.store.updateSchedule(id, { enabled: patch.enabled });
      // re-enabling does not fire the slots missed while paused
      if (patch.enabled) this.o.store.updateSchedule(id, { nextRunAt: nextRunAfter(this.o.store.getSchedule(id)!.rule, this.now()).toISOString() });
    }
    this.emit(s.projectId);
    return this.o.store.getSchedule(id)!;
  }

  remove(id: number): void {
    const s = this.o.store.getSchedule(id);
    if (!s) throw new ServiceError(`Schedule ${id} not found.`, 'not_found', 404);
    this.o.store.deleteSchedule(id);
    this.emit(s.projectId);
  }

  /** R6-13: "Run now" records slot_at = now, kind 'manual', and creates the task right away. */
  runNow(id: number): ScheduleRunRow {
    const s = this.o.store.getSchedule(id);
    if (!s) throw new ServiceError(`Schedule ${id} not found.`, 'not_found', 404);
    const svc = this.o.registry.get(s.projectId);
    const run = this.o.store.db.tx(() => this.o.store.insertScheduleRun({ scheduleId: id, projectId: s.projectId, slotAt: this.now().toISOString(), kind: 'manual', taskId: onBase(svc) ? svc.nextTaskId() : null, state: 'pending' }));
    if (!run) throw new ServiceError('A run for this moment already exists.', 'busy', 409);
    this.processPending();
    return this.o.store.getScheduleRun(run.id)!;
  }

  /**
   * One tick (C2, R6-4): for every enabled schedule whose next_run_at is due, one transaction
   * records the run of the latest due slot (reserving its TASK id) and advances next_run_at past
   * now; then pending runs create their tasks (idempotent on the reserved id).
   */
  tick(): void {
    const now = this.now();
    const { store } = this.o;
    // M14 Addendum A (A-2): schedules wait while Specboard is paused by a usage limit
    const pause = store.getLimitPause();
    if (pause && !pause.opusOnly) return;
    for (const s of store.schedules()) {
      if (!s.enabled || new Date(s.nextRunAt).getTime() > now.getTime()) continue;
      let svc: ProjectService;
      try {
        svc = this.o.registry.get(s.projectId);
      } catch {
        continue;
      }
      const slot = latestDueSlot(s.rule, new Date(s.nextRunAt), now);
      if (!slot) continue;
      const next = nextRunAfter(s.rule, now).toISOString();
      store.db.tx(() => {
        const cur = store.getSchedule(s.id);
        // another tick (or process) already handled this due time
        if (!cur || !cur.enabled || cur.nextRunAt !== s.nextRunAt) return;
        // R6-13: skipped while the previous run's task is still open
        const last = store.lastCreatedRun(s.id);
        let open = false;
        if (last?.taskId) {
          const st = svc.repo.readTask(last.taskId)?.frontmatter.status;
          open = last.state === 'pending' || (!!st && st !== 'done' && st !== 'abandoned');
        }
        store.insertScheduleRun({
          scheduleId: s.id,
          projectId: s.projectId,
          slotAt: slot.toISOString(),
          kind: 'slot',
          // review fix #2: ids are reserved only on base (an off-base board may be behind)
          taskId: open || !onBase(svc) ? null : svc.nextTaskId(),
          state: open ? 'skipped' : 'pending',
          error: open ? `The previous run's task ${last!.taskId} is still open.` : null,
        });
        store.updateSchedule(s.id, { nextRunAt: next, lastRunAt: slot.toISOString() });
      });
      this.emit(s.projectId);
    }
    this.processPending();
  }

  /** R6-4: create the tasks of pending runs; deferred while the checkout is off base / busy. */
  processPending(): void {
    const { store } = this.o;
    for (const run of store.pendingScheduleRuns()) {
      const s = store.getSchedule(run.scheduleId);
      if (!s) {
        store.setScheduleRun(run.id, { state: 'error', error: 'The schedule was deleted.' });
        continue;
      }
      let svc: ProjectService;
      try {
        svc = this.o.registry.get(s.projectId);
      } catch {
        continue;
      }
      if (svc.busy) continue;
      const rs = svc.repoState().state;
      if (rs === 'off_base' || rs === 'mid_op') continue;
      const t = s.template;
      const req = svc.repo.readRequest(t.request);
      const status = req?.frontmatter.status;
      // M14 (S5): a run waits while its request is being verified (it would end the verification)
      if (status === 'verifying') continue;
      // R6-3: done requests take new runs; only a cancelled (or missing / not yet active) request pauses
      if (!req || (status !== 'active' && status !== 'done')) {
        const why = !req ? `request ${t.request} no longer exists` : `request ${t.request} is ${status}`;
        store.setScheduleRun(run.id, { state: 'error', error: `Not run: ${why}.` });
        store.updateSchedule(s.id, { enabled: false });
        try {
          if (req) svc.raiseNeedsYou(t.request, 'error', `Schedule "${t.title}" was paused: ${why}.`);
        } catch {
          /* best effort */
        }
        this.emit(s.projectId);
        continue;
      }
      try {
        // review fix #2: assign the id now (on base); a reserved id taken by another task is replaced
        let id = run.taskId;
        const holder = id ? svc.repo.readTask(id)?.frontmatter : undefined;
        if (!id || (holder && !(holder.created_via === 'schedule' && holder.parent === t.request))) {
          id = svc.nextTaskId();
          store.setScheduleRun(run.id, { state: 'pending', taskId: id });
        }
        const doc = svc.createTask('system', {
          id,
          request: t.request,
          title: `${t.title} (${localStamp(new Date(run.slotAt), s.rule.tz)})`,
          description: t.description ?? '',
          createdVia: 'schedule',
          plan_first: t.plan_first,
          lead: t.lead,
          review_rounds: t.review_rounds,
          review_at: t.review_at,
        });
        store.setScheduleRun(run.id, { state: 'created', taskId: doc.frontmatter.id });
        if (doc.frontmatter.status === 'planned') {
          const r = svc.taskEvent('system', doc.frontmatter.id, { type: 'start' });
          if (r.ok) this.o.orchestrator.enqueue(s.projectId, doc.frontmatter.id, 'implementer', 'start');
          else svc.appendMessage({ entityId: doc.frontmatter.id, role: 'system', kind: 'status', content: { text: `Scheduled run could not start: ${r.reason}` } });
        }
      } catch (e) {
        if (isDeferrable(e)) continue;
        store.setScheduleRun(run.id, { state: 'error', error: e instanceof Error ? e.message : String(e) });
      }
      this.emit(s.projectId);
    }
  }
}

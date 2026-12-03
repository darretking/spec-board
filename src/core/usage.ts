// Usage roll-ups (m6-m8 C3, R6-14, R6-15): per-turn tokens and cost from `turns`, joined to
// `sessions` for project / entity / request; per task (a lead includes its subtasks), per request,
// per day (server-local), and plan-limit windows from the latest rate_limit_event per window.
import type { Store } from '../db/store.js';
import type { ProjectRegistry } from './registry.js';

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** SDK estimate ("est."); turns without a cost count 0 and are counted in costUnknownTurns */
  costUsd: number;
  turns: number;
  costUnknownTurns: number;
}

export interface UsageTaskRow extends UsageTotals {
  projectId: string;
  taskId: string;
  title: string | null;
  requestId: string | null;
  parentTask: string | null;
  /** this task's own sessions (implementer + reviewer, R6-15) */
  own: UsageTotals;
  /** a lead: own + its subtasks; the breakdown lists each subtask */
  subtasks: { taskId: string; title: string | null; totals: UsageTotals }[];
}

export interface UsageRequestRow extends UsageTotals {
  projectId: string;
  requestId: string;
  title: string | null;
}

export interface UsageModelRow extends UsageTotals {
  model: string;
  /** haiku | sonnet | opus | null (a custom id) */
  tier: string | null;
}

export interface UsageDayRow extends UsageTotals {
  /** server-local date YYYY-MM-DD */
  day: string;
}

export type UsageLimits =
  | { available: false }
  | { windows: { window: string; status: string; resetsAt: string | null; utilization?: number; observedAt: string }[] };

export interface UsageReport {
  from: string | null;
  to: string | null;
  totals: UsageTotals;
  byRequest: UsageRequestRow[];
  byTask: UsageTaskRow[];
  byDay: UsageDayRow[];
  /** R6-15: adopted / outside sessions, kept apart */
  outside: UsageTotals;
  /** M14 (§13, R14-10): per model, from each turn's per-model deltas (else the turn's own model) */
  byModel: UsageModelRow[];
  limits: UsageLimits;
  generatedAt: string;
}

export function zeroTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0, costUnknownTurns: 0 };
}

function add(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: a.costUsd + b.costUsd,
    turns: a.turns + b.turns,
    costUnknownTurns: a.costUnknownTurns + b.costUnknownTurns,
  };
}

interface Row {
  project_id: string;
  entity_id: string | null;
  request_id: string | null;
  origin: string;
  day: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  model?: string | null;
  model_usage?: string | null;
  session_model?: string | null;
}

function rowTotals(r: Row): UsageTotals {
  return {
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    cacheReadTokens: Number(r.cache_read_tokens),
    cacheWriteTokens: Number(r.cache_write_tokens),
    costUsd: r.cost_usd === null ? 0 : Number(r.cost_usd),
    turns: 1,
    costUnknownTurns: r.cost_usd === null ? 1 : 0,
  };
}

function tierOfModel(id: string): string | null {
  if (/haiku/i.test(id)) return 'haiku';
  if (/sonnet/i.test(id)) return 'sonnet';
  if (/opus/i.test(id)) return 'opus';
  return null;
}

/**
 * R14-10: a turn's usage per model — its per-model deltas when recorded (cost and tokens), else the
 * whole turn under the model the SDK reported (or the session's resolved model, else "unknown").
 */
function modelSplit(r: Row, t: UsageTotals): [string, UsageTotals][] {
  if (r.model_usage) {
    try {
      const mu = JSON.parse(r.model_usage) as Record<string, { costUsd?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }>;
      const out: [string, UsageTotals][] = Object.entries(mu).map(([m, x]) => [
        m,
        { inputTokens: x.inputTokens ?? 0, outputTokens: x.outputTokens ?? 0, cacheReadTokens: x.cacheReadTokens ?? 0, cacheWriteTokens: x.cacheWriteTokens ?? 0, costUsd: x.costUsd ?? 0, turns: 0, costUnknownTurns: 0 },
      ]);
      if (out.length) {
        out[0]![1].turns = 1;
        return out;
      }
    } catch {
      /* fall through */
    }
  }
  return [[r.model ?? r.session_model ?? 'unknown', t]];
}

/** Server-local YYYY-MM-DD of an instant (matches SQLite's date(x, 'localtime')). */
function localDay(t: Date): string {
  const z = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${z(t.getMonth() + 1)}-${z(t.getDate())}`;
}

/** R6-14: the latest payload per window, never estimated. */
export function planLimits(store: Store): UsageLimits {
  const rows = store.latestRateLimitsByWindow();
  if (!rows.length) return { available: false };
  return {
    windows: rows.map((r) => {
      const info = (r.info ?? {}) as { status?: unknown; resetsAt?: unknown; utilization?: unknown };
      const ra = typeof info.resetsAt === 'number' ? new Date(info.resetsAt * (info.resetsAt < 1e12 ? 1000 : 1)).toISOString() : null;
      const w: { window: string; status: string; resetsAt: string | null; utilization?: number; observedAt: string } = {
        window: r.window ?? 'unknown',
        status: typeof info.status === 'string' ? info.status : 'unknown',
        resetsAt: ra,
        observedAt: r.createdAt,
      };
      if (typeof info.utilization === 'number') w.utilization = info.utilization;
      return w;
    }),
  };
}

/**
 * C3 / R6-15: every ended turn regardless of status (running turns excluded), rolled up per task
 * (reviewer sessions count for their task; a lead includes its subtasks), per request, per day.
 */
export function usageReport(store: Store, registry: ProjectRegistry, opts: { projectId?: string; from?: string; to?: string; now?: Date } = {}): UsageReport {
  const where = ["t.ended_at IS NOT NULL", "t.status <> 'running'"];
  const args: unknown[] = [];
  if (opts.projectId) {
    where.push('s.project_id = ?');
    args.push(opts.projectId);
  }
  if (opts.from) {
    where.push('t.ended_at >= ?');
    args.push(new Date(opts.from).toISOString());
  }
  if (opts.to) {
    where.push('t.ended_at < ?');
    args.push(new Date(opts.to).toISOString());
  }
  const rows = store.db.all<Row>(
    `SELECT s.project_id, s.entity_id, s.request_id, s.origin, date(t.ended_at, 'localtime') AS day,
            t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_write_tokens, t.cost_usd,
            t.model, t.model_usage, s.model AS session_model
     FROM turns t JOIN sessions s ON s.id = t.session_id
     WHERE ${where.join(' AND ')}`,
    ...args,
  );
  let totals = zeroTotals();
  let outside = zeroTotals();
  const byTaskOwn = new Map<string, { projectId: string; taskId: string; totals: UsageTotals; requestId: string | null }>();
  const byReq = new Map<string, { projectId: string; requestId: string; totals: UsageTotals }>();
  const byDay = new Map<string, UsageTotals>();
  const byModel = new Map<string, UsageTotals>();
  for (const r of rows) {
    const t = rowTotals(r);
    for (const [m, mt] of modelSplit(r, t)) byModel.set(m, add(byModel.get(m) ?? zeroTotals(), mt));
    totals = add(totals, t);
    byDay.set(r.day, add(byDay.get(r.day) ?? zeroTotals(), t));
    if (r.origin !== 'board' || !r.entity_id) {
      outside = add(outside, t);
      continue;
    }
    if (r.entity_id.startsWith('TASK-')) {
      const k = `${r.project_id}\u0000${r.entity_id}`;
      const cur = byTaskOwn.get(k) ?? { projectId: r.project_id, taskId: r.entity_id, totals: zeroTotals(), requestId: r.request_id };
      cur.totals = add(cur.totals, t);
      byTaskOwn.set(k, cur);
    }
    const rid = r.request_id ?? (r.entity_id.startsWith('REQ-') ? r.entity_id : null);
    if (rid) {
      const k = `${r.project_id}\u0000${rid}`;
      const cur = byReq.get(k) ?? { projectId: r.project_id, requestId: rid, totals: zeroTotals() };
      cur.totals = add(cur.totals, t);
      byReq.set(k, cur);
    }
  }
  // titles and lead/subtask structure from the board files
  const meta = new Map<string, { title: string; parentTask: string | null; request: string }>();
  const reqTitles = new Map<string, string>();
  const projects = opts.projectId ? [opts.projectId] : [...new Set([...byTaskOwn.values()].map((x) => x.projectId).concat([...byReq.values()].map((x) => x.projectId)))];
  for (const pid of projects) {
    try {
      const svc = registry.get(pid);
      for (const t of svc.repo.listTasks()) meta.set(`${pid}\u0000${t.frontmatter.id}`, { title: t.frontmatter.title, parentTask: t.frontmatter.parent_task, request: t.frontmatter.parent });
      for (const r of svc.repo.listRequests()) reqTitles.set(`${pid}\u0000${r.frontmatter.id}`, r.frontmatter.title);
    } catch {
      /* project gone: ids only */
    }
  }
  // review fix #9: a lead whose subtasks have turns in range gets a row even without turns of its own
  for (const [k, v] of [...byTaskOwn.entries()]) {
    const lead = meta.get(k)?.parentTask;
    if (!lead) continue;
    const lk = `${v.projectId}\u0000${lead}`;
    if (!byTaskOwn.has(lk)) byTaskOwn.set(lk, { projectId: v.projectId, taskId: lead, totals: zeroTotals(), requestId: meta.get(lk)?.request ?? v.requestId });
  }
  const byTask: UsageTaskRow[] = [...byTaskOwn.entries()].map(([k, v]) => {
    const m = meta.get(k);
    const subs = [...byTaskOwn.entries()]
      .filter(([sk]) => meta.get(sk)?.parentTask === v.taskId && sk.startsWith(`${v.projectId}\u0000`))
      .map(([sk, sv]) => ({ taskId: sv.taskId, title: meta.get(sk)?.title ?? null, totals: sv.totals }));
    const total = subs.reduce((acc, s) => add(acc, s.totals), v.totals);
    return {
      ...total,
      projectId: v.projectId,
      taskId: v.taskId,
      title: m?.title ?? null,
      requestId: m?.request ?? v.requestId,
      parentTask: m?.parentTask ?? null,
      own: v.totals,
      subtasks: subs,
    };
  });
  byTask.sort((a, b) => b.costUsd - a.costUsd || a.taskId.localeCompare(b.taskId));
  const byRequest: UsageRequestRow[] = [...byReq.entries()].map(([k, v]) => ({ ...v.totals, projectId: v.projectId, requestId: v.requestId, title: reqTitles.get(k) ?? null }));
  byRequest.sort((a, b) => b.costUsd - a.costUsd || a.requestId.localeCompare(b.requestId));
  // per day: the 30 days ending at `to` (or now), zero-filled, server-local dates
  const end = opts.to ? new Date(new Date(opts.to).getTime() - 1) : (opts.now ?? new Date());
  const days: UsageDayRow[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(end.getFullYear(), end.getMonth(), end.getDate() - i);
    const key = localDay(d);
    days.push({ day: key, ...(byDay.get(key) ?? zeroTotals()) });
  }
  return {
    from: opts.from ?? null,
    to: opts.to ?? null,
    totals,
    byRequest,
    byTask,
    byDay: days,
    outside,
    byModel: [...byModel.entries()].map(([model, v]) => ({ ...v, model, tier: tierOfModel(model) })).sort((a, b) => b.costUsd - a.costUsd || a.model.localeCompare(b.model)),
    limits: planLimits(store),
    generatedAt: new Date().toISOString(),
  };
}

/** The request detail's usage line: the request's own sessions (clarifier/planner) plus its tasks'. */
export interface RequestUsage {
  requestId: string;
  totals: UsageTotals;
  /** clarifier / planner sessions (entity_id = the request) */
  own: UsageTotals;
  /** implementer / reviewer sessions of the request's tasks (subtasks included) */
  tasks: UsageTotals;
  /** M12 (R12-10): plan reviewer sessions of the request (included in own) and the reviews recorded */
  planReview: UsageTotals & { reviews: number };
  /** M14 (§14): verifier sessions of the request (included in own) and the runs */
  verification: UsageTotals & { runs: number };
}

/**
 * Usage of one request (R6-15 rules: ended turns of any status, running turns excluded, board
 * sessions only): sessions whose entity is the request, or one of its tasks, or that carry the
 * request id.
 */
export function requestUsage(store: Store, projectId: string, requestId: string, taskIds: string[]): RequestUsage {
  const ids = [...new Set(taskIds)];
  const rows = store.db.all<Row>(
    `SELECT s.project_id, s.entity_id, s.request_id, s.origin, s.role, '' AS day,
            t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_write_tokens, t.cost_usd
     FROM turns t JOIN sessions s ON s.id = t.session_id
     WHERE t.ended_at IS NOT NULL AND t.status <> 'running' AND s.project_id = ? AND s.origin = 'board'
       AND (s.entity_id = ? OR s.request_id = ?${ids.length ? ` OR s.entity_id IN (${ids.map(() => '?').join(',')})` : ''})`,
    projectId,
    requestId,
    requestId,
    ...ids,
  );
  let own = zeroTotals();
  let tasks = zeroTotals();
  let review = zeroTotals();
  let verify = zeroTotals();
  for (const r of rows) {
    if (r.entity_id === requestId) {
      own = add(own, rowTotals(r));
      if ((r as { role?: string }).role === 'reviewer') review = add(review, rowTotals(r));
      if ((r as { role?: string }).role === 'verifier') verify = add(verify, rowTotals(r));
    } else tasks = add(tasks, rowTotals(r));
  }
  return {
    requestId,
    totals: add(own, tasks),
    own,
    tasks,
    planReview: { ...review, reviews: store.planReviews(projectId, requestId).length },
    verification: { ...verify, runs: store.verificationsFor(projectId, requestId).length },
  };
}

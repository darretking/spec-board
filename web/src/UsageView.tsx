// M8 (C3, R6-14, R6-15): the Usage view — totals, per-day bars, tables by request and task, plan limits.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type UsageReport } from './api';
import { CircleAlert } from 'lucide-preact';
import { Icon } from './Icon';
import { Banner } from './Banner';
import { Skeleton } from './Skeleton';

type Totals = UsageReport['totals'];
const tokens = (t: Totals) => t.inputTokens + t.outputTokens;
const money = (n: number) => `$${n.toFixed(n < 1 ? 3 : 2)}`;
const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString());

const WINDOW_LABEL: Record<string, string> = {
  five_hour: '5-hour window',
  seven_day: 'Weekly window',
  seven_day_opus: 'Weekly window (Opus)',
  seven_day_sonnet: 'Weekly window (Sonnet)',
  seven_day_overage_included: 'Weekly window (incl. overage)',
  overage: 'Overage',
  unknown: 'Plan limit',
};

export function UsageView({ pid, projectName, refreshKey }: { pid: string; projectName: string; refreshKey: string }) {
  const [u, setU] = useState<UsageReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .usage({ project: pid })
      .then((x) => live && (setU(x), setErr(null)))
      .catch((e) => live && setErr(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [pid, refreshKey]);
  return (
    <>
      <div class="header">
        <h1>Usage</h1>
        <span class="summary">{projectName} · tokens and cost per task, request and day</span>
      </div>
      {err && (
        <Banner tone="error" label="Usage unavailable">
          {err}
        </Banner>
      )}
      {!u ? <Skeleton lines={6} label="Loading usage…" /> : <UsageBody u={u} />}
    </>
  );
}

export function UsageBody({ u, now = Date.now() }: { u: UsageReport; now?: number }) {
  return (
    <div class="usage section">
      <div class="usage-totals" role="group" aria-label="Totals">
        <Stat label="Input tokens" value={fmtTokens(u.totals.inputTokens)} />
        <Stat label="Output tokens" value={fmtTokens(u.totals.outputTokens)} />
        <Stat label="Cache read" value={fmtTokens(u.totals.cacheReadTokens)} />
        <Stat label="Cost (est.)" value={money(u.totals.costUsd)} />
        <Stat label="Turns" value={String(u.totals.turns)} />
      </div>
      <p class="hint">
        Cost is the SDK's estimate. Interrupted or failed turns may under-count{u.totals.costUnknownTurns ? `; ${u.totals.costUnknownTurns} turn(s) reported no cost` : ''}. Running turns are not
        included yet.
      </p>
      <LimitsCard limits={u.limits} now={now} />
      <DayBars days={u.byDay} />
      <UsageTable
        title="By request"
        rows={u.byRequest.map((r) => ({ key: r.requestId, id: r.requestId, title: r.title ?? '', totals: r }))}
      />
      <UsageTable
        title="By task"
        rows={taskRows(u)}
      />
      {(u.byModel ?? []).length > 0 && (
        <UsageTable title="By model" rows={(u.byModel ?? []).map((m) => ({ key: m.model, id: m.model, title: m.tier ? m.tier[0]!.toUpperCase() + m.tier.slice(1) : 'custom', totals: m }))} />
      )}
      {u.outside.turns > 0 && (
        <p class="hint">
          Sessions outside the board: {fmtTokens(tokens(u.outside))} tokens · {money(u.outside.costUsd)} est.
        </p>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div class="stat">
      <span class="stat-label">{label}</span>
      <span class="stat-value">{value}</span>
    </div>
  );
}

/** R6-14: plan-limit windows from the latest rate-limit event per window; never estimated. */
export function LimitsCard({ limits, now }: { limits: UsageReport['limits']; now: number }) {
  return (
    <section class="limits-card" aria-label="Plan limits">
      <h3>Plan limits</h3>
      {'available' in limits ? (
        <p>Not available — Claude Code has not reported plan-limit information yet.</p>
      ) : (
        <ul>
          {limits.windows.map((w) => {
            const past = w.resetsAt !== null && new Date(w.resetsAt).getTime() <= now;
            return (
              <li key={w.window}>
                <strong>{WINDOW_LABEL[w.window] ?? w.window}</strong>{' '}
                {past ? (
                  <span>reset — no current data</span>
                ) : (
                  <span>
                    {w.status === 'rejected' ? (
                      <span class="status-chip problem">
                        <Icon icon={CircleAlert} size={14} />
                        limit reached
                      </span>
                    ) : w.status === 'allowed_warning' ? (
                      <span class="status-chip review">close to the limit</span>
                    ) : (
                      'within the limit'
                    )}
                    {w.utilization !== undefined ? ` · ${Math.round(w.utilization * 100)}% used` : ''}
                    {w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : ''}
                  </span>
                )}
                <span class="hint"> · as of {new Date(w.observedAt).toLocaleString()}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Per-day tokens (one hue, labelled axes, server-local dates). */
function DayBars({ days }: { days: UsageReport['byDay'] }) {
  const max = Math.max(1, ...days.map((d) => tokens(d)));
  const W = 600;
  const H = 160;
  const padL = 48;
  const padR = 24; // M14 UI fix: room for the last x-axis label
  const padB = 28;
  const bw = (W - padL - padR) / days.length;
  return (
    <figure class="day-bars">
      <figcaption>Tokens per day (last 30 days, server-local dates)</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Tokens per day">
        <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} class="axis" />
        <line x1={padL} y1={4} x2={padL} y2={H - padB} class="axis" />
        <text x={padL - 6} y={12} class="axis-label" text-anchor="end">
          {fmtTokens(max)}
        </text>
        <text x={padL - 6} y={H - padB} class="axis-label" text-anchor="end">
          0
        </text>
        {days.map((d, i) => {
          const h = ((H - padB - 8) * tokens(d)) / max;
          return (
            <rect key={d.day} x={padL + i * bw + 1} y={H - padB - h} width={Math.max(1, bw - 2)} height={h} class="bar">
              <title>{`${d.day}: ${tokens(d).toLocaleString()} tokens, ${money(d.costUsd)} est.`}</title>
            </rect>
          );
        })}
        {[0, Math.floor(days.length / 2), days.length - 1].map((i) =>
          days[i] ? (
            <text key={i} x={i === days.length - 1 ? padL + (i + 1) * bw : padL + i * bw + bw / 2} y={H - 8} class="axis-label" text-anchor={i === days.length - 1 ? 'end' : 'middle'}>
              {days[i]!.day.slice(5)}
            </text>
          ) : null,
        )}
      </svg>
    </figure>
  );
}

type SortKey = 'id' | 'tokens' | 'cost' | 'turns';

interface Row {
  key: string;
  id: string;
  title: string;
  totals: Totals;
  detail?: string;
  /** review fix #9: subtask rows nested under their lead (already included in its total) */
  children?: Row[];
}

/** By task: leads include their subtasks; subtask rows are nested and marked "included in TASK-x". */
export function taskRows(u: UsageReport): Row[] {
  const present = new Set(u.byTask.map((t) => t.taskId));
  const row = (t: UsageReport['byTask'][number]): Row => ({
    key: t.taskId,
    id: t.taskId,
    title: t.title ?? '',
    totals: t,
    detail: t.subtasks.length ? `own ${money(t.own.costUsd)} + subtasks ${money(t.costUsd - t.own.costUsd)}` : undefined,
  });
  return u.byTask
    .filter((t) => !t.parentTask || !present.has(t.parentTask))
    .map((t) => ({
      ...row(t),
      children: u.byTask.filter((s) => s.parentTask === t.taskId).map((s) => ({ ...row(s), key: `${t.taskId}/${s.taskId}`, detail: `included in ${t.taskId}` })),
    }));
}

function UsageTable({ title, rows }: { title: string; rows: Row[] }) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'cost', desc: true });
  const sorted = useMemo(() => {
    const v = (r: (typeof rows)[number]) => (sort.key === 'id' ? r.id : sort.key === 'tokens' ? tokens(r.totals) : sort.key === 'cost' ? r.totals.costUsd : r.totals.turns);
    return [...rows].sort((a, b) => {
      const x = v(a);
      const y = v(b);
      const c = x < y ? -1 : x > y ? 1 : 0;
      return sort.desc ? -c : c;
    });
  }, [rows, sort]);
  const th = (k: SortKey, label: string) => (
    <th aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button class="th-btn" onClick={() => setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : k !== 'id' }))}>
        {label}
        {sort.key === k ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );
  return (
    <section>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p class="hint">Nothing yet.</p>
      ) : (
        <table class="usage-table">
          <thead>
            <tr>
              {th('id', 'ID')}
              <th>Title</th>
              {th('tokens', 'Tokens')}
              {th('cost', 'Cost (est.)')}
              {th('turns', 'Turns')}
            </tr>
          </thead>
          <tbody>
            {sorted.flatMap((r) => [r, ...(r.children ?? [])]).map((r) => (
              <tr key={r.key} class={r.key.includes('/') ? 'sub-row' : undefined}>
                <td class="mono">{r.key.includes('/') ? `↳ ${r.id}` : r.id}</td>
                <td>
                  {r.title}
                  {r.detail && <div class="hint">{r.detail}</div>}
                </td>
                <td>{fmtTokens(tokens(r.totals))}</td>
                <td>{money(r.totals.costUsd)}</td>
                <td>{r.totals.turns}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

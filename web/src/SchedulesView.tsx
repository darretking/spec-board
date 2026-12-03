// M8 (C2, R6-13): the Schedules view — rule text (with its time zone), next run, last run, enabled
// toggle, Run now, delete, and "switch to current tz".
import { useEffect, useState } from 'preact/hooks';
import { api, type ScheduleView } from './api';
import { askConfirm } from './ConfirmDialog';
import { Skeleton } from './Skeleton';

type Toast = (msg: string, error?: boolean) => void;

const RUN_STATE: Record<string, string> = { pending: 'pending', created: 'created', skipped: 'skipped', error: 'error' };

export function SchedulesView({ pid, refreshKey, toast }: { pid: string; refreshKey: string; toast: Toast }) {
  const [list, setList] = useState<ScheduleView[] | null>(null);
  const [gen, setGen] = useState(0);
  useEffect(() => {
    let live = true;
    api
      .schedules(pid)
      .then((r) => live && setList(r.schedules))
      .catch((e) => live && toast(e instanceof Error ? e.message : String(e), true));
    return () => {
      live = false;
    };
  }, [pid, refreshKey, gen, toast]);
  const act = (fn: () => Promise<unknown>, ok: string) =>
    void fn()
      .then(() => {
        toast(ok);
        setGen((g) => g + 1);
      })
      .catch((e) => toast(e instanceof Error ? e.message : String(e), true));
  return (
    <>
      <div class="header">
        <h1>Schedules</h1>
        <span class="summary">Repeating tasks. Each run is a new task on its own branch; runs missed while Specboard was off run once.</span>
      </div>
      {!list ? <Skeleton lines={4} label="Loading schedules…" /> : <ScheduleList list={list} act={act} pid={pid} />}
    </>
  );
}

export function ScheduleList({ list, pid, act, localTz = Intl.DateTimeFormat().resolvedOptions().timeZone }: { list: ScheduleView[]; pid: string; act: (fn: () => Promise<unknown>, ok: string) => void; localTz?: string }) {
  if (!list.length) return <div class="placeholder">No schedules. Choose “Repeat” in the New request dialog to add one.</div>;
  return (
    <table class="usage-table schedules">
      <thead>
        <tr>
          <th>Task</th>
          <th>Repeat</th>
          <th>Next run</th>
          <th>Last run</th>
          <th>Enabled</th>
          <th>
            <span class="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {list.map((s) => (
          <tr key={s.id}>
            <td>
              {s.template.title}
              <div class="hint mono">{s.template.request}</div>
            </td>
            <td>
              {s.ruleText}
              <div class="hint">
                {s.rule.tz}
                {s.rule.tz !== localTz && (
                  <>
                    {' · '}
                    <button class="link-btn" onClick={() => act(() => api.patchSchedule(pid, s.id, { tz: localTz }), `Now in ${localTz}`)}>
                      switch to {localTz}
                    </button>
                  </>
                )}
              </div>
            </td>
            <td>{s.enabled ? new Date(s.nextRunAt).toLocaleString() : 'paused'}</td>
            <td>
              {s.lastRun ? (
                <>
                  {new Date(s.lastRun.slotAt).toLocaleString()} · {RUN_STATE[s.lastRun.state] ?? s.lastRun.state}
                  {s.lastRun.taskId && <span class="mono"> {s.lastRun.taskId}</span>}
                  {s.lastRun.error && <div class="hint">{s.lastRun.error}</div>}
                </>
              ) : (
                '—'
              )}
            </td>
            <td>
              <label class="toggle">
                <input
                  type="checkbox"
                  checked={s.enabled}
                  aria-label={`Enable schedule ${s.template.title}`}
                  onChange={(e) => {
                    const on = (e.target as HTMLInputElement).checked;
                    act(() => api.patchSchedule(pid, s.id, { enabled: on }), on ? 'Schedule enabled' : 'Schedule paused');
                  }}
                />
              </label>
            </td>
            <td class="actions">
              <button class="btn" onClick={() => act(() => api.runSchedule(pid, s.id), 'Run started')}>
                Run now
              </button>
              <button
                class="btn danger"
                onClick={async () => {
                  if (await askConfirm({ title: `Delete the schedule “${s.template.title}”?`, message: 'Tasks it already created stay.', confirmLabel: 'Delete schedule', destructive: true }))
                    act(() => api.deleteSchedule(pid, s.id), 'Schedule deleted');
                }}
              >
                Delete
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Settings sections for M9/M10: "Use from your terminal" (terminal tokens, R9-13) and "Clean up"
// (stale worktrees with sizes, R9-11). M13: "Remove this project" (R13-5, R13-6).
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, type ProjectSummary, type RemovalPlan, type StaleWorktree, type TerminalTokenView } from './api';
import { askConfirm, askConfirmChoice } from './ConfirmDialog';
import { Trash2 } from 'lucide-preact';
import { BusyLabel, Icon } from './Icon';

type Toast = (msg: string, error?: boolean) => void;
const errMsg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

const size = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n > 1e3 ? `${(n / 1e3).toFixed(0)} kB` : `${n} B`);

export function TerminalSection({ projects, toast }: { projects: ProjectSummary[]; toast: Toast }) {
  const [tokens, setTokens] = useState<TerminalTokenView[]>([]);
  const [label, setLabel] = useState('');
  const [project, setProject] = useState(projects[0]?.id ?? '');
  const [userScope, setUserScope] = useState(false);
  const [created, setCreated] = useState<{ command: string; cwd: string | null; warning: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api
      .terminalTokens()
      .then((t) => setTokens(t.tokens))
      .catch(() => undefined);
  useEffect(() => void load(), []);
  const name = (pid: string | null) => (pid ? (projects.find((p) => p.id === pid)?.name ?? pid) : 'all projects');
  return (
    <section class="section" aria-label="Use from your terminal">
      <h3>Use from your terminal</h3>
      <p class="hint">
        Lets Claude Code in a terminal file requests and todos on this board, wait for them and message them. A token is bound to one project and its command adds the server for that project's
        folder only (<span class="mono">--scope local</span>).
      </p>
      <form
        class="token-form"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          api
            .createTerminalToken({ label: label.trim(), scope: userScope ? 'user' : 'project', ...(userScope ? {} : { projectId: project }) })
            .then((r) => {
              setCreated({ command: r.command, cwd: r.cwd, warning: r.warning });
              setLabel('');
              void load();
            })
            .catch((err) => toast(errMsg(err), true))
            .finally(() => setBusy(false));
        }}
      >
        <label class="field">
          <span>Label</span>
          <input value={label} placeholder="e.g. my laptop" onInput={(e) => setLabel((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field">
          <span>Project</span>
          <select value={project} disabled={userScope} onChange={(e) => setProject((e.target as HTMLSelectElement).value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label class="toggle">
          <input type="checkbox" checked={userScope} onChange={(e) => setUserScope((e.target as HTMLInputElement).checked)} /> All projects (user scope — opt-in)
        </label>
        <div class="actions">
          <button class="btn primary" type="submit" disabled={busy || !label.trim() || (!userScope && !project)}>
            Create token
          </button>
        </div>
      </form>
      {created && (
        <div class="banner token-once tone-success" role="status">
          <p>
            {created.cwd ? (
              <>
                Run this in <span class="mono">{created.cwd}</span>:
              </>
            ) : (
              'Run this in any terminal:'
            )}
          </p>
          <pre class="mono command">{created.command}</pre>
          <div class="actions">
            <button
              class="btn"
              onClick={() =>
                void navigator.clipboard
                  .writeText(created.command)
                  .then(() => toast('Copied'))
                  .catch(() => toast('Copy failed; select the text instead', true))
              }
            >
              Copy
            </button>
            <button class="btn" onClick={() => setCreated(null)}>
              Done
            </button>
          </div>
          <p class="hint">{created.warning}</p>
        </div>
      )}
      {tokens.length > 0 && (
        <table class="list-table">
          <thead>
            <tr>
              <th>Label</th>
              <th>Scope</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tokens.map((t) => (
              <tr key={t.id}>
                <td>{t.label}</td>
                <td>{name(t.projectId)}</td>
                <td>{t.revokedAt ? 'revoked' : t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'never'}</td>
                <td>
                  {!t.revokedAt && (
                    <button
                      class="btn danger small"
                      onClick={async () => {
                        if (!(await askConfirm({ title: `Revoke the token “${t.label}”?`, message: 'Terminals using it stop working.', confirmLabel: 'Revoke', destructive: true }))) return;
                        void api
                          .revokeTerminalToken(t.id)
                          .then(load)
                          .catch((e) => toast(errMsg(e), true));
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function CleanupSection({ projects, toast }: { projects: ProjectSummary[]; toast: Toast }) {
  const [list, setList] = useState<StaleWorktree[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** review #4: dirty items need an explicit per-item force */
  const [forced, setForced] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const key = (w: StaleWorktree) => `${w.projectId}/${w.entityId}`;
  const load = () =>
    api
      .staleWorktrees()
      .then((r) => {
        setList(r.worktrees);
        setPicked(new Set());
        setForced(new Set());
      })
      .catch((e) => toast(errMsg(e), true));
  return (
    <section class="section" aria-label="Clean up">
      <h3>Clean up</h3>
      <p class="hint">Worktrees of done or abandoned tasks (and of tasks that no longer exist). Branches are kept.</p>
      <div class="actions">
        <button class="btn" onClick={() => void load()}>
          {list ? 'Refresh' : 'Find stale worktrees'}
        </button>
      </div>
      {list && list.length === 0 && <span class="hint">Nothing to clean up.</span>}
      {list && list.length > 0 && (
        <>
          <table class="list-table">
            <thead>
              <tr>
                <th />
                <th>Worktree</th>
                <th>Why</th>
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              {list.map((w) => (
                <tr key={key(w)}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${w.entityId}`}
                      checked={picked.has(key(w))}
                      onChange={(e) => {
                        const next = new Set(picked);
                        if ((e.target as HTMLInputElement).checked) next.add(key(w));
                        else next.delete(key(w));
                        setPicked(next);
                      }}
                    />
                  </td>
                  <td>
                    <span class="mono">{w.entityId}</span> · {projects.find((p) => p.id === w.projectId)?.name ?? w.projectId}
                  </td>
                  <td>
                    {w.reason}
                    {w.dirty.length > 0 && (
                      <div class="dirty-note">
                        <span>Uncommitted files: </span>
                        <span class="mono">{w.dirty.slice(0, 8).join(', ')}{w.dirty.length > 8 ? ', …' : ''}</span>
                        <label class="toggle">
                          <input
                            type="checkbox"
                            aria-label={`Remove  anyway, losing these files`}
                            checked={forced.has(key(w))}
                            onChange={(e) => {
                              const next = new Set(forced);
                              if ((e.target as HTMLInputElement).checked) next.add(key(w));
                              else next.delete(key(w));
                              setForced(next);
                            }}
                          />{' '}
                          Remove anyway (these files are lost)
                        </label>
                      </div>
                    )}
                  </td>
                  <td>{size(w.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div class="actions">
            <button
              class="btn danger"
              disabled={busy || picked.size === 0}
              onClick={async () => {
                if (!(await askConfirm({ title: `Remove ${picked.size} worktree(s)?`, message: 'Their branches are kept.', confirmLabel: 'Remove', destructive: true }))) return;
                setBusy(true);
                const items = list.filter((w) => picked.has(key(w))).map((w) => ({ projectId: w.projectId, entityId: w.entityId, force: forced.has(key(w)) }));
                api
                  .cleanStale(items)
                  .then((r) => {
                    toast(`Removed ${r.removed.length}${r.failed.length ? `; ${r.failed.length} failed: ${r.failed.map((f) => `${f.entityId} (${f.error})`).join(', ')}` : ''}`, r.failed.length > 0);
                    void load();
                  })
                  .catch((e) => toast(errMsg(e), true))
                  .finally(() => setBusy(false));
              }}
            >
              Remove selected
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * M12 (R12-9, R12-11): per-project independent plan review (board/config.yml `plan_review`):
 * rounds (0–3; 0 = request plans go to you unreviewed) and whether task plans get an AI review.
 */
export function PlanReviewSection({ projects, toast }: { projects: ProjectSummary[]; toast: Toast }) {
  const [cfg, setCfg] = useState<Record<string, { rounds: number; tasks: boolean } | null>>({});
  useEffect(() => {
    let off = false;
    for (const p of projects)
      void api
        .board(p.id)
        .then((b) => !off && setCfg((c) => ({ ...c, [p.id]: b.config.plan_review ?? { rounds: 2, tasks: true } })))
        .catch(() => !off && setCfg((c) => ({ ...c, [p.id]: null })));
    return () => {
      off = true;
    };
  }, [projects.map((p) => p.id).join(',')]);
  const save = async (pid: string, patch: { rounds?: number; tasks?: boolean }) => {
    try {
      await api.patchProject(pid, { planReview: patch });
      setCfg((c) => ({ ...c, [pid]: { ...(c[pid] ?? { rounds: 2, tasks: true }), ...patch } }));
      toast('Saved');
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  return (
    <>
      <h3>Independent plan review</h3>
      <span class="hint">
        Every plan an agent writes is checked by a different agent (fresh session, read-only) before it reaches you. Rounds is the maximum number of reviews per plan (0 turns
        request plan review off). The setting is stored in each project's board/config.yml (plan_review).
      </span>
      {projects.length === 0 && <span class="hint">No projects yet.</span>}
      {projects.map((p) => {
        const c = cfg[p.id];
        return (
          <div class="field" key={p.id}>
            <span>{p.name}</span>
            {c === undefined ? (
              <span class="hint">Loading…</span>
            ) : c === null ? (
              <span class="hint">Unavailable.</span>
            ) : (
              <div class="opts">
                <label class="field">
                  <span>Request plan reviews</span>
                  <select aria-label={`Plan review rounds for ${p.name}`} class="btn" value={c.rounds} onChange={(e) => void save(p.id, { rounds: Number((e.target as HTMLSelectElement).value) })}>
                    <option value={0}>Off</option>
                    {[1, 2, 3].map((n) => (
                      <option key={n} value={n}>
                        Up to {n}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="toggle">
                  <input type="checkbox" checked={c.tasks} onChange={(e) => void save(p.id, { tasks: (e.target as HTMLInputElement).checked })} /> Review task plans
                </label>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * M13 (§3, R13-5, R13-6): remove a project after an in-app confirm that lists what happens. For the
 * demo, "Also delete the folder" is ticked only when every safety check passed; otherwise the
 * reasons are listed and deleting needs a second confirmation (blocked folders can't be deleted).
 * Resolves true when the project was removed.
 */
export async function removeProjectFlow(project: ProjectSummary, toast: Toast): Promise<boolean> {
  let plan: RemovalPlan;
  try {
    plan = await api.removalPlan(project.id);
  } catch (e) {
    toast(errMsg(e), true);
    return false;
  }
  const items: string[] = ['Running and queued agent sessions of this project are stopped.'];
  const existing = plan.worktrees.filter((w) => w.exists);
  if (plan.isDemo) {
    items.push('Its Specboard worktrees and specboard/* branches are deleted.');
    for (const w of existing.filter((x) => x.dirty)) items.push(`Kept (uncommitted changes): ${w.path}`);
  } else {
    items.push('Your folder, its worktrees and its branches stay on disk (they may hold unmerged work).');
    for (const w of existing) items.push(`Kept: ${w.path}${w.branch ? ` (${w.branch})` : ''}`);
  }
  items.push('Its conversations, usage, reviews and other runtime history are deleted from Specboard.');
  const f = plan.folder;
  if (f?.blocked.length) items.push(...f.blocked.map((r) => `Folder can’t be deleted: ${r}`));
  else if (f?.warnings.length) items.push(...f.warnings.map((r) => `Not safe to delete the folder: ${r}`));
  const r = await askConfirmChoice({
    title: `Remove ${plan.name}?`,
    message: plan.isDemo
      ? `The demo project at ${plan.root} is unregistered.`
      : `${plan.root} is unregistered. Specboard never deletes your repository.${existing.length ? ' To delete its worktrees, use Settings → Clean up before removing it.' : ''}`,
    items,
    confirmLabel: 'Remove project',
    destructive: true,
    checkbox: f
      ? {
          label: `Also delete the folder ${plan.root}`,
          checked: f.safe,
          disabled: f.blocked.length > 0,
          hint: f.safe ? undefined : f.blocked.length ? '(blocked — see above)' : '(unticked: see the reasons above)',
        }
      : undefined,
  });
  if (!r.ok) return false;
  const deleteFolder = !!f && r.checked && f.blocked.length === 0;
  let force = false;
  if (deleteFolder && !f!.safe) {
    force = await askConfirm({
      title: 'Delete the folder anyway?',
      message: 'These checks failed. Deleting the folder loses this work for good:',
      items: f!.warnings,
      confirmLabel: 'Delete the folder anyway',
      cancelLabel: 'Keep the folder',
      destructive: true,
    });
  }
  // R13-6: dirty demo worktrees are kept (the first dialog said so) unless discarding them is
  // confirmed on its own, naming each one — confirming the folder warnings never implies it
  const dirty = plan.isDemo ? existing.filter((w) => w.dirty) : [];
  let discardDirtyWorktrees = false;
  if (dirty.length) {
    discardDirtyWorktrees = await askConfirm({
      title: 'Discard the uncommitted changes in these worktrees?',
      message: 'Keep them to leave the worktrees on disk (their branches stay too).',
      items: dirty.map((w) => `${w.entityId}: ${w.path}`),
      confirmLabel: 'Discard changes',
      cancelLabel: 'Keep them',
      destructive: true,
    });
  }
  try {
    const s = await api.removeProject(project.id, { deleteFolder: deleteFolder && (f!.safe || force), forceFolder: force, discardDirtyWorktrees });
    const kept = [...s.kept.worktrees.map((w) => `Kept ${w.path} (${w.reason})`), ...s.kept.folderReasons.map((x) => `Folder kept: ${x}`), ...s.leftovers.map((x) => `Could not delete: ${x}`)];
    if (kept.length) {
      await askConfirm({ title: `${plan.name} was removed`, message: s.removed.folder ? 'The folder was deleted.' : 'The folder was kept.', items: kept, confirmLabel: 'OK', cancelLabel: null });
    } else toast(`${plan.name} removed${s.removed.folder ? ' and its folder deleted' : ''}`);
    return true;
  } catch (e) {
    toast(errMsg(e), true);
    return false;
  }
}

/** Settings → Remove this project (the selected project). */
export function RemoveProjectSection({ project, toast, onRemoved }: { project: ProjectSummary | null; toast: Toast; onRemoved?: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!project) return null;
  return (
    <section class="section" aria-label="Remove this project">
      <h3>This project</h3>
      <p class="hint">
        {project.demo
          ? 'The demo project can be removed any time — together with its folder when nothing of yours is in it.'
          : `Removing ${project.name} only unregisters it: Specboard never deletes your repository.`}
      </p>
      <div class="actions">
        <button
          class="btn danger"
          disabled={busy}
          aria-busy={busy ? 'true' : undefined}
          onClick={() => {
            setBusy(true);
            void removeProjectFlow(project, toast)
              .then((ok) => ok && onRemoved?.())
              .finally(() => setBusy(false));
          }}
        >
          <BusyLabel busy={busy} label={<><Icon icon={Trash2} />Remove this project…</>} busyLabel="Removing…" />
        </button>
      </div>
    </section>
  );
}

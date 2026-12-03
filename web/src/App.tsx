import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { DemoStage } from '../../src/server/events';
import { api, ApiError, connectEvents, type AdoptedView, type BoardSnapshot, type MessageView, type OutsideView, type ProjectSummary, type RepeatInput, type Settings, type TaskDefaultsInput } from './api';
import { Board, type Filter, type Selection } from './Board';
import { RequestDetail, TaskDetail } from './Dock';
import { ProposalDock } from './Proposal';
import { dialogDefaults, planReviewHint } from './defaults';
import { ChangelogView, ProposalsView, SpecView } from './SpecViews';
import { maybeAskNotificationPermission, needsYouKeyAction, nextProjectWithFlags, notify, oldestFlag, setNeedsYouCount } from './needs-you';
import { UsageView } from './UsageView';
import { SchedulesView } from './SchedulesView';
import { AdoptedDock, OutsideDock, OutsideRow, type OutsideSel } from './Outside';
import { CleanupSection, PlanReviewSection, RemoveProjectSection, TerminalSection, removeProjectFlow } from './SettingsExtra';
import { boardRefetcher, isTurnBoundary, patchStatusLine, useOnScreen, visibleInterval } from './live';

type View = 'board' | 'spec' | 'proposals' | 'requests' | 'usage' | 'schedules' | 'changelog' | 'settings';
const NAV: { id: View; label: string; milestone?: number }[] = [
  { id: 'board', label: 'Board' },
  { id: 'spec', label: 'Spec' },
  { id: 'proposals', label: 'Proposals' },
  { id: 'requests', label: 'Requests', milestone: 5 },
  { id: 'usage', label: 'Usage' },
  { id: 'schedules', label: 'Schedules' },
  { id: 'changelog', label: 'Changelog' },
  { id: 'settings', label: 'Settings' },
];

/** R3-9: proposal flags carry the proposal id as their detail prefix ("PROP-007: …"). */
export function flagProposal(detail: string): string | null {
  return /^(PROP-\d{3,}):/.exec(detail)?.[1] ?? null;
}

const LAST_PROJECT = 'sb.project';
const relTime = (iso: string, now: number) => {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
};

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [pid, setPid] = useState<string | null>(null);
  const [snap, setSnap] = useState<BoardSnapshot | null>(null);
  const [view, setView] = useState<View>('board');
  const [selected, setSelected] = useState<Selection>(null);
  /** proposal open in the review dock (any view) */
  const [proposalId, setProposalId] = useState<string | null>(null);
  /** file (and section) the Spec view should show */
  const [specTarget, setSpecTarget] = useState<{ path: string; section: string | null } | null>(null);
  const [filter, setFilter] = useState<Filter>({ kind: 'all' });
  const [dialog, setDialog] = useState<'new' | 'project' | null>(null);
  const [toastMsg, setToastMsg] = useState<{ text: string; error: boolean } | null>(null);
  const [liveMsgs, setLiveMsgs] = useState<MessageView[]>([]);
  const [now, setNow] = useState(Date.now());
  const [agents, setAgents] = useState<{ running: number; max: number } | null>(null);
  /** M10 (B2): outside sessions and the sessions continued here; refreshed every 30 s on the board */
  const [outside, setOutside] = useState<{ sessions: OutsideView[]; adopted: AdoptedView[] } | null>(null);
  const [outsideSel, setOutsideSel] = useState<OutsideSel>(null);
  const [outsideGen, setOutsideGen] = useState(0);
  const pidRef = useRef<string | null>(null);
  pidRef.current = pid;
  const snapRef = useRef<BoardSnapshot | null>(null);
  snapRef.current = snap;
  const projectsRef = useRef<ProjectSummary[] | null>(null);
  projectsRef.current = projects;
  /** bumps on every SSE (re)connect so open panels refetch what they show */
  const [connGen, setConnGen] = useState(0);
  /** settings.notifications (refreshed on every connect) */
  const notifyRef = useRef(true);
  /** M13 (R13-9): the demo install in progress (stage from demo_progress events) */
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoStage, setDemoStage] = useState<DemoStage | null>(null);

  const toast = useCallback((text: string, error = false) => {
    setToastMsg({ text, error });
    window.setTimeout(() => setToastMsg((t) => (t?.text === text ? null : t)), error ? 6000 : 2500);
  }, []);

  const loadProjects = useCallback(async () => {
    const ps = await api.projects();
    setProjects(ps);
    setPid((cur) => {
      if (cur && ps.some((p) => p.id === cur)) return cur;
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(LAST_PROJECT);
      } catch {
        /* ignore */
      }
      return ps.find((p) => p.id === saved)?.id ?? ps[0]?.id ?? null;
    });
  }, []);

  const loadBoard = useCallback(async () => {
    const p = pidRef.current;
    if (!p) return;
    try {
      const s = await api.board(p);
      if (pidRef.current === p) setSnap(s);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) void loadProjects();
    }
  }, [loadProjects]);

  useEffect(() => {
    void loadProjects().catch((e) => toast(String(e), true));
  }, [loadProjects, toast]);

  useEffect(() => {
    setSnap(null);
    setSelected(null);
    setProposalId(null);
    setSpecTarget(null);
    setFilter({ kind: 'all' });
    setLiveMsgs([]);
    setOutside(null);
    setOutsideSel(null);
    if (pid) {
      try {
        localStorage.setItem(LAST_PROJECT, pid);
      } catch {
        /* ignore */
      }
      void loadBoard();
    }
  }, [pid, loadBoard]);

  // Live updates (D-37): refetch on every (re)connect. Only board-level events refetch the
  // snapshot, debounced and coalesced (boardRefetcher); `message` events only append to the open
  // conversation and `status_line` events patch the card in place — an agent turn streams
  // hundreds of those. Nothing is fetched while the tab is hidden; one refetch follows on return.
  useEffect(() => {
    const board = boardRefetcher(loadBoard);
    const refetch = board.schedule;
    const off = connectEvents(
      (e) => {
        if (e.type === 'projects_changed') void loadProjects();
        if (e.type === 'demo_progress') setDemoStage(e.stage === 'done' || e.stage === 'error' ? null : e.stage);
        if (e.type === 'agents') setAgents({ running: e.running, max: e.max });
        if (e.type === 'needs_you' && e.reason && notifyRef.current && e.projectId !== pidRef.current) {
          // Another project: notify too, naming the project; clicking switches to it.
          const name = projectsRef.current?.find((p) => p.id === e.projectId)?.name ?? e.projectId;
          const other = e.projectId;
          notify(e.entityId, `${name}`, e.reason, e.detail, () => setPid(other));
        }
        // other projects' counts feed Shift+J
        if (e.type === 'needs_you' && e.projectId !== pidRef.current) void loadProjects();
        if (!('projectId' in e) || e.projectId !== pidRef.current) return;
        if (e.type === 'message') {
          setLiveMsgs((m) => [...m.slice(-500), e.message]);
          return; // the conversation shows it; the board does not change
        }
        // a continued (adopted) session's turn ended: its row card changes
        if (e.type === 'board_changed' && e.entityIds.some((id) => id.startsWith('OUT-'))) setOutsideGen((g) => g + 1);
        if (e.type === 'status_line') {
          const { entityId, text } = e;
          setSnap((s) => (s && s.project.id === e.projectId ? patchStatusLine(s, entityId, text) : s));
          return;
        }
        if (e.type === 'needs_you' && e.reason && notifyRef.current) {
          const s = snapRef.current;
          const title = s?.tasks.find((t) => t.id === e.entityId)?.title ?? s?.requests.find((r) => r.id === e.entityId)?.title ?? '';
          const entity = e.entityId;
          const detail = e.detail;
          notify(entity, title, e.reason, detail, () => openFlag(entity, detail));
        }
        refetch();
      },
      () => {
        void loadProjects();
        void api
          .settings()
          .then((s) => (notifyRef.current = s.notifications))
          .catch(() => undefined);
        setConnGen((g) => g + 1);
        refetch();
      },
    );
    return () => {
      off();
      board.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadBoard, loadProjects]);

  // the "updated n min ago" clock (paused while the tab is hidden)
  useEffect(() => visibleInterval(() => setNow(Date.now()), 30_000), []);

  // M10 (B2): outside sessions — loaded when the board opens, then polled every 30 s only while
  // the "Outside the board" row is on screen and the tab is visible.
  const outsideRef = useRef<HTMLDivElement>(null);
  const outsideOnScreen = useOnScreen(outsideRef, view === 'board' && !!snap);
  useEffect(() => {
    if (!pid || view !== 'board') return;
    let live = true;
    void api
      .outside(pid)
      .then((o) => live && setOutside(o))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pid, view, outsideGen]);
  useEffect(() => {
    if (!pid || view !== 'board' || !outsideOnScreen) return;
    let live = true;
    const stop = visibleInterval(
      () =>
        void api
          .outside(pid)
          .then((o) => live && setOutside(o))
          .catch(() => undefined),
      30_000,
    );
    return () => {
      live = false;
      stop();
    };
  }, [pid, view, outsideOnScreen]);
  // a continued session's status changes at its turn boundaries (not with every streamed message)
  const adoptedTurnMarks = liveMsgs.filter((m) => m.entityId.startsWith('OUT-') && isTurnBoundary(m)).length;
  useEffect(() => {
    if (adoptedTurnMarks) setOutsideGen((g) => g + 1);
  }, [adoptedTurnMarks]);

  const needsCount = snap?.needsYou.length ?? 0;
  useEffect(() => setNeedsYouCount(needsCount), [needsCount]);

  const openEntity = useCallback(
    (id: string) => {
      setView('board');
      setProposalId(null);
      setOutsideSel(null);
      setSelected({ kind: id.startsWith('REQ-') ? 'request' : 'task', id });
      const p = pidRef.current;
      if (p && snapRef.current?.needsYou.some((n) => n.entityId === id)) void api.clearNeedsYou(p, id).catch(() => undefined);
    },
    [],
  );

  /** Open the proposal review dock (stays in the current view; the board highlights its lane). */
  const openProposal = useCallback((id: string) => {
    setSelected(null);
    setProposalId(id);
    const p = pidRef.current;
    const req = snapRef.current?.proposals.find((x) => x.id === id)?.request;
    // R3-9: opening a proposal clears only that proposal's flag.
    if (p && req && snapRef.current?.needsYou.some((n) => n.entityId === req && flagProposal(n.detail) === id)) {
      void api.clearNeedsYou(p, req, id).catch(() => undefined);
    }
  }, []);

  /** Open what a needs-you flag points at: a proposal's dock for proposal flags, else the card. */
  const openFlag = useCallback(
    (entityId: string, detail: string) => {
      const prop = flagProposal(detail);
      if (prop) {
        setView('board');
        openProposal(prop);
      } else openEntity(entityId);
    },
    [openEntity, openProposal],
  );

  const openSpec = useCallback((path: string, section: string | null) => {
    setSpecTarget({ path, section });
    setSelected(null);
    setView('spec');
  }, []);

  // J opens the next card that needs me, in the order the flags were raised; Shift+J jumps to the
  // next project with flags and opens its oldest one (A3).
  const openOldestAfterLoad = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = needsYouKeyAction(e);
      if (!action) return;
      if (action === 'next_project') {
        const target = nextProjectWithFlags(projectsRef.current ?? [], pidRef.current);
        e.preventDefault();
        if (!target) {
          toast('No other project needs you.');
          return;
        }
        openOldestAfterLoad.current = true;
        setView('board');
        setPid(target);
        return;
      }
      const next = oldestFlag(snapRef.current?.needsYou ?? []);
      if (next) {
        e.preventDefault();
        openFlag(next.entityId, next.detail);
      } else toast('Nothing needs you right now.');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openFlag, toast]);
  useEffect(() => {
    if (!openOldestAfterLoad.current || !snap || snap.project.id !== pid) return;
    openOldestAfterLoad.current = false;
    const next = oldestFlag(snap.needsYou);
    if (next) openFlag(next.entityId, next.detail);
  }, [snap, pid, openFlag]);

  const project = projects?.find((p) => p.id === pid) ?? null;
  const hasDemo = !!projects?.some((p) => p.demo);

  /** M13 §2: install the bundled demo (Welcome button, project menu) and open it */
  const installDemo = async () => {
    if (demoBusy) return;
    setDemoBusy(true);
    setDemoStage('verifying');
    try {
      const r = await api.installDemo();
      await loadProjects();
      setPid(r.projectId);
      setView('board');
      toast(r.existing ? 'The demo project is already installed' : `Demo project ready in ${r.dir}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setDemoBusy(false);
      setDemoStage(null);
    }
  };
  const removeCurrent = async () => {
    if (!project) return;
    if (await removeProjectFlow(project, toast)) await loadProjects();
  };
  const selTask = selected?.kind === 'task' ? snap?.tasks.find((t) => t.id === selected.id) : undefined;
  const selReq = selected?.kind === 'request' ? snap?.requests.find((r) => r.id === selected.id) : undefined;
  const pendingProposals = snap?.proposals.filter((p) => p.status === 'pending').length ?? 0;
  const openProposalRequest = proposalId ? (snap?.proposals.find((p) => p.id === proposalId)?.request ?? null) : null;
  /** changes on every board change and reconnect: views and the proposal dock refetch on it */
  const refreshKey = `${snap?.generatedAt ?? ''}:${connGen}`;
  /** proposal statuses (an accept may supersede or stale others): the open proposal dock refetches on it */
  const proposalsKey = snap?.proposals.map((p) => `${p.id}=${p.status}`).join(',') ?? '';
  const agentInfo = agents ?? snap?.agents ?? null;

  const summary = useMemo(() => {
    if (!snap) return '';
    const open = snap.requests.filter((r) => r.status !== 'done' && r.status !== 'cancelled');
    const openIds = new Set(open.map((r) => r.id));
    const tasks = snap.tasks.filter((t) => openIds.has(t.parent) && t.status !== 'draft').length;
    return `${open.length} open request${open.length === 1 ? '' : 's'} · ${tasks} task${tasks === 1 ? '' : 's'} · updated ${relTime(snap.generatedAt, now)}`;
  }, [snap, now]);

  if (projects === null) return <div class="main">Loading…</div>;

  return (
    <div class="app" onClick={maybeAskNotificationPermission}>
      <nav class="sidebar" aria-label="Main">
        <div class="logo">
          <span class="logo-mark" aria-hidden="true">
            <span />
          </span>
          <span class="logo-name">specboard</span>
        </div>
        <div class="side-label" id="proj-label">
          Project
        </div>
        <select
          class="project-select"
          aria-labelledby="proj-label"
          value={pid ?? ''}
          onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value;
            if (v === '__add') setDialog('project');
            else if (v === '__demo') void installDemo();
            else if (v === '__remove') void removeCurrent();
            else setPid(v);
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value="__add">Add project…</option>
          {!hasDemo && (
            <option value="__demo" disabled={demoBusy}>
              Try the demo project
            </option>
          )}
          {project && <option value="__remove">Remove this project…</option>}
        </select>
        {demoBusy && projects.length > 0 && (
          <div class="hint demo-progress" role="status">
            Installing the demo: {DEMO_STAGE_LABEL[demoStage ?? 'verifying']}…
          </div>
        )}
        {NAV.map((n) => (
          <button key={n.id} class={`nav-item${view === n.id ? ' active' : ''}`} aria-current={view === n.id ? 'page' : undefined} onClick={() => setView(n.id)}>
            <span>{n.label}</span>
            {n.id === 'proposals' && pendingProposals > 0 && <span class="count-badge">{pendingProposals}</span>}
          </button>
        ))}
        <div class="side-grow" />
        {snap && (
          <div class="repo-status">
            {snap.repoState.state === 'ok' || snap.repoState.state === 'not_repo' ? '● watching repo' : '● board read-only'}
            <br />
            {snap.repoState.branch ?? snap.config.base_branch} · {agentInfo ? `${agentInfo.running} of ${agentInfo.max} agents running` : ''}
          </div>
        )}
      </nav>

      <main class="main">
        {projects.length === 0 ? (
          <Welcome onAdd={() => setDialog('project')} onDemo={() => void installDemo()} busy={demoBusy} stage={demoStage} />
        ) : view === 'board' ? (
          <>
            <div class="header">
              <h1>Board</h1>
              <span class="summary">{summary}</span>
              <div class="grow" />
              <button
                class={`pill-needs${needsCount ? '' : ' zero'}`}
                onClick={() => {
                  const next = snap?.needsYou[0];
                  if (next) openFlag(next.entityId, next.detail);
                  else toast('Nothing needs you right now.');
                }}
                title="Open the next card that needs you (J)"
              >
                {needsCount} need{needsCount === 1 ? 's' : ''} you
              </button>
              <label class="toggle" title="Free agent slots pick up Planned tasks automatically (agent-filed tasks still plan first and wait for you)">
                <input
                  type="checkbox"
                  checked={project?.autoPickup ?? false}
                  onChange={(e) =>
                    pid &&
                    void api
                      .patchProject(pid, { autoPickup: (e.target as HTMLInputElement).checked })
                      .then(() => loadProjects())
                      .catch((err) => toast(String(err), true))
                  }
                />
                Auto
              </label>
              <select
                class="btn"
                aria-label="Filter"
                value={filter.kind === 'request' ? `req:${filter.id}` : filter.kind}
                onChange={(e) => {
                  const v = (e.target as HTMLSelectElement).value;
                  setFilter(v === 'all' ? { kind: 'all' } : v === 'needs' ? { kind: 'needs' } : v === 'reviewing' ? { kind: 'reviewing' } : { kind: 'request', id: v.slice(4) });
                }}
              >
                <option value="all">All</option>
                <option value="needs">Needs you</option>
                <option value="reviewing">Plan reviews</option>
                {snap?.requests.map((r) => (
                  <option key={r.id} value={`req:${r.id}`}>
                    {r.id} {r.title}
                  </option>
                ))}
              </select>
              <select class="btn" aria-label="Group by" value="request" disabled title="More groupings later">
                <option value="request">Group: Request</option>
              </select>
              <button class="btn primary" onClick={() => setDialog('new')}>
                + New request
              </button>
            </div>
            {snap && snap.repoState.state !== 'ok' && snap.repoState.state !== 'not_repo' && (
              <div class="banner" role="status">
                {snap.repoState.state === 'mid_op'
                  ? 'Your checkout has a merge or rebase in progress; the board is read-only until it finishes.'
                  : `Your checkout is on “${snap.repoState.branch ?? 'a detached HEAD'}”; the board is read-only until you switch back to “${snap.config.base_branch}”.`}
              </div>
            )}
            {snap && snap.baseBehind?.length > 0 && <BaseBehindBanner entries={snap.baseBehind} />}
            {snap ? (
              <Board
                snap={snap}
                filter={filter}
                selected={selected}
                onSelect={(s) => s && openEntity(s.id)}
                onDropTask={(t, ev) =>
                  void api
                    .taskEvent(pid!, t.id, ev)
                    .then(() => toast(`${t.id}: ${ev.type === 'start' ? 'started' : 'stopped'}`))
                    .catch((e) => toast(e instanceof Error ? e.message : String(e), true))
                }
                onOpenProposal={openProposal}
                highlightRequest={openProposalRequest}
              />
            ) : (
              <div class="placeholder">Loading board…</div>
            )}
            {snap && (
              <div ref={outsideRef} class="outside-sentinel">
                <OutsideRow
                  data={outside}
                  selected={outsideSel}
                  onOpen={(s) => {
                    setSelected(null);
                    setProposalId(null);
                    setOutsideSel(s);
                  }}
                />
              </div>
            )}
          </>
        ) : view === 'settings' ? (
          <SettingsView toast={toast} projects={projects} project={project} onRemoved={() => void loadProjects()} />
        ) : view === 'spec' && pid ? (
          <SpecView pid={pid} refreshKey={refreshKey} target={specTarget} onOpenProposal={openProposal} onOpenTask={openEntity} toast={toast} />
        ) : view === 'proposals' && pid ? (
          <ProposalsView pid={pid} refreshKey={refreshKey} selected={proposalId} onOpen={openProposal} toast={toast} />
        ) : view === 'usage' && pid ? (
          <UsageView pid={pid} projectName={project?.name ?? pid} refreshKey={refreshKey} />
        ) : view === 'schedules' && pid ? (
          <SchedulesView pid={pid} refreshKey={refreshKey} toast={toast} />
        ) : view === 'changelog' && pid ? (
          <ChangelogView pid={pid} refreshKey={refreshKey} toast={toast} />
        ) : (
          <>
            <div class="header">
              <h1>{NAV.find((n) => n.id === view)?.label}</h1>
            </div>
            <div class="placeholder">Coming in milestone {NAV.find((n) => n.id === view)?.milestone}.</div>
          </>
        )}
      </main>

      {view === 'board' && snap && pid && selTask && (
        <TaskDetail
          pid={pid}
          task={selTask}
          snap={snap}
          liveMessages={liveMsgs}
          reconnect={connGen}
          onClose={() => setSelected(null)}
          onOpenSpec={openSpec}
          toast={toast}
        />
      )}
      {view === 'board' && snap && pid && selReq && (
        <RequestDetail
          pid={pid}
          request={selReq}
          snap={snap}
          liveMessages={liveMsgs}
          reconnect={connGen}
          onClose={() => setSelected(null)}
          onSelectTask={(id) => openEntity(id)}
          onOpenProposal={openProposal}
          toast={toast}
        />
      )}
      {view === 'board' && snap && pid && !selTask && !selReq && outsideSel?.kind === 'outside' && outside?.sessions.find((s) => s.id === outsideSel.id) && (
        <OutsideDock
          pid={pid}
          session={outside.sessions.find((s) => s.id === outsideSel.id)!}
          snap={snap}
          onClose={() => setOutsideSel(null)}
          onContinued={(s) => {
            setOutsideGen((g) => g + 1);
            if (s.kind === 'task') openEntity(s.id);
            else setOutsideSel({ kind: 'adopted', id: s.id });
          }}
          toast={toast}
        />
      )}
      {view === 'board' && pid && !selTask && !selReq && outsideSel?.kind === 'adopted' && outside?.adopted.find((a) => a.entityId === outsideSel.id) && (
        <AdoptedDock
          pid={pid}
          adopted={outside.adopted.find((a) => a.entityId === outsideSel.id)!}
          liveMessages={liveMsgs}
          reconnect={connGen}
          onClose={() => setOutsideSel(null)}
          toast={toast}
        />
      )}
      {pid && proposalId && view !== 'settings' && (
        <ProposalDock
          onOpenTask={openEntity}
          pid={pid}
          id={proposalId}
          status={snap?.proposals.find((p) => p.id === proposalId)?.status ?? null}
          refreshKey={`${connGen}:${proposalsKey}`}
          onClose={() => setProposalId(null)}
          onResolved={(r) => {
            // the dock closes (the lane highlight goes with it); on the board the request detail
            // shows the result (accepted → active with its tasks, rejected → clarifying again)
            setProposalId(null);
            void loadBoard();
            if (view === 'board') setSelected({ kind: 'request', id: r.request });
          }}
          toast={toast}
        />
      )}

      {dialog === 'new' && pid && (
        <NewRequestDialog
          config={snap?.config}
          onClose={() => setDialog(null)}
          onCreate={async (text, opts, repeat) => {
            const r = await api.createRequest(pid, text, opts, repeat ?? undefined);
            setDialog(null);
            if (r.schedule) {
              toast(`${r.id}: ${r.schedule.ruleText}`);
              await loadBoard();
              setView('schedules');
              return;
            }
            toast(`${r.id} added`);
            await loadBoard();
            openEntity(r.id);
          }}
        />
      )}
      {dialog === 'project' && (
        <AddProjectDialog
          onClose={() => setDialog(null)}
          onAdd={async (path, init) => {
            const p = await api.addProject(path, init);
            setDialog(null);
            await loadProjects();
            setPid(p.id);
            toast(`${p.name} added`);
          }}
        />
      )}
      {toastMsg && (
        <div class={`toast${toastMsg.error ? ' error' : ''}`} role={toastMsg.error ? 'alert' : 'status'}>
          {toastMsg.text}
        </div>
      )}
    </div>
  );
}

/** "Base is behind origin" (R9-11): PRs merged on GitHub that the local base does not have yet. */
export function BaseBehindBanner({ entries }: { entries: BoardSnapshot['baseBehind'] }) {
  const base = entries[0]!.base;
  const what = entries.map((e) => `${e.taskId} (PR #${e.prNumber})`).join(', ');
  return (
    <div class="banner base-behind" role="status">
      Your {base} is behind origin: {what} {entries.length === 1 ? 'was' : 'were'} merged on GitHub. Tasks that depend on {entries.length === 1 ? 'it' : 'them'} wait until you pull — run <code>git pull</code> on {base} in your checkout.
    </div>
  );
}

export const DEMO_STAGE_LABEL: Record<DemoStage, string> = {
  verifying: 'checking the bundled copy',
  cloning: 'copying the repository',
  validating: 'validating the board and spec',
  registering: 'registering it',
  done: 'done',
  error: 'failed',
};

export function Welcome({ onAdd, onDemo, busy = false, stage = null }: { onAdd: () => void; onDemo: () => void; busy?: boolean; stage?: DemoStage | null }) {
  return (
    <div class="section" style={{ maxWidth: 560 }}>
      <h1 style={{ margin: 0 }}>Welcome to Specboard</h1>
      <p>Add a project folder to get started. Specboard creates board/ and spec/ in it if they are missing.</p>
      <div class="actions">
        <button class="btn primary" disabled={busy} onClick={onDemo}>
          Try the demo project
        </button>
        <button class="btn" onClick={onAdd}>
          Add project…
        </button>
      </div>
      <span class="hint">Clones a small sample app with one request already through the whole flow. Remove it any time.</span>
      {busy && (
        <div class="hint demo-progress" role="status">
          Installing the demo: {DEMO_STAGE_LABEL[stage ?? 'verifying']}…
        </div>
      )}
    </div>
  );
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: preact.ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('textarea, input, select, button')?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prev?.focus();
    };
  }, [onClose]);
  return (
    <div class="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="dialog" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function NewRequestDialog({
  config,
  onClose,
  onCreate,
}: {
  config?: BoardSnapshot['config'];
  onClose: () => void;
  onCreate: (text: string, opts: TaskDefaultsInput, repeat: RepeatInput | null) => Promise<void>;
}) {
  // M12 (R12-9): prefilled from the project config (plan review included)
  const d0 = dialogDefaults(config);
  const [text, setText] = useState('');
  const [planFirst, setPlanFirst] = useState(d0.planFirst);
  const [lead, setLead] = useState(false);
  const [rounds, setRounds] = useState(d0.rounds);
  const [atPlan, setAtPlan] = useState(d0.atPlan);
  const [atChanges, setAtChanges] = useState(d0.atChanges);
  const [startNow, setStartNow] = useState(false);
  const [repeat, setRepeat] = useState<'never' | RepeatInput['kind']>('never');
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState(1);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="New request" onClose={onClose}>
      <form
        class="section"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!text.trim()) return;
          setBusy(true);
          setErr(null);
          try {
            const reviewAt = [...(atPlan ? ['plan' as const] : []), ...(atChanges ? ['changes' as const] : [])];
            await onCreate(text, { planFirst, lead, reviewRounds: rounds, reviewAt: rounds > 0 && reviewAt.length === 0 ? ['changes'] : reviewAt, startNow }, repeat === 'never' ? null : { kind: repeat, time, ...(repeat === 'weekly' ? { weekday } : {}), tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
          } catch (x) {
            setErr(x instanceof Error ? x.message : String(x));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div class="field">
          <label for="nr-text">What do you want?</label>
          <textarea id="nr-text" rows={5} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} placeholder="Describe the feature, change or bug…" />
        </div>
        <div class="opts">
          <label class="toggle">
            <input type="checkbox" checked={planFirst} onChange={(e) => setPlanFirst((e.target as HTMLInputElement).checked)} /> Plan first
          </label>
          <label class="toggle">
            <input type="checkbox" checked={lead} onChange={(e) => setLead((e.target as HTMLInputElement).checked)} /> Lead (split into subtasks)
          </label>
          <label class="field">
            <span>AI review</span>
            <select class="btn" value={rounds} onChange={(e) => setRounds(Number((e.target as HTMLSelectElement).value))}>
              <option value={0}>Off</option>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} round{n > 1 ? 's' : ''}
                </option>
              ))}
            </select>
          </label>
          <div class="field">
            <span>Review at</span>
            <label class="toggle">
              <input type="checkbox" disabled={!rounds} checked={atPlan} onChange={(e) => setAtPlan((e.target as HTMLInputElement).checked)} /> Plan
            </label>
            <label class="toggle">
              <input type="checkbox" disabled={!rounds} checked={atChanges} onChange={(e) => setAtChanges((e.target as HTMLInputElement).checked)} /> Changes
            </label>
          </div>
          <label class="field">
            <span>Repeat</span>
            <select class="btn" value={repeat} onChange={(e) => setRepeat((e.target as HTMLSelectElement).value as typeof repeat)}>
              <option value="never">Never</option>
              <option value="hourly">Every hour</option>
              <option value="daily">Every day</option>
              <option value="weekdays">Weekdays</option>
              <option value="weekly">Every week</option>
            </select>
          </label>
          {repeat !== 'never' && (
            <label class="field">
              <span>{repeat === 'hourly' ? 'At minute (HH:MM, minute used)' : 'At'}</span>
              <input class="btn" type="time" value={time} onInput={(e) => setTime((e.target as HTMLInputElement).value)} />
            </label>
          )}
          {repeat === 'weekly' && (
            <label class="field">
              <span>On</span>
              <select class="btn" value={weekday} onChange={(e) => setWeekday(Number((e.target as HTMLSelectElement).value))}>
                {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label class="field">
            <span>When ready</span>
            <select class="btn" value={startNow ? 'start' : 'leave'} onChange={(e) => setStartNow((e.target as HTMLSelectElement).value === 'start')}>
              <option value="leave">Leave in Planned</option>
              <option value="start">Start now</option>
            </select>
          </label>
        </div>
        <span class="hint">{planReviewHint(d0)}</span>
        {err && <span class="error-text">{err}</span>}
        <div class="actions">
          <button class="btn primary big" type="submit" disabled={busy || !text.trim()}>
            Add request
          </button>
          <button class="btn big" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function AddProjectDialog({ onClose, onAdd }: { onClose: () => void; onAdd: (path: string, init: boolean) => Promise<void> }) {
  const [path, setPath] = useState('');
  const [init, setInit] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Add project" onClose={onClose}>
      <form
        class="section"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            await onAdd(path.trim(), init);
          } catch (x) {
            setErr(x instanceof Error ? x.message : String(x));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div class="field">
          <label for="ap-path">Project folder (a git repository)</label>
          <input id="ap-path" value={path} onInput={(e) => setPath((e.target as HTMLInputElement).value)} placeholder="D:\\code\\my-app" />
        </div>
        <label class="toggle">
          <input type="checkbox" checked={init} onChange={(e) => setInit((e.target as HTMLInputElement).checked)} /> Initialise board/ and spec/ if missing (never overwrites)
        </label>
        {err && <span class="error-text">{err}</span>}
        <div class="actions">
          <button class="btn primary big" type="submit" disabled={busy || !path.trim()}>
            Add project
          </button>
          <button class="btn big" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function SettingsView({
  toast,
  projects,
  project,
  onRemoved,
}: {
  toast: (m: string, e?: boolean) => void;
  projects: ProjectSummary[];
  project: ProjectSummary | null;
  onRemoved: () => void;
}) {
  const [s, setS] = useState<Settings | null>(null);
  const [editor, setEditor] = useState('');
  const [terminal, setTerminal] = useState('');
  useEffect(() => {
    void api.settings().then((x) => {
      setS(x);
      setEditor(JSON.stringify(x.editor_command));
      setTerminal(JSON.stringify(x.terminal_command));
    });
  }, []);
  if (!s) return <div class="placeholder">Loading settings…</div>;
  const save = async (patch: Partial<Settings>) => {
    try {
      setS(await api.patchSettings(patch));
      toast('Saved');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    }
  };
  return (
    <>
      <div class="header">
        <h1>Settings</h1>
      </div>
      <div class="section" style={{ maxWidth: 640, gap: 16 }}>
        <label class="field">
          <span>Max concurrent agents</span>
          <input type="number" min={1} max={16} value={s.max_agents} onChange={(e) => save({ max_agents: Number((e.target as HTMLInputElement).value) })} />
        </label>
        <label class="field">
          <span>Port</span>
          <input type="number" min={1} max={65535} value={s.port} onChange={(e) => save({ port: Number((e.target as HTMLInputElement).value) })} />
          <span class="hint">Takes effect the next time you run specboard start.</span>
        </label>
        <label class="field">
          <span>Editor command (JSON array; must contain "{'{path}'}")</span>
          <input class="mono" value={editor} onInput={(e) => setEditor((e.target as HTMLInputElement).value)} onBlur={() => parseSave(editor, 'editor_command')} />
        </label>
        <label class="field">
          <span>Terminal command (JSON array; must contain "{'{path}'}")</span>
          <input class="mono" value={terminal} onInput={(e) => setTerminal((e.target as HTMLInputElement).value)} onBlur={() => parseSave(terminal, 'terminal_command')} />
        </label>
        <label class="toggle">
          <input type="checkbox" checked={s.notifications} onChange={(e) => save({ notifications: (e.target as HTMLInputElement).checked })} /> Browser notifications
        </label>
        <h3>Claude Code</h3>
        <label class="field">
          <span>Claude Code executable (empty = the SDK's bundled binary, then claude on PATH)</span>
          <input
            class="mono"
            value={s.claude_path ?? ''}
            placeholder="bundled"
            onChange={(e) => save({ claude_path: (e.target as HTMLInputElement).value.trim() || null })}
          />
          <span class="hint">On Windows use claude.exe or the CLI's cli.js, not a .cmd shim.</span>
        </label>
        <label class="field">
          <span>Model (empty = Claude Code's default)</span>
          <input class="mono" value={s.model ?? ''} placeholder="default" onChange={(e) => save({ model: (e.target as HTMLInputElement).value.trim() || null })} />
        </label>
        {(['model_clarifier', 'model_planner', 'model_implementer', 'model_reviewer'] as const).map((k) => (
          <label class="field" key={k}>
            <span>Model for the {k.slice(6)} (empty = the model above)</span>
            <input class="mono" value={s[k] ?? ''} placeholder="same as above" onChange={(e) => save({ [k]: (e.target as HTMLInputElement).value.trim() || null } as Partial<Settings>)} />
          </label>
        ))}
        <label class="field">
          <span>Model for the plan reviewer (empty = the reviewer's model, then the model above)</span>
          <input class="mono" value={s.model_plan_reviewer ?? ''} placeholder="same as the reviewer" onChange={(e) => save({ model_plan_reviewer: (e.target as HTMLInputElement).value.trim() || null })} />
          <span class="hint">Lets the independent plan reviewer run on a different model than the planner (e.g. planner on sonnet, plan reviewer on opus).</span>
        </label>
        <label class="field">
          <span>Worktree setup timeout (seconds)</span>
          <input type="number" min={5} max={7200} value={s.setup_timeout_s} onChange={(e) => save({ setup_timeout_s: Number((e.target as HTMLInputElement).value) })} />
        </label>
        <label class="field">
          <span>Commands the reviewer may run (one per line; matched token by token)</span>
          <textarea
            class="mono"
            value={s.reviewer_bash_allow.join('\n')}
            onChange={(e) =>
              save({
                reviewer_bash_allow: (e.target as HTMLTextAreaElement).value
                  .split('\n')
                  .map((x) => x.trim())
                  .filter(Boolean),
              })
            }
          />
        </label>
        <h3>Git and pull requests</h3>
        <label class="field">
          <span>GitHub CLI command (JSON array; default ["gh"])</span>
          <input class="mono" defaultValue={JSON.stringify(s.gh_command)} onBlur={(e) => {
            try {
              void save({ gh_command: JSON.parse((e.target as HTMLInputElement).value) as string[] });
            } catch {
              toast('The gh command must be a JSON array of strings', true);
            }
          }} />
        </label>
        <label class="field">
          <span>Push timeout (seconds)</span>
          <input type="number" min={10} max={7200} value={s.push_timeout_s} onChange={(e) => save({ push_timeout_s: Number((e.target as HTMLInputElement).value) })} />
        </label>
        <span class="hint">Plan-first default, review rounds, plan review, merge strategy, base branch and board auto-commit live in the project's board/config.yml.</span>
        <PlanReviewSection projects={projects} toast={toast} />
        <TerminalSection projects={projects} toast={toast} />
        <CleanupSection projects={projects} toast={toast} />
        <RemoveProjectSection project={project} toast={toast} onRemoved={onRemoved} />
      </div>
    </>
  );
  function parseSave(v: string, key: 'editor_command' | 'terminal_command') {
    try {
      const arr = JSON.parse(v) as unknown;
      void save({ [key]: arr } as Partial<Settings>);
    } catch {
      toast('Commands must be a JSON array of strings', true);
    }
  }
}

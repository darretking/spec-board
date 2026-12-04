// API client. Same-origin; the auth cookie is sent automatically.
import type { BoardSnapshot, ProjectSummary, QuestionView, RequestView, TaskView } from '../../src/core/project-service';
import type { MessageView, Settings, TurnRow, ReviewRow, ScheduleRunRow, VerificationRow, LimitPauseRow } from '../../src/db/store';
import type { ScheduleView } from '../../src/orchestrator/scheduler';
import type { RequestUsage, UsageReport } from '../../src/core/usage';
import type { SeqEvent } from '../../src/server/events';
import type { ReviewStage } from '../../src/model/types';
import type { ProposalDetail, ProposalSummary, SpecFileInfo, SpecFileView } from '../../src/core/spec-reads';
import type { ChangelogEntry } from '../../src/core/spec-files';
import type { ChangesView, MergeResult, PrInfo, StaleWorktree } from '../../src/core/git-ops';
import type { FileChange } from '../../src/git/changes';
import type { OutsideView, AdoptedView } from '../../src/core/outside';
import type { DemoInstallResult } from '../../src/core/demo';
import type { RemovalPlan, RemovalSummary } from '../../src/core/removal';

export type { BoardSnapshot, ProjectSummary, QuestionView, RequestView, TaskView, MessageView, Settings, TurnRow, SeqEvent };
export type { ProposalDetail, ProposalSummary, SpecFileInfo, SpecFileView, ChangelogEntry };
export type { ReviewRow, ScheduleView, ScheduleRunRow, UsageReport, RequestUsage };
export type { ChangesView, MergeResult, PrInfo, StaleWorktree, FileChange, OutsideView, AdoptedView };
export type { DemoInstallResult, RemovalPlan, RemovalSummary, VerificationRow, LimitPauseRow };
export type ModelTier = 'haiku' | 'sonnet' | 'opus';
/** M14 (§13): PATCH /api/projects/:pid model and quality keys */
export interface QualityPatch {
  planReview?: { rounds?: number; tasks?: boolean; minConfidence?: number };
  models?: { perTask?: boolean; default?: ModelTier | null; maxTier?: ModelTier };
  escalation?: { onError?: boolean; afterChangesRequested?: number };
  verify?: { enabled?: boolean; commands?: string[]; commandTimeoutS?: number };
  auto?: { confirmPlans?: boolean; confirmUnreviewedPlans?: boolean };
  /** M15 (§8) */
  plans?: { structured?: boolean };
}

/** M6 (A2): what the Review tab shows. */
export interface ReviewState {
  config: { rounds: number; at: ReviewStage[] };
  used: { plan: number; changes: number };
  exhausted: { plan: boolean; changes: boolean };
  running: { stage: ReviewStage; round: number; live: boolean } | null;
  reviews: ReviewRow[];
}

/** M8 (C2): the New task dialog's Repeat rule. */
export interface RepeatInput {
  kind: 'hourly' | 'daily' | 'weekdays' | 'weekly';
  time: string;
  weekday?: number;
  tz?: string;
}
export type ProposalStatusFilter = 'pending' | 'accepted' | 'rejected' | 'superseded' | 'all';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** the full error body (e.g. paths for proposal_stale) */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function blobBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('Could not read the image.'));
    r.readAsDataURL(b);
  });
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 204) return undefined as T;
  const data = (await r.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!r.ok) throw new ApiError(data.error ?? `Request failed (${r.status})`, r.status, data.code, data as Record<string, unknown>);
  return data as T;
}

export interface TaskDefaultsInput {
  planFirst: boolean;
  lead: boolean;
  reviewRounds: number;
  reviewAt: ReviewStage[];
  startNow: boolean;
}

/** M10 (B1): a terminal token row (the token itself is shown once, at creation). */
export interface TerminalTokenView {
  id: number;
  label: string;
  projectId: string | null;
  scope: 'project' | 'user';
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export const api = {
  // ---- M9: git & PR actions
  changes: (pid: string, tid: string, expand: string[] = []) =>
    call<ChangesView>('GET', `/api/projects/${pid}/tasks/${tid}/changes${expand.length ? `?${expand.map((e) => `expand=${encodeURIComponent(e)}`).join('&')}` : ''}`),
  revertChange: (pid: string, tid: string, body: { path: string; hunkIndex: number | null; headSha: string }) =>
    call<{ ok: true; commit: string; turnId: number }>('POST', `/api/projects/${pid}/tasks/${tid}/changes/revert`, body),
  merge: (pid: string, tid: string) => call<MergeResult>('POST', `/api/projects/${pid}/tasks/${tid}/merge`, {}),
  resolveConflicts: (pid: string, tid: string) => call<{ ok: true; conflicts: string[]; started: boolean }>('POST', `/api/projects/${pid}/tasks/${tid}/resolve-conflicts`, {}),
  prInfo: (pid: string, tid: string, refresh = false) => call<PrInfo>('GET', `/api/projects/${pid}/tasks/${tid}/pr${refresh ? '?refresh=1' : ''}`),
  openPr: (pid: string, tid: string) => call<{ ok: true; pr: { number: number; url: string } }>('POST', `/api/projects/${pid}/tasks/${tid}/pr`, {}),
  updatePr: (pid: string, tid: string) => call<{ ok: true; pr: { number: number; url: string } }>('POST', `/api/projects/${pid}/tasks/${tid}/pr/update`, {}),
  openIn: (pid: string, tid: string, what: 'editor' | 'terminal') => call<{ ok: true; path: string }>('POST', `/api/projects/${pid}/tasks/${tid}/open`, { what }),
  cleanupTask: (pid: string, tid: string, deleteBranch: boolean, force = false) =>
    call<{ ok: true; removedWorktree: boolean; deletedBranch: boolean }>('POST', `/api/projects/${pid}/tasks/${tid}/cleanup`, { deleteBranch, force }),
  staleWorktrees: () => call<{ worktrees: StaleWorktree[] }>('GET', '/api/cleanup'),
  cleanStale: (items: { projectId: string; entityId: string; force?: boolean }[]) => call<{ ok: true; removed: string[]; failed: { entityId: string; error: string }[] }>('POST', '/api/cleanup', { items }),
  // ---- M10: terminal tokens and outside sessions
  terminalTokens: () => call<{ tokens: TerminalTokenView[] }>('GET', '/api/terminal-tokens'),
  createTerminalToken: (body: { label: string; projectId?: string; scope: 'project' | 'user' }) =>
    call<{ token: string; tokenInfo: TerminalTokenView; command: string; cwd: string | null; warning: string }>('POST', '/api/terminal-tokens', body),
  revokeTerminalToken: (id: number) => call<void>('DELETE', `/api/terminal-tokens/${id}`),
  outside: (pid: string) => call<{ sessions: OutsideView[]; adopted: AdoptedView[] }>('GET', `/api/projects/${pid}/outside`),
  continueOutside: (pid: string, sid: string, text: string, fork: boolean) =>
    call<{ ok: true; entityId: string; forked: boolean }>('POST', `/api/projects/${pid}/outside/${encodeURIComponent(sid)}/continue`, { text, fork }),
  continueAsTask: (pid: string, sid: string, body: { text: string; title?: string; request?: string | null }) =>
    call<{ ok: true; taskId: string; requestId: string }>('POST', `/api/projects/${pid}/outside/${encodeURIComponent(sid)}/continue-as-task`, body),
  adoptedMessage: (pid: string, eid: string, text: string) => call<{ delivery: 'queued' | 'delivered' }>('POST', `/api/projects/${pid}/adopted/${eid}/messages`, { text }),
  stopAdopted: (pid: string, eid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/adopted/${eid}/stop`, {}),

  projects: () => call<ProjectSummary[]>('GET', '/api/projects'),
  // ---- M13: the demo project and project removal
  installDemo: (dir?: string) => call<DemoInstallResult>('POST', '/api/projects/demo', dir ? { dir } : {}),
  removalPlan: (pid: string) => call<RemovalPlan>('GET', `/api/projects/${pid}/removal`),
  removeProject: (pid: string, body: { deleteFolder: boolean; forceFolder?: boolean; discardDirtyWorktrees?: boolean }) => call<RemovalSummary>('DELETE', `/api/projects/${pid}`, body),
  addProject: (path: string, init: boolean) => call<ProjectSummary>('POST', '/api/projects', { path, init }),
  patchProject: (pid: string, patch: { autoPickup?: boolean } & QualityPatch) => call<ProjectSummary>('PATCH', `/api/projects/${pid}`, patch),
  board: (pid: string) => call<BoardSnapshot>('GET', `/api/projects/${pid}/board`),
  /** URL of an image an agent's tool returned (served from SPECBOARD_HOME/shots/). */
  shotUrl: (pid: string, file: string) => `/api/projects/${encodeURIComponent(pid)}/shots/${encodeURIComponent(file)}`,
  /** An image pasted into the New request dialog; returns its repo path (board/attachments/…). */
  attachImage: async (pid: string, image: Blob) => call<{ path: string }>('POST', `/api/projects/${pid}/attachments`, { mime: image.type, data: await blobBase64(image) }),
  createRequest: (pid: string, text: string, taskDefaults?: TaskDefaultsInput, repeat?: RepeatInput) =>
    call<RequestView & { schedule?: ScheduleView }>('POST', `/api/projects/${pid}/requests`, { text, taskDefaults, repeat }),
  requestEvent: (pid: string, rid: string, event: Record<string, unknown>) =>
    call<{ ok: true }>('POST', `/api/projects/${pid}/requests/${rid}/events`, { event }),
  createTask: (
    pid: string,
    body: { request: string; title: string; description?: string; planFirst?: boolean; lead?: boolean; reviewRounds?: number; reviewAt?: ReviewStage[]; startNow?: boolean; model?: ModelTier | null },
  ) => call<TaskView>('POST', `/api/projects/${pid}/tasks`, body),
  patchTask: (pid: string, tid: string, body: Record<string, unknown>) => call<TaskView>('PATCH', `/api/projects/${pid}/tasks/${tid}`, body),
  deleteTask: (pid: string, tid: string) => call<void>('DELETE', `/api/projects/${pid}/tasks/${tid}`),
  taskEvent: (pid: string, tid: string, event: Record<string, unknown>) =>
    call<{ ok: true; task: TaskView }>('POST', `/api/projects/${pid}/tasks/${tid}/events`, { event }),
  /** R6-11: abandoning a lead with open subtasks needs confirmSubtasks (409 has_open_subtasks lists them) */
  abandonTask: (pid: string, tid: string, confirmSubtasks?: string[]) =>
    call<{ ok: true; abandoned: string[] }>('POST', `/api/projects/${pid}/tasks/${tid}/events`, { event: { type: 'abandon' }, confirmSubtasks }),
  reviews: (pid: string, tid: string) => call<ReviewState>('GET', `/api/projects/${pid}/tasks/${tid}/reviews`),
  schedules: (pid: string) => call<{ schedules: ScheduleView[] }>('GET', `/api/projects/${pid}/schedules`),
  patchSchedule: (pid: string, id: number, patch: { enabled?: boolean; tz?: string }) => call<ScheduleView>('PATCH', `/api/projects/${pid}/schedules/${id}`, patch),
  deleteSchedule: (pid: string, id: number) => call<void>('DELETE', `/api/projects/${pid}/schedules/${id}`),
  runSchedule: (pid: string, id: number) => call<{ ok: true; run: ScheduleRunRow }>('POST', `/api/projects/${pid}/schedules/${id}/run`, {}),
  usage: (q: { project?: string; from?: string; to?: string }) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => !!v) as [string, string][]).toString();
    return call<UsageReport>('GET', `/api/usage${qs ? `?${qs}` : ''}`);
  },
  requestUsage: (pid: string, rid: string) => call<RequestUsage>('GET', `/api/projects/${pid}/requests/${rid}/usage`),
  sendMessage: (pid: string, tid: string, text: string) =>
    call<{ delivery: 'queued' | 'delivered' }>('POST', `/api/projects/${pid}/tasks/${tid}/messages`, { text }),
  undoTurn: (pid: string, tid: string) =>
    call<{ ok: true; turnId: number; resetTo: string; rewind: 'resume_at' | 'recap' }>('POST', `/api/projects/${pid}/tasks/${tid}/undo-turn`, {}),
  retrySetup: (pid: string, tid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/tasks/${tid}/retry-setup`, {}),
  restartSession: (pid: string, tid: string, escalate = true) => call<{ ok: true }>('POST', `/api/projects/${pid}/tasks/${tid}/restart`, escalate ? {} : { escalate: false }),
  // ---- M14: models, escalation, verification, usage-limit pause
  setTaskModel: (pid: string, tid: string, tier: ModelTier | null) => call<TaskView>('POST', `/api/projects/${pid}/tasks/${tid}/model`, { tier }),
  resetEscalation: (pid: string, tid: string) => call<{ level: 0 }>('POST', `/api/projects/${pid}/tasks/${tid}/escalation/reset`, {}),
  verification: (pid: string, rid: string) => call<{ state: string; runs: VerificationRow[] }>('GET', `/api/projects/${pid}/requests/${rid}/verification`),
  retryVerification: (pid: string, rid: string) => call<{ ok: true; run: number }>('POST', `/api/projects/${pid}/requests/${rid}/verification/retry`, {}),
  overrideVerification: (pid: string, rid: string, reason: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/requests/${rid}/verification/override`, { reason }),
  createFollowups: (pid: string, rid: string, run: number, indexes: number[]) =>
    call<{ created: string[] }>('POST', `/api/projects/${pid}/requests/${rid}/verification/followups`, { run, items: indexes.map((index) => ({ index })) }),
  limits: () => call<{ pause: LimitPauseRow | null; autoResume: boolean }>('GET', '/api/limits'),
  resumeLimit: () => call<{ ok: true; resumed: string | null }>('POST', '/api/limits/resume', {}),
  holdLimit: (hold: boolean) => call<{ ok: true }>('POST', '/api/limits/hold', { hold }),
  /** M5: request sessions — reply box, Stop, Retry */
  requestMessage: (pid: string, rid: string, text: string) =>
    call<{ delivery: 'queued' | 'delivered' }>('POST', `/api/projects/${pid}/requests/${rid}/messages`, { text }),
  stopRequest: (pid: string, rid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/requests/${rid}/stop`, {}),
  retryRequest: (pid: string, rid: string) => call<{ ok: true; role: 'clarifier' | 'planner' | 'reviewer' }>('POST', `/api/projects/${pid}/requests/${rid}/retry`, {}),
  // M12 (R12-7, R12-11): plan review actions
  retryPlanReview: (pid: string, rid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/requests/${rid}/plan-review/retry`, {}),
  skipPlanReview: (pid: string, rid: string) => call<{ ok: true; proposal: string | null }>('POST', `/api/projects/${pid}/requests/${rid}/plan-review/skip`, {}),
  proposeLastPlan: (pid: string, rid: string) => call<{ ok: true; proposal: string | null }>('POST', `/api/projects/${pid}/requests/${rid}/plan-review/propose-last`, {}),
  /** M5 (R5-5): answer every open question of the round at once */
  submitAnswers: (pid: string, eid: string, answers: { id: number; answer: string }[]) =>
    call<{ ok: true; round: number }>('POST', `/api/projects/${pid}/entities/${eid}/answers`, { answers }),
  messages: (pid: string, eid: string) => call<MessageView[]>('GET', `/api/projects/${pid}/entities/${eid}/messages`),
  turns: (pid: string, eid: string) => call<TurnRow[]>('GET', `/api/projects/${pid}/entities/${eid}/turns`),
  clearNeedsYou: (pid: string, eid: string, key?: string) => call<{ count: number }>('POST', `/api/projects/${pid}/needs-you/${eid}/clear`, key ? { key } : {}),
  specTree: (pid: string) => call<{ files: SpecFileInfo[] }>('GET', `/api/projects/${pid}/spec/tree`),
  specFile: (pid: string, path: string) => call<SpecFileView>('GET', `/api/projects/${pid}/spec/file?path=${encodeURIComponent(path)}`),
  proposals: (pid: string, status: ProposalStatusFilter) => call<ProposalSummary[]>('GET', `/api/projects/${pid}/proposals?status=${status}`),
  proposal: (pid: string, id: string) => call<ProposalDetail>('GET', `/api/projects/${pid}/proposals/${id}`),
  acceptProposal: (pid: string, id: string, force: string[] = [], acknowledgeBelowBar = false) =>
    call<{ ok: true; commit: string | null }>('POST', `/api/projects/${pid}/proposals/${id}/accept`, acknowledgeBelowBar ? { force, acknowledgeBelowBar } : { force }),
  rejectProposal: (pid: string, id: string, reason: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/proposals/${id}/reject`, { reason }),
  changelog: (pid: string) => call<{ entries: ChangelogEntry[] }>('GET', `/api/projects/${pid}/changelog`),
  settings: () => call<Settings>('GET', '/api/settings'),
  patchSettings: (patch: Partial<Settings>) => call<Settings>('PATCH', '/api/settings', patch),
};

/** One shared EventSource with reconnect callbacks (onDisconnect: the stream errored or dropped). */
export function connectEvents(onEvent: (e: SeqEvent) => void, onOpen: () => void, onDisconnect?: () => void): () => void {
  const es = new EventSource('/api/events');
  es.onopen = () => onOpen();
  if (onDisconnect) es.onerror = () => onDisconnect();
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data) as SeqEvent);
    } catch {
      /* ignore malformed */
    }
  };
  return () => es.close();
}

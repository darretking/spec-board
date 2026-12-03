// API client. Same-origin; the auth cookie is sent automatically.
import type { BoardSnapshot, ProjectSummary, QuestionView, RequestView, TaskView } from '../../src/core/project-service';
import type { MessageView, Settings, TurnRow } from '../../src/db/store';
import type { SeqEvent } from '../../src/server/events';
import type { ReviewStage } from '../../src/model/types';
import type { ProposalDetail, ProposalSummary, SpecFileInfo, SpecFileView } from '../../src/core/spec-reads';
import type { ChangelogEntry } from '../../src/core/spec-files';

export type { BoardSnapshot, ProjectSummary, QuestionView, RequestView, TaskView, MessageView, Settings, TurnRow, SeqEvent };
export type { ProposalDetail, ProposalSummary, SpecFileInfo, SpecFileView, ChangelogEntry };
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

export const api = {
  projects: () => call<ProjectSummary[]>('GET', '/api/projects'),
  addProject: (path: string, init: boolean) => call<ProjectSummary>('POST', '/api/projects', { path, init }),
  patchProject: (pid: string, patch: { autoPickup?: boolean }) => call<ProjectSummary>('PATCH', `/api/projects/${pid}`, patch),
  board: (pid: string) => call<BoardSnapshot>('GET', `/api/projects/${pid}/board`),
  createRequest: (pid: string, text: string, taskDefaults?: TaskDefaultsInput) =>
    call<RequestView>('POST', `/api/projects/${pid}/requests`, { text, taskDefaults }),
  requestEvent: (pid: string, rid: string, event: Record<string, unknown>) =>
    call<{ ok: true }>('POST', `/api/projects/${pid}/requests/${rid}/events`, { event }),
  createTask: (
    pid: string,
    body: { request: string; title: string; description?: string; planFirst?: boolean; lead?: boolean; reviewRounds?: number; reviewAt?: ReviewStage[]; startNow?: boolean },
  ) => call<TaskView>('POST', `/api/projects/${pid}/tasks`, body),
  patchTask: (pid: string, tid: string, body: Record<string, unknown>) => call<TaskView>('PATCH', `/api/projects/${pid}/tasks/${tid}`, body),
  deleteTask: (pid: string, tid: string) => call<void>('DELETE', `/api/projects/${pid}/tasks/${tid}`),
  taskEvent: (pid: string, tid: string, event: Record<string, unknown>) =>
    call<{ ok: true; task: TaskView }>('POST', `/api/projects/${pid}/tasks/${tid}/events`, { event }),
  sendMessage: (pid: string, tid: string, text: string) =>
    call<{ delivery: 'queued' | 'delivered' }>('POST', `/api/projects/${pid}/tasks/${tid}/messages`, { text }),
  undoTurn: (pid: string, tid: string) =>
    call<{ ok: true; turnId: number; resetTo: string; rewind: 'resume_at' | 'recap' }>('POST', `/api/projects/${pid}/tasks/${tid}/undo-turn`, {}),
  retrySetup: (pid: string, tid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/tasks/${tid}/retry-setup`, {}),
  restartSession: (pid: string, tid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/tasks/${tid}/restart`, {}),
  /** M5: request sessions — reply box, Stop, Retry */
  requestMessage: (pid: string, rid: string, text: string) =>
    call<{ delivery: 'queued' | 'delivered' }>('POST', `/api/projects/${pid}/requests/${rid}/messages`, { text }),
  stopRequest: (pid: string, rid: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/requests/${rid}/stop`, {}),
  retryRequest: (pid: string, rid: string) => call<{ ok: true; role: 'clarifier' | 'planner' }>('POST', `/api/projects/${pid}/requests/${rid}/retry`, {}),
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
  acceptProposal: (pid: string, id: string, force: string[] = []) => call<{ ok: true; commit: string | null }>('POST', `/api/projects/${pid}/proposals/${id}/accept`, { force }),
  rejectProposal: (pid: string, id: string, reason: string) => call<{ ok: true }>('POST', `/api/projects/${pid}/proposals/${id}/reject`, { reason }),
  changelog: (pid: string) => call<{ entries: ChangelogEntry[] }>('GET', `/api/projects/${pid}/changelog`),
  settings: () => call<Settings>('GET', '/api/settings'),
  patchSettings: (patch: Partial<Settings>) => call<Settings>('PATCH', '/api/settings', patch),
};

/** One shared EventSource with reconnect callbacks. */
export function connectEvents(onEvent: (e: SeqEvent) => void, onOpen: () => void): () => void {
  const es = new EventSource('/api/events');
  es.onopen = () => onOpen();
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data) as SeqEvent);
    } catch {
      /* ignore malformed */
    }
  };
  return () => es.close();
}

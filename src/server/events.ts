// Bus event types (m2-contracts §3). Shared with the web UI.
import type { MessageView, NeedsYouReason } from '../db/store.js';

export type BusEvent =
  | { type: 'board_changed'; projectId: string; entityIds: string[] }
  | { type: 'message'; projectId: string; entityId: string; message: MessageView }
  | { type: 'needs_you'; projectId: string; entityId: string; reason: NeedsYouReason | null; detail: string; count: number }
  | { type: 'repo_state'; projectId: string; state: 'ok' | 'off_base' | 'mid_op' | 'not_repo'; branch: string | null }
  | { type: 'agents'; running: number; max: number }
  | { type: 'status_line'; projectId: string; entityId: string; text: string }
  | { type: 'projects_changed' }
  | { type: 'board_commit_failed'; projectId: string; message: string }
  // M13 (R13-9): demo install progress (stage 'done' / 'error' end it)
  | { type: 'demo_progress'; stage: DemoStage; dir: string | null; message?: string; projectId?: string };

export type DemoStage = 'verifying' | 'cloning' | 'validating' | 'registering' | 'done' | 'error';

export type SeqEvent = BusEvent & { seq: number };

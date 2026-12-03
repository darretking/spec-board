// M14 escalation and model resolution against the board (m14 contract §1, §3; R14-1, R14-6, R14-13).
// Synchronous helpers shared by the orchestrator (launches, failed attempts) and the review tools
// (a changes-requested step is written in the same unit as the verdict, R6-1).
import { escalationLevel, resolveModel, tierLabel, type ResolvedModel } from '../agent/models.js';
import type { EscalationRow, ReviewRow, Store } from '../db/store.js';
import type { ModelSetBy, ModelTier } from '../model/types.js';
import type { ProjectService } from './project-service.js';

export interface EntityLevel {
  level: number;
  pending: EscalationRow | null;
  rows: EscalationRow[];
}

/** The plan epoch planner rows count in (R14-1: per epoch). */
function epochOf(store: Store, svc: ProjectService, entityId: string, role: string): number | undefined {
  return role === 'planner' && entityId.startsWith('REQ-') ? store.requestRound(svc.id, entityId).planEpoch : undefined;
}

export function entityLevel(store: Store, svc: ProjectService, entityId: string, role: string, rows?: EscalationRow[]): EntityLevel {
  const all = rows ?? store.escalations(svc.id, entityId);
  const { level, pending } = escalationLevel(all, role, epochOf(store, svc, entityId, role));
  return { level, pending, rows: all };
}

/** The task tier input of a task (a subtask without its own tier inherits the lead's, §1). */
export function taskModelInput(svc: ProjectService, taskId: string): { model: ModelTier | null; model_set_by: ModelSetBy | null } | null {
  const t = svc.repo.readTask(taskId)?.frontmatter;
  if (!t) return null;
  if (t.model) return { model: t.model, model_set_by: t.model_set_by ?? null };
  if (t.parent_task) {
    const lead = svc.repo.readTask(t.parent_task)?.frontmatter;
    if (lead?.model) return { model: lead.model, model_set_by: lead.model_set_by ?? null };
  }
  return null;
}

/** §1: resolve the model of a session of `entityId` in `role` at escalation `level`. */
export function resolveFor(store: Store, svc: ProjectService, o: { role: string; entityId: string; planReview?: boolean; level: number }): ResolvedModel {
  return resolveModel({
    settings: store.getSettings(),
    config: svc.config(),
    role: o.role,
    planReview: o.planReview,
    task: o.role === 'implementer' && o.entityId.startsWith('TASK-') ? taskModelInput(svc, o.entityId) : null,
    escalation: o.level,
  });
}

export interface StepResult {
  row: EscalationRow | null;
  /** status text for the conversation (written by the caller, outside any transaction) */
  message: string;
  content: Record<string, unknown>;
}

/** One step up from the current level (null when there is no higher tier; the message says why). */
function step(
  store: Store,
  svc: ProjectService,
  o: { entityId: string; role: string; reason: 'failed_turn' | 'changes_requested'; state: 'pending' | 'applied'; detail: string; sessionId?: string | null },
): StepResult {
  const cur = entityLevel(store, svc, o.entityId, o.role);
  const base = cur.pending ? cur.pending.level : cur.level;
  const from = resolveFor(store, svc, { role: o.role, entityId: o.entityId, level: base });
  const to = resolveFor(store, svc, { role: o.role, entityId: o.entityId, level: base + 1 });
  if (to.note) return { row: null, message: to.note, content: { text: to.note } };
  if (!to.tier || to.tier === from.tier) {
    const text = `Already at ${tierLabel(from.tier ?? 'opus')}${to.clamped ? ' (the project caps the model)' : ''} — not escalated.`;
    return { row: null, message: text, content: { text } };
  }
  const row = store.addEscalation({
    projectId: svc.id,
    entityId: o.entityId,
    role: o.role,
    level: base + 1,
    fromTier: from.tier,
    toTier: to.tier,
    reason: o.reason,
    state: o.state,
    detail: o.detail,
    sessionId: o.sessionId ?? null,
    planEpoch: epochOf(store, svc, o.entityId, o.role) ?? null,
  });
  const text =
    o.state === 'pending'
      ? `Retry will run on ${tierLabel(to.tier)} (escalated from ${tierLabel(from.tier)} after a failed turn).`
      : `Escalated to ${tierLabel(to.tier)} (from ${tierLabel(from.tier)}) ${o.detail}.`;
  return { row, message: text, content: { text, escalation: { from: from.tier, to: to.tier, reason: o.reason, level: base + 1, state: o.state } } };
}

/**
 * §3.1 / R14-1: count the changes-requested verdicts that lead to a revision since the entity's last
 * escalation event (tasks: both stages; requests: the current plan epoch). The K-th one adds an
 * applied step. Call inside the transaction that records `review` (R6-1).
 */
export function escalateOnChangesRequested(store: Store, svc: ProjectService, o: { entityId: string; review: ReviewRow }): StepResult | null {
  const cfg = svc.config();
  const k = cfg.escalation.after_changes_requested;
  if (k <= 0 || o.review.verdict !== 'changes_requested') return null;
  const isReq = o.entityId.startsWith('REQ-');
  const role = isReq ? 'planner' : 'implementer';
  let reviews: ReviewRow[];
  let leadsToRevision: (r: ReviewRow) => boolean;
  if (isReq) {
    const rr = store.requestRound(svc.id, o.entityId);
    reviews = store.planReviews(svc.id, o.entityId).filter((r) => (r.planEpoch ?? 0) === rr.planEpoch && r.planningRound === rr.round);
    leadsToRevision = (r) => r.round < cfg.plan_review.rounds;
  } else {
    const t = svc.getTask(o.entityId).frontmatter;
    reviews = store.reviewsFor(svc.id, o.entityId);
    leadsToRevision = (r) => r.round < t.review_rounds;
  }
  const rows = store.escalations(svc.id, o.entityId).filter((r) => r.role === role);
  const lastEvent = isReq ? rows.filter((r) => (r.planEpoch ?? 0) === store.requestRound(svc.id, o.entityId).planEpoch).at(-1) : rows.at(-1);
  // reviews since the last escalation event (a later review id, or a later timestamp)
  const counted = reviews.filter((r) => r.verdict === 'changes_requested' && leadsToRevision(r) && (!lastEvent || (r.createdAt >= lastEvent.createdAt && r.sessionId !== lastEvent.sessionId)));
  if (!leadsToRevision(o.review)) return null;
  if (counted.length < k || counted.length % k !== 0) return null;
  return step(store, svc, { entityId: o.entityId, role, reason: 'changes_requested', state: 'applied', detail: `after ${counted.length} change request${counted.length === 1 ? '' : 's'}`, sessionId: o.review.sessionId });
}

/** §3.2: a failed implementer attempt records a pending step (D14-7: nothing auto-retries). */
export function escalateOnFailure(store: Store, svc: ProjectService, o: { taskId: string; detail: string; sessionId?: string | null }): StepResult | null {
  if (!svc.config().escalation.on_error) return null;
  const cur = entityLevel(store, svc, o.taskId, 'implementer');
  if (cur.pending) return { row: cur.pending, message: '', content: {} }; // one pending step at a time
  return step(store, svc, { entityId: o.taskId, role: 'implementer', reason: 'failed_turn', state: 'pending', detail: o.detail, sessionId: o.sessionId });
}

/** §3.4: the user's reset (tier change or Reset model) — level 0, any pending step declined. */
export function resetEscalation(store: Store, svc: ProjectService, entityId: string, role: string, reason: 'user_model_change' | 'user_reset'): void {
  const cur = entityLevel(store, svc, entityId, role);
  if (cur.pending) store.setEscalationState(cur.pending.id, 'declined');
  if (cur.level === 0 && !cur.pending && reason === 'user_reset') return;
  if (cur.level === 0 && !cur.pending && !cur.rows.some((r) => r.role === role)) return;
  store.addEscalation({ projectId: svc.id, entityId, role, level: 0, fromTier: null, toTier: null, reason, state: 'applied', detail: reason === 'user_reset' ? 'Reset model' : 'Tier changed by the user' });
}

/** §3.2: "Retry without escalating" declines the pending step. Returns whether one was declined. */
export function declinePending(store: Store, svc: ProjectService, entityId: string, role: string): boolean {
  const cur = entityLevel(store, svc, entityId, role);
  if (!cur.pending) return false;
  store.setEscalationState(cur.pending.id, 'declined');
  return true;
}

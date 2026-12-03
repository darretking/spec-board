// M12 (R12-9): the New request / New task dialogs prefill from the project config instead of
// hard-coded values. With plan_review.tasks on, a task that plans first gets an AI plan review
// (the server applies the same rule at task creation).
import type { BoardSnapshot } from './api';

type Cfg = Pick<BoardSnapshot['config'], 'defaults'> & Partial<Pick<BoardSnapshot['config'], 'plan_review'>>;

export interface DialogDefaults {
  planFirst: boolean;
  rounds: number;
  atPlan: boolean;
  atChanges: boolean;
  /** request plans are reviewed (plan_review.rounds > 0) */
  planReviewRounds: number;
  /** task plans are reviewed (plan_review.tasks) */
  taskPlanReview: boolean;
}

export function dialogDefaults(cfg?: Cfg | null): DialogDefaults {
  const d = cfg?.defaults;
  const pr = cfg?.plan_review ?? { rounds: 2, tasks: true }; // a missing key means on (R12-9)
  const planFirst = d?.plan_first ?? true;
  let rounds = d?.review_rounds ?? 0;
  let atPlan = d?.review_at.includes('plan') ?? false;
  let atChanges = d?.review_at.includes('changes') ?? true;
  if (pr.tasks && planFirst) {
    // review #1: with AI review off, only the plan gets reviewed (no changes review appears)
    if (rounds <= 0) atChanges = false;
    atPlan = true;
    rounds = Math.max(rounds, 1);
  }
  return { planFirst, rounds, atPlan, atChanges, planReviewRounds: pr.rounds, taskPlanReview: pr.tasks };
}

/** The dialog hint line about independent plan review. */
export function planReviewHint(d: DialogDefaults): string {
  const req = d.planReviewRounds > 0 ? `Plans are reviewed by an independent agent (up to ${d.planReviewRounds} review${d.planReviewRounds === 1 ? '' : 's'}) before you see them.` : 'Request plans go to you without an independent review.';
  const task = d.taskPlanReview ? ' Task plans get an AI plan review.' : '';
  return req + task;
}

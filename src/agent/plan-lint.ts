// M15 (§3, D15-6, R15-3): the lenient task-plan lint at ExitPlanMode, shared by the Claude runner
// and the fake runner. One gate per runner session (= per launch): a plan missing template parts is
// denied at most twice; the third submission is accepted with `lint`. A lint denial never emits the
// plan event; when the turn ends with no plan emitted, the last lint-denied plan is emitted with
// its lint (no "planning turn without a plan" error, no escalation).
import { taskPlanLint } from '../model/plan.js';

export const MAX_LINT_DENIALS = 2;

export type LintDecision = { kind: 'emit'; lint?: string[] } | { kind: 'deny'; message: string };

export class PlanLintGate {
  private denials = 0;
  private pending: { plan: string; lint: string[] } | null = null;

  constructor(private readonly enabled: boolean) {}

  /** Decide a submitted plan: emit it (with lint once the denials are used up) or deny it. */
  submit(plan: string): LintDecision {
    if (!this.enabled) return { kind: 'emit' };
    const lint = taskPlanLint(plan);
    if (!lint.length) {
      this.pending = null;
      return { kind: 'emit' };
    }
    if (this.denials < MAX_LINT_DENIALS) {
      this.denials++;
      this.pending = { plan, lint };
      const left = MAX_LINT_DENIALS - this.denials;
      return {
        kind: 'deny',
        message: `Your plan does not follow the plan template yet. It lacks: ${lint.join('; ')}. Add ${lint.length === 1 ? 'it' : 'them'} (### Files, ### Interfaces, ### Steps test first with "Expected: FAIL" and "Expected: PASS", or a "No tests: <reason>" line under Steps), update the plan file, and call ExitPlanMode again.${left === 0 ? ' The next submission is accepted as it is and flagged.' : ''}`,
      };
    }
    this.pending = null;
    return { kind: 'emit', lint };
  }

  /** The plan was emitted this turn: nothing is pending any more. */
  emitted(): void {
    this.pending = null;
  }

  /** At turn end with no plan emitted: the last lint-denied plan (emitted with its lint), once. */
  takePending(): { plan: string; lint: string[] } | null {
    const p = this.pending;
    this.pending = null;
    return p;
  }
}

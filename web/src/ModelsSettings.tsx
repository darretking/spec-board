// M14 Settings "Models & quality" (m14 contract §9, §14; user request 2026-12-03): the tier → model
// id map, a role table with suggested choices and an effective-model preview (after the §1
// precedence), and per project: per-task tiers, default and max tier, escalation (R14-1), the
// confidence bar (R14-9) and request verification (§8).
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, type ModelTier, type ProjectSummary, type QualityPatch, type Settings } from './api';
import { askConfirm } from './ConfirmDialog';
import { Banner } from './Banner';
import { CLI_DEFAULT_ID, resolveModel, SUGGESTED_ROLE_TIERS, type ModelRole } from '../../src/agent/models';
import type { ProjectConfig } from '../../src/model/types';

type Toast = (msg: string, error?: boolean) => void;
const errMsg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

const TIERS: ModelTier[] = ['haiku', 'sonnet', 'opus'];
const label = (t: string) => t[0]!.toUpperCase() + t.slice(1);

/** The role table rows: settings key, label, suggested choice and its reason. */
export const ROLE_ROWS: { role: ModelRole; key: keyof Settings; name: string; suggested: string; reason: string }[] = [
  { role: 'clarifier', key: 'model_clarifier', name: 'Clarifier', suggested: 'Sonnet', reason: 'conversation, low risk' },
  { role: 'planner', key: 'model_planner', name: 'Planner', suggested: 'Opus', reason: 'plan quality drives everything after' },
  { role: 'plan_reviewer', key: 'model_plan_reviewer', name: 'Plan reviewer', suggested: 'Opus', reason: 'independent check of every plan' },
  { role: 'implementer', key: 'model_implementer', name: 'Implementer', suggested: 'Per-task tier', reason: 'the tier the planner set, else Sonnet' },
  { role: 'reviewer', key: 'model_reviewer', name: 'Reviewer', suggested: 'Sonnet', reason: 'reviews of task plans and changes' },
  { role: 'verifier', key: 'model_verifier', name: 'Verifier', suggested: 'Sonnet', reason: 'checks a finished request against its criteria' },
];

/** The select value of a role setting: '' = Suggested, a tier, or CLI_DEFAULT_ID; anything else = custom. */
function choiceOf(v: string | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  return v;
}

const DEFAULT_MODELS = { per_task: true, default: null, max_tier: 'opus' } as ProjectConfig['models'];

/** §1 preview: the model id a role's next session runs on (mono), with the deciding layer. */
export function effectivePreview(s: Settings, role: ModelRole, models: ProjectConfig['models'] = DEFAULT_MODELS): { id: string; source: string } {
  const r = resolveModel({ settings: s, config: { models }, role: role === 'plan_reviewer' ? 'reviewer' : role, planReview: role === 'plan_reviewer', task: null, escalation: 0 });
  const src: Record<string, string> = {
    global_role: 'your setting',
    builtin_role: 'suggested',
    project_default: 'project default',
    global_default: 'default model',
    cli_default: 'Claude Code default',
    task: 'task tier',
  };
  return { id: r.model ?? 'Claude Code default', source: src[r.source] ?? r.source };
}

export function ModelsSection({ s, save, projects, toast }: { s: Settings; save: (patch: Partial<Settings>) => Promise<void>; projects: ProjectSummary[]; toast: Toast }) {
  const tiers = s.model_tiers ?? { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' };
  const [firstCfg, setFirstCfg] = useState<ProjectConfig | null>(null);
  useEffect(() => {
    let off = false;
    if (projects[0])
      void api
        .board(projects[0].id)
        .then((b) => !off && setFirstCfg(b.config))
        .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [projects[0]?.id]);
  const models = firstCfg?.models ?? DEFAULT_MODELS;
  const useSuggested = async () => {
    const ok = await askConfirm({ title: 'Use suggested settings?', message: 'Every role goes back to "Suggested". Your tier → model mapping and the default model stay as they are.', confirmLabel: 'Use suggested' });
    if (!ok) return;
    const patch: Partial<Settings> = {};
    for (const r of ROLE_ROWS) (patch as Record<string, unknown>)[r.key] = null;
    await save(patch);
  };
  return (
    <section class="models-settings" aria-label="Models">
      <h3>Models</h3>
      <span class="hint">
        Specboard picks a model per session: a task's own tier first, then your choice for the role, else the suggested model. Repo files store only
        tiers; this machine maps each tier to a model id.
      </span>
      <div class="field-row">
        <span class="field-label">Tier → model id</span>
        <div class="tier-map">
          {TIERS.map((t) => (
            <label class="tier-row" key={t}>
              <span>{label(t)}</span>
              <input
                class="mono"
                aria-label={`Model id for ${label(t)}`}
                value={tiers[t] === t ? '' : tiers[t]}
                placeholder={t}
                onChange={(e) => void save({ model_tiers: { ...tiers, [t]: (e.target as HTMLInputElement).value.trim() || t } })}
              />
            </label>
          ))}
        </div>
      </div>
      <div class="field-row">
        <span class="field-label" id="agent-style-label">
          Agent messages
        </span>
        <div>
          <div class="seg" role="group" aria-labelledby="agent-style-label">
            {(['concise', 'normal'] as const).map((v) => (
              <button key={v} type="button" class="seg-btn" aria-pressed={(s.agent_style ?? 'concise') === v} onClick={() => void save({ agent_style: v })}>
                {v === 'concise' ? 'Concise' : 'Normal'}
              </button>
            ))}
          </div>
          <span class="hint">Concise: short messages and summaries; the work itself is unchanged.</span>
        </div>
      </div>
      <div class="role-table" role="table" aria-label="Model per role">
        <div class="role-head" role="row">
          <span role="columnheader">Role</span>
          <span role="columnheader">Model</span>
          <span role="columnheader">Runs on</span>
        </div>
        {ROLE_ROWS.map((r) => {
          const v = choiceOf(s[r.key] as string | null);
          const pv = effectivePreview(s, r.role, models);
          return (
            <div class="role-row" role="row" key={r.role}>
              <span role="cell" class="role-name">
                {r.name}
                <span class="hint">
                  Suggested: {r.suggested} — {r.reason}
                </span>
              </span>
              <span role="cell">
                <select class="btn" aria-label={`Model for the ${r.name.toLowerCase()}`} value={v} onChange={(e) => void save({ [r.key]: (e.target as HTMLSelectElement).value || null } as Partial<Settings>)}>
                  <option value="">Suggested</option>
                  {TIERS.map((t) => (
                    <option key={t} value={t}>
                      {label(t)}
                    </option>
                  ))}
                  <option value={CLI_DEFAULT_ID}>Claude Code default</option>
                  {v && v !== CLI_DEFAULT_ID && !TIERS.includes(v as ModelTier) && <option value={v}>{v}</option>}
                </select>
              </span>
              <span role="cell" class="role-preview" aria-label={`${r.name} runs on`}>
                <span class="mono" data-testid={`preview-${r.role}`}>
                  {r.role === 'implementer' ? `task tier, else ${pv.id}` : pv.id}
                </span>
                <span class="hint">{pv.source}</span>
              </span>
            </div>
          );
        })}
      </div>
      <div class="field-row">
        <span />
        <div>
          <button class="btn" onClick={() => void useSuggested()}>
            Use suggested settings
          </button>
        </div>
      </div>
      <Banner tone="info" label="Opus and usage limits">
        Opus uses your plan's weekly window faster. A project's max tier "Sonnet" turns Opus off for it (planner tiers, escalation and the Opus plan reviewer).
      </Banner>
      <QualitySection projects={projects} toast={toast} />
    </section>
  );
}

/** R14-1: escalation after K revisions is inactive when the review rounds can never reach K. */
export function escalationStatus(k: number, rounds: number): 'off' | 'inactive' | 'active' {
  if (k <= 0) return 'off';
  return rounds - 1 < k ? 'inactive' : 'active';
}

/**
 * W8: per author role — the planner counts request plan reviews (plan_review.rounds); the
 * implementer counts task reviews (defaults.review_rounds, at least 1 when task plans are reviewed).
 */
export function escalationText(k: number, c: Pick<ProjectConfig, 'plan_review' | 'defaults'>): string {
  if (k <= 0) return 'Off';
  const taskRounds = Math.max(c.defaults?.review_rounds ?? 0, c.plan_review.tasks ? 1 : 0);
  const parts = [
    ['planner', escalationStatus(k, c.plan_review.rounds), `${c.plan_review.rounds} plan review round(s)`],
    ['implementer', escalationStatus(k, taskRounds), `${taskRounds} task review round(s)`],
  ] as const;
  const inactive = parts.filter((p) => p[1] === 'inactive');
  if (!inactive.length) return 'Active for the planner and the implementer';
  if (inactive.length === 2) return `Inactive: ${parts.map((p) => p[2]).join(' and ')} can never reach ${k} revision(s)`;
  const on = parts.find((p) => p[1] === 'active')!;
  return `Active for the ${on[0]}; inactive for the ${inactive[0]![0]} (${inactive[0]![2]} can never reach ${k} revision(s))`;
}

/** Per-project quality settings (board/config.yml: models, escalation, plan_review.min_confidence, verify). */
export function QualitySection({ projects, toast }: { projects: ProjectSummary[]; toast: Toast }) {
  const [cfg, setCfg] = useState<Record<string, ProjectConfig | null>>({});
  useEffect(() => {
    let off = false;
    for (const p of projects)
      void api
        .board(p.id)
        .then((b) => !off && setCfg((c) => ({ ...c, [p.id]: b.config })))
        .catch(() => !off && setCfg((c) => ({ ...c, [p.id]: null })));
    return () => {
      off = true;
    };
  }, [projects.map((p) => p.id).join(',')]);
  const save = async (pid: string, patch: QualityPatch) => {
    try {
      await api.patchProject(pid, patch);
      const b = await api.board(pid);
      setCfg((c) => ({ ...c, [pid]: b.config }));
      toast('Saved');
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  return (
    <>
      <h3>Quality per project</h3>
      {projects.length === 0 && <span class="hint">No projects yet.</span>}
      {projects.map((p) => {
        const c = cfg[p.id];
        if (c === undefined) return <span class="hint" key={p.id}>Loading {p.name}…</span>;
        if (c === null) return <span class="hint" key={p.id}>{p.name}: unavailable.</span>;
        const k = c.escalation.after_changes_requested;
        const st = escalationStatus(k, c.plan_review.rounds);
        return (
          <div class="quality-project" key={p.id} aria-label={`Quality settings for ${p.name}`}>
            <strong>{p.name}</strong>
            <div class="opts">
              <label class="toggle">
                <input type="checkbox" checked={c.models.per_task} onChange={(e) => void save(p.id, { models: { perTask: (e.target as HTMLInputElement).checked } })} /> Per-task model tiers
              </label>
              <label class="field">
                <span>Max tier</span>
                <select class="btn" aria-label={`Max tier for ${p.name}`} value={c.models.max_tier} onChange={(e) => void save(p.id, { models: { maxTier: (e.target as HTMLSelectElement).value as ModelTier } })}>
                  {TIERS.map((t) => (
                    <option key={t} value={t}>
                      {label(t)}
                    </option>
                  ))}
                </select>
              </label>
              <label class="field">
                <span>Default tier</span>
                <select class="btn" aria-label={`Default tier for ${p.name}`} value={c.models.default ?? ''} onChange={(e) => void save(p.id, { models: { default: ((e.target as HTMLSelectElement).value || null) as ModelTier | null } })}>
                  <option value="">Global settings</option>
                  {TIERS.map((t) => (
                    <option key={t} value={t}>
                      {label(t)}
                    </option>
                  ))}
                </select>
              </label>
              <label class="toggle">
                <input type="checkbox" checked={c.escalation.on_error} onChange={(e) => void save(p.id, { escalation: { onError: (e.target as HTMLInputElement).checked } })} /> Escalate after a failed turn
              </label>
              <label class="field">
                <span>Escalate after K change requests</span>
                <input type="number" min={0} max={5} aria-label={`Escalate after for ${p.name}`} value={k} onChange={(e) => void save(p.id, { escalation: { afterChangesRequested: Number((e.target as HTMLInputElement).value) } })} />
                <span class="hint" data-testid={`escalation-status-${p.id}`}>
                  {escalationText(k, c)}
                </span>
              </label>
              <label class="field">
                <span>Confidence bar (%)</span>
                <input type="number" min={0} max={100} aria-label={`Confidence bar for ${p.name}`} value={c.plan_review.min_confidence} onChange={(e) => void save(p.id, { planReview: { minConfidence: Number((e.target as HTMLInputElement).value) } })} />
                <span class="hint">{c.plan_review.min_confidence === 0 ? 'No bar.' : c.plan_review.rounds === 0 ? 'Request plan review is off: request plans are not rated or flagged (task plan reviews still use the bar).' : c.plan_review.rounds === 1 ? 'With 1 review round the bar cannot trigger a revision; plans below it reach you flagged.' : 'Plans below the bar go back for revision, then reach you flagged.'}</span>
              </label>
              <label class="toggle" title="With Auto on: a task plan the AI plan review approved at or above the bar is confirmed for you">
                <input type="checkbox" checked={c.auto.confirm_plans} onChange={(e) => void save(p.id, { auto: { confirmPlans: (e.target as HTMLInputElement).checked } })} /> Auto confirms approved task plans
              </label>
              <label class="toggle" title="With Auto on: also confirm task plans no AI review checked">
                <input type="checkbox" checked={c.auto.confirm_unreviewed_plans} onChange={(e) => void save(p.id, { auto: { confirmUnreviewedPlans: (e.target as HTMLInputElement).checked } })} /> …and unreviewed task plans
              </label>
              <label class="toggle" title="Plans get a header, a file map and test-first tasks with Files, Interfaces and Steps; Specboard checks the contract before review">
                <input type="checkbox" checked={c.plans?.structured !== false} onChange={(e) => void save(p.id, { plans: { structured: (e.target as HTMLInputElement).checked } })} /> Structured plans
              </label>
              <label class="toggle">
                <input type="checkbox" checked={c.verify.enabled} onChange={(e) => void save(p.id, { verify: { enabled: (e.target as HTMLInputElement).checked } })} /> Verify requests on the base branch
              </label>
              <label class="field">
                <span>Verify commands (one per line; empty = auto-detect)</span>
                <textarea
                  class="mono"
                  aria-label={`Verify commands for ${p.name}`}
                  value={c.verify.commands.join('\n')}
                  onChange={(e) =>
                    void save(p.id, {
                      verify: {
                        commands: (e.target as HTMLTextAreaElement).value
                          .split('\n')
                          .map((x) => x.trim())
                          .filter(Boolean),
                      },
                    })
                  }
                />
                <span class="hint">These run repository code in a throwaway worktree, with the same trust as .specboard/setup scripts.</span>
              </label>
              <label class="field">
                <span>Command timeout (s)</span>
                <input type="number" min={30} max={7200} value={c.verify.command_timeout_s} onChange={(e) => void save(p.id, { verify: { commandTimeoutS: Number((e.target as HTMLInputElement).value) } })} />
              </label>
            </div>
          </div>
        );
      })}
    </>
  );
}

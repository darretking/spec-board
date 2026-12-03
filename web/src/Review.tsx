// M6 (A2): the Review tab — AI review rounds of a task (stage, round n/N, verdict, summary, findings).
import { useEffect, useState } from 'preact/hooks';
import { api, type ReviewState } from './api';
import { Skeleton } from './Skeleton';
import { Spinner } from './Icon';
import { Section } from './NextStep';

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

export function ReviewTab({ pid, taskId, statusLine, refreshKey }: { pid: string; taskId: string; statusLine: string | null; refreshKey: string }) {
  const [state, setState] = useState<ReviewState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .reviews(pid, taskId)
      .then((s) => live && (setState(s), setErr(null)))
      .catch((e) => live && setErr(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [pid, taskId, refreshKey]);
  if (err) return <div class="placeholder">{err}</div>;
  if (!state) return <Skeleton lines={4} label="Loading reviews…" />;
  return <ReviewRounds state={state} statusLine={statusLine} />;
}

/** Pure rendering of the review state (component-tested). */
export function ReviewRounds({ state, statusLine }: { state: ReviewState; statusLine: string | null }) {
  const { config, reviews, running, exhausted } = state;
  if (config.rounds === 0 && reviews.length === 0) {
    return <div class="placeholder">AI review is off for this task.</div>;
  }
  const rounds = [...reviews].reverse();
  const renderRound = (r: ReviewState['reviews'][number]) => (
        <article key={r.id} class="review-round" aria-label={`${r.stage} review round ${r.round}`}>
          <header>
            <span class="review-stage">{r.stage === 'plan' ? 'Plan' : 'Changes'}</span>
            <span class="mono">
              Round {r.round}/{config.rounds}
            </span>
            <span class={`chip ${r.verdict === 'approve' ? 'chip-approve' : 'chip-changes'}`}>{r.verdict === 'approve' ? 'Approved' : 'Changes requested'}</span>
            {r.confidence !== null && <span class={`chip${r.belowBar ? ' wait' : ''}`} title={r.belowBar ? 'Below the confidence bar' : 'Plan confidence'}>{r.confidence}%{r.belowBar ? ' · below the bar' : ''}</span>}
            <span class="hint">{new Date(r.createdAt).toLocaleString()}</span>
          </header>
          <p>{r.summary}</p>
          {r.findings.length > 0 && (
            <ul class="findings">
              {[...r.findings]
                .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
                .map((f, i) => (
                  <li key={i}>
                    <span class={`sev sev-${f.severity}`}>{f.severity}</span>
                    {f.file && (
                      <span class="mono">
                        {f.file}
                        {f.line ? `:${f.line}` : ''}
                      </span>
                    )}{' '}
                    <span>{f.text}</span>
                  </li>
                ))}
            </ul>
          )}
        </article>
      );
  return (
    <div class="review-tab section" aria-label="AI review rounds">
      <p class="hint">
        AI review: {config.rounds} round{config.rounds === 1 ? '' : 's'} at {config.at.join(' and ') || 'changes'}. The final decision is always yours.
      </p>
      {running && (
        <div class="review-running" role="status">
          <strong>
            <Spinner /> AI review round {running.round} of {config.rounds}…
          </strong>
          <span class="hint">{running.live ? (statusLine ?? 'The reviewer is reading the work.') : 'Waiting for a free agent slot.'}</span>
        </div>
      )}
      {(['plan', 'changes'] as const).map((stage) =>
        exhausted[stage] ? (
          <div key={stage} class="review-exhausted" role="note">
            Rounds used up — the last review still requested changes ({stage === 'plan' ? 'plan' : 'changes'} stage).
          </div>
        ) : null,
      )}
      {rounds.length === 0 && !running && <div class="placeholder">No review rounds yet.</div>}
      {rounds.slice(0, 1).map(renderRound)}
      {rounds.length > 1 && (
        <Section kind="earlier_reviews" summary={`Earlier rounds (${rounds.length - 1})`}>
          {rounds.slice(1).map(renderRound)}
        </Section>
      )}
    </div>
  );
}

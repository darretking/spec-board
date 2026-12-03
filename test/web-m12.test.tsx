// @vitest-environment happy-dom
/** @jsxImportSource preact */
// M12 UI (§3, R12-11): the proposal dock's "Plan review" section, the request card while the plan
// is reviewed or revised, and the request detail's plan review actions (in-app confirm dialog).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/preact';
import type { BoardSnapshot, ProposalDetail, RequestView } from '../web/src/api';
import { ProposalDock, findingTarget, groupFindings } from '../web/src/Proposal';
import { requestCard } from '../web/src/Board';
import { RequestDetail } from '../web/src/Dock';
import { planReviewHint, dialogDefaults } from '../web/src/defaults';
import { cleanupDirs, makeService, proposedRequest } from './helpers';
import { proposalDetail } from '../src/core/spec-reads';

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 50));
  document.querySelectorAll('[data-confirm-host]').forEach((n) => n.remove());
  vi.unstubAllGlobals();
  cleanupDirs();
});

function stubFetch(routes: Record<string, (body: unknown) => unknown>) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const key = Object.keys(routes)
      .filter((k) => `${method} ${url}`.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    const data = key ? routes[key]!(body) : {};
    return { ok: true, status: 200, json: async () => data } as unknown as Response;
  });
  return calls;
}

async function fixture() {
  const s = makeService();
  const { rid, pid, drafts } = await proposedRequest(s.svc, [{ path: 'api.md', content: '# API\n\nNew.\n' }]);
  const snap = JSON.parse(JSON.stringify(s.svc.snapshot())) as BoardSnapshot;
  const detail = JSON.parse(JSON.stringify(await proposalDetail(s.svc, pid))) as ProposalDetail;
  await s.close();
  return { snap, detail, rid, propId: pid, drafts };
}

const review = (over: Partial<NonNullable<ProposalDetail['planReview']>['reviews'][number]>) => ({
  id: 1,
  projectId: 'p',
  taskId: 'REQ-001',
  entityId: 'REQ-001',
  stage: 'request_plan' as const,
  planningRound: 0,
  revision: 0,
  proposalId: 'PROP-001',
  round: 1,
  verdict: 'changes_requested' as const,
  summary: 'Tasks need work.',
  findings: [],
  sessionId: 's1',
  createdAt: new Date().toISOString(),
  ...over,
});

describe('M12 proposal dock: Plan review section', () => {
  it('verdict chip, round n/N, summary, findings grouped by area with linked targets, open findings, edited drafts, held messages', async () => {
    const { detail, propId, drafts } = await fixture();
    const d: ProposalDetail = {
      ...detail,
      planReview: {
        rounds: 2,
        reviews: [
          review({ id: 1, round: 1, summary: 'First pass.' }),
          review({
            id: 2,
            round: 2,
            summary: 'Still missing the error path.',
            findings: [
              { severity: 'low', area: 'spec', target: 'spec/api.md', text: 'Say it returns JSON' },
              { severity: 'high', area: 'tasks', target: drafts[0]!, text: 'Split it' },
              { severity: 'medium', area: 'tasks', target: 'TASK-099', text: 'Was renamed' },
              { severity: 'medium', area: 'risk', text: 'No error path' },
            ],
          }),
        ],
        openFindings: true,
        skipped: false,
        editedAfterReview: [drafts[1]!],
        planChangedAfterReview: 2,
        drafts: drafts.map((id) => ({ id, title: id })),
        heldMessages: ['Keep it tiny'],
      },
    };
    stubFetch({ [`GET /api/projects/p/proposals/${propId}`]: () => d });
    const opened: string[] = [];
    render(<ProposalDock pid="p" id={propId} status="pending" refreshKey="0" onClose={() => undefined} onOpenTask={(id) => opened.push(id)} toast={() => undefined} />);
    const sec = await screen.findByRole('region', { name: 'Plan review' }).catch(() => screen.findByLabelText('Plan review'));
    expect(within(sec).getByText('Changes requested')).toBeTruthy();
    expect(sec.textContent).toContain('round 2/2');
    expect(sec.textContent).toContain('The plan reviewer still requested changes');
    expect(sec.textContent).toContain('Still missing the error path.');
    // grouped by area in a fixed order: Tasks, Spec, Risks
    const heads = [...sec.querySelectorAll('h4')].map((h) => h.textContent);
    expect(heads.slice(0, 3)).toEqual(['Tasks', 'Spec', 'Risks']);
    // a draft target opens the task; a deleted/renamed one is plain text; a spec path shows its diff
    fireEvent.click(within(sec).getByRole('button', { name: drafts[0]! }));
    expect(opened).toEqual([drafts[0]]);
    expect(within(sec).queryByRole('button', { name: 'TASK-099' })).toBeNull();
    expect(within(sec).getByText('TASK-099').tagName).toBe('CODE');
    fireEvent.click(within(sec).getByRole('button', { name: 'spec/api.md' }));
    expect(screen.getByRole('tab', { selected: true }).textContent).toContain('api.md');
    expect(sec.textContent).toContain(`Drafts edited after review: ${drafts[1]}`);
    expect(sec.textContent).toContain('Plan changed after review 2'); // review #8
    expect(sec.textContent).toContain('Keep it tiny');
    expect(sec.textContent).toContain('Earlier reviews (1)');
  });

  it('helpers: findings grouping and target fallback', () => {
    expect(groupFindings([{ severity: 'low', text: 'x' }, { severity: 'high', area: 'scope', text: 'y' }]).map((g) => g.area)).toEqual(['scope', 'other']);
    expect(findingTarget('TASK-001', [{ id: 'TASK-001' }], [])).toEqual({ kind: 'task', id: 'TASK-001' });
    expect(findingTarget('TASK-002', [{ id: 'TASK-001' }], [])).toEqual({ kind: 'text' });
    expect(findingTarget('spec/Features/A.md', [], ['features/a.md'])).toEqual({ kind: 'file', index: 0 });
    expect(findingTarget('nowhere.md', [], ['features/a.md'])).toEqual({ kind: 'text' });
  });
});

describe('M12 request card and detail', () => {
  it('the card shows "Reviewing the plan · round n/N" with the live outline, the revision, and stuck states', async () => {
    const { snap, rid } = await fixture();
    const base = { ...snap.requests.find((r) => r.id === rid)!, status: 'intake' as const, needsYou: null, statusLine: 'read_spec api.md', running: true } as RequestView;
    const s = { ...snap, needsYou: [] } as BoardSnapshot;
    expect(requestCard({ ...base, planState: { state: 'reviewing', review: 1, rounds: 2, revision: 0 } }, s)).toEqual({ title: 'Reviewing the plan · round 1/2', note: 'read_spec api.md', kind: 'live' });
    expect(requestCard({ ...base, running: false, queuePosition: 2, planState: { state: 'reviewing', review: 2, rounds: 2, revision: 1 } }, s)).toMatchObject({ title: 'Reviewing the plan · round 2/2', note: 'Queued #2' });
    expect(requestCard({ ...base, running: false, needsYou: 'error', planState: { state: 'reviewing', review: 1, rounds: 2, revision: 0 } }, s)).toMatchObject({ title: 'Plan review needs you', kind: 'wait' });
    expect(requestCard({ ...base, statusLine: null, planState: { state: 'revising', review: 1, rounds: 2, revision: 1 } }, s)).toEqual({ title: 'Revising the plan', note: 'Review 1/2 requested changes', kind: 'live' });
  });

  it('request detail: Skip plan review asks in the in-app dialog, then posts; a stuck review offers Retry plan review', async () => {
    const { snap, rid } = await fixture();
    const request = { ...snap.requests.find((r) => r.id === rid)!, status: 'intake', running: false, queuePosition: null, needsYou: 'error', planState: { state: 'reviewing', review: 1, rounds: 2, revision: 0 } } as RequestView;
    const calls = stubFetch({
      [`GET /api/projects/p/entities/${rid}/messages`]: () => [],
      [`GET /api/projects/p/requests/${rid}/usage`]: () => ({ requestId: rid, totals: { turns: 0 }, own: {}, tasks: {}, planReview: { reviews: 0, costUsd: 0 } }),
      [`POST /api/projects/p/requests/${rid}/plan-review/skip`]: () => ({ ok: true, proposal: 'PROP-002' }),
      [`POST /api/projects/p/requests/${rid}/plan-review/retry`]: () => ({ ok: true }),
    });
    render(<RequestDetail pid="p" request={request} snap={{ ...snap, needsYou: [] }} onClose={() => undefined} onSelectTask={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(screen.getByRole('alert').textContent).toContain('The plan review (round 1/2) stopped without a verdict.');
    fireEvent.click(screen.getByRole('button', { name: 'Skip plan review' }));
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain('without an independent review');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Skip plan review' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/plan-review/skip'))).toBe(true));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Retry plan review' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Retry plan review' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/plan-review/retry'))).toBe(true));
    expect(screen.queryByRole('button', { name: 'Retry planning' })).toBeNull();
  });

  it('a revision that did not finish offers Propose current plan (confirmed, explained) and Retry review', async () => {
    const { snap, rid } = await fixture();
    const request = { ...snap.requests.find((r) => r.id === rid)!, status: 'intake', running: false, queuePosition: null, needsYou: 'error', session: { role: 'planner', round: 0, status: 'idle' }, planState: { state: 'revising', review: 1, rounds: 2, revision: 1 } } as RequestView;
    const calls = stubFetch({
      [`GET /api/projects/p/entities/${rid}/messages`]: () => [],
      [`GET /api/projects/p/requests/${rid}/usage`]: () => ({ requestId: rid, totals: { turns: 0 }, own: {}, tasks: {} }),
      [`POST /api/projects/p/requests/${rid}/plan-review/propose-last`]: () => ({ ok: true, proposal: 'PROP-002' }),
    });
    render(<RequestDetail pid="p" request={request} snap={{ ...snap, needsYou: [] }} onClose={() => undefined} onSelectTask={() => undefined} onOpenProposal={() => undefined} toast={() => undefined} />);
    expect(screen.getByRole('alert').textContent).toContain('The planner did not finish revising the plan.');
    expect(screen.getByRole('button', { name: 'Retry review' })).toBeTruthy();
    expect(screen.queryByText(/Planning failed/)).toBeNull();
    // review #8: the plan may already include part of the revision — labelled and explained
    expect(screen.getByRole('alert').textContent).toContain('The current plan may include part of the unfinished revision.');
    fireEvent.click(screen.getByRole('button', { name: 'Propose current plan' }));
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain('including any changes the unfinished revision already made');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Propose current plan' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/plan-review/propose-last'))).toBe(true));
  });

  it('dialog hint text follows the project config', () => {
    expect(planReviewHint(dialogDefaults({ defaults: { plan_first: true, review_rounds: 0, review_at: ['changes'], auto_pickup: false }, plan_review: { rounds: 2, tasks: true } }))).toBe(
      'Plans are reviewed by an independent agent (up to 2 reviews) before you see them. Task plans get an AI plan review.',
    );
    expect(planReviewHint(dialogDefaults({ defaults: { plan_first: true, review_rounds: 0, review_at: ['changes'], auto_pickup: false }, plan_review: { rounds: 0, tasks: false } }))).toBe(
      'Request plans go to you without an independent review.',
    );
  });
});

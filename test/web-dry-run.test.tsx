// @vitest-environment happy-dom
/** @jsxImportSource preact */
// Dry-run UI fixes: #2 proposal dock after Accept/Reject and on SSE status changes, #3 request
// usage line, #4 in-app confirm dialog (no native confirm/prompt/alert left), #6 HTML comments in
// Markdown, #1c the base-behind banner.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/preact';
import { askConfirm, ConfirmDialog } from '../web/src/ConfirmDialog';
import { ProposalDock } from '../web/src/Proposal';
import { RequestUsageLine } from '../web/src/Dock';
import { Markdown } from '../web/src/Markdown';
import { BaseBehindBanner } from '../web/src/App';
import type { BoardSnapshot, ProposalDetail, SeqEvent } from '../web/src/api';
import { cleanupDirs, makeService, proposedRequest } from './helpers';
import { proposalDetail } from '../src/core/spec-reads';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');

afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 100)); // let unmounted components' in-flight requests settle on the stub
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

// ------------------------------------------------------------------ #4 confirm dialog

describe('#4 in-app confirm dialog', () => {
  it('no window.confirm / prompt / alert remains in web/src', () => {
    const files = fs.readdirSync(WEB).filter((f) => /\.(tsx?|js)$/.test(f));
    for (const f of files) {
      const src = fs.readFileSync(path.join(WEB, f), 'utf8');
      expect(src, f).not.toMatch(/(^|[^\w.])(window\.)?(confirm|prompt|alert)\s*\(/m);
    }
  });

  it('accessible alertdialog: focus moves in, Enter confirms, Escape cancels, focus returns', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    let p = askConfirm({ title: 'Merge TASK-001 into main?', confirmLabel: 'Merge' });
    let dlg = await screen.findByRole('alertdialog');
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dlg.getAttribute('aria-labelledby')!)!.textContent).toBe('Merge TASK-001 into main?');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Merge'));
    fireEvent.keyDown(dlg, { key: 'Enter' });
    expect(await p).toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(opener);

    p = askConfirm({ title: 'Abandon TASK-001?', destructive: true, confirmLabel: 'Abandon' });
    dlg = await screen.findByRole('alertdialog');
    fireEvent.keyDown(dlg, { key: 'Escape' });
    expect(await p).toBe(false);
    opener.remove();
  });

  it('focus trap (Tab / Shift+Tab cycle), Enter on Cancel cancels, destructive = burgundy style, message as text', async () => {
    const results: boolean[] = [];
    render(
      <ConfirmDialog
        title="Revoke the token?"
        message={'Terminals using it stop working. <img src=x onerror=alert(1)>'}
        items={['<b>TASK-002</b> Two']}
        destructive
        confirmLabel="Revoke"
        onResult={(ok) => results.push(ok)}
      />,
    );
    const dlg = screen.getByRole('alertdialog');
    const ok = within(dlg).getByRole('button', { name: 'Revoke' });
    const cancel = within(dlg).getByRole('button', { name: 'Cancel' });
    expect(ok.className).toContain('destructive');
    expect(ok.className).toContain('danger');
    expect(dlg.querySelector('img')).toBeNull();
    expect(dlg.querySelector('b')).toBeNull();
    expect(dlg.textContent).toContain('<img src=x onerror=alert(1)>');
    ok.focus();
    fireEvent.keyDown(dlg, { key: 'Tab' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(dlg, { key: 'Tab' });
    expect(document.activeElement).toBe(ok);
    fireEvent.keyDown(dlg, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(dlg, { key: 'Enter' });
    expect(results).toEqual([false]);
    fireEvent.click(ok);
    expect(results).toEqual([false, true]);
  });
});

// ------------------------------------------------------------------ #2 proposal dock

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  constructor() {
    FakeEventSource.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  emit(e: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ ...e, seq: 1 } as unknown as SeqEvent) });
  }
  close() {}
}

async function proposalFixture() {
  const s = makeService();
  const { rid, pid } = await proposedRequest(s.svc, [{ path: 'api.md', content: '# API\n\nNew.\n' }]);
  const snap = JSON.parse(JSON.stringify(s.svc.snapshot())) as BoardSnapshot;
  const detail = JSON.parse(JSON.stringify(await proposalDetail(s.svc, pid))) as ProposalDetail;
  await s.close();
  return { snap, detail, rid, propId: pid };
}

describe('#2 proposal dock', () => {
  it('Accept closes the dock, clears the lane highlight and shows the request detail with the accepted state', async () => {
    const { snap, detail, rid, propId } = await proposalFixture();
    let accepted = false;
    const after = (): BoardSnapshot => ({
      ...snap,
      generatedAt: new Date().toISOString(),
      requests: snap.requests.map((r) => (r.id === rid ? { ...r, status: 'active', column: null } : r)),
      proposals: snap.proposals.map((p) => (p.id === propId ? { ...p, status: 'accepted' } : p)),
    });
    stubFetch({
      'GET /api/projects/p/board': () => (accepted ? after() : snap),
      'GET /api/projects': () => [snap.project],
      'GET /api/settings': () => ({ notifications: false }),
      [`GET /api/projects/p/proposals/${propId}`]: () => (accepted ? { ...detail, frontmatter: { ...detail.frontmatter, status: 'accepted' } } : detail),
      [`POST /api/projects/p/proposals/${propId}/accept`]: () => {
        accepted = true;
        return { ok: true, commit: 'abcdef1234' };
      },
      'GET /api/projects/p/outside': () => ({ sessions: [], adopted: [] }),
      'GET /api/projects/p/requests': () => ({ requestId: rid, totals: { turns: 0 }, own: {}, tasks: {} }),
    });
    vi.stubGlobal('EventSource', FakeEventSource);
    const { App } = await import('../web/src/App');
    const { container } = render(<App />);
    const card = await screen.findByRole('button', { name: new RegExp(`Review ${propId}`) });
    fireEvent.click(card);
    const dock = await screen.findByRole('complementary', { name: 'Proposal review' });
    await within(dock).findByRole('button', { name: /Accept/ });
    expect(container.querySelector('.lane.wait')).not.toBeNull(); // R3-10 highlight while reviewing
    fireEvent.click(within(dock).getByRole('button', { name: /Accept/ }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Proposal review' })).toBeNull());
    expect(container.querySelector('.lane.wait')).toBeNull();
    const req = await screen.findByRole('complementary', { name: `Request ${rid}` });
    await waitFor(() => expect(req.textContent).toContain('active'));
  });

  it('a status change via SSE while the dock is open refetches and shows the new status read-only', async () => {
    const { detail, propId } = await proposalFixture();
    let status = 'pending';
    const calls = stubFetch({ [`GET /api/projects/p/proposals/${propId}`]: () => ({ ...detail, frontmatter: { ...detail.frontmatter, status } }) });
    const resolved = vi.fn();
    const { rerender } = render(<ProposalDock pid="p" id={propId} status="pending" refreshKey="0" onClose={() => undefined} onResolved={resolved} toast={() => undefined} />);
    await screen.findByRole('button', { name: /Accept/ });
    expect(screen.getByRole('button', { name: /Reject/ })).toBeTruthy();
    // accepted elsewhere (CLI / another tab): the board snapshot says so
    status = 'accepted';
    rerender(<ProposalDock pid="p" id={propId} status="accepted" refreshKey="0" onClose={() => undefined} onResolved={resolved} toast={() => undefined} />);
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull(); // read-only at once
    await waitFor(() => expect(screen.getByText(`${propId} · accepted`)).toBeTruthy());
    expect(calls.filter((c) => c.url.endsWith(propId))).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull();
    expect(resolved).not.toHaveBeenCalled();
  });

  it('Reject with a reason calls onResolved (the app closes the dock)', async () => {
    const { detail, propId, rid } = await proposalFixture();
    stubFetch({
      [`GET /api/projects/p/proposals/${propId}`]: () => detail,
      [`POST /api/projects/p/proposals/${propId}/reject`]: () => ({ ok: true }),
    });
    const resolved = vi.fn();
    render(<ProposalDock pid="p" id={propId} status="pending" refreshKey="0" onClose={() => undefined} onResolved={resolved} toast={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: /Reject with reason/ }));
    fireEvent.input(screen.getByLabelText(/Why are you rejecting/), { target: { value: 'Not now' } });
    fireEvent.click(screen.getByRole('button', { name: `Reject ${propId}` }));
    await waitFor(() => expect(resolved).toHaveBeenCalledWith({ id: propId, request: rid, status: 'rejected' }));
  });
});

// ------------------------------------------------------------------ #3 request usage line

describe('#3 request usage line', () => {
  it('shows the request’s own + tasks’ usage from the request endpoint and refetches when its key changes', async () => {
    let turns = 0;
    const calls = stubFetch({
      'GET /api/projects/p/requests/REQ-001/usage': () => ({
        requestId: 'REQ-001',
        totals: { inputTokens: 1200 * turns, outputTokens: 300 * turns, costUsd: 0.05 * turns, turns, cacheReadTokens: 0, cacheWriteTokens: 0, costUnknownTurns: 0 },
      }),
    });
    const { rerender } = render(<RequestUsageLine pid="p" requestId="REQ-001" refreshKey="a" />);
    await screen.findByText('Usage: no turns yet');
    turns = 1; // the clarifier turn ended (the request's session status changed → new key)
    rerender(<RequestUsageLine pid="p" requestId="REQ-001" refreshKey="b" />);
    await screen.findByText('Usage: 1,500 tokens · $0.05 est. · 1 turn');
    expect(calls.every((c) => c.url === '/api/projects/p/requests/REQ-001/usage')).toBe(true);
  });
});

// ------------------------------------------------------------------ #6 markdown comments

describe('#6 Markdown HTML comments', () => {
  it('drops HTML comments (block and inline), keeps them inside code, still escapes other raw HTML', () => {
    const { container } = render(
      <Markdown
        text={[
          '# Overview',
          '',
          '<!-- Describe the product in two or three sentences. -->',
          '',
          'Text with <!-- inline note --> a comment and <b>bold?</b>.',
          '',
          '<!--',
          'multi-line guidance',
          '-->',
          '',
          '`<!-- in a span -->`',
          '',
          '```',
          '<!-- in a block -->',
          '```',
        ].join('\n')}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).not.toContain('Describe the product');
    expect(text).not.toContain('inline note');
    expect(text).not.toContain('multi-line guidance');
    expect(text).toContain('<!-- in a span -->');
    expect(text).toContain('<!-- in a block -->');
    expect(text).toContain('<b>bold?</b>');
    expect(container.querySelector('b')).toBeNull();
  });
});

// ------------------------------------------------------------------ #1c banner

describe('#1c base-behind banner', () => {
  it('names the merged tasks and the exact command to run', () => {
    render(<BaseBehindBanner entries={[{ taskId: 'TASK-002', prNumber: 7, sha: 'f'.repeat(40), base: 'main' }]} />);
    const b = screen.getByRole('status');
    expect(b.textContent).toContain('Your main is behind origin: TASK-002 (PR #7) was merged on GitHub');
    expect(b.querySelector('code')!.textContent).toBe('git pull');
  });
});

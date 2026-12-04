// M14 Addenda D and E: a readable Conversation. By default only the dialogue and milestone sentences
// show; tool activity sits behind "Show agent activity (N)" — read-only calls grouped into one
// collapsed row, edits and commands as single rows with collapsed output — and "Show raw activity"
// restores the full log. Display only: how events are stored does not change.
import type { ComponentChildren } from 'preact';
import { FileSearch, FilePen, SquareTerminal } from 'lucide-preact';
import type { MessageView } from './api';
import { Icon } from './Icon';

export type ConvoView = 'dialogue' | 'activity' | 'raw';
const VIEW_KEY = 'sb.convo.view';

export function loadConvoView(): ConvoView {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === 'activity' || v === 'raw' ? v : 'dialogue';
  } catch {
    return 'dialogue';
  }
}
export function saveConvoView(v: ConvoView): void {
  try {
    localStorage.setItem(VIEW_KEY, v);
  } catch {
    /* storage blocked: per session only */
  }
}

const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch', 'NotebookRead', 'TodoWrite', 'BashOutput']);
const SEARCH = new Set(['Glob', 'Grep', 'WebSearch', 'ToolSearch']);
const SB = 'mcp__specboard__';

/** D-4: paths relative to the repo or worktree root (never the absolute home / worktree path). */
export function relPath(p: string, root?: string): string {
  const f = p.replace(/\\/g, '/');
  if (root) {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (f.toLowerCase() === r.toLowerCase()) return '.';
    if (f.toLowerCase().startsWith(r.toLowerCase() + '/')) return f.slice(r.length + 1);
  }
  const wt = /\/worktrees\/[^/]+\/[^/]+\/(.*)$/.exec(f);
  if (wt) return wt[1]!.replace(/^\.specboard-plans\//, 'plans/') || '.';
  const plans = /\/plans\/[^/]+\/[^/]+\/(.*)$/.exec(f);
  if (plans) return `plans/${plans[1]}`;
  return f;
}

function target(input: unknown, root?: string): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const t = (i.file_path ?? i.path ?? i.pattern ?? i.command ?? i.url ?? i.query ?? '') as string;
  return relPath(String(t), root).slice(0, 160);
}

/** D-2: a Specboard tool call as a sentence ("Asked you 3 questions"); null = no row. */
export function specboardSentence(name: string, input: unknown, ctx: { threshold: number; round: number }): string | null {
  const t = name.startsWith(SB) ? name.slice(SB.length) : name;
  const i = (input ?? {}) as Record<string, unknown>;
  switch (t) {
    case 'record_clarification': {
      const c = Number(i.confidence);
      return `Round ${ctx.round}: ${Number.isFinite(c) ? c : '?'}% sure (needs ${ctx.threshold}%) — ${c >= ctx.threshold ? 'clarified' : 'asking more questions'}`;
    }
    case 'ask_user': {
      const n = Array.isArray(i.questions) ? i.questions.length : 1;
      return `Asked you ${n} question${n === 1 ? '' : 's'}`;
    }
    case 'skip_clarification':
      return 'Skipped clarification';
    case 'finish_planning':
      return 'Plan submitted for review';
    case 'create_task':
      return `Drafted a task: ${String(i.title ?? '')}${i.model ? ` (${String(i.model)})` : ''}`;
    case 'set_task_model':
      return `Set ${String(i.task ?? 'a task')} to ${String(i.model ?? '')}`;
    case 'submit_plan_review':
    case 'submit_review':
      return `Review verdict: ${i.verdict === 'approve' ? 'approved' : 'changes requested'}${typeof i.confidence === 'number' ? ` (${i.confidence}%)` : ''}`;
    case 'submit_verification':
      return `Verification verdict: ${i.verdict === 'pass' ? 'pass' : 'fail'}`;
    case 'report_status':
    case 'spec_index':
    case 'read_spec':
    case 'read_staged_plan':
    case 'list_todos':
    case 'get_todo':
      return null; // reading: activity only
    default:
      return t.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());
  }
}

export type ConvoRow =
  | { kind: 'msg'; m: MessageView }
  | { kind: 'milestone'; id: number; text: string }
  | { kind: 'explore'; id: number; calls: { name: string; target: string; ok: boolean | null; summary: string | null }[] }
  | { kind: 'action'; id: number; name: string; target: string; ok: boolean | null; summary: string | null }
  | { kind: 'setup'; id: number; items: MessageView[] }
  /** images a tool returned (screenshots): shown in every view, not counted as activity */
  | { kind: 'shots'; id: number; name: string; files: string[] };

/** Build the rows of the readable view and count the tool activity (E-3). */
export function buildConvoRows(messages: MessageView[], ctx: { threshold: number; root?: string }): { rows: ConvoRow[]; activity: number } {
  const rows: ConvoRow[] = [];
  let activity = 0;
  let round = 0;
  let explore: Extract<ConvoRow, { kind: 'explore' }> | null = null;
  const pending: { name: string; row: { ok: boolean | null; summary: string | null } }[] = [];
  for (const m of messages) {
    if (m.kind === 'tool') {
      const c = m.content as { name: string; input?: unknown };
      if (c.name.startsWith(SB)) {
        if (c.name === `${SB}record_clarification`) round++;
        const s = specboardSentence(c.name, c.input, { threshold: ctx.threshold, round });
        if (s) {
          rows.push({ kind: 'milestone', id: m.id, text: s });
          explore = null; // W7: a later read starts a new group after the sentence
        }
        pending.push({ name: c.name, row: { ok: null, summary: null } });
        continue;
      }
      activity++;
      if (READ_ONLY.has(c.name)) {
        if (!explore) {
          explore = { kind: 'explore', id: m.id, calls: [] };
          rows.push(explore);
        }
        const call = { name: c.name, target: target(c.input, ctx.root), ok: null as boolean | null, summary: null as string | null };
        explore.calls.push(call);
        pending.push({ name: c.name, row: call });
      } else {
        explore = null;
        const row: Extract<ConvoRow, { kind: 'action' }> = { kind: 'action', id: m.id, name: c.name, target: target(c.input, ctx.root), ok: null, summary: null };
        rows.push(row);
        pending.push({ name: c.name, row });
      }
      continue;
    }
    if (m.kind === 'tool_result') {
      const c = m.content as { name: string; ok: boolean; summary: string | null; images?: string[] };
      const i = pending.findIndex((p) => p.name === c.name);
      if (i >= 0) {
        const [p] = pending.splice(i, 1);
        p!.row.ok = c.ok;
        p!.row.summary = c.summary;
      }
      if (c.images?.length) {
        explore = null;
        rows.push({ kind: 'shots', id: m.id, name: c.name, files: c.images });
      }
      continue;
    }
    if (m.kind === 'setup_log') {
      // W6: setup output is one activity row per run of lines (counted once, shown in activity mode)
      explore = null;
      const last = rows[rows.length - 1];
      if (last?.kind === 'setup') last.items.push(m);
      else {
        activity++;
        rows.push({ kind: 'setup', id: m.id, items: [m] });
      }
      continue;
    }
    explore = null;
    rows.push({ kind: 'msg', m });
  }
  return { rows, activity };
}

/** D-1: "Looked at 4 files · 3 searches (1 failed)". */
export function exploreSummary(calls: { name: string; ok: boolean | null }[]): { text: string; failed: number } {
  const files = calls.filter((c) => !SEARCH.has(c.name)).length;
  const searches = calls.length - files;
  const failed = calls.filter((c) => c.ok === false).length;
  const parts: string[] = [];
  if (files) parts.push(`${files} file${files === 1 ? '' : 's'}`);
  if (searches) parts.push(`${searches} search${searches === 1 ? '' : 'es'}`);
  return { text: `Looked at ${parts.join(' · ') || 'the code'}`, failed };
}

export function ExploreRow({ calls }: { calls: { name: string; target: string; ok: boolean | null; summary: string | null }[] }) {
  const s = exploreSummary(calls);
  return (
    <details class="activity explore">
      <summary>
        <Icon icon={FileSearch} />
        {s.text}
        {s.failed > 0 && <span class="chip wait"> ({s.failed} failed)</span>}
      </summary>
      <ul>
        {calls.map((c, i) => (
          <li key={i}>
            <details>
              <summary>
                {c.name} <span class="mono">{c.target}</span> {c.ok === false ? '— failed' : c.ok ? '— ok' : ''}
              </summary>
              {c.summary && <pre class="mono output-tail">{c.summary.split('\n').slice(0, 20).join('\n')}</pre>}
            </details>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ActionRow({ name, target: t, ok, summary }: { name: string; target: string; ok: boolean | null; summary: string | null }) {
  const isCmd = name === 'Bash' || name === 'PowerShell';
  const title: ComponentChildren = isCmd ? (
    <>
      Ran <span class="mono">{t}</span>
      {ok === null ? '' : ok ? ' — passed' : ' — failed'}
    </>
  ) : (
    <>
      {/Write|Edit/.test(name) ? 'Edited' : name} <span class="mono">{t}</span>
      {ok === false ? ' — failed' : ''}
    </>
  );
  return (
    <details class="activity action">
      <summary>
        <Icon icon={isCmd ? SquareTerminal : FilePen} />
        {title}
      </summary>
      {summary && <pre class="mono output-tail">{summary}</pre>}
    </details>
  );
}

// M15 addition: the proposal dock shows markdown spec files formatted. A "Formatted / Changes"
// toggle per file (remembered per browser in sb.mdView); Formatted renders through the one
// Markdown component (the Spec view's renderer, sanitised the same way). A modified file is a
// block-level rendered diff: added blocks on the add background, removed ones struck through,
// unchanged runs of more than 3 blocks collapsed. Tokens only.
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { Markdown } from './Markdown';
import { Banner } from './Banner';

export type MdView = 'formatted' | 'changes';
export const MD_VIEW_KEY = 'sb.mdView';
/** Markdown files above this size open in Changes (rendering them whole is slow). */
export const MD_FORMAT_MAX_BYTES = 200 * 1024;

export function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown)$/i.test(p);
}

/** The view a file opens in: Formatted for markdown (the remembered choice wins), Changes otherwise. */
export function defaultMdView(path: string, size: number): MdView {
  if (!isMarkdownPath(path) || size > MD_FORMAT_MAX_BYTES) return 'changes';
  try {
    const v = localStorage.getItem(MD_VIEW_KEY);
    if (v === 'formatted' || v === 'changes') return v;
  } catch {
    /* per session only */
  }
  return 'formatted';
}

export function rememberMdView(v: MdView): void {
  try {
    localStorage.setItem(MD_VIEW_KEY, v);
  } catch {
    /* per session only */
  }
}

/**
 * Split markdown into blocks: paragraphs, headings, list items (with their indented continuation
 * lines), table rows, and fenced code as one block.
 */
export function mdBlocks(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let cur: string[] = [];
  let kind: 'para' | 'item' | null = null;
  const flush = () => {
    if (cur.length) out.push(cur.join('\n'));
    cur = [];
    kind = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      const mark = fence[1]!;
      const block = [line];
      for (i++; i < lines.length; i++) {
        block.push(lines[i]!);
        const t = lines[i]!.trim();
        if (t.length >= mark.length && t === mark[0]!.repeat(t.length)) break;
      }
      out.push(block.join('\n'));
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^#{1,6}\s/.test(line) || /^\s*\|/.test(line)) {
      flush();
      out.push(line);
      continue;
    }
    if (/^\s{0,3}(?:[-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      cur = [line];
      kind = 'item';
      continue;
    }
    if (kind === 'item' && /^\s+\S/.test(line)) {
      cur.push(line);
      continue;
    }
    if (kind !== 'para') flush();
    kind = 'para';
    cur.push(line);
  }
  flush();
  return out;
}

export type BlockOp = { kind: 'same' | 'add' | 'del'; text: string };

/** LCS diff of two block lists; a changed block comes out as removed, then added. */
export function diffBlocks(a: string[], b: string[]): BlockOp[] {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const ops: BlockOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) ops.push({ kind: 'del', text: a[i++]! });
    else ops.push({ kind: 'add', text: b[j++]! });
  }
  while (i < n) ops.push({ kind: 'del', text: a[i++]! });
  while (j < m) ops.push({ kind: 'add', text: b[j++]! });
  return ops;
}

function Collapsed({ blocks }: { blocks: string[] }) {
  const [open, setOpen] = useState(false);
  if (open)
    return (
      <>
        {blocks.map((b, i) => (
          <div key={i} class="md-block same">
            <Markdown text={b} />
          </div>
        ))}
      </>
    );
  return (
    <button type="button" class="link-btn md-collapsed" onClick={() => setOpen(true)}>
      … {blocks.length} unchanged sections
    </button>
  );
}

function Block({ op }: { op: BlockOp }) {
  if (op.kind === 'same')
    return (
      <div class="md-block same">
        <Markdown text={op.text} />
      </div>
    );
  return (
    <div class={`md-block ${op.kind}`}>
      <span class="sr-only">{op.kind === 'add' ? 'Added' : 'Removed'}</span>
      <Markdown text={op.text} />
    </div>
  );
}

/** A modified file: rendered blocks, runs of more than 3 unchanged blocks collapsed. */
export function MdBlockDiff({ oldText, newText }: { oldText: string; newText: string }) {
  const ops = diffBlocks(mdBlocks(oldText), mdBlocks(newText));
  const out: JSX.Element[] = [];
  let run: string[] = [];
  const flushRun = () => {
    if (run.length > 3) out.push(<Collapsed key={`c${out.length}`} blocks={run} />);
    else run.forEach((t) => out.push(<Block key={`s${out.length}`} op={{ kind: 'same', text: t }} />));
    run = [];
  };
  for (const op of ops) {
    if (op.kind === 'same') {
      run.push(op.text);
      continue;
    }
    flushRun();
    out.push(<Block key={`o${out.length}`} op={op} />);
  }
  flushRun();
  return <div class="md-diff">{out}</div>;
}

/** The Formatted view of one proposed file (new, modified or deleted). */
export function MdFormatted({ change, oldText, newText }: { change: string; oldText: string | null; newText: string | null }) {
  if (change === 'deleted' || newText === null)
    return (
      <div class="md-diff">
        <Banner tone="warning" role="note" label="This file is deleted" />
        <div class="md-block del">
          <span class="sr-only">Removed</span>
          <Markdown text={oldText ?? ''} />
        </div>
      </div>
    );
  if (change === 'new' || oldText === null)
    return (
      <div class="md-diff md-new">
        <Markdown text={newText} />
      </div>
    );
  return <MdBlockDiff oldText={oldText} newText={newText} />;
}

/** The two-button Formatted / Changes control (aria-pressed, like Density). */
export function MdViewToggle({ view, onChange }: { view: MdView; onChange: (v: MdView) => void }) {
  return (
    <span class="seg md-view-toggle" role="group" aria-label="File view">
      {(['formatted', 'changes'] as const).map((v) => (
        <button key={v} type="button" class="seg-btn" aria-pressed={view === v} onClick={() => onChange(v)}>
          {v === 'formatted' ? 'Formatted' : 'Changes'}
        </button>
      ))}
    </span>
  );
}

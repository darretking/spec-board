// Spec, Proposals and Changelog views (m3-contracts §4). Spec/agent text renders as text, or as
// markdown only through the Markdown component (D-36).
import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type ChangelogEntry, type ProposalStatusFilter, type ProposalSummary, type SpecFileInfo, type SpecFileView } from './api';
import { Markdown } from './Markdown';
import { headings } from '../../src/model/slug';

type Toast = (msg: string, error?: boolean) => void;

const PENDING_LABEL = { new: 'new', modified: 'changed', deleted: 'deleted' } as const;

const shortDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

// ------------------------------------------------------------------ Spec view

interface TreeNode {
  name: string;
  /** folder path ("features") or file path ("features/auth.md") */
  path: string;
  file?: SpecFileInfo;
  children: TreeNode[];
}

/** Files arrive in tree order (R3-13); build folders without reordering. */
function buildTree(files: SpecFileInfo[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] };
  for (const f of files) {
    const segs = f.path.split('/');
    let node = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const p = segs.slice(0, i + 1).join('/');
      let next = node.children.find((c) => !c.file && c.path === p);
      if (!next) {
        next = { name: segs[i]!, path: p, children: [] };
        node.children.push(next);
      }
      node = next;
    }
    node.children.push({ name: segs[segs.length - 1]!, path: f.path, file: f, children: [] });
  }
  return root.children;
}

export function SpecView({
  pid,
  refreshKey,
  target,
  onOpenProposal,
  onOpenTask,
  toast,
}: {
  pid: string;
  refreshKey: string;
  /** file (and optional section) to show, e.g. from a task's spec_refs */
  target: { path: string; section: string | null } | null;
  onOpenProposal: (id: string) => void;
  onOpenTask: (id: string) => void;
  toast: Toast;
}) {
  const [files, setFiles] = useState<SpecFileInfo[] | null>(null);
  const [selected, setSelected] = useState<string | null>(target?.path ?? null);
  const [view, setView] = useState<SpecFileView | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (target) setSelected(target.path);
  }, [target]);

  useEffect(() => {
    let off = false;
    api
      .specTree(pid)
      .then((t) => {
        if (off) return;
        setFiles(t.files);
        setSelected((cur) => cur ?? t.files.find((f) => f.path === 'index.md')?.path ?? t.files[0]?.path ?? null);
      })
      .catch((e) => toast(e instanceof Error ? e.message : String(e), true));
    return () => {
      off = true;
    };
  }, [pid, refreshKey, toast]);

  useEffect(() => {
    if (!selected) return;
    let off = false;
    api
      .specFile(pid, selected)
      .then((v) => !off && setView(v))
      .catch((e) => toast(e instanceof Error ? e.message : String(e), true));
    return () => {
      off = true;
    };
  }, [pid, selected, refreshKey, toast]);

  // Scroll to the requested section once the file is shown.
  useEffect(() => {
    if (!target?.section || view?.path !== target.path) return;
    document.getElementById(`spec-sec-${target.section}`)?.scrollIntoView({ block: 'start' });
  }, [view, target]);

  const tree = useMemo(() => buildTree(files ?? []), [files]);
  const info = files?.find((f) => f.path === selected) ?? null;

  const renderNodes = (nodes: TreeNode[], depth: number) =>
    nodes.map((n) => {
      if (!n.file) {
        const open = !collapsed.has(n.path);
        return (
          <li key={n.path}>
            <button
              class="tree-folder"
              style={{ paddingLeft: 8 + depth * 14 }}
              aria-expanded={open}
              onClick={() =>
                setCollapsed((c) => {
                  const x = new Set(c);
                  if (x.has(n.path)) x.delete(n.path);
                  else x.add(n.path);
                  return x;
                })
              }
            >
              <span aria-hidden="true">{open ? '▾' : '▸'}</span> {n.name}/
            </button>
            {open && <ul class="tree">{renderNodes(n.children, depth + 1)}</ul>}
          </li>
        );
      }
      const f = n.file;
      return (
        <li key={n.path}>
          <button
            class={`tree-file${selected === f.path ? ' active' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            aria-current={selected === f.path ? 'page' : undefined}
            onClick={() => setSelected(f.path)}
            title={f.title}
          >
            <span class="tree-name">{n.name}</span>
            {f.pending && <span class="pending-badge">{PENDING_LABEL[f.pending]}</span>}
          </button>
        </li>
      );
    });

  return (
    <>
      <div class="header">
        <h1>Spec</h1>
        <span class="summary">The accepted spec in your checkout · read-only</span>
      </div>
      <div class="spec-layout">
        <nav class="spec-tree" aria-label="Spec files">
          {files === null ? <div class="placeholder">Loading…</div> : <ul class="tree">{renderNodes(tree, 0)}</ul>}
        </nav>
        <section class="spec-body" aria-label={selected ? `spec/${selected}` : 'Spec file'}>
          {!view || view.path !== selected ? (
            <div class="placeholder">{selected ? 'Loading…' : 'No spec files yet.'}</div>
          ) : (
            <SpecFileBody
              view={view}
              info={info}
              onOpenProposal={onOpenProposal}
              onOpenTask={onOpenTask}
              onOpenFile={(p, section) => {
                setSelected(p);
                if (section) window.setTimeout(() => document.getElementById(`spec-sec-${section}`)?.scrollIntoView({ block: 'start' }), 300);
              }}
            />
          )}
        </section>
      </div>
    </>
  );
}

function TaskLinks({ refs, onOpenTask }: { refs: SpecFileView['refs']; onOpenTask: (id: string) => void }) {
  if (!refs.length) return null;
  return (
    <div class="task-links">
      {refs.map((r) => (
        <button key={`${r.taskId}:${r.section ?? ''}`} class="task-link" onClick={() => onOpenTask(r.taskId)} title={`${r.taskId} · ${r.status}`}>
          <span class="mono">{r.taskId}</span> {r.title}
        </button>
      ))}
    </div>
  );
}

function SpecFileBody({
  view,
  info,
  onOpenProposal,
  onOpenTask,
  onOpenFile,
}: {
  view: SpecFileView;
  info: SpecFileInfo | null;
  onOpenProposal: (id: string) => void;
  onOpenTask: (id: string) => void;
  onOpenFile: (path: string, section: string | null) => void;
}) {
  // Split at H2/H3 (same heading rules and slugs as the server, R3-13).
  const chunks = useMemo(() => {
    const lines = view.content.split('\n');
    const cuts = headings(view.content).filter((h) => h.level === 2 || h.level === 3);
    const out: { slug: string | null; text: string }[] = [];
    let start = 0;
    let slug: string | null = null;
    for (const c of cuts) {
      out.push({ slug, text: lines.slice(start, c.line).join('\n') });
      start = c.line;
      slug = c.slug;
    }
    out.push({ slug, text: lines.slice(start).join('\n') });
    return out.filter((c) => c.slug !== null || c.text.trim());
  }, [view.content]);
  const fileRefs = view.refs.filter((r) => r.section === null);
  const known = new Set(view.sections.map((s) => s.slug));
  const orphanRefs = view.refs.filter((r) => r.section !== null && !known.has(r.section));
  const pendingIds = view.pending.length ? view.pending : (info?.proposals ?? []).map((p) => ({ proposal: p, change: info?.pending ?? 'modified' }));

  // Relative .md links between spec files open in this view instead of leaving the app.
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement | null)?.closest?.('a');
    const href = a?.getAttribute('href') ?? '';
    if (!a || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#') || href.startsWith('/')) return;
    const [file, frag] = href.split('#') as [string, string | undefined];
    if (!file.toLowerCase().endsWith('.md')) return;
    e.preventDefault();
    const dir = view.path.includes('/') ? view.path.slice(0, view.path.lastIndexOf('/') + 1) : '';
    const parts: string[] = [];
    for (const seg of `${dir}${decodeURI(file.replace(/^<|>$/g, ''))}`.split('/')) {
      if (seg === '..') parts.pop();
      else if (seg && seg !== '.') parts.push(seg);
    }
    onOpenFile(parts.join('/'), frag ?? null);
  };

  return (
    <div class="spec-file" onClick={onClick}>
      <div class="spec-file-head">
        <span class="mono spec-path">spec/{view.path}</span>
      </div>
      {pendingIds.map((p) => (
        <div class="pending-note" key={p.proposal}>
          <span>
            Pending in {p.proposal}
            {p.change === 'deleted' ? ' (deletes this file)' : p.change === 'new' ? ' (new file)' : ''} —{' '}
          </span>
          <button class="link-btn" onClick={() => onOpenProposal(p.proposal)}>
            review
          </button>
        </div>
      ))}
      {fileRefs.length > 0 && (
        <div class="file-refs">
          <span class="hint">Tasks referencing this file</span>
          <TaskLinks refs={fileRefs} onOpenTask={onOpenTask} />
        </div>
      )}
      {!view.exists ? (
        <div class="placeholder">This file exists only in a pending proposal; it is created when the proposal is accepted.</div>
      ) : (
        chunks.map((c, i) => (
          <div key={`${c.slug ?? 'top'}-${i}`} id={c.slug !== null ? `spec-sec-${c.slug}` : undefined} class="spec-chunk">
            <Markdown text={c.text} />
            {c.slug !== null && (
              <TaskLinks refs={view.refs.filter((r) => r.section === c.slug)} onOpenTask={onOpenTask} />
            )}
          </div>
        ))
      )}
      {orphanRefs.length > 0 && (
        <div class="file-refs">
          <span class="hint">References to sections that no longer exist</span>
          <TaskLinks refs={orphanRefs} onOpenTask={onOpenTask} />
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Proposals view

const PROPOSAL_TABS: { id: ProposalStatusFilter; label: string }[] = [
  { id: 'pending', label: 'Pending' },
  { id: 'accepted', label: 'Accepted' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'superseded', label: 'Superseded' },
  { id: 'all', label: 'All' },
];

export function ProposalsView({
  pid,
  refreshKey,
  selected,
  onOpen,
  toast,
}: {
  pid: string;
  refreshKey: string;
  selected: string | null;
  onOpen: (id: string) => void;
  toast: Toast;
}) {
  const [tab, setTab] = useState<ProposalStatusFilter>('pending');
  const [rows, setRows] = useState<ProposalSummary[] | null>(null);
  useEffect(() => {
    let off = false;
    setRows(null);
    api
      .proposals(pid, tab)
      .then((r) => !off && setRows(r))
      .catch((e) => toast(e instanceof Error ? e.message : String(e), true));
    return () => {
      off = true;
    };
  }, [pid, tab, refreshKey, toast]);

  return (
    <>
      <div class="header">
        <h1>Proposals</h1>
        <span class="summary">Spec changes proposed by agents; nothing in the spec changes until you accept.</span>
      </div>
      <div class="tabs" role="tablist" aria-label="Proposal status">
        {PROPOSAL_TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} class={`tab${tab === t.id ? ' active' : ''}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {rows === null ? (
        <div class="placeholder">Loading…</div>
      ) : rows.length === 0 ? (
        <div class="placeholder">No {tab === 'all' ? '' : `${tab} `}proposals.</div>
      ) : (
        <div class="table-wrap">
          <table class="list-table">
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">Request</th>
                <th scope="col">Summary</th>
                <th scope="col">Files</th>
                <th scope="col">Date</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} class={selected === p.id ? 'selected' : ''}>
                  <td>
                    <button class="link-btn mono" onClick={() => onOpen(p.id)} aria-label={`Open ${p.id} ${p.title}`}>
                      {p.id}
                    </button>
                    {tab === 'all' && <span class={`status-chip ${p.status}`}>{p.status}</span>}
                    {p.stale && <span class="status-chip stale">stale</span>}
                  </td>
                  <td>
                    <span class="mono">{p.request}</span> {p.requestTitle}
                    {p.originTask && <span class="hint"> · from {p.originTask}</span>}
                  </td>
                  <td>
                    <button class="row-summary" onClick={() => onOpen(p.id)}>
                      {p.summary || p.title}
                    </button>
                  </td>
                  <td class="mono files-cell">
                    {p.files.map((f) => (
                      <div key={f}>{f}</div>
                    ))}
                  </td>
                  <td>{shortDate(p.status === 'pending' ? p.created : p.updated)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ Changelog view

export function ChangelogView({ pid, refreshKey, toast }: { pid: string; refreshKey: string; toast: Toast }) {
  const [entries, setEntries] = useState<ChangelogEntry[] | null>(null);
  useEffect(() => {
    let off = false;
    api
      .changelog(pid)
      .then((r) => !off && setEntries(r.entries))
      .catch((e) => toast(e instanceof Error ? e.message : String(e), true));
    return () => {
      off = true;
    };
  }, [pid, refreshKey, toast]);
  return (
    <>
      <div class="header">
        <h1>Changelog</h1>
        <span class="summary">Every accepted spec change, newest first (spec/changelog.md)</span>
      </div>
      {entries === null ? (
        <div class="placeholder">Loading…</div>
      ) : entries.length === 0 ? (
        <div class="placeholder">No changelog entries yet.</div>
      ) : (
        <div class="changelog">
          {entries.map((e, i) => (
            <article key={i} class="changelog-entry">
              <h2>
                {e.date && <span class="mono changelog-date">{e.date}</span>}
                <span>{e.title}</span>
              </h2>
              {e.body.trim() && <Markdown text={e.body} />}
            </article>
          ))}
        </div>
      )}
    </>
  );
}

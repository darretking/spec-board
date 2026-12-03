import fs from 'node:fs';
import path from 'node:path';
import { parseConfig, serializeConfig } from './config.js';
import { ModelError } from './errors.js';
import { fileNameFor, formatId, idFromFileName, nextId as nextIdFrom, parseId } from './ids.js';
import { parseMarkdownDoc } from './markdown.js';
import { parseProposal, serializeProposal } from './proposal.js';
import { parseRequest, serializeRequest } from './request.js';
import { parseTask, serializeTask } from './task.js';
import type { EntityId, IdKind, ProjectConfig, ProposalDoc, RequestDoc, TaskDoc } from './types.js';

export interface BoardPaths {
  root: string;
  board: string;
  requests: string;
  tasks: string;
  config: string;
  spec: string;
  proposals: string;
  decisions: string;
  features: string;
  specIndex: string;
}

/** A board file found on disk: its ID (from the file name), absolute path and repo-relative path. */
export interface BoardFile {
  id: EntityId;
  /** absolute, platform path */
  absPath: string;
  /** repo-relative, forward slashes */
  relPath: string;
}

/** Repo-relative forward-slash path for display/storage. */
export function toRepoPath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

/** Write UTF-8 (no BOM) with LF line endings, creating parent directories. */
export function writeTextFile(abs: string, text: string): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text.replace(/\r\n?/g, '\n'), { encoding: 'utf8' });
}

/** Read UTF-8, stripping a BOM. */
export function readTextFile(abs: string): string {
  return fs.readFileSync(abs, 'utf8').replace(/^﻿/, '');
}

/** Filesystem access to a project's board/ and spec/ files. */
export class BoardRepo {
  readonly root: string;
  readonly paths: BoardPaths;

  constructor(root: string) {
    this.root = path.resolve(root);
    const board = path.join(this.root, 'board');
    const spec = path.join(this.root, 'spec');
    this.paths = {
      root: this.root,
      board,
      requests: path.join(board, 'requests'),
      tasks: path.join(board, 'tasks'),
      config: path.join(board, 'config.yml'),
      spec,
      proposals: path.join(spec, '_proposals'),
      decisions: path.join(spec, 'decisions'),
      features: path.join(spec, 'features'),
      specIndex: path.join(spec, 'index.md'),
    };
  }

  rel(abs: string): string {
    return toRepoPath(this.root, abs);
  }

  dirFor(kind: IdKind): string {
    switch (kind) {
      case 'REQ':
        return this.paths.requests;
      case 'TASK':
        return this.paths.tasks;
      case 'PROP':
        return this.paths.proposals;
      case 'ADR':
        return this.paths.decisions;
    }
  }

  /** Files of `kind` whose names look like "<ID>-<slug>.md", sorted by ID number. Ignores .gitkeep etc. */
  listFiles(kind: IdKind): BoardFile[] {
    const dir = this.dirFor(kind);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out: BoardFile[] = [];
    for (const name of names) {
      const id = idFromFileName(name);
      if (!id || parseId(id)?.kind !== kind) continue;
      const absPath = path.join(dir, name);
      try {
        if (!fs.statSync(absPath).isFile()) continue;
      } catch {
        continue;
      }
      out.push({ id, absPath, relPath: this.rel(absPath) });
    }
    return out.sort((a, b) => parseId(a.id)!.n - parseId(b.id)!.n || a.relPath.localeCompare(b.relPath));
  }

  /** The existing file for `id` (first match by ID prefix), or null. */
  findFile(id: EntityId): BoardFile | null {
    const p = parseId(id);
    if (!p) return null;
    return this.listFiles(p.kind).find((f) => f.id === id) ?? null;
  }

  /**
   * Next free id of `kind`. Counts every id that may already be in use in the kind's directory,
   * not only well-named files: any file name starting with "<KIND>-<n>" (any case, any
   * separator or extension) and the frontmatter `id` of any other .md file there.
   */
  nextId(kind: IdKind): EntityId {
    return nextIdFrom(kind, this.usedIds(kind));
  }

  private usedIds(kind: IdKind): EntityId[] {
    const dir = this.dirFor(kind);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const ids: EntityId[] = [];
    const prefix = new RegExp(`^${kind}-(\\d+)`, 'i');
    for (const name of names) {
      const m = prefix.exec(name);
      if (m) {
        const n = Number(m[1]);
        if (Number.isSafeInteger(n) && n >= 1) ids.push(formatId(kind, n));
        continue;
      }
      if (!name.toLowerCase().endsWith('.md')) continue;
      try {
        const { data } = parseMarkdownDoc(readTextFile(path.join(dir, name)));
        const id = (data as Record<string, unknown> | null)?.id;
        if (typeof id === 'string') ids.push(id);
      } catch {
        /* unreadable or not a board document: nothing to count */
      }
    }
    return ids;
  }

  private readAll<T>(kind: IdKind, parse: (text: string, p: string) => T): T[] {
    return this.listFiles(kind).map((f) => parse(readTextFile(f.absPath), f.relPath));
  }

  private readOne<T>(id: EntityId, parse: (text: string, p: string) => T): T | null {
    const f = this.findFile(id);
    return f ? parse(readTextFile(f.absPath), f.relPath) : null;
  }

  /** Writes to the existing file for this ID if there is one (even if the title changed), else a new one. Returns the repo-relative path. */
  private writeDoc(kind: IdKind, id: EntityId, title: string, text: string): string {
    if (parseId(id)?.kind !== kind) throw new ModelError(`invalid ${kind} id "${id}"`);
    const existing = this.findFile(id);
    const abs = existing?.absPath ?? path.join(this.dirFor(kind), fileNameFor(id, title));
    writeTextFile(abs, text);
    return this.rel(abs);
  }

  // ----- requests -----
  listRequests(): RequestDoc[] {
    return this.readAll('REQ', parseRequest);
  }
  readRequest(id: EntityId): RequestDoc | null {
    return this.readOne(id, parseRequest);
  }
  writeRequest(doc: RequestDoc): string {
    return this.writeDoc('REQ', doc.frontmatter.id, doc.frontmatter.title, serializeRequest(doc));
  }

  // ----- tasks -----
  listTasks(): TaskDoc[] {
    return this.readAll('TASK', parseTask);
  }
  readTask(id: EntityId): TaskDoc | null {
    return this.readOne(id, parseTask);
  }
  writeTask(doc: TaskDoc): string {
    return this.writeDoc('TASK', doc.frontmatter.id, doc.frontmatter.title, serializeTask(doc));
  }

  // ----- proposals -----
  listProposals(): ProposalDoc[] {
    return this.readAll('PROP', parseProposal);
  }
  readProposal(id: EntityId): ProposalDoc | null {
    return this.readOne(id, parseProposal);
  }
  /** Proposal files are named after the summary's first line (or the request id). */
  writeProposal(doc: ProposalDoc): string {
    const title = doc.frontmatter.title || doc.summary.split('\n')[0]?.trim() || doc.frontmatter.request;
    return this.writeDoc('PROP', doc.frontmatter.id, title, serializeProposal(doc));
  }

  // ----- config -----
  /** Parse board/config.yml (name defaults to the folder name). Throws ModelError if missing/invalid. */
  readConfig(): ProjectConfig {
    const rel = this.rel(this.paths.config);
    let text: string;
    try {
      text = readTextFile(this.paths.config);
    } catch {
      throw new ModelError('config file not found', rel);
    }
    return parseConfig(text, rel, path.basename(this.root));
  }
  writeConfig(cfg: ProjectConfig): string {
    writeTextFile(this.paths.config, serializeConfig(cfg));
    return this.rel(this.paths.config);
  }
}

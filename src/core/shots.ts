// Screenshots (and any other images) an agent's tools return, kept so the conversation can show
// them. They live in SPECBOARD_HOME/shots/<project>/, never in the repo, and each task or request
// keeps only its newest SHOTS_PER_ENTITY, so QA runs cannot grow storage without bound.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ATTACHMENT_MAX_BYTES, imageExt } from './project-service.js';

/** The newest images kept per task or request; older ones are deleted as new ones arrive. */
export const SHOTS_PER_ENTITY = 40;
/** A shot file name: `<entity>-<yyyymmdd-hhmmss>-<hash>.<ext>` (also what the API accepts). */
export const SHOT_NAME_RE = /^([A-Z]+-\d+)-\d{8}-\d{6}-[0-9a-f]{8}\.(png|jpg|gif|webp)$/;

export const SHOT_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export function shotsDir(home: string, projectId: string): string {
  return path.join(home, 'shots', projectId);
}

/**
 * Save the images of one tool result; returns the file names saved (images that are not a
 * supported type, do not match it, or are too large are skipped).
 */
export function saveShots(home: string, projectId: string, entityId: string, images: { mime: string; data: string }[]): string[] {
  if (!/^[A-Z]+-\d+$/.test(entityId)) return [];
  const dir = shotsDir(home, projectId);
  const saved: string[] = [];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  for (const img of images) {
    const bytes = Buffer.from(img.data, 'base64');
    const ext = bytes.length <= ATTACHMENT_MAX_BYTES ? imageExt(bytes, img.mime) : null;
    if (!ext) continue;
    fs.mkdirSync(dir, { recursive: true });
    const name = `${entityId}-${stamp}-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.${ext}`;
    fs.writeFileSync(path.join(dir, name), bytes);
    saved.push(name);
  }
  if (saved.length) prune(dir, entityId);
  return saved;
}

/** Delete this entity's oldest shots beyond SHOTS_PER_ENTITY (names sort by time). */
function prune(dir: string, entityId: string): void {
  const mine = fs
    .readdirSync(dir)
    .filter((f) => SHOT_NAME_RE.exec(f)?.[1] === entityId)
    .sort();
  for (const f of mine.slice(0, Math.max(0, mine.length - SHOTS_PER_ENTITY))) fs.rmSync(path.join(dir, f), { force: true });
}

/** The absolute path of a shot to serve, or null for a bad name or a missing file. */
export function shotPath(home: string, projectId: string, name: string): string | null {
  if (!SHOT_NAME_RE.test(name)) return null;
  const p = path.join(shotsDir(home, projectId), name);
  return fs.existsSync(p) ? p : null;
}

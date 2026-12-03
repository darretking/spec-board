/** Error raised for malformed repo files or invalid model data. `path` is repo-relative, forward slashes. */
export class ModelError extends Error {
  path?: string;

  constructor(message: string, path?: string) {
    super(path ? `${path}: ${message}` : message);
    this.name = 'ModelError';
    if (path !== undefined) this.path = path;
  }

  /** The message without the path prefix. */
  get detail(): string {
    return this.path && this.message.startsWith(`${this.path}: `)
      ? this.message.slice(this.path.length + 2)
      : this.message;
  }
}

/** Re-throw `err` as a ModelError carrying `path` (keeps an existing path). */
export function withPath(err: unknown, path: string | undefined): ModelError {
  if (err instanceof ModelError) {
    if (err.path || !path) return err;
    return new ModelError(err.message, path);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new ModelError(msg, path);
}

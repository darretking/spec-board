// Link policy for rendered markdown (D-36). Pure: shared by Markdown.tsx and the tests.

/**
 * Links may be http(s), `#…` or relative. Protocol-relative (`//host`) and backslash forms
 * (`\\host`, `/\host`, which browsers treat like `//`) leave the origin and are rejected.
 */
export function isSafeHref(href: string): boolean {
  const h = href.trim();
  if (/^[\\/][\\/]/.test(h)) return false;
  return /^(https?:|#|\/|\.{0,2}\/|[^:]*$)/i.test(h);
}

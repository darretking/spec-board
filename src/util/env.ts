// Environment scrubbing for agent sessions and setup scripts (R4-15, review M4 #7).

/**
 * CLAUDE_CODE_* variables that carry the user's auth / provider / network configuration and are
 * passed through. Every other CLAUDE_CODE_* variable (entrypoint, session state, file descriptors,
 * feature switches inherited from a parent Claude Code) is removed. Names verified in the SDK
 * bundle (docs/design/m4-sdk-notes.md).
 */
export const CLAUDE_CODE_ENV_ALLOW = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_OAUTH_CLIENT_ID',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH',
  'CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH',
  'CLAUDE_CODE_SKIP_MANTLE_AUTH',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_CERT_STORE',
  'CLAUDE_CODE_PROXY_AUTH_HELPER_TTL_MS',
  'CLAUDE_CODE_PROXY_RESOLVES_HOSTS',
  // Windows: where Claude Code finds Git Bash (D-34) — machine configuration, not session state
  'CLAUDE_CODE_GIT_BASH_PATH',
]);

/** Should this variable be removed from an agent / setup-script environment? */
export function scrubbedVar(name: string): boolean {
  const K = name.toUpperCase();
  if (K.startsWith('SPECBOARD_')) return true;
  if (K === 'CLAUDECODE' || K === 'CLAUDE_PID' || K === 'CLAUDE_EFFORT') return true;
  if (K.startsWith('CLAUDE_AGENT_SDK_')) return true;
  if (K.startsWith('CLAUDE_CODE_')) return !CLAUDE_CODE_ENV_ALLOW.has(K);
  return false;
}

/** `base` minus Specboard and inherited Claude Code session variables (auth/provider kept). */
export function scrubEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) if (!scrubbedVar(k)) out[k] = v;
  return out;
}

export const DEFAULT_SERVER_PORT = 3000;

export function resolveServerPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PORT?.trim();
  if (!raw) {
    return DEFAULT_SERVER_PORT;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid PORT environment variable "${raw}". Expected an integer between 1 and 65535.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PORT environment variable "${raw}". Expected an integer between 1 and 65535.`);
  }
  return parsed;
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    return null;
  }
  if (parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

export function parseAllowedOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>();
  const rawList = env.ALLOWED_ORIGINS || '';

  for (const entry of rawList.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed === '*') {
      throw new Error('Wildcard "*" is not permitted in ALLOWED_ORIGINS. Specify exact origins only.');
    }
    const normalized = normalizeOrigin(trimmed);
    if (!normalized) {
      throw new Error(`Invalid origin "${trimmed}" in ALLOWED_ORIGINS. Expected exact origin like https://app.example.com.`);
    }
    allowed.add(normalized);
  }

  for (const candidate of [env.APP_URL, env.RENDER_EXTERNAL_URL]) {
    const rawUrl = candidate?.trim();
    if (!rawUrl || rawUrl === 'MY_APP_URL') continue;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        allowed.add(parsed.origin);
      }
    } catch {
      // Ignore malformed platform URL placeholder; explicit ALLOWED_ORIGINS is strictly validated above.
    }
  }

  return allowed;
}

export function isOriginAllowed(origin: string | undefined, allowedOrigins: Set<string>): boolean {
  if (!origin) return true; // Same-origin/non-browser requests without Origin header
  if (allowedOrigins.size === 0) return false;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return allowedOrigins.has(normalized);
}

export function resolveApiBaseUrl(raw?: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid VITE_API_BASE_URL "${trimmed}". Expected an https:// origin or empty for same-origin.`);
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('VITE_API_BASE_URL must not contain credentials, query parameters, or fragments.');
  }

  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw new Error('VITE_API_BASE_URL must be an origin without a path (e.g. https://api.example.com).');
  }

  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('VITE_API_BASE_URL must use https:// (http:// is allowed only for localhost/127.0.0.1).');
  }

  return parsed.origin;
}

export function getApiBaseUrl(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  return resolveApiBaseUrl(env?.VITE_API_BASE_URL);
}

export function buildApiUrl(pathOrUrl: string, baseUrlOverride?: string): string {
  const base = baseUrlOverride !== undefined ? resolveApiBaseUrl(baseUrlOverride) : getApiBaseUrl();
  const normalizedPath = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

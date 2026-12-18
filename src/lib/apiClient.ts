import { auth } from './firebase';
import { buildApiUrl, getApiBaseUrl, resolveApiBaseUrl } from './apiBaseUrl';
import { formatErrorMessage } from './formatError';

export { buildApiUrl, getApiBaseUrl, resolveApiBaseUrl };

export async function apiRequest<T>(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: unknown;
    credentials?: RequestCredentials;
    forceRefreshToken?: boolean;
  } = {}
): Promise<T> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required. Please sign in.');
  }
  if (!user.emailVerified) {
    throw new Error('Email verification is required before making API requests.');
  }

  const idToken = await user.getIdToken(Boolean(options.forceRefreshToken));
  const headers: Record<string, string> = {
    Authorization: `Bearer ${idToken}`,
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const targetUrl = /^https?:\/\//i.test(url) ? url : buildApiUrl(url);
  const response = await fetch(targetUrl, {
    method: options.method || 'GET',
    headers,
    credentials: options.credentials,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const rawMsg =
      typeof data === 'object' && data && 'error' in data && typeof data.error === 'string'
        ? data.error
        : typeof data === 'object' && data && 'message' in data && typeof data.message === 'string'
          ? data.message
          : `Request failed with HTTP ${response.status}`;
    throw new Error(formatErrorMessage(rawMsg, `Request failed with HTTP ${response.status}`));
  }

  return data as T;
}

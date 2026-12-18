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

export const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024;

const ALLOWED_VIDEO_MIME_SET = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
]);

function inferVideoMimeType(file: File): string {
  const rawType = (file.type || '').split(';')[0].trim().toLowerCase();
  if (ALLOWED_VIDEO_MIME_SET.has(rawType)) return rawType;
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.mp4') || name.endsWith('.m4v')) return 'video/mp4';
  if (name.endsWith('.webm')) return 'video/webm';
  if (name.endsWith('.mov')) return 'video/quicktime';
  return '';
}

export async function uploadMediaVideo(
  file: File
): Promise<{ url: string; mimeType: string; sizeBytes: number; backend: string }> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required. Please sign in.');
  }
  if (!user.emailVerified) {
    throw new Error('Email verification is required before uploading media.');
  }

  const mimeType = inferVideoMimeType(file);
  if (!mimeType) {
    throw new Error('Unsupported video format. Please upload an MP4, WebM, or MOV file.');
  }
  if (file.size === 0 || file.size > MAX_VIDEO_UPLOAD_BYTES) {
    throw new Error(
      `Video file must be under ${Math.floor(MAX_VIDEO_UPLOAD_BYTES / (1024 * 1024))} MB.`
    );
  }

  const idToken = await user.getIdToken();
  const response = await fetch(buildApiUrl('/api/media/upload-video'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': mimeType,
    },
    body: file,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const rawMsg =
      typeof data === 'object' && data && 'error' in data && typeof data.error === 'string'
        ? data.error
        : `Video upload failed with HTTP ${response.status}`;
    throw new Error(formatErrorMessage(rawMsg, `Video upload failed with HTTP ${response.status}`));
  }

  return data as { url: string; mimeType: string; sizeBytes: number; backend: string };
}

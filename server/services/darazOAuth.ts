import crypto from 'crypto';
import { resolveServerPort } from '../config/serverConfig.ts';
import type { CredentialStatusSummary } from './credentialVault.ts';

export const DARAZ_OAUTH_CALLBACK_PATH = '/api/daraz/oauth/callback';
export const DARAZ_OAUTH_COOKIE_NAME = 'daraz_oauth_state_nonce';
export const DARAZ_OAUTH_COOKIE_PATH = '/api/daraz/oauth';
export const DARAZ_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_DARAZ_STATES = 1000;

export interface PendingDarazOAuthState {
  ownerId: string;
  storeId: string;
  idToken: string;
  nonceHash: string;
  openerOrigin: string;
  callbackUrl: string;
  apiBaseUrl: string;
  expiresAt: number;
}

export interface CreateDarazOAuthStateInput {
  ownerId: string;
  storeId: string;
  idToken: string;
  openerOrigin: string;
  callbackUrl: string;
  apiBaseUrl: string;
}

export interface DarazOAuthOutcome {
  status: 'success' | 'error';
  storeId: string;
  completedAt: number;
  expiresAt: number;
  credentialStatus?: CredentialStatusSummary;
  error?: string;
}

export interface DarazOAuthStateStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  backingMap?: Map<string, PendingDarazOAuthState>;
  outcomesMap?: Map<string, DarazOAuthOutcome>;
}

const HEX_TOKEN_REGEX = /^[0-9a-f]{32,128}$/i;

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizeExactOrigin(raw: string | undefined): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed === '*') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
  return parsed.origin;
}

function resolveBaseOriginCallbackUrl(raw: string, envName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${envName}. Expected a valid https:// base URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${envName} must not contain embedded credentials.`);
  }
  const allowedProtocol =
    parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new Error(`${envName} must use https:// (http:// is allowed only for localhost/127.0.0.1).`);
  }
  return `${parsed.origin}${DARAZ_OAUTH_CALLBACK_PATH}`;
}

/**
 * Resolves the Daraz OAuth redirect_uri strictly from backend environment variables.
 * Never derives the callback URL from `req.headers.host` (which may be rewritten by proxies).
 */
export function resolveDarazOAuthCallbackUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DARAZ_OAUTH_CALLBACK_URL?.trim();
  if (explicit) {
    let parsed: URL;
    try {
      parsed = new URL(explicit);
    } catch {
      throw new Error(
        'Invalid DARAZ_OAUTH_CALLBACK_URL. Expected a full HTTPS URL (e.g. https://your-api.example.com/api/daraz/oauth/callback).'
      );
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('DARAZ_OAUTH_CALLBACK_URL must not contain credentials, query parameters, or fragments.');
    }
    const allowedProtocol =
      parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
    if (!allowedProtocol) {
      throw new Error(
        'DARAZ_OAUTH_CALLBACK_URL must use https:// (http:// is allowed only for localhost/127.0.0.1).'
      );
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    if (!normalizedPath) {
      throw new Error(
        `DARAZ_OAUTH_CALLBACK_URL must include a callback path such as ${DARAZ_OAUTH_CALLBACK_PATH}.`
      );
    }
    return `${parsed.origin}${normalizedPath}`;
  }

  const appUrl = env.APP_URL?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL') {
    return resolveBaseOriginCallbackUrl(appUrl, 'APP_URL');
  }

  const renderUrl = env.RENDER_EXTERNAL_URL?.trim();
  if (renderUrl) {
    return resolveBaseOriginCallbackUrl(renderUrl, 'RENDER_EXTERNAL_URL');
  }

  const nodeEnv = (env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv !== 'production') {
    return `http://localhost:${resolveServerPort(env)}${DARAZ_OAUTH_CALLBACK_PATH}`;
  }

  throw new Error(
    'DARAZ_OAUTH_CALLBACK_URL (or APP_URL) must be configured in production for Daraz OAuth callbacks.'
  );
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  if (!header || typeof header !== 'string') return result;

  for (const part of header.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const rawName = part.slice(0, eqIndex).trim();
    if (!rawName || rawName === '__proto__' || rawName === 'constructor' || rawName === 'prototype') {
      continue;
    }
    let rawValue = part.slice(eqIndex + 1).trim();
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      rawValue = rawValue.slice(1, -1);
    }
    try {
      result[rawName] = decodeURIComponent(rawValue);
    } catch {
      result[rawName] = rawValue;
    }
  }

  return result;
}

export function shouldUseSecureCrossSiteCookie(req: {
  secure?: boolean;
  headers?: Record<string, unknown>;
}): boolean {
  if (req.secure === true) return true;
  const forwarded = req.headers?.['x-forwarded-proto'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof raw !== 'string') return false;
  const firstProto = raw.split(',')[0]?.trim().toLowerCase();
  return firstProto === 'https';
}

export function getDarazStateCookieOptions(secure: boolean, includeMaxAge = true) {
  return {
    httpOnly: true,
    secure,
    sameSite: (secure ? 'none' : 'lax') as 'none' | 'lax',
    path: DARAZ_OAUTH_COOKIE_PATH,
    ...(includeMaxAge ? { maxAge: DARAZ_OAUTH_STATE_TTL_MS } : {}),
  };
}

/**
 * Bounded, single-use, TTL-enforced store for pending Daraz OAuth CSRF states.
 * Keeps the caller's Firebase ID token strictly in server memory for up to 10 minutes
 * so it is never placed in cookies, URLs, logs, or Firestore.
 *
 * Note: For horizontally scaled production deployments (multiple Cloud Run instances),
 * replace this in-memory map with a shared store (e.g. Redis/Memorystore) or run with
 * `--max-instances=1` so the callback lands on the same instance that issued `state`.
 */
export class DarazOAuthStateStore {
  private readonly entries: Map<string, PendingDarazOAuthState>;
  private readonly outcomes: Map<string, DarazOAuthOutcome>;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: DarazOAuthStateStoreOptions = {}) {
    this.entries = options.backingMap ?? new Map<string, PendingDarazOAuthState>();
    this.outcomes = options.outcomesMap ?? new Map<string, DarazOAuthOutcome>();
    this.ttlMs = options.ttlMs ?? DARAZ_OAUTH_STATE_TTL_MS;
    this.maxEntries = options.maxEntries ?? MAX_PENDING_DARAZ_STATES;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  private outcomeKey(ownerId: string, storeId: string): string {
    return `${ownerId}:${storeId}`;
  }

  create(input: CreateDarazOAuthStateInput): { state: string; nonce: string; expiresAt: number } {
    const current = this.now();
    this.prune(current);
    this.outcomes.delete(this.outcomeKey(input.ownerId, input.storeId));

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    const state = crypto.randomBytes(32).toString('hex');
    const nonce = crypto.randomBytes(32).toString('hex');
    const expiresAt = current + this.ttlMs;

    this.entries.set(state, {
      ownerId: input.ownerId,
      storeId: input.storeId,
      idToken: input.idToken,
      nonceHash: sha256Hex(nonce),
      openerOrigin: input.openerOrigin,
      callbackUrl: input.callbackUrl,
      apiBaseUrl: input.apiBaseUrl,
      expiresAt,
    });

    return { state, nonce, expiresAt };
  }

  recordOutcome(
    ownerId: string,
    outcome:
      | { status: 'success'; storeId: string; credentialStatus: CredentialStatusSummary }
      | { status: 'error'; storeId: string; error: string }
  ): void {
    const current = this.now();
    this.prune(current);
    const key = this.outcomeKey(ownerId, outcome.storeId);
    this.outcomes.delete(key);

    while (this.outcomes.size >= this.maxEntries) {
      const oldestKey = this.outcomes.keys().next().value;
      if (oldestKey === undefined) break;
      this.outcomes.delete(oldestKey);
    }

    this.outcomes.set(
      key,
      outcome.status === 'success'
        ? {
            status: 'success',
            storeId: outcome.storeId,
            completedAt: current,
            expiresAt: current + this.ttlMs,
            credentialStatus: pickPublicCredentialStatus(outcome.credentialStatus),
          }
        : {
            status: 'error',
            storeId: outcome.storeId,
            completedAt: current,
            expiresAt: current + this.ttlMs,
            error: outcome.error,
          }
    );
  }

  consumeOutcome(ownerId: string, storeId: string): DarazOAuthOutcome | null {
    const key = this.outcomeKey(ownerId, storeId);
    const record = this.outcomes.get(key);
    if (!record) return null;
    this.outcomes.delete(key);
    if (record.expiresAt <= this.now()) {
      return null;
    }
    return record;
  }

  clearOutcome(ownerId: string, storeId: string): void {
    this.outcomes.delete(this.outcomeKey(ownerId, storeId));
  }

  consume(incomingState: string, cookieNonce: string): PendingDarazOAuthState | null {
    if (!incomingState || typeof incomingState !== 'string' || !HEX_TOKEN_REGEX.test(incomingState)) {
      return null;
    }

    const record = this.entries.get(incomingState);
    if (!record) {
      return null;
    }

    // Delete immediately on first lookup so expired or mismatched attempts cannot be replayed.
    this.entries.delete(incomingState);

    if (record.expiresAt <= this.now()) {
      return null;
    }

    if (!cookieNonce || typeof cookieNonce !== 'string' || !HEX_TOKEN_REGEX.test(cookieNonce)) {
      return null;
    }

    const expected = Buffer.from(record.nonceHash, 'utf8');
    const actual = Buffer.from(sha256Hex(cookieNonce), 'utf8');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return null;
    }

    return record;
  }

  private prune(current: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAt <= current) {
        this.entries.delete(key);
      }
    }
    for (const [key, outcome] of this.outcomes.entries()) {
      if (outcome.expiresAt <= current) {
        this.outcomes.delete(key);
      }
    }
  }
}

const GLOBAL_STATE_KEY = '__darazOAuthPendingStates' as const;
const GLOBAL_OUTCOME_KEY = '__darazOAuthOutcomes' as const;

export function getDefaultDarazOAuthStateStore(): DarazOAuthStateStore {
  const holder = globalThis as unknown as Record<string, unknown>;
  let backingMap = holder[GLOBAL_STATE_KEY] as Map<string, PendingDarazOAuthState> | undefined;
  if (!(backingMap instanceof Map)) {
    backingMap = new Map<string, PendingDarazOAuthState>();
    holder[GLOBAL_STATE_KEY] = backingMap;
  }
  let outcomesMap = holder[GLOBAL_OUTCOME_KEY] as Map<string, DarazOAuthOutcome> | undefined;
  if (!(outcomesMap instanceof Map)) {
    outcomesMap = new Map<string, DarazOAuthOutcome>();
    holder[GLOBAL_OUTCOME_KEY] = outcomesMap;
  }
  return new DarazOAuthStateStore({ backingMap, outcomesMap });
}

/**
 * Maps Daraz OAuth / token exchange error codes and messages to safe, static user-facing text.
 * Never echoes raw upstream messages, authorization codes, tokens, or secrets.
 */
export function classifyDarazOAuthError(code: string | undefined, message: string | undefined): string {
  const combined = `${code || ''} ${message || ''}`.toLowerCase();

  if (
    combined.includes('access_denied') ||
    combined.includes('user_denied') ||
    combined.includes('denied') ||
    combined.includes('cancel')
  ) {
    return 'Daraz authorization was canceled or denied. You can click "Authorize with Daraz" whenever you are ready to try again.';
  }

  if (
    combined.includes('invalidcode') ||
    combined.includes('invalid_code') ||
    combined.includes('illegalcode') ||
    combined.includes('invalid_grant') ||
    combined.includes('code has expired') ||
    combined.includes('expired')
  ) {
    return 'The Daraz authorization code is invalid, expired, or has already been used. Please click "Authorize with Daraz" to start again.';
  }

  if (combined.includes('signature') || combined.includes('incompletesignature')) {
    return 'Daraz rejected the request signature. Verify your App Secret in Store Connections and try again.';
  }

  if (
    combined.includes('invalidappkey') ||
    combined.includes('illegalappkey') ||
    combined.includes('illegalclientid') ||
    combined.includes('invalid_client')
  ) {
    return 'Daraz rejected the App Key. Verify your App Key in Store Connections matches your Daraz Developer Portal app.';
  }

  if (combined.includes('timestamp')) {
    return 'The server clock was rejected as out of sync by Daraz. Please wait a moment and try again.';
  }

  if (combined.includes('redirect_uri') || combined.includes('callback')) {
    return 'The Callback URL does not match the URL registered in your Daraz Developer Portal app settings.';
  }

  if (
    combined.includes('insufficient') ||
    combined.includes('permission') ||
    combined.includes('unauthorized') ||
    combined.includes('forbidden') ||
    combined.includes('scope')
  ) {
    return 'Your Daraz Open Platform app is missing required authorization permission. Check your app status in the Daraz Developer Portal.';
  }

  if (
    combined.includes('timeout') ||
    combined.includes('timed out') ||
    combined.includes('abort') ||
    combined.includes('fetch failed')
  ) {
    return 'Timed out while contacting Daraz. Please wait a moment and try again.';
  }

  return 'Daraz could not complete authorization. Please verify your App Key, App Secret, and registered Callback URL, then try again.';
}

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function pickPublicCredentialStatus(status: CredentialStatusSummary): CredentialStatusSummary {
  return {
    storeId: String(status.storeId || ''),
    hasAppSecret: Boolean(status.hasAppSecret),
    hasAccessToken: Boolean(status.hasAccessToken),
    hasRefreshToken: Boolean(status.hasRefreshToken),
    secretFingerprint: String(status.secretFingerprint || ''),
    storageBackend: status.storageBackend === 'gcp-secret-manager' ? 'gcp-secret-manager' : 'firestore-aes-256-gcm',
    updatedAt: String(status.updatedAt || ''),
  };
}

export interface RenderDarazCallbackHtmlParams {
  success: boolean;
  storeId?: string;
  credentialStatus?: CredentialStatusSummary;
  error?: string;
  targetOrigin?: string;
}

export function renderDarazOAuthCallbackHtml(params: RenderDarazCallbackHtmlParams): {
  html: string;
  cspHeader: string;
  cspNonce: string;
} {
  const cspNonce = crypto.randomBytes(16).toString('base64');
  const safeOrigin = normalizeExactOrigin(params.targetOrigin);
  const storeId = typeof params.storeId === 'string' ? params.storeId : '';

  const title = params.success ? 'Daraz Authorization Complete' : 'Daraz Authorization Failed';
  const heading = params.success ? 'Daraz store authorized' : 'Could not authorize Daraz store';
  const bodyText = params.success
    ? 'Your Daraz OAuth tokens were encrypted and saved on the server. You can close this window safely — your Store Connections tab will update automatically.'
    : params.error || 'Daraz authorization could not be completed. Please return to Store Connections and try again.';

  const payload =
    params.success && params.credentialStatus
      ? {
          type: 'DARAZ_OAUTH_SUCCESS',
          storeId,
          credentialStatus: pickPublicCredentialStatus(params.credentialStatus),
        }
      : {
          type: 'DARAZ_OAUTH_ERROR',
          storeId,
          error: bodyText,
        };

  const payloadJson = escapeJsonForScript(payload);
  const targetOriginJson = escapeJsonForScript(safeOrigin || '');
  const returnLinkHtml = safeOrigin
    ? `<p style="margin-top:16px;"><a href="${escapeHtml(safeOrigin)}/" style="display:inline-block;padding:8px 14px;border-radius:8px;background:#2563eb;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;">Return to app</a></p>`
    : '';
  const accentColor = params.success ? '#047857' : '#b91c1c';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;box-sizing:border-box;">
  <main style="max-width:420px;width:100%;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;box-sizing:border-box;">
    <h1 style="margin:0 0 8px;font-size:18px;font-weight:600;color:${accentColor};">${escapeHtml(heading)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.5;color:#334155;">${escapeHtml(bodyText)}</p>
    <p style="margin:12px 0 0;font-size:12px;color:#64748b;">If this window does not close automatically, you can close it safely.</p>
    ${returnLinkHtml}
  </main>
  <script nonce="${cspNonce}">
    (function () {
      var payload = ${payloadJson};
      var configuredOrigin = ${targetOriginJson};
      var targetOrigin = configuredOrigin || window.location.origin;
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(payload, targetOrigin);
          window.close();
        }
      } catch (_err) {
        // Fallback message remains visible for the user to close manually.
      }
    })();
  </script>
</body>
</html>`;

  const cspHeader = `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  return { html, cspHeader, cspNonce };
}

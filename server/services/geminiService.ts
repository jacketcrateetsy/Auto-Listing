import { GoogleGenAI } from '@google/genai';
import {
  DANGEROUS_GOODS_FLAGS,
  normalizeDangerousGoods,
} from '../../src/lib/darazFields.ts';
import type {
  AdapterContentProfile,
  AiFillListingFieldsResult,
  AiGeneratedProductAnalysis,
  AiRefineSuggestionsResult,
  AiSelectCategoryResult,
  AiWebSource,
  MarketplaceAttribute,
  MarketplaceCategory,
  MarketplaceContentAdaptation,
  MarketplaceType,
  UniversalProduct,
} from '../../src/types/domain.ts';
import { BULK_ITEM_TIMEOUT_MS, withTimeout } from './aiValidation.ts';
import { readMediaReferenceForAi } from './mediaStorage.ts';

export const GEMINI_PRIMARY_MODEL = 'gemini-4-hydrogen' as const;
export const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite' as const;
export const GEMINI_MODEL_ORDER = [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL] as const;

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MIN_RATE_LIMIT_COOLDOWN_MS = 5_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 300_000;
const TRANSIENT_COOLDOWN_MS = 20_000;
const SEARCH_DAILY_COOLDOWN_CAP_MS = 30 * 60_000;
const SEARCH_RPM_COOLDOWN_CAP_MS = 10 * 60_000;
const GLOBAL_SEARCH_COOLDOWN_KEY = '__global__';
const DAY_MS = 24 * 60 * 60 * 1000;
// 08:00 UTC = 1:00 PM PKT (Pakistan Standard Time, UTC+5) = 00:00 PST (UTC-8), matching Gemini's daily free-tier reset.
export const GEMINI_DAILY_RESET_UTC_HOUR = 8;

const modelCooldownUntilMs = new Map<string, number>();
const searchCooldownUntilMs = new Map<string, number>();
let lastDailyResetEpochMs: number | null = null;

export function getLatestDailyResetMs(now = Date.now()): number {
  const dateObj = new Date(now);
  const todayResetUtc = Date.UTC(
    dateObj.getUTCFullYear(),
    dateObj.getUTCMonth(),
    dateObj.getUTCDate(),
    GEMINI_DAILY_RESET_UTC_HOUR,
    0,
    0,
    0
  );
  return now < todayResetUtc ? todayResetUtc - DAY_MS : todayResetUtc;
}

export function getNextDailyResetMs(now = Date.now()): number {
  return getLatestDailyResetMs(now) + DAY_MS;
}

function syncDailyReset(now = Date.now()): void {
  const latestReset = getLatestDailyResetMs(now);
  if (lastDailyResetEpochMs === null) {
    lastDailyResetEpochMs = latestReset;
    return;
  }
  if (latestReset > lastDailyResetEpochMs) {
    const hadCooldowns = modelCooldownUntilMs.size > 0 || searchCooldownUntilMs.size > 0;
    modelCooldownUntilMs.clear();
    searchCooldownUntilMs.clear();
    lastDailyResetEpochMs = latestReset;
    if (hadCooldowns) {
      console.info(
        `[gemini] Daily quota reset reached (1:00 PM PKT / 08:00 UTC); cleared model & search cooldowns and restored ${GEMINI_PRIMARY_MODEL}.`
      );
    }
  }
}

export function resetGeminiModelCooldownsForTesting(): void {
  modelCooldownUntilMs.clear();
  searchCooldownUntilMs.clear();
  lastDailyResetEpochMs = null;
}

export function getGeminiModelCooldownRemainingMs(model: string, now = Date.now()): number {
  syncDailyReset(now);
  const until = modelCooldownUntilMs.get(model) ?? 0;
  return until > now ? until - now : 0;
}

export function isSearchGroundingCoolingDown(model: string, now = Date.now()): boolean {
  syncDailyReset(now);
  const globalUntil = searchCooldownUntilMs.get(GLOBAL_SEARCH_COOLDOWN_KEY) ?? 0;
  if (globalUntil > now) return true;
  if (globalUntil > 0) searchCooldownUntilMs.delete(GLOBAL_SEARCH_COOLDOWN_KEY);
  const modelUntil = searchCooldownUntilMs.get(model) ?? 0;
  if (modelUntil > now) return true;
  if (modelUntil > 0) searchCooldownUntilMs.delete(model);
  return false;
}

function clampRateLimitCooldownMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.ceil(ms)));
}

function safeErrorSnippet(value: unknown, maxLen = 600): string {
  if (typeof value === 'string') return value.slice(0, maxLen);
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value).slice(0, maxLen);
    } catch {
      return '';
    }
  }
  return '';
}

function extractErrorText(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err === null || err === undefined) return '';
  const parts: string[] = [];
  if (err instanceof Error) {
    if (err.name) parts.push(err.name);
    if (err.message) parts.push(err.message);
  }
  if (typeof err === 'object') {
    const obj = err as {
      message?: unknown;
      body?: unknown;
      error?: unknown;
      cause?: unknown;
    };
    if (!(err instanceof Error) && typeof obj.message === 'string') {
      parts.push(obj.message);
    }
    const bodyStr = safeErrorSnippet(obj.body);
    if (bodyStr) parts.push(bodyStr);
    const nestedStr = safeErrorSnippet(obj.error);
    if (nestedStr) parts.push(nestedStr);
    if (obj.cause instanceof Error && obj.cause.message) {
      parts.push(obj.cause.message);
    } else if (typeof obj.cause === 'string') {
      parts.push(obj.cause.slice(0, 300));
    }
  }
  return parts.join(' ').trim();
}

function getHeaderValue(headers: unknown, targetName: string): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const lowerTarget = targetName.toLowerCase();
  if ('get' in headers && typeof (headers as { get: unknown }).get === 'function') {
    const val = (headers as { get: (name: string) => unknown }).get(lowerTarget);
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }
  const record = headers as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === lowerTarget) {
      const val = record[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
      if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    }
  }
  return null;
}

function parseRetryDelayFromHeaders(headers: unknown, now: number): number | null {
  const msVal = getHeaderValue(headers, 'retry-after-ms');
  if (msVal) {
    const asMs = Number(msVal);
    if (Number.isFinite(asMs) && asMs > 0) {
      return clampRateLimitCooldownMs(asMs);
    }
  }
  const headerVal = getHeaderValue(headers, 'retry-after');
  if (headerVal) {
    const asSeconds = Number(headerVal);
    if (Number.isFinite(asSeconds) && asSeconds > 0) {
      return clampRateLimitCooldownMs(asSeconds * 1000);
    }
    const asDate = Date.parse(headerVal);
    if (Number.isFinite(asDate) && asDate > now) {
      return clampRateLimitCooldownMs(asDate - now);
    }
  }
  return null;
}

export function parseExplicitGeminiRetryDelayMs(err: unknown, now = Date.now()): number | null {
  if (err && typeof err === 'object') {
    const obj = err as {
      headers?: unknown;
      response?: { headers?: unknown };
      rawResponse?: { headers?: unknown };
    };
    const fromHeaders =
      parseRetryDelayFromHeaders(obj.headers, now) ??
      parseRetryDelayFromHeaders(obj.response?.headers, now) ??
      parseRetryDelayFromHeaders(obj.rawResponse?.headers, now);
    if (fromHeaders !== null) {
      return fromHeaders;
    }
  }

  const msg = extractErrorText(err);
  const retryInMatch = msg.match(/please retry in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i);
  if (retryInMatch) {
    const ms = Number(retryInMatch[1]) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return clampRateLimitCooldownMs(ms);
    }
  }
  const delayMatch = msg.match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i);
  if (delayMatch) {
    const ms = Number(delayMatch[1]) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return clampRateLimitCooldownMs(ms);
    }
  }
  const retryAfterJsonMatch = msg.match(/"retry_after"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (retryAfterJsonMatch) {
    const ms = Number(retryAfterJsonMatch[1]) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return clampRateLimitCooldownMs(ms);
    }
  }
  return null;
}

export function parseGeminiRetryDelayMs(err: unknown, now = Date.now()): number {
  return parseExplicitGeminiRetryDelayMs(err, now) ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

export function isDailyQuotaError(err: unknown, now = Date.now()): boolean {
  const text = extractErrorText(err);
  if (!text) return false;
  if (/\b(per[_ ]?day|daily|rpd|requests per day)\b|permodelperday|limit:\s*0\b/i.test(text)) {
    return true;
  }
  if (
    /\b(per[_ ]?minute|rpm|tpm|requests per minute|tokens per minute|per[_ ]?second|rps|qps)\b|perminute/i.test(
      text
    )
  ) {
    return false;
  }
  return /exceeded your current quota/i.test(text) && parseExplicitGeminiRetryDelayMs(err, now) === null;
}

function markSearchGroundingCooldown(model: string, err: unknown, now = Date.now()): number {
  syncDailyReset(now);
  const daily = isDailyQuotaError(err, now);
  const nextResetMs = getNextDailyResetMs(now);
  const durationMs = daily
    ? Math.max(1_000, Math.min(nextResetMs - now, SEARCH_DAILY_COOLDOWN_CAP_MS))
    : Math.min(parseGeminiRetryDelayMs(err, now), SEARCH_RPM_COOLDOWN_CAP_MS);
  const until = now + durationMs;
  searchCooldownUntilMs.set(model, Math.max(searchCooldownUntilMs.get(model) ?? 0, until));
  if (daily) {
    searchCooldownUntilMs.set(
      GLOBAL_SEARCH_COOLDOWN_KEY,
      Math.max(searchCooldownUntilMs.get(GLOBAL_SEARCH_COOLDOWN_KEY) ?? 0, until)
    );
  }
  return durationMs;
}

export function markGeminiModelCooldown(
  model: string,
  kind: 'rate_limit' | 'transient' | 'not_found',
  err?: unknown,
  now = Date.now()
): number {
  syncDailyReset(now);
  if (kind === 'rate_limit' && isDailyQuotaError(err, now)) {
    const nextResetMs = getNextDailyResetMs(now);
    modelCooldownUntilMs.set(model, nextResetMs);
    return Math.max(0, nextResetMs - now);
  }
  const durationMs =
    kind === 'rate_limit'
      ? parseGeminiRetryDelayMs(err, now)
      : kind === 'not_found'
        ? DEFAULT_RATE_LIMIT_COOLDOWN_MS
        : TRANSIENT_COOLDOWN_MS;
  modelCooldownUntilMs.set(model, now + durationMs);
  return durationMs;
}

/**
 * Orders models so `gemini-4-hydrogen` is always attempted first once its cooldown
 * window expires (or after the daily 1:00 PM PKT / 08:00 UTC reset), while routing
 * to `gemini-3.5-flash-lite` whenever `gemini-4-hydrogen` is cooling down — and
 * symmetrically probing `gemini-4-hydrogen` immediately if `gemini-3.5-flash-lite`
 * hits its limit.
 */
export function getGeminiModelOrder(now = Date.now()): string[] {
  syncDailyReset(now);

  const ready: string[] = [];
  const cooling: Array<{ model: string; until: number; priority: number }> = [];

  for (let i = 0; i < GEMINI_MODEL_ORDER.length; i++) {
    const model = GEMINI_MODEL_ORDER[i];
    const until = modelCooldownUntilMs.get(model) ?? 0;
    if (until <= now) {
      if (until > 0) {
        modelCooldownUntilMs.delete(model);
      }
      ready.push(model);
    } else {
      cooling.push({ model, until, priority: i });
    }
  }

  cooling.sort((a, b) => a.until - b.until || a.priority - b.priority);
  return [...ready, ...cooling.map((entry) => entry.model)];
}

export function safeParseGeminiJson<T>(rawText: string | undefined): T {
  const trimmed = (rawText ?? '').trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!unfenced) {
    throw new Error('AI model returned an empty response (invalid JSON). Please retry.');
  }
  try {
    const parsed = JSON.parse(unfenced) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object.');
    }
    return parsed as T;
  } catch {
    throw new Error('AI model returned an invalid JSON response. Please retry.');
  }
}

function extractFirstJsonObject(rawText: string): string | null {
  const start = rawText.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return rawText.slice(start, i + 1);
      }
    }
  }
  return null;
}

function parseLooseGeminiJson<T>(rawText: string | undefined): T {
  try {
    return safeParseGeminiJson<T>(rawText);
  } catch {
    const extracted = extractFirstJsonObject(rawText ?? '');
    if (extracted) {
      return safeParseGeminiJson<T>(extracted);
    }
    throw new Error('AI model returned an invalid JSON response. Please retry.');
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Configure it on the backend to run live AI analysis.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
      // Disable hidden multi-attempt SDK retries so 429/503 fail fast into our own search-drop & model failover.
      retryOptions: {
        attempts: 1,
      },
    },
  });
}

function extractErrorStatus(err: unknown): number {
  if (typeof err !== 'object' || err === null) return 0;
  const obj = err as {
    status?: unknown;
    code?: unknown;
    statusCode?: unknown;
    error?: { code?: unknown; status?: unknown };
    response?: { status?: unknown };
    rawResponse?: { status?: unknown };
  };
  for (const candidate of [
    obj.status,
    obj.code,
    obj.statusCode,
    obj.error?.code,
    obj.response?.status,
    obj.rawResponse?.status,
  ]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return 0;
}

type GeminiErrorKind = 'auth' | 'rate_limit' | 'transient' | 'not_found' | 'bad_request' | 'other';

function classifyGeminiError(err: unknown): GeminiErrorKind {
  const status = extractErrorStatus(err);
  const lower = extractErrorText(err).toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied')
  ) {
    return 'auth';
  }
  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate-limit') ||
    lower.includes('ratelimiterror') ||
    lower.includes('too many requests') ||
    /\b429\b/.test(lower)
  ) {
    return 'rate_limit';
  }
  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 408 ||
    status === 529 ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('high demand') ||
    lower.includes('deadline') ||
    lower.includes('internal error') ||
    lower.includes('continuationinterrupted') ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset')
  ) {
    return 'transient';
  }
  if (status === 404 || lower.includes('not_found') || lower.includes('is not found')) {
    return 'not_found';
  }
  if (status === 400 || lower.includes('invalid_argument')) {
    return 'bad_request';
  }
  return 'other';
}

function extractInteractionWebSources(interaction: unknown): AiWebSource[] {
  const sources: AiWebSource[] = [];
  const seen = new Set<string>();
  const addSource = (rawUrl: unknown, rawTitle?: unknown) => {
    if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) return;
    const cleanUrl = rawUrl.trim();
    if (seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    sources.push({
      url: cleanUrl,
      ...(typeof rawTitle === 'string' && rawTitle.trim() ? { title: rawTitle.trim() } : {}),
    });
  };

  const steps =
    interaction && typeof interaction === 'object' && 'steps' in interaction
      ? (interaction as { steps?: unknown }).steps
      : undefined;
  if (!Array.isArray(steps)) return sources;

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as { type?: unknown; content?: unknown; result?: unknown; results?: unknown };
    if (s.type === 'model_output' && Array.isArray(s.content)) {
      for (const block of s.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as { type?: unknown; annotations?: unknown };
        if (b.type !== 'text' || !Array.isArray(b.annotations)) continue;
        for (const ann of b.annotations) {
          if (!ann || typeof ann !== 'object') continue;
          const a = ann as { type?: unknown; url?: unknown; title?: unknown };
          if (a.type === 'url_citation') {
            addSource(a.url, a.title);
          }
        }
      }
    } else if (s.type === 'google_search_result') {
      const candidates = [
        ...(Array.isArray(s.content) ? s.content : []),
        ...(Array.isArray(s.result) ? s.result : s.result && typeof s.result === 'object' ? [s.result] : []),
        ...(Array.isArray(s.results) ? s.results : []),
      ];
      for (const item of candidates) {
        if (!item || typeof item !== 'object') continue;
        const r = item as { url?: unknown; uri?: unknown; title?: unknown };
        addSource(r.url ?? r.uri, r.title);
      }
    }
  }
  return sources.slice(0, 12);
}

type InteractionInputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mime_type: string; data: string };

interface JsonInteractionOptions {
  input: string | InteractionInputPart[];
  systemInstruction: string;
  schema: Record<string, unknown>;
  useGoogleSearch?: boolean;
  timeoutMs?: number;
  totalBudgetMs?: number;
  thinkingLevel?: 'low' | 'medium';
  logContext?: string;
}

export interface InteractionMode {
  includeSearch: boolean;
  jsonMode: 'schema' | 'unconstrained' | 'prompt_only';
}

export interface JsonModeAttemptResult {
  text: string;
  webSources: AiWebSource[];
}

async function runSingleInteraction(
  ai: GoogleGenAI,
  model: string,
  opts: JsonInteractionOptions,
  mode: InteractionMode,
  timeoutOverrideMs?: number
): Promise<JsonModeAttemptResult> {
  const timeoutMs = timeoutOverrideMs ?? opts.timeoutMs ?? 60_000;
  let inputPayload: string | InteractionInputPart[] = opts.input;

  if (mode.jsonMode !== 'schema') {
    const schemaHint =
      '\n\nIMPORTANT: Return ONLY a single valid JSON object (no markdown fences, no commentary) strictly matching this JSON schema:\n' +
      JSON.stringify(opts.schema);
    if (typeof opts.input === 'string') {
      inputPayload = `${opts.input}${schemaHint}`;
    } else {
      inputPayload = [...opts.input, { type: 'text', text: schemaHint }];
    }
  }

  const request: Record<string, unknown> = {
    model,
    input: inputPayload,
    system_instruction: opts.systemInstruction,
    store: false,
  };

  if (model === GEMINI_PRIMARY_MODEL) {
    request.generation_config = { thinking_level: opts.thinkingLevel ?? 'low' };
  }

  if (mode.includeSearch) {
    request.tools = [{ type: 'google_search' }];
  }

  if (mode.jsonMode === 'schema') {
    request.response_format = {
      type: 'text',
      mime_type: 'application/json',
      schema: opts.schema,
    };
  } else if (mode.jsonMode === 'unconstrained') {
    request.response_format = {
      type: 'text',
      mime_type: 'application/json',
    };
  }

  // @google/genai interactions.create defaults to maxRetries: 4 (5 total attempts with backoff) on 429/5XX.
  // Explicitly disable per-call retries so we fail fast to non-search and gemini-3.5-flash-lite without burning quota.
  const requestOptions: Parameters<typeof ai.interactions.create>[1] = {
    retries: { strategy: 'none' },
    retry_codes: [],
    timeout_ms: timeoutMs,
  };

  const interaction = await withTimeout(
    ai.interactions.create(
      request as unknown as Parameters<typeof ai.interactions.create>[0],
      requestOptions
    ),
    timeoutMs + 1_000,
    `Gemini ${model} request`
  );

  const text = extractInteractionText(interaction);
  const webSources = extractInteractionWebSources(interaction);
  return { text, webSources };
}

export function extractInteractionText(interaction: unknown): string {
  if (!interaction || typeof interaction !== 'object') return '';
  const direct =
    'output_text' in interaction ? (interaction as { output_text?: unknown }).output_text : undefined;
  if (typeof direct === 'string' && direct.trim()) {
    return direct;
  }
  const steps = 'steps' in interaction ? (interaction as { steps?: unknown }).steps : undefined;
  if (!Array.isArray(steps)) return '';
  const chunks: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as { type?: unknown; content?: unknown };
    if (s.type !== 'model_output' || !Array.isArray(s.content)) continue;
    for (const block of s.content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        chunks.push(b.text);
      }
    }
  }
  return chunks.join('\n').trim();
}

export async function executeWithGeminiFallback<T>(
  runner: (model: string) => Promise<T>,
  nowFn: () => number = () => Date.now()
): Promise<{ result: T; modelUsed: string }> {
  const models = getGeminiModelOrder(nowFn());
  let lastError: unknown;
  let rateLimitedCount = 0;
  let dailyLimitedCount = 0;
  let shortestCooldownMs = Number.POSITIVE_INFINITY;

  for (let idx = 0; idx < models.length; idx++) {
    const model = models[idx];
    const nextModel = models[idx + 1];
    try {
      const result = await runner(model);
      modelCooldownUntilMs.delete(model);
      return { result, modelUsed: model };
    } catch (err: unknown) {
      lastError = err;
      const kind = classifyGeminiError(err);
      const errMsg = extractErrorText(err) || (err instanceof Error ? err.message : String(err));

      if (kind === 'auth') {
        throw err instanceof Error ? err : new Error(errMsg);
      }

      if (kind === 'rate_limit') {
        const now = nowFn();
        const isDaily = isDailyQuotaError(err, now);
        const cooldownMs = markGeminiModelCooldown(model, 'rate_limit', err, now);
        rateLimitedCount += 1;
        if (isDaily) dailyLimitedCount += 1;
        if (cooldownMs < shortestCooldownMs) shortestCooldownMs = cooldownMs;
        const switchHint = nextModel ? `switching to ${nextModel}` : 'no remaining ready model';
        const resetHint = isDaily
          ? 'parked until 1:00 PM PKT / 08:00 UTC reset'
          : `retry check in ${Math.round(cooldownMs / 1000)}s`;
        console.warn(
          `[gemini] ${model} hit ${isDaily ? 'daily ' : ''}quota/rate limit; ${switchHint} (${resetHint}).`
        );
        continue;
      }

      if (kind === 'transient' || kind === 'not_found') {
        const cooldownMs = markGeminiModelCooldown(model, kind, err, nowFn());
        console.warn(
          `[gemini] ${model} failed (${kind}: ${errMsg.slice(0, 180)}); cooling down ${Math.round(cooldownMs / 1000)}s${nextModel ? ` and switching to ${nextModel}` : ''}.`
        );
        continue;
      }

      console.warn(
        `[gemini] ${model} failed (${kind}): ${errMsg.slice(0, 220)}${nextModel ? `; trying ${nextModel}` : ''}`
      );
      continue;
    }
  }

  if (rateLimitedCount === models.length && models.length > 0) {
    if (dailyLimitedCount === models.length) {
      throw new Error(
        `All Gemini models (${models.join(' and ')}) hit their daily quota limit (429). They will reset automatically at 1:00 PM PKT (08:00 UTC), or you can switch to a billing-enabled Gemini API key.`
      );
    }
    const waitSecs = Math.max(
      1,
      Math.ceil(
        (Number.isFinite(shortestCooldownMs) ? shortestCooldownMs : DEFAULT_RATE_LIMIT_COOLDOWN_MS) / 1000
      )
    );
    throw new Error(
      `Both Gemini models (${models.join(' and ')}) hit their quota/rate limit (429 RESOURCE_EXHAUSTED). Please retry in ${waitSecs}s.`
    );
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function executeJsonModesWithFallback(
  opts: Pick<JsonInteractionOptions, 'useGoogleSearch' | 'timeoutMs' | 'totalBudgetMs' | 'logContext'>,
  runMode: (
    model: string,
    mode: InteractionMode,
    timeoutMs: number
  ) => Promise<JsonModeAttemptResult>,
  nowFn: () => number = () => Date.now()
): Promise<{ text: string; modelUsed: string; webSources: AiWebSource[] }> {
  const deadlineMs =
    typeof opts.totalBudgetMs === 'number' && opts.totalBudgetMs > 0
      ? nowFn() + opts.totalBudgetMs
      : null;
  const ctxTag = opts.logContext || 'json';

  const { result, modelUsed } = await executeWithGeminiFallback(async (model) => {
    const searchAllowed = Boolean(opts.useGoogleSearch) && !isSearchGroundingCoolingDown(model, nowFn());
    const modes: InteractionMode[] = searchAllowed
      ? [
          { includeSearch: true, jsonMode: 'schema' },
          { includeSearch: true, jsonMode: 'prompt_only' },
          { includeSearch: false, jsonMode: 'schema' },
          { includeSearch: false, jsonMode: 'unconstrained' },
          { includeSearch: false, jsonMode: 'prompt_only' },
        ]
      : [
          { includeSearch: false, jsonMode: 'schema' },
          { includeSearch: false, jsonMode: 'unconstrained' },
          { includeSearch: false, jsonMode: 'prompt_only' },
        ];

    let lastErr: unknown;
    let searchQuotaErr: unknown = null;
    let skipRemainingSearch = false;

    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i];
      if (mode.includeSearch && skipRemainingSearch) {
        continue;
      }

      let effectiveTimeoutMs = opts.timeoutMs ?? 60_000;
      if (mode.includeSearch) {
        effectiveTimeoutMs = Math.min(effectiveTimeoutMs, 25_000);
      }
      if (deadlineMs !== null) {
        const remainingMs = deadlineMs - nowFn();
        if (remainingMs <= 1_500) {
          if (searchQuotaErr && lastErr === searchQuotaErr) {
            throw new Error(`Gemini ${model} request timed out before completing after search grounding limit.`);
          }
          throw lastErr instanceof Error
            ? lastErr
            : new Error(`Gemini ${model} request timed out before completing.`);
        }
        effectiveTimeoutMs = Math.min(effectiveTimeoutMs, remainingMs);
      }

      try {
        const out = await runMode(model, mode, effectiveTimeoutMs);
        // Ensure the response contains a parseable non-empty JSON object before accepting it.
        parseLooseGeminiJson(out.text);
        if (!mode.includeSearch && searchQuotaErr) {
          const searchCooldownMs = markSearchGroundingCooldown(model, searchQuotaErr, nowFn());
          console.warn(
            `[gemini:${ctxTag}] ${model} succeeded without Google Search after search grounding hit 429; bypassing search for ${Math.round(searchCooldownMs / 1000)}s.`
          );
          searchQuotaErr = null;
        }
        return out;
      } catch (err) {
        lastErr = err;
        const kind = classifyGeminiError(err);
        const msg = extractErrorText(err) || (err instanceof Error ? err.message : '');
        const isParseOrEmpty = msg.includes('invalid JSON') || msg.includes('empty response');

        if (kind === 'auth') {
          throw err;
        }

        if (mode.includeSearch) {
          if (kind === 'rate_limit') {
            // Google Search grounding has a separate quota from plain model inference.
            // Drop search and retry the same model before putting the model itself in cooldown.
            searchQuotaErr = err;
            skipRemainingSearch = true;
            console.warn(
              `[gemini:${ctxTag}] ${model} Google Search grounding hit 429; retrying ${model} without Google Search.`
            );
            continue;
          }
          if (kind === 'transient') {
            skipRemainingSearch = true;
            const remainingMs = deadlineMs !== null ? deadlineMs - nowFn() : Number.POSITIVE_INFINITY;
            if (remainingMs > 8_000) {
              console.warn(
                `[gemini:${ctxTag}] ${model} Google Search grounding failed (${msg.slice(0, 140)}); retrying ${model} without Google Search.`
              );
              continue;
            }
            throw err;
          }
        } else if (searchQuotaErr && kind !== 'rate_limit') {
          // Non-search failed for a non-quota reason (e.g. 503 high demand), confirming the 429 belonged to search grounding.
          const searchCooldownMs = markSearchGroundingCooldown(model, searchQuotaErr, nowFn());
          console.warn(
            `[gemini:${ctxTag}] ${model} non-search attempt failed with ${kind} (not 429) after search grounding 429; bypassing search for ${Math.round(searchCooldownMs / 1000)}s.`
          );
          searchQuotaErr = null;
        }

        // Bubble up quota/rate-limit, not_found, and transient failures so model failover runs immediately.
        if (kind !== 'bad_request' && !isParseOrEmpty) {
          throw err;
        }
        console.warn(
          `[gemini:${ctxTag}] ${model} mode (search=${mode.includeSearch}, json=${mode.jsonMode}) failed (${kind}): ${msg.slice(0, 180)}`
        );
        if (i === modes.length - 1) {
          throw err;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('AI request failed.');
  }, nowFn);

  return { ...result, modelUsed };
}

async function runJsonInteractionWithFallback(
  ai: GoogleGenAI,
  opts: JsonInteractionOptions
): Promise<{ text: string; modelUsed: string; webSources: AiWebSource[] }> {
  return executeJsonModesWithFallback(
    {
      useGoogleSearch: opts.useGoogleSearch,
      timeoutMs: opts.timeoutMs,
      totalBudgetMs: opts.totalBudgetMs,
      logContext: opts.logContext,
    },
    (model, mode, timeoutMs) => runSingleInteraction(ai, model, opts, mode, timeoutMs)
  );
}

async function loadImageInputParts(
  imageRefs: string[],
  uid: string,
  maxImages: number
): Promise<Array<{ type: 'image'; mime_type: string; data: string }>> {
  const parts: Array<{ type: 'image'; mime_type: string; data: string }> = [];
  for (const ref of imageRefs.slice(0, maxImages)) {
    const loaded = await readMediaReferenceForAi(ref, uid);
    if (loaded) {
      parts.push({
        type: 'image',
        mime_type: loaded.mimeType,
        data: loaded.data,
      });
    }
  }
  return parts;
}

function toPositiveNumber(value: unknown, decimals = 3): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(num * factor) / factor;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const WEIGHT_UNIT_RE =
  /(?:\d+(?:\.\d+)?\s*(?:-|–|—|\bto\b)\s*)?(\d+(?:\.\d+)?)\s*(kilograms?|kilos?|kgs?|kg|milligrams?|mg|grams?|gms?|gm|g|pounds?|lbs?|lb|ounces?|oz)(?=$|[^a-z])/i;

const DIM_UNIT_RE =
  /(?:\d+(?:\.\d+)?\s*(?:-|–|—|\bto\b)\s*)?(\d+(?:\.\d+)?)\s*(?:(millimet(?:er|re)s?|mm|centimet(?:er|re)s?|cm|met(?:er|re)s?|m|inch(?:es)?|in|feet|foot|ft)(?=$|[^a-z])|(["']))/i;

const BARE_NUMBER_RANGE_RE =
  /^\s*(?:approx\.?|about|~|around|≈)?\s*(?:\d+(?:\.\d+)?\s*(?:-|–|—|\bto\b)\s*)?(\d+(?:\.\d+)?)\s*$/i;

function convertWeightUnitToKg(amount: number, unitRaw: string): number {
  const u = unitRaw.trim().toLowerCase();
  if (u === 'mg' || u.startsWith('milligram')) return amount / 1_000_000;
  if (u === 'g' || u === 'gm' || u === 'gms' || u.startsWith('gram')) return amount / 1000;
  if (u === 'lb' || u === 'lbs' || u.startsWith('pound')) return amount * 0.45359237;
  if (u === 'oz' || u.startsWith('ounce')) return amount * 0.0283495231;
  return amount;
}

function convertDimensionUnitToCm(amount: number, unitRaw: string): number {
  const u = unitRaw.trim().toLowerCase();
  if (u === 'mm' || u.startsWith('millimet')) return amount / 10;
  if (u === 'cm' || u.startsWith('centimet')) return amount;
  if (u === 'm' || u.startsWith('met')) return amount * 100;
  if (u === 'in' || u.startsWith('inch') || u === '"') return amount * 2.54;
  if (u === 'ft' || u === 'foot' || u === 'feet' || u === "'") return amount * 30.48;
  return amount;
}

/**
 * Parses a weight value (number or string such as "450 g", "0.5 kg", "1.2 lbs", "400-500 g") into kilograms.
 */
export function parseWeightKg(value: unknown): number {
  if (typeof value === 'number') return toPositiveNumber(value, 3);
  if (typeof value !== 'string') return 0;
  const cleaned = value.trim().replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  if (!cleaned) return 0;
  const unitMatch = cleaned.match(WEIGHT_UNIT_RE);
  if (unitMatch) {
    const amount = Number(unitMatch[1]);
    if (Number.isFinite(amount) && amount > 0) {
      return toPositiveNumber(convertWeightUnitToKg(amount, unitMatch[2]), 3);
    }
  }
  const bareMatch = cleaned.match(BARE_NUMBER_RANGE_RE);
  if (bareMatch) {
    return toPositiveNumber(Number(bareMatch[1]), 3);
  }
  return 0;
}

/**
 * Parses a length/width/height value (number or string such as "20 cm", "120 mm", "8 in", '6"') into centimeters.
 */
export function parseDimensionCm(value: unknown): number {
  if (typeof value === 'number') return toPositiveNumber(value, 1);
  if (typeof value !== 'string') return 0;
  const cleaned = value.trim().replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  if (!cleaned) return 0;
  const unitMatch = cleaned.match(DIM_UNIT_RE);
  if (unitMatch) {
    const amount = Number(unitMatch[1]);
    const unit = unitMatch[2] || unitMatch[3] || 'cm';
    if (Number.isFinite(amount) && amount > 0) {
      return toPositiveNumber(convertDimensionUnitToCm(amount, unit), 1);
    }
  }
  const bareMatch = cleaned.match(BARE_NUMBER_RANGE_RE);
  if (bareMatch) {
    return toPositiveNumber(Number(bareMatch[1]), 1);
  }
  return 0;
}

/**
 * Parses combined dimensions from either an object ({ length, width, height, unit }) or string ("20 x 14 x 8 cm").
 */
export function parseCombinedDimensionsCm(
  value: unknown
): { length: number; width: number; height: number } | null {
  if (isRecordObject(value)) {
    const unit = typeof value.unit === 'string' ? value.unit.trim() : '';
    const toVal = (raw: unknown): number => {
      if (raw === undefined || raw === null) return 0;
      if (typeof raw === 'number' && unit) return parseDimensionCm(`${raw} ${unit}`);
      return parseDimensionCm(raw);
    };
    const length = toVal(value.length ?? value.l ?? value.packageLength ?? value.package_length);
    const width = toVal(value.width ?? value.w ?? value.packageWidth ?? value.package_width);
    const height = toVal(value.height ?? value.h ?? value.depth ?? value.packageHeight ?? value.package_height);
    if (length > 0 || width > 0 || height > 0) {
      return { length, width, height };
    }
    return null;
  }
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  if (!cleaned) return null;
  const match = cleaned.match(
    /(\d+(?:\.\d+)?)\s*(mm|cm|m|in|inch(?:es)?|ft|"|')?(?![a-z])\s*(?:\([lwh]\))?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|in|inch(?:es)?|ft|"|')?(?![a-z])\s*(?:\([lwh]\))?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm|millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|m|inch(?:es)?|in|feet|foot|ft|"|')?(?![a-z])/i
  );
  if (!match) return null;
  const sharedUnit = match[6] || match[4] || match[2] || 'cm';
  const length = toPositiveNumber(convertDimensionUnitToCm(Number(match[1]), match[2] || sharedUnit), 1);
  const width = toPositiveNumber(convertDimensionUnitToCm(Number(match[3]), match[4] || sharedUnit), 1);
  const height = toPositiveNumber(convertDimensionUnitToCm(Number(match[5]), match[6] || sharedUnit), 1);
  if (length > 0 || width > 0 || height > 0) {
    return { length, width, height };
  }
  return null;
}

function toCleanStringArray(value: unknown, maxItems = 15): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeRawAttributePairs(rawEntries: unknown): Array<{ name: string; value: unknown }> {
  const pairs: Array<{ name: string; value: unknown }> = [];
  if (Array.isArray(rawEntries)) {
    for (const entry of rawEntries) {
      if (!isRecordObject(entry)) continue;
      const rawName =
        entry.name ??
        entry.key ??
        entry.attribute ??
        entry.field ??
        entry.attrName ??
        entry.attributeName ??
        entry.attribute_name ??
        entry.label ??
        entry.id;
      if (typeof rawName !== 'string' || !rawName.trim()) continue;
      const rawVal =
        entry.value ??
        entry.val ??
        entry.selectedValue ??
        entry.selected_value ??
        entry.answer ??
        entry.option ??
        entry.values ??
        entry.text;
      pairs.push({ name: rawName.trim(), value: rawVal });
    }
  } else if (isRecordObject(rawEntries)) {
    for (const [k, v] of Object.entries(rawEntries)) {
      if (k.trim()) pairs.push({ name: k.trim(), value: v });
    }
  }
  return pairs;
}

function extractRawAttributeEntries(parsed: Record<string, unknown>): unknown {
  const nestedLf = isRecordObject(parsed.listingFields)
    ? parsed.listingFields
    : isRecordObject(parsed.listing_fields)
      ? parsed.listing_fields
      : null;
  const candidates = [
    parsed.attributeValues,
    parsed.attribute_values,
    parsed.attributes,
    parsed.mappedAttributes,
    parsed.mapped_attributes,
    nestedLf?.attributeValues,
    nestedLf?.attribute_values,
    nestedLf?.attributes,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate;
    if (isRecordObject(candidate) && Object.keys(candidate).length > 0) return candidate;
  }
  return candidates.find((c) => c !== undefined) ?? [];
}

/**
 * Extracts core listing fields (including package weight & dimensions with unit conversion)
 * from flexible Gemini JSON shapes: listingFields, listing_fields, top-level keys, snake_case,
 * nested/combined dimensions, and fallback attributeValues entries.
 */
export function extractListingFieldsFromAiResponse(
  parsed: unknown,
  rawAttributeEntries?: unknown
): AiFillListingFieldsResult['listingFields'] {
  const root = isRecordObject(parsed) ? parsed : {};
  const sources: Record<string, unknown>[] = [];
  if (isRecordObject(root.listingFields)) sources.push(root.listingFields);
  if (isRecordObject(root.listing_fields)) sources.push(root.listing_fields);
  sources.push(root);

  const pickFirst = (keys: string[]): unknown => {
    for (const src of sources) {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(src, key)) {
          const val = src[key];
          if (val !== undefined && val !== null && (typeof val !== 'string' || val.trim() !== '')) {
            return val;
          }
        }
      }
    }
    return undefined;
  };

  let packageWeight = parseWeightKg(
    pickFirst([
      'packageWeight',
      'package_weight',
      'shippingWeight',
      'shipping_weight',
      'parcelWeight',
      'parcel_weight',
      'grossWeight',
      'gross_weight',
      'weightKg',
      'weight_kg',
      'weight',
    ])
  );
  let packageLength = parseDimensionCm(
    pickFirst([
      'packageLength',
      'package_length',
      'shippingLength',
      'shipping_length',
      'parcelLength',
      'lengthCm',
      'length_cm',
      'length',
    ])
  );
  let packageWidth = parseDimensionCm(
    pickFirst([
      'packageWidth',
      'package_width',
      'shippingWidth',
      'shipping_width',
      'parcelWidth',
      'widthCm',
      'width_cm',
      'width',
    ])
  );
  let packageHeight = parseDimensionCm(
    pickFirst([
      'packageHeight',
      'package_height',
      'shippingHeight',
      'shipping_height',
      'parcelHeight',
      'heightCm',
      'height_cm',
      'height',
      'depth',
    ])
  );

  if (packageLength <= 0 || packageWidth <= 0 || packageHeight <= 0) {
    const dimCandidates = [
      'packageDimensions',
      'package_dimensions',
      'parcelDimensions',
      'parcel_dimensions',
      'shippingDimensions',
      'shipping_dimensions',
      'boxDimensions',
      'box_dimensions',
      'dimensions',
      'packageSize',
      'package_size',
    ];
    for (const src of sources) {
      for (const key of dimCandidates) {
        if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
        const dims = parseCombinedDimensionsCm(src[key]);
        if (!dims) continue;
        if (packageLength <= 0 && dims.length > 0) packageLength = dims.length;
        if (packageWidth <= 0 && dims.width > 0) packageWidth = dims.width;
        if (packageHeight <= 0 && dims.height > 0) packageHeight = dims.height;
      }
      if (packageLength > 0 && packageWidth > 0 && packageHeight > 0) break;
    }
  }

  const pickString = (keys: string[], maxLen: number): string | undefined => {
    const raw = pickFirst(keys);
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, maxLen) : undefined;
  };

  let listingTitle = pickString(['listingTitle', 'listing_title', 'title', 'name'], 300);
  let urduName = pickString(['urduName', 'urdu_name', 'name_ur', 'urduTitle'], 250);
  let brand = pickString(['brand', 'brandName', 'brand_name'], 120);
  let description = pickString(['description', 'seoDescription', 'seo_description'], 10_000);
  let productVolume = pickString(['productVolume', 'product_volume', 'volume', 'capacity'], 80);
  const rawDanger = pickFirst(['dangerousGoods', 'dangerous_goods', 'hazmat', 'hazardousMaterials']);
  let dangerousGoods = typeof rawDanger === 'string' && rawDanger.trim() ? normalizeDangerousGoods(rawDanger) : undefined;
  let sellerSku = pickString(['sellerSku', 'seller_sku', 'SellerSku', 'suggestedSku', 'sku'], 60);

  const rawHighlights = pickFirst(['highlights', 'shortDescription', 'short_description', 'bulletPoints', 'bullet_points']);
  let highlights: string[] = [];
  if (Array.isArray(rawHighlights)) {
    highlights = toCleanStringArray(rawHighlights, 10);
  } else if (typeof rawHighlights === 'string' && rawHighlights.trim()) {
    highlights = rawHighlights
      .split(/\r?\n|•/)
      .map((line) => line.replace(/^[-*]\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 10);
  }

  // Fallback: rescue shipping specs or core fields if the model emitted them inside attributeValues
  const attrPairs = normalizeRawAttributePairs(rawAttributeEntries);
  for (const { name, value } of attrPairs) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (packageWeight <= 0 && (slug === 'packageweight' || slug === 'packageweightkg' || slug === 'shippingweight' || slug === 'weight')) {
      packageWeight = parseWeightKg(value);
    } else if (packageLength <= 0 && (slug === 'packagelength' || slug === 'packagelengthcm' || slug === 'length')) {
      packageLength = parseDimensionCm(value);
    } else if (packageWidth <= 0 && (slug === 'packagewidth' || slug === 'packagewidthcm' || slug === 'width')) {
      packageWidth = parseDimensionCm(value);
    } else if (packageHeight <= 0 && (slug === 'packageheight' || slug === 'packageheightcm' || slug === 'height')) {
      packageHeight = parseDimensionCm(value);
    } else if (
      (packageLength <= 0 || packageWidth <= 0 || packageHeight <= 0) &&
      (slug === 'packagedimensions' || slug === 'dimensions' || slug === 'packagesize')
    ) {
      const dims = parseCombinedDimensionsCm(value);
      if (dims) {
        if (packageLength <= 0 && dims.length > 0) packageLength = dims.length;
        if (packageWidth <= 0 && dims.width > 0) packageWidth = dims.width;
        if (packageHeight <= 0 && dims.height > 0) packageHeight = dims.height;
      }
    } else if (!urduName && (slug === 'nameur' || slug === 'urduname') && typeof value === 'string' && value.trim()) {
      urduName = value.trim().slice(0, 250);
    } else if (!brand && slug === 'brand' && typeof value === 'string' && value.trim()) {
      brand = value.trim().slice(0, 120);
    } else if (!productVolume && (slug === 'productvolume' || slug === 'volume') && typeof value === 'string' && value.trim()) {
      productVolume = value.trim().slice(0, 80);
    } else if (!dangerousGoods && (slug === 'dangerousgoods' || slug === 'hazmat') && typeof value === 'string' && value.trim()) {
      dangerousGoods = normalizeDangerousGoods(value);
    } else if (!sellerSku && slug === 'sellersku' && typeof value === 'string' && value.trim()) {
      sellerSku = value.trim().slice(0, 60);
    } else if (!listingTitle && slug === 'name' && typeof value === 'string' && value.trim()) {
      listingTitle = value.trim().slice(0, 300);
    } else if (!description && slug === 'description' && typeof value === 'string' && value.trim()) {
      description = value.trim().slice(0, 10_000);
    }
  }

  return {
    listingTitle,
    urduName,
    brand,
    description,
    highlights,
    packageWeight: packageWeight > 0 ? packageWeight : undefined,
    packageLength: packageLength > 0 ? packageLength : undefined,
    packageWidth: packageWidth > 0 ? packageWidth : undefined,
    packageHeight: packageHeight > 0 ? packageHeight : undefined,
    productVolume,
    dangerousGoods,
    sellerSku,
  };
}

const UNIVERSAL_CONTENT_PROFILE: AdapterContentProfile = {
  titleMaxLength: 200,
  maxBulletPoints: 6,
  maxTags: 12,
  descriptionFormat: 'plain_and_bullets',
  styleGuidelines:
    'Write a clean, marketplace-neutral product title, clear description, and scannable selling points suitable for multi-channel syndication.',
  complianceNotes:
    'State accurate facts from images, user input, and verified web search results. Do not invent certifications.',
};

const SYSTEM_INSTRUCTION = `You are a thorough, accurate multi-marketplace e-commerce catalog analyst and senior SEO copywriter (with deep expertise in Daraz Pakistan).
RULES:
1. Inspect every uploaded product image carefully (brand markings, model numbers, color, finish, ports/buttons, visible packaging text, quantity, shape, and likely materials).
2. MANDATORY WEB SEARCH FIRST: When Google Search is available, ALWAYS search the web BEFORE asking the user for any missing info. Look up the identified product's official specifications, authentic materials, features, color options, box contents, brand, package weight (in kg), package dimensions (length/width/height in cm), volume/capacity (if applicable), dangerous goods status (battery, flammable material, or liquid), and high-intent buyer search terms. Mark web-verified specs with source "web_search".
3. WRITE HIGH-CONVERTING SEO-FRIENDLY COPY: Generate a natural, keyword-rich, clickable SEO title (front-loading brand, product type, model, and key selling trait), natural Urdu script name in urduName, structured and persuasive SEO product description (overview hook, key benefits, verified specs, and box contents — no spammy keyword stuffing), crisp benefit-led highlights & key features, high-intent searchKeywords, and descriptive SEO-friendly imageAltTexts.
4. Fill EVERY requested listing field completely so the seller does not have to leave Daraz required fields blank. If exact retail box weight/dimensions are not listed online, provide a realistic shipping-parcel estimate for that exact product type and add one concise item in missingInfoQuestions asking the seller to confirm exact packed weight/dimensions on a scale before dispatch.
5. STRICT LAST-RESORT QUESTIONS: ONLY put genuinely unresolved items in missingInfoQuestions AFTER inspecting images AND searching Google Search (e.g., seller's selling price, exact stock count, warranty period, or a truly ambiguous model/variant). Never ask for standard specs already visible in the photo or found online. Keep missingInfoQuestions to at most 6 short questions.
6. NEVER fabricate certifications (FDA, CE, ISO, RoHS, PTA approved, Halal) unless visibly printed or verified.
7. Respect the requested output language for customer-facing copy while ALWAYS providing a natural Urdu translation in urduName (Urdu script) and keeping JSON keys in English.
8. Do NOT invent or assign a catalog category during image analysis — return an empty string "" for suggestedCategory because categories are chosen from the live marketplace dropdown in the Listing Workflow.`;

export interface TargetMarketplacePromptContext {
  marketplaceType: MarketplaceType | 'universal';
  label: string;
  storeName?: string;
  storeId?: string;
  contentProfile?: AdapterContentProfile;
}

export async function analyzeProductImagesWithGemini(params: {
  uid: string;
  imageRefs: string[];
  productTitleHint?: string;
  rawSupplierInfo?: string;
  userNotes?: string;
  brandHint?: string;
  condition?: string;
  sku?: string;
  price?: number;
  cost?: number;
  stockQuantity?: number;
  currency?: string;
  language?: string;
  targetMarketplace?: TargetMarketplacePromptContext;
  targetMarketplaceHint?: string;
}): Promise<AiGeneratedProductAnalysis> {
  const ai = getGeminiClient();
  const outputLanguage = (params.language || 'English').trim() || 'English';
  const imageParts = await loadImageInputParts(params.imageRefs, params.uid, 6);

  const hasTextContext = Boolean(
    params.productTitleHint?.trim() ||
      params.rawSupplierInfo?.trim() ||
      params.userNotes?.trim()
  );

  if (imageParts.length === 0 && !hasTextContext) {
    throw new Error(
      'Provide at least one product image, a basic product title, or raw supplier description for AI analysis.'
    );
  }

  const profile = params.targetMarketplace?.contentProfile || UNIVERSAL_CONTENT_PROFILE;
  const marketplaceLabel =
    params.targetMarketplace?.label ||
    params.targetMarketplaceHint?.trim() ||
    'Universal Multi-Channel Catalog';

  const promptText = [
    'STEP 1 (SEARCH WEB FIRST): Identify the exact product, brand, model number, and visible details from the image(s) and text hints. Immediately run Google Search to retrieve verified official specs, materials, features, box contents, typical packed parcel weight (kg), package dimensions (cm), volume (if applicable), dangerous goods classification, and popular buyer search keywords BEFORE leaving any item for the user.',
    'STEP 2 (SEO-FRIENDLY OUTPUT): Produce natural, high-ranking, buyer-friendly SEO copy using the verified facts and search keywords — never keyword-stuff.',
    'STEP 3 (ASK USER ONLY IF STILL UNKNOWN): Only add a question to missingInfoQuestions if the fact could NOT be found from the images, hints, or Google Search.',
    `Output Language for customer-facing text: ${outputLanguage}`,
    `Uploaded Image Count: ${imageParts.length}`,
    params.productTitleHint ? `Basic Product Title / Name: ${params.productTitleHint}` : '',
    params.brandHint ? `Brand Hint: ${params.brandHint}` : '',
    params.condition ? `Product Condition: ${params.condition}` : '',
    params.sku ? `SKU: ${params.sku}` : '',
    typeof params.price === 'number' && params.price > 0
      ? `Listing Price: ${params.currency || 'PKR'} ${params.price}`.trim()
      : '',
    typeof params.stockQuantity === 'number' ? `Available Quantity: ${params.stockQuantity}` : '',
    params.rawSupplierInfo ? `Raw Supplier Description / Info:\n${params.rawSupplierInfo}` : '',
    params.userNotes ? `Confirmed User Notes & Packaging Facts:\n${params.userNotes}` : '',
    '',
    `Target Store / Marketplace Context: ${marketplaceLabel}${params.targetMarketplace?.storeName ? ` (Store: ${params.targetMarketplace.storeName})` : ''}`,
    `Marketplace Title Max Length: ${profile.titleMaxLength} characters`,
    `Marketplace Max Bullet Points: ${profile.maxBulletPoints}`,
    `Marketplace Max Tags: ${profile.maxTags}`,
    `Marketplace Description Format: ${profile.descriptionFormat}`,
    `Marketplace Style Guidelines: ${profile.styleGuidelines}`,
    '',
    'Required Daraz listing fields to populate:',
    '- title: Clear SEO Product Name.',
    '- urduName: Accurate Urdu Product Name in Urdu script.',
    '- brand: Identified brand name, or "No Brand" if unbranded/generic.',
    '- suggestedSku: Short uppercase alphanumeric Seller SKU (e.g. BRD-ITEM-001) if none was supplied.',
    '- seoDescription: Detailed, factual Product Description.',
    '- highlights: 3 to 6 concise bullet highlights.',
    '- packageWeight: Packed parcel weight in kilograms (e.g. 0.45).',
    '- packageLength, packageWidth, packageHeight: Packed parcel dimensions in centimeters (e.g. 20, 14, 8).',
    '- productVolume: Liquid/container volume if visible or relevant (e.g. "500 ml"), otherwise "".',
    `- dangerousGoods: "None" or comma-separated subset of ${DANGEROUS_GOODS_FLAGS.join(', ')} (e.g. "Battery" for earbuds/power banks/watches, "Flammable,Liquid" for perfumes/aerosols).`,
    '- suggestedCategory: MUST be "" (empty string). Do not assign a category during image analysis.',
    imageParts.length > 0
      ? `- imageAltTexts: Return exactly ${imageParts.length} accurate, descriptive alt text entries in order, one for each uploaded image.`
      : '- imageAltTexts: Return [] since no images were uploaded.',
    '- missingInfoQuestions: Include ONLY questions for facts that could not be verified from the images or Google Search (and briefly flag if packageWeight/dimensions are estimates).',
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string', description: `Concise SEO product title in ${outputLanguage}.` },
      urduName: { type: 'string', description: 'Natural Urdu product name in Urdu script.' },
      brand: { type: 'string', description: 'Brand name, or "No Brand" if generic/unbranded.' },
      suggestedSku: { type: 'string', description: 'Short uppercase alphanumeric seller SKU.' },
      seoDescription: { type: 'string', description: `Detailed factual product description in ${outputLanguage}.` },
      keyFeatures: { type: 'array', items: { type: 'string' } },
      searchKeywords: { type: 'array', items: { type: 'string' } },
      suggestedCategory: { type: 'string', description: 'Leave empty string "".' },
      highlights: { type: 'array', items: { type: 'string' } },
      packageWeight: { type: 'number', description: 'Packed parcel weight in kg (e.g. 0.5).' },
      packageLength: { type: 'number', description: 'Packed parcel length in cm.' },
      packageWidth: { type: 'number', description: 'Packed parcel width in cm.' },
      packageHeight: { type: 'number', description: 'Packed parcel height in cm.' },
      productVolume: { type: 'string', description: 'Optional volume such as "250 ml" or "".' },
      dangerousGoods: {
        type: 'string',
        description: '"None" or comma-separated values from: Battery, Flammable, Liquid.',
      },
      specifications: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            value: { type: 'string' },
            source: { type: 'string', description: 'visual, web_search, or user_provided' },
          },
          required: ['key', 'value', 'source'],
        },
      },
      visibleCharacteristics: { type: 'array', items: { type: 'string' } },
      imageAltTexts: { type: 'array', items: { type: 'string' } },
      marketplaceAdaptation: {
        type: 'object',
        properties: {
          adaptedTitle: { type: 'string' },
          adaptedDescription: { type: 'string' },
          adaptedBullets: { type: 'array', items: { type: 'string' } },
          adaptedTags: { type: 'array', items: { type: 'string' } },
          formattingNotes: { type: 'string' },
        },
        required: [
          'adaptedTitle',
          'adaptedDescription',
          'adaptedBullets',
          'adaptedTags',
          'formattingNotes',
        ],
      },
      missingInfoQuestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            question: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['field', 'question', 'reason'],
        },
      },
    },
    required: [
      'title',
      'urduName',
      'brand',
      'seoDescription',
      'keyFeatures',
      'searchKeywords',
      'suggestedCategory',
      'highlights',
      'packageWeight',
      'packageLength',
      'packageWidth',
      'packageHeight',
      'dangerousGoods',
      'specifications',
      'visibleCharacteristics',
      'imageAltTexts',
      'marketplaceAdaptation',
      'missingInfoQuestions',
    ],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed, webSources } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: true,
    timeoutMs: 30_000,
    totalBudgetMs: 75_000,
    thinkingLevel: 'low',
    logContext: 'analyze-product',
  });

  const parsed = parseLooseGeminiJson<
    Partial<AiGeneratedProductAnalysis> & {
      marketplaceAdaptation?: {
        adaptedTitle?: string;
        adaptedDescription?: string;
        adaptedBullets?: string[];
        adaptedTags?: string[];
        formattingNotes?: string;
      };
    }
  >(text);

  const cleanTitle =
    (typeof parsed.title === 'string' && parsed.title.trim()) ||
    params.productTitleHint?.trim() ||
    'Untitled Product Draft';
  const cleanDescription = typeof parsed.seoDescription === 'string' ? parsed.seoDescription.trim() : '';
  const cleanFeatures = toCleanStringArray(parsed.keyFeatures, 12);
  const cleanKeywords = toCleanStringArray(parsed.searchKeywords, 20);
  const cleanHighlights = toCleanStringArray(parsed.highlights, 10);

  const adaptedRaw = parsed.marketplaceAdaptation;
  const marketplaceAdaptation: MarketplaceContentAdaptation = {
    storeId: params.targetMarketplace?.storeId || '',
    storeName: params.targetMarketplace?.storeName || '',
    marketplaceType: params.targetMarketplace?.marketplaceType || 'universal',
    language: outputLanguage,
    adaptedTitle: (adaptedRaw?.adaptedTitle || cleanTitle).trim(),
    adaptedDescription: (adaptedRaw?.adaptedDescription || cleanDescription).trim(),
    adaptedBullets:
      Array.isArray(adaptedRaw?.adaptedBullets) && adaptedRaw.adaptedBullets.length > 0
        ? toCleanStringArray(adaptedRaw.adaptedBullets, profile.maxBulletPoints)
        : cleanFeatures.slice(0, profile.maxBulletPoints),
    adaptedTags:
      Array.isArray(adaptedRaw?.adaptedTags) && adaptedRaw.adaptedTags.length > 0
        ? toCleanStringArray(adaptedRaw.adaptedTags, profile.maxTags)
        : cleanKeywords.slice(0, profile.maxTags),
    formattingNotes:
      (typeof adaptedRaw?.formattingNotes === 'string' && adaptedRaw.formattingNotes.trim()) ||
      `Adapted for ${marketplaceLabel} (${profile.descriptionFormat}).`,
  };

  const specs = Array.isArray(parsed.specifications)
    ? parsed.specifications
        .filter((s) => s && typeof s.key === 'string' && typeof s.value === 'string' && s.key.trim() && s.value.trim())
        .slice(0, 40)
        .map((s) => ({
          key: s.key.trim(),
          value: s.value.trim(),
          source:
            s.source === 'web_search' || s.source === 'user_provided' || s.source === 'visual'
              ? s.source
              : ('visual' as const),
        }))
    : [];

  const questions = Array.isArray(parsed.missingInfoQuestions)
    ? parsed.missingInfoQuestions
        .filter((q) => q && typeof q.field === 'string' && typeof q.question === 'string' && q.field.trim())
        .slice(0, 6)
        .map((q) => ({
          field: q.field.trim(),
          question: q.question.trim(),
          reason: typeof q.reason === 'string' ? q.reason.trim() : '',
        }))
    : [];

  const rawAltTexts = toCleanStringArray(parsed.imageAltTexts, imageParts.length);
  const paddedAltTexts =
    imageParts.length > 0
      ? imageParts.map((_, idx) => rawAltTexts[idx] || `${cleanTitle} - product photo ${idx + 1}`)
      : [];

  const cleanSku =
    typeof parsed.suggestedSku === 'string'
      ? parsed.suggestedSku
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9_-]/g, '')
          .slice(0, 40)
      : '';

  const extractedShipping = extractListingFieldsFromAiResponse(parsed);

  return {
    title: cleanTitle,
    urduName: typeof parsed.urduName === 'string' ? parsed.urduName.trim() : '',
    brand:
      params.brandHint?.trim() ||
      (typeof parsed.brand === 'string' && parsed.brand.trim() ? parsed.brand.trim() : 'No Brand'),
    suggestedSku: params.sku?.trim() || cleanSku,
    seoDescription: cleanDescription,
    keyFeatures: cleanFeatures,
    searchKeywords: cleanKeywords,
    // Intentionally empty: user asked AI NOT to add a category to catalog during image analysis.
    suggestedCategory: '',
    specifications: specs,
    highlights: cleanHighlights,
    visibleCharacteristics: toCleanStringArray(parsed.visibleCharacteristics, 15),
    imageAltTexts: paddedAltTexts,
    packageWeight: extractedShipping.packageWeight ?? 0,
    packageLength: extractedShipping.packageLength ?? 0,
    packageWidth: extractedShipping.packageWidth ?? 0,
    packageHeight: extractedShipping.packageHeight ?? 0,
    productVolume: typeof parsed.productVolume === 'string' ? parsed.productVolume.trim().slice(0, 80) : '',
    dangerousGoods: normalizeDangerousGoods(parsed.dangerousGoods),
    language: outputLanguage,
    marketplaceAdaptation,
    webSources,
    modelUsed,
    missingInfoQuestions: questions,
  };
}

function normalizeCategoryToken(value: string): string {
  return value.replace(/^["'`\s]+|["'`\s]+$/g, '').trim();
}

export function resolveSelectedCategoryCandidate(
  candidates: MarketplaceCategory[],
  rawCategoryId: unknown
): MarketplaceCategory | null {
  if (candidates.length === 0) return null;
  const raw =
    typeof rawCategoryId === 'string' || typeof rawCategoryId === 'number'
      ? normalizeCategoryToken(String(rawCategoryId))
      : '';
  if (!raw) return null;

  const pipeIdx = raw.indexOf('|');
  const rawIdPart = pipeIdx >= 0 ? normalizeCategoryToken(raw.slice(0, pipeIdx)) : raw;
  const chosenId = rawIdPart.replace(/^id\s*[:#-]\s*/i, '').trim();
  const chosenLabel = pipeIdx >= 0 ? normalizeCategoryToken(raw.slice(pipeIdx + 1)) : raw;
  const idLower = chosenId.toLowerCase();
  const labelLower = chosenLabel.toLowerCase();

  if (chosenId) {
    const byId = candidates.find((c) => String(c.id).trim() === chosenId);
    if (byId) return byId;
    const byIdCi = candidates.find((c) => String(c.id).trim().toLowerCase() === idLower);
    if (byIdCi) return byIdCi;
  }

  const labelNeedles = Array.from(new Set([labelLower, idLower].filter(Boolean)));
  for (const needle of labelNeedles) {
    const exactNameOrPath = candidates.find(
      (c) =>
        c.name.trim().toLowerCase() === needle ||
        (c.path || '').trim().toLowerCase() === needle
    );
    if (exactNameOrPath) return exactNameOrPath;
  }

  if (labelLower.length >= 4) {
    const suffixMatches = candidates
      .filter((c) => {
        const p = (c.path || c.name).trim().toLowerCase();
        return p.endsWith(`> ${labelLower}`) || p.endsWith(labelLower);
      })
      .sort((a, b) => Number(b.leaf !== false) - Number(a.leaf !== false));
    if (suffixMatches.length > 0) return suffixMatches[0];
  }

  return null;
}

export async function selectBestMarketplaceCategoryWithGemini(params: {
  uid: string;
  productTitle: string;
  description?: string;
  brand?: string;
  imageRefs?: string[];
  candidates: MarketplaceCategory[];
  marketplaceLabel: string;
}): Promise<AiSelectCategoryResult> {
  if (params.candidates.length === 0) {
    throw new Error('No marketplace categories were provided to choose from.');
  }

  const normalizedCandidates = params.candidates
    .map((c) => ({
      ...c,
      id: String(c.id ?? '').trim(),
      name: (c.name || '').trim(),
      path: (c.path || c.name || '').trim(),
      leaf: c.leaf !== false,
    }))
    .filter((c) => c.id && c.name);

  if (normalizedCandidates.length === 0) {
    throw new Error('No valid marketplace categories were provided to choose from.');
  }

  const leafCandidates = normalizedCandidates.filter((c) => c.leaf);
  const selectable = (leafCandidates.length > 0 ? leafCandidates : normalizedCandidates).slice(0, 150);

  if (selectable.length === 1) {
    return {
      categoryId: selectable[0].id,
      categoryName: selectable[0].name,
      reason: 'Only one matching category was returned by the marketplace.',
    };
  }

  const ai = getGeminiClient();
  const imageParts = await loadImageInputParts(params.imageRefs || [], params.uid, 1);
  const candidateLines = selectable
    .map((c) => `${c.id} | ${c.path || c.name}`)
    .join('\n');

  const promptText = [
    `Select the SINGLE most accurate, specific ${params.marketplaceLabel} leaf category for this product from the exact list below.`,
    'You MUST return ONLY the exact numeric/string category ID (before the "|" symbol) in categoryId. Never invent a new ID.',
    '',
    `Product Title: ${params.productTitle}`,
    params.brand ? `Brand: ${params.brand}` : '',
    params.description ? `Description: ${params.description.slice(0, 800)}` : '',
    '',
    'Available Marketplace Categories (ID | Full Path):',
    candidateLines,
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      categoryId: { type: 'string', description: 'Exact category ID from the provided list (without the path).' },
      reason: { type: 'string', description: 'One concise sentence explaining why this category fits best.' },
    },
    required: ['categoryId', 'reason'],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction:
      'You are an e-commerce taxonomy classifier. Pick the single most relevant category ID verbatim from the supplied list.',
    schema,
    useGoogleSearch: false,
    timeoutMs: 20_000,
    totalBudgetMs: 45_000,
    thinkingLevel: 'low',
    logContext: 'select-category',
  });

  const parsed = parseLooseGeminiJson<{ categoryId?: string | number; reason?: string }>(text);
  const exact =
    resolveSelectedCategoryCandidate(selectable, parsed.categoryId) ||
    resolveSelectedCategoryCandidate(normalizedCandidates, parsed.categoryId);

  if (!exact) {
    throw new Error('AI returned a category that is not in the marketplace dropdown. Please select one manually or retry.');
  }

  return {
    categoryId: exact.id,
    categoryName: exact.name,
    reason:
      (typeof parsed.reason === 'string' && parsed.reason.trim()) ||
      `Matched "${params.productTitle}" to "${exact.path || exact.name}".`,
    modelUsed,
  };
}

const SAFE_GENERIC_OPTION_RE =
  /^(no brand|no warranty|none|other|not specified|multicolor|universal|standard|yes|no|all|default)$/i;

function selectPromptOptions(options: string[], hintText: string, maxOpts = 50): string[] {
  if (options.length <= maxOpts) return options;
  const tokens = Array.from(
    new Set(
      hintText
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2)
    )
  );
  const scored: Array<{ opt: string; score: number; idx: number }> = [];
  const generics: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    const low = opt.toLowerCase().trim();
    if (SAFE_GENERIC_OPTION_RE.test(low)) {
      generics.push(opt);
      continue;
    }
    let hits = 0;
    for (const t of tokens) {
      if (low.includes(t)) hits += 1;
    }
    if (hits > 0) {
      scored.push({ opt, score: hits, idx: i });
    } else {
      rest.push(opt);
    }
  }
  scored.sort((a, b) => b.score - a.score || a.opt.length - b.opt.length || a.idx - b.idx);
  const genericBudget = Math.min(generics.length, Math.max(4, Math.floor(maxOpts * 0.2)));
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (item: string) => {
    if (out.length >= maxOpts || seen.has(item)) return;
    seen.add(item);
    out.push(item);
  };
  for (const item of scored.slice(0, maxOpts - genericBudget)) push(item.opt);
  for (const g of generics.slice(0, genericBudget)) push(g);
  for (const item of scored) push(item.opt);
  for (const g of generics) push(g);
  for (const r of rest) push(r);
  return out;
}

const CORE_LISTING_ATTR_KEYS_LOWER = new Set([
  'name',
  'description',
  'short_description',
  'brand',
  'sellersku',
  'price',
  'quantity',
  'special_price',
  'package_weight',
  'package_length',
  'package_width',
  'package_height',
]);

const JUNK_TEXT_VALUE_RE =
  /^(?:null|undefined|n\/a|na|none|unknown|not\s+(?:available|applicable|specified|known|provided|found)|tbd|todo|-+|—+|\?+)$/i;

const OPTION_TOKEN_SYNONYMS: Record<string, string[]> = {
  grey: ['gray'],
  gray: ['grey'],
  colour: ['color'],
  color: ['colour'],
  multicolour: ['multicolor'],
  multicolor: ['multicolour'],
  aluminium: ['aluminum'],
  aluminum: ['aluminium'],
  usbc: ['typec'],
  typec: ['usbc'],
  lipo: ['lithium', 'polymer'],
  liion: ['lithium', 'ion'],
  unisex: ['men', 'women', 'both'],
  men: ['mens'],
  mens: ['men'],
  women: ['womens'],
  womens: ['women'],
  kids: ['child', 'children'],
  child: ['kids', 'children'],
  children: ['kids', 'child'],
  wireless: ['bluetooth', 'cordless'],
  bluetooth: ['wireless'],
  waterresistant: ['splashproof'],
  splashproof: ['waterresistant'],
  rechargeable: ['battery'],
};

const OPTION_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'of', 'a', 'an', 'in', 'on', 'to', 'or', 'by']);
const OPTION_NEGATION_RE = /\b(?:no|non|not|without|none|never|free)\b/i;

function normalizeAttrKeySlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizeUnicodeCompact(value: string): string {
  return value.trim().toLowerCase().replace(/[\s\-_.,/\\|()[\]{}:;'"!?]+/g, '');
}

function tokenizeOption(value: string): Set<string> {
  const raw = value
    .toLowerCase()
    .replace(/usb[\s-]*c/g, 'usbc')
    .replace(/type[\s-]*c/g, 'typec')
    .replace(/li[\s-]*po/g, 'lipo')
    .replace(/li[\s-]*ion/g, 'liion')
    .replace(/water[\s-]*resistant/g, 'waterresistant')
    .replace(/splash[\s-]*proof/g, 'splashproof')
    .replace(/multi[\s-]*colou?r/g, 'multicolor')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !OPTION_STOPWORDS.has(t));
  const out = new Set<string>(raw);
  for (const tok of raw) {
    const syns = OPTION_TOKEN_SYNONYMS[tok];
    if (syns) {
      for (const s of syns) out.add(s);
    }
  }
  return out;
}

function matchSingleOptionValue(clean: string, options: string[]): string {
  if (!clean) return '';
  const exact = options.find((o) => o === clean);
  if (exact) return exact;
  const low = clean.toLowerCase();
  const ci = options.find((o) => o.trim().toLowerCase() === low);
  if (ci) return ci;

  // Boolean shorthand for Yes/No select dropdowns
  if (/^(?:true|yes|1|y)$/i.test(low)) {
    const yesOpt = options.find((o) => /^yes$/i.test(o.trim()));
    if (yesOpt) return yesOpt;
  } else if (/^(?:false|no|0|n)$/i.test(low)) {
    const noOpt = options.find((o) => /^no$/i.test(o.trim()));
    if (noOpt) return noOpt;
  }

  // Negated shorthand (e.g. "None" or "No" -> "No Warranty" / "None" when an option matches)
  if (/^(?:none|no|not included|not available|without|n\/a|non[- ]?applicable)$/i.test(low)) {
    const exactNone = options.find((o) => /^(?:none|no|no warranty|not applicable|no brand)$/i.test(o.trim()));
    if (exactNone) return exactNone;
    const negatedOpts = options.filter((o) => OPTION_NEGATION_RE.test(o.trim().toLowerCase()));
    if (negatedOpts.length === 1) return negatedOpts[0];
  }

  const slug = normalizeAttrKeySlug(clean);
  if (slug.length >= 2) {
    const bySlug = options.find((o) => normalizeAttrKeySlug(o) === slug);
    if (bySlug) return bySlug;
  } else {
    // Non-ASCII (e.g. Urdu) exact match ignoring spacing/punctuation
    const uni = normalizeUnicodeCompact(clean);
    if (uni.length >= 1) {
      const byUni = options.find((o) => normalizeUnicodeCompact(o) === uni);
      if (byUni) return byUni;
    }
  }
  const cleanNeg = OPTION_NEGATION_RE.test(low);
  if (low.length >= 2) {
    const partials = options.filter((o) => {
      const oLow = o.trim().toLowerCase();
      if (oLow.length < 2) return false;
      if (OPTION_NEGATION_RE.test(oLow) !== cleanNeg) return false;
      return oLow.includes(low) || low.includes(oLow);
    });
    if (partials.length > 0) {
      partials.sort((a, b) => Math.abs(a.length - clean.length) - Math.abs(b.length - clean.length));
      return partials[0];
    }
  }

  // Token-overlap / synonym match (guarded against flipping negation such as "No Warranty" vs "Brand Warranty")
  const cleanTokens = tokenizeOption(clean);
  if (cleanTokens.size === 0) return '';
  let bestOpt = '';
  let bestScore = 0;
  let bestLenDiff = Number.POSITIVE_INFINITY;
  for (const opt of options) {
    const oLow = opt.trim().toLowerCase();
    if (OPTION_NEGATION_RE.test(oLow) !== cleanNeg) continue;
    const optTokens = tokenizeOption(opt);
    if (optTokens.size === 0) continue;
    let overlap = 0;
    let maxTokLen = 0;
    for (const t of cleanTokens) {
      if (optTokens.has(t)) {
        overlap += 1;
        if (t.length > maxTokLen) maxTokLen = t.length;
      }
    }
    if (overlap === 0) continue;
    const unionSize = new Set([...cleanTokens, ...optTokens]).size;
    const ratio = overlap / unionSize;
    const qualifies = overlap >= 2 || (overlap === 1 && ratio >= 0.5 && maxTokLen >= 4);
    if (!qualifies) continue;
    const score = overlap + ratio;
    const lenDiff = Math.abs(opt.length - clean.length);
    if (score > bestScore || (score === bestScore && lenDiff < bestLenDiff)) {
      bestScore = score;
      bestLenDiff = lenDiff;
      bestOpt = opt;
    }
  }
  return bestOpt;
}

function matchAllowedOption(rawValue: string, options: string[], isRequired: boolean): string {
  const clean = rawValue.trim();
  if (clean) {
    const direct = matchSingleOptionValue(clean, options);
    if (direct) return direct;
    const segments = clean.split(/[,;/|]+/).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const segMatch = matchSingleOptionValue(seg, options);
      if (segMatch) return segMatch;
    }
  }
  if (isRequired) {
    const safeDefault = options.find((o) =>
      /^(no brand|no warranty|none|other|not specified|multicolor)$/i.test(o.trim())
    );
    return safeDefault || '';
  }
  return '';
}

function parseNumericAttributeValue(spec: MarketplaceAttribute, rawStr: string): number | null {
  const clean = rawStr.trim();
  if (!clean || JUNK_TEXT_VALUE_RE.test(clean)) return null;
  const specHint = `${spec.name} ${spec.label}`.toLowerCase();
  const normalized = clean.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');

  if (/\((?:kg|kilograms?)\)|\bkg\b|_kg\b/i.test(specHint) && WEIGHT_UNIT_RE.test(normalized)) {
    const kg = parseWeightKg(normalized);
    if (kg > 0) return kg;
  } else if (/\((?:g|gms?|grams?)\)|\bgrams?\b|_g\b/i.test(specHint) && WEIGHT_UNIT_RE.test(normalized)) {
    const kg = parseWeightKg(normalized);
    if (kg > 0) return Math.round(kg * 1000 * 100) / 100;
  } else if (/\((?:cm|centimet(?:er|re)s?)\)|\bcm\b|_cm\b/i.test(specHint) && DIM_UNIT_RE.test(normalized)) {
    const cm = parseDimensionCm(normalized);
    if (cm > 0) return cm;
  } else if (/\((?:mm|millimet(?:er|re)s?)\)|\bmm\b|_mm\b/i.test(specHint) && DIM_UNIT_RE.test(normalized)) {
    const cm = parseDimensionCm(normalized);
    if (cm > 0) return Math.round(cm * 10 * 100) / 100;
  }

  const directNum = Number(normalized);
  if (normalized && Number.isFinite(directNum)) {
    return directNum;
  }
  const match = normalized.match(/-?\d+(?:\.\d+)?/);
  const extracted = match ? Number(match[0]) : NaN;
  return Number.isFinite(extracted) ? extracted : null;
}

export function mapAiAttributeValuesToSpecs(
  attributes: MarketplaceAttribute[],
  rawEntries: unknown
): Record<string, string | number | boolean> {
  const byExactName = new Map<string, MarketplaceAttribute>();
  const byLowerName = new Map<string, MarketplaceAttribute>();
  const byLowerLabel = new Map<string, MarketplaceAttribute>();
  const bySlug = new Map<string, MarketplaceAttribute>();

  for (const attr of attributes) {
    const trimmedName = (attr.name || '').trim();
    if (!trimmedName) continue;
    byExactName.set(trimmedName, attr);
    const lowName = trimmedName.toLowerCase();
    if (!byLowerName.has(lowName)) byLowerName.set(lowName, attr);
    const lowLabel = (attr.label || '').trim().toLowerCase();
    if (lowLabel && !byLowerLabel.has(lowLabel)) byLowerLabel.set(lowLabel, attr);
    const nameSlug = normalizeAttrKeySlug(trimmedName);
    if (nameSlug && !bySlug.has(nameSlug)) bySlug.set(nameSlug, attr);
    const labelSlug = normalizeAttrKeySlug(attr.label || '');
    if (labelSlug && !bySlug.has(labelSlug)) bySlug.set(labelSlug, attr);
  }

  const mappedAttributes: Record<string, string | number | boolean> = {};
  const pairs = normalizeRawAttributePairs(rawEntries);

  for (const { name: keyTrim, value: rawValue } of pairs) {
    const keyLower = keyTrim.toLowerCase();
    const spec =
      byExactName.get(keyTrim) ||
      byLowerName.get(keyLower) ||
      byLowerLabel.get(keyLower) ||
      bySlug.get(normalizeAttrKeySlug(keyTrim));
    if (!spec) continue;

    const rawValues = Array.isArray(rawValue)
      ? rawValue.map((v) => (v === undefined || v === null ? '' : String(v).trim())).filter(Boolean)
      : rawValue === undefined || rawValue === null
        ? []
        : [String(rawValue).trim()].filter(Boolean);
    const rawStr = rawValues.join(', ');

    if (spec.inputType === 'boolean') {
      if (/^(?:true|yes|1|y|supported|included|available|enabled)$/i.test(rawStr)) {
        mappedAttributes[spec.name] = true;
      } else if (/^(?:false|no|0|n|not supported|not included|unavailable|disabled|none)$/i.test(rawStr)) {
        mappedAttributes[spec.name] = false;
      }
    } else if (spec.inputType === 'number') {
      const parsedNum = parseNumericAttributeValue(spec, rawStr);
      if (parsedNum !== null) {
        mappedAttributes[spec.name] = parsedNum;
      }
    } else if (spec.inputType === 'select' && Array.isArray(spec.options) && spec.options.length > 0) {
      let matched = matchAllowedOption(rawStr, spec.options, false);
      if (!matched && rawValues.length > 1) {
        for (const candidateVal of rawValues) {
          matched = matchAllowedOption(candidateVal, spec.options, false);
          if (matched) break;
        }
      }
      if (!matched && spec.required) {
        matched = matchAllowedOption(rawStr, spec.options, true);
      }
      if (matched) {
        mappedAttributes[spec.name] = matched;
      }
    } else if (rawStr && !JUNK_TEXT_VALUE_RE.test(rawStr)) {
      mappedAttributes[spec.name] = rawStr.slice(0, 500);
    }
  }

  return mappedAttributes;
}

function formatCompactAttributeLine(attr: MarketplaceAttribute, hintText: string): string {
  const maxOpts = attr.required ? 40 : 20;
  const tag = attr.required ? 'REQUIRED' : 'optional';
  const base = `- ${attr.name} ("${attr.label}") [${tag}, ${attr.inputType}]`;
  if (!Array.isArray(attr.options) || attr.options.length === 0) return base;
  const picked = selectPromptOptions(attr.options, hintText, maxOpts);
  const more = attr.options.length > picked.length ? ` (+${attr.options.length - picked.length} more)` : '';
  return `${base} options: ${picked.join(' | ')}${more}`;
}

const PLACEHOLDER_EXISTING_RE =
  /^(?:null|undefined|n\/a|na|unknown|not\s+(?:available|applicable|specified|known|provided|found)|tbd|todo|-+|—+|\?+)$/i;

function hasScalarValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  const trimmed = String(value).trim();
  return trimmed !== '' && !PLACEHOLDER_EXISTING_RE.test(trimmed);
}

function hasValidExistingAttrValue(attr: MarketplaceAttribute, value: unknown): boolean {
  if (!hasScalarValue(value)) return false;
  if (attr.inputType === 'select' && Array.isArray(attr.options) && attr.options.length > 0) {
    return attr.options.includes(String(value).trim());
  }
  return true;
}

export async function fillMarketplaceListingFieldsWithGemini(params: {
  uid: string;
  product: Pick<
    UniversalProduct,
    'name' | 'description' | 'brand' | 'sku' | 'price' | 'currency' | 'stockQuantity' | 'weight' | 'dimensions' | 'attributes'
  > & {
    aiMetadata?: {
      highlights?: string[];
      keyFeatures?: string[];
      visibleCharacteristics?: string[];
      searchKeywords?: string[];
      rawSupplierInfo?: string;
    };
  };
  imageRefs?: string[];
  categoryName: string;
  attributes: MarketplaceAttribute[];
  marketplaceLabel: string;
  existingValues?: Record<string, string | number | boolean>;
}): Promise<AiFillListingFieldsResult> {
  // Keep total wall-clock work comfortably under Render's 100s HTTP proxy timeout.
  const deadlineMs = Date.now() + 70_000;
  const meta = params.product.aiMetadata;
  const prodAttrs = params.product.attributes || {};
  const existingValues = params.existingValues || {};

  const descTrimmed = (params.product.description || '').trim();
  const hasRichContext =
    descTrimmed.length >= 80 ||
    (meta?.highlights?.length || 0) >= 2 ||
    (meta?.keyFeatures?.length || 0) >= 2 ||
    (meta?.rawSupplierInfo || '').trim().length >= 80 ||
    Object.keys(prodAttrs).length >= 3;

  const currentWeightKg = parseWeightKg(params.product.weight);
  const dimUnit = params.product.dimensions?.unit || 'cm';
  const currentLengthCm = parseDimensionCm(
    params.product.dimensions?.length ? `${params.product.dimensions.length} ${dimUnit}` : 0
  );
  const currentWidthCm = parseDimensionCm(
    params.product.dimensions?.width ? `${params.product.dimensions.width} ${dimUnit}` : 0
  );
  const currentHeightCm = parseDimensionCm(
    params.product.dimensions?.height ? `${params.product.dimensions.height} ${dimUnit}` : 0
  );

  const existingBrand = (params.product.brand || '').trim();
  const existingSku = (params.product.sku || '').trim();
  const existingUrdu =
    (typeof prodAttrs.urduName === 'string' && prodAttrs.urduName.trim()) ||
    (typeof existingValues.name_ur === 'string' && existingValues.name_ur.trim()) ||
    '';
  const existingDanger =
    typeof prodAttrs.dangerousGoods === 'string' ? prodAttrs.dangerousGoods.trim() : '';

  const needWeightInitial = currentWeightKg <= 0;
  const needLengthInitial = currentLengthCm <= 0;
  const needWidthInitial = currentWidthCm <= 0;
  const needHeightInitial = currentHeightCm <= 0;
  const needUrduInitial = !existingUrdu;
  const needBrandInitial = !existingBrand;
  const needSkuInitial = !existingSku;
  const needDescInitial = descTrimmed.length < 20;
  const needHighlightsInitial = (meta?.highlights?.length || 0) < 2;
  const needTitleInitial = !params.product.name.trim();
  const needDangerInitial = !existingDanger;

  const allTargetAttrs = params.attributes
    .filter((attr) => !CORE_LISTING_ATTR_KEYS_LOWER.has(attr.name.trim().toLowerCase()))
    .sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)))
    .slice(0, 100);

  const unfilledAttrs = allTargetAttrs
    .filter((attr) => !hasValidExistingAttrValue(attr, existingValues[attr.name]))
    .slice(0, 80);

  const missingCoreKeys: string[] = [
    ...(needWeightInitial ? ['packageWeight'] : []),
    ...(needLengthInitial ? ['packageLength'] : []),
    ...(needWidthInitial ? ['packageWidth'] : []),
    ...(needHeightInitial ? ['packageHeight'] : []),
    ...(needTitleInitial ? ['listingTitle'] : []),
    ...(needUrduInitial ? ['urduName'] : []),
    ...(needBrandInitial ? ['brand'] : []),
    ...(needSkuInitial ? ['sellerSku'] : []),
    ...(needDescInitial ? ['description'] : []),
    ...(needHighlightsInitial ? ['highlights'] : []),
    ...(needDangerInitial ? ['dangerousGoods'] : []),
  ];

  if (unfilledAttrs.length === 0 && missingCoreKeys.length === 0) {
    return {
      mappedAttributes: {},
      listingFields: {
        dangerousGoods: normalizeDangerousGoods(existingDanger || 'None'),
      },
      webSources: [],
      modelUsed: '',
    };
  }

  const ai = getGeminiClient();
  const imageParts = await loadImageInputParts(
    params.imageRefs || [],
    params.uid,
    hasRichContext ? 2 : 3
  );

  const hintText = [
    params.product.name,
    params.product.brand,
    params.categoryName,
    descTrimmed,
    ...(meta?.highlights || []),
    ...(meta?.keyFeatures || []),
    ...(meta?.visibleCharacteristics || []),
    ...(meta?.searchKeywords || []),
    meta?.rawSupplierInfo || '',
    JSON.stringify(prodAttrs),
    JSON.stringify(existingValues),
  ]
    .filter(Boolean)
    .join(' ');

  const attrLines = unfilledAttrs.map((attr) => formatCompactAttributeLine(attr, hintText));
  const hasAllDims = !needLengthInitial && !needWidthInitial && !needHeightInitial;

  const productContextLines = [
    `Selected Category: ${params.categoryName}`,
    `Product Name: ${params.product.name}`,
    `Brand: ${existingBrand || 'MISSING — provide detected brand or "No Brand"'}`,
    `SKU: ${existingSku || 'MISSING — generate a short uppercase alphanumeric sellerSku (e.g. BRD-ITEM-001)'}`,
    params.product.price ? `Price: ${params.product.currency || 'PKR'} ${params.product.price}` : '',
    existingUrdu ? `Urdu Name (already filled — do not repeat): ${existingUrdu}` : 'Urdu Name: MISSING — provide natural Urdu script.',
    !needWeightInitial
      ? `Package Weight (kg, already filled): ${currentWeightKg}`
      : 'Package Weight (kg): MISSING — MUST return a realistic packed shipping parcel weight in kg (plain number > 0, NEVER 0).',
    hasAllDims
      ? `Package Dimensions (cm, already filled): ${currentLengthCm} x ${currentWidthCm} x ${currentHeightCm}`
      : `Package Dimensions (cm): MISSING (L=${currentLengthCm || 'missing'}, W=${currentWidthCm || 'missing'}, H=${currentHeightCm || 'missing'}) — MUST return realistic packed shipping-box packageLength, packageWidth, packageHeight in cm (plain numbers > 0, NEVER 0).`,
    descTrimmed ? `Description${needDescInitial ? '' : ' (already filled — do NOT repeat in listingFields)'}:\n${descTrimmed.slice(0, 2200)}` : '',
    meta?.highlights?.length ? `Highlights${needHighlightsInitial ? '' : ' (already filled — do NOT repeat)'}: ${JSON.stringify(meta.highlights)}` : '',
    meta?.keyFeatures?.length ? `Key Features: ${JSON.stringify(meta.keyFeatures)}` : '',
    meta?.visibleCharacteristics?.length
      ? `Visible Characteristics: ${JSON.stringify(meta.visibleCharacteristics)}`
      : '',
    meta?.searchKeywords?.length ? `Search Keywords: ${JSON.stringify(meta.searchKeywords)}` : '',
    meta?.rawSupplierInfo?.trim()
      ? `Raw Supplier Info:\n${meta.rawSupplierInfo.trim().slice(0, 2500)}`
      : '',
    Object.keys(prodAttrs).length > 0
      ? `Existing Product Attributes: ${JSON.stringify(prodAttrs).slice(0, 1800)}`
      : '',
    Object.keys(existingValues).length > 0
      ? `Already-Filled Form Values: ${JSON.stringify(existingValues).slice(0, 1500)}`
      : '',
  ].filter(Boolean);

  const shouldUseSearch = !hasRichContext;
  const promptText = [
    `Fill the MAXIMUM POSSIBLE accurate ${params.marketplaceLabel} listing fields and category attributes for the product below.`,
    shouldUseSearch
      ? 'Inspect ALL attached images carefully (including labels/packaging) AND use Google Search to look up official specs.'
      : 'Use the attached images and the product details below (do not skip obvious attributes).',
    '',
    'CRITICAL RULES:',
    missingCoreKeys.length > 0
      ? `1. In "listingFields", fill ALL missing fields: ${missingCoreKeys.join(', ')}. Omit already-filled long fields (like description, listingTitle, highlights) so your output stays focused on "attributeValues".`
      : '1. Core listing fields are already filled — keep "listingFields" minimal (e.g. `{}`) and spend your output budget filling "attributeValues".',
    '2. Whenever packageWeight (kg) or packageLength/packageWidth/packageHeight (cm) are missing, return realistic PACKED shipping parcel numbers strictly > 0 (estimate from product type if exact retail box specs are unknown; NEVER 0 or null).',
    '3. MAXIMUM ATTRIBUTE COVERAGE: In "attributeValues", fill 100% of [REQUIRED] attributes AND as many [optional] attributes as can be accurately inferred (color, material, model, power/connectivity, compatible model, gender/age group, occasion, pattern, warranty type, what is in the box, pack size, capacity, features).',
    '4. For each entry in "attributeValues", set "name" to the EXACT key before ("Label") — NOT the label. When "options:" are listed, pick an EXACT option string from that list. Do NOT emit "N/A", "Unknown", or "null".',
    '5. NEVER invent certifications (FDA, CE, ISO, RoHS, PTA approved, Halal) unless visibly printed or verified.',
    '',
    ...productContextLines,
    '',
    attrLines.length > 0
      ? `Unfilled Marketplace Category Attributes (${attrLines.length} total — fill every [REQUIRED] and maximum possible [optional]):\n${attrLines.join('\n')}`
      : 'All extra category attributes are already filled — focus on the missing listingFields above.',
  ].join('\n');

  const schema = {
    type: 'object',
    properties: {
      listingFields: {
        type: 'object',
        description: 'Missing core listing & shipping parcel fields only.',
        properties: {
          packageWeight: { type: 'number', description: 'Packed shipping parcel weight in kg (strictly > 0).' },
          packageLength: { type: 'number', description: 'Packed shipping parcel length in cm (strictly > 0).' },
          packageWidth: { type: 'number', description: 'Packed shipping parcel width in cm (strictly > 0).' },
          packageHeight: { type: 'number', description: 'Packed shipping parcel height in cm (strictly > 0).' },
          listingTitle: { type: 'string' },
          urduName: { type: 'string', description: 'Natural product name in Urdu script.' },
          brand: { type: 'string', description: 'Brand name or "No Brand".' },
          sellerSku: { type: 'string', description: 'Short uppercase alphanumeric seller SKU.' },
          description: { type: 'string' },
          highlights: { type: 'array', items: { type: 'string' } },
          productVolume: { type: 'string', description: 'Liquid/container volume (e.g. "500 ml") or "".' },
          dangerousGoods: {
            type: 'string',
            description: '"None" or comma-separated subset of: Battery, Flammable, Liquid.',
          },
        },
        ...(missingCoreKeys.length > 0 ? { required: missingCoreKeys } : {}),
      },
      attributeValues: {
        type: 'array',
        description: 'One entry per filled marketplace category attribute (all required + maximum possible optional).',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Exact attribute key (before the label).' },
            value: { type: 'string', description: 'Exact option string when options are provided, otherwise concise factual value.' },
          },
          required: ['name', 'value'],
        },
      },
    },
    required: ['listingFields', 'attributeValues'],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const pass1BudgetMs = Math.max(15_000, Math.min(48_000, deadlineMs - Date.now() - 18_000));
  const { text, modelUsed, webSources } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction:
      'You are a senior Daraz Pakistan & multi-marketplace catalog specialist. Populate any missing packed shipping weight (kg) and length/width/height (cm) as strictly positive numbers, fill every required attribute using exact allowed dropdown options, and fill the maximum possible number of accurate optional attributes without repeating already-filled descriptions or inventing certifications.',
    schema,
    useGoogleSearch: shouldUseSearch,
    timeoutMs: 32_000,
    totalBudgetMs: pass1BudgetMs,
    thinkingLevel: 'low',
    logContext: 'fill-listing',
  });

  let finalModelUsed = modelUsed;
  const parsed = parseLooseGeminiJson<Record<string, unknown>>(text);
  const rawAttrEntries = extractRawAttributeEntries(parsed);
  const mappedAttributes = mapAiAttributeValuesToSpecs(params.attributes, rawAttrEntries);
  const listingFields = extractListingFieldsFromAiResponse(parsed, rawAttrEntries);

  // Single bounded follow-up pass if mandatory shipping specs, required attributes, or too many attributes remain blank
  const needWeight = needWeightInitial && !(listingFields.packageWeight && listingFields.packageWeight > 0);
  const needLength = needLengthInitial && !(listingFields.packageLength && listingFields.packageLength > 0);
  const needWidth = needWidthInitial && !(listingFields.packageWidth && listingFields.packageWidth > 0);
  const needHeight = needHeightInitial && !(listingFields.packageHeight && listingFields.packageHeight > 0);
  const missingShipping = needWeight || needLength || needWidth || needHeight;

  const isAttrFilled = (attr: MarketplaceAttribute): boolean =>
    hasScalarValue(mappedAttributes[attr.name]) || hasValidExistingAttrValue(attr, existingValues[attr.name]);

  const missingRequired = unfilledAttrs.filter((a) => a.required && !isAttrFilled(a));
  const missingOptional = unfilledAttrs.filter((a) => !a.required && !isAttrFilled(a));
  const newlyFilledCount = unfilledAttrs.length - missingRequired.length - missingOptional.length;
  const lowOptionalCoverage =
    unfilledAttrs.length >= 4 &&
    newlyFilledCount < Math.min(8, Math.ceil(unfilledAttrs.length * 0.4));

  const remainingForRetryMs = deadlineMs - Date.now();
  if (
    remainingForRetryMs >= 14_000 &&
    (missingShipping || missingRequired.length > 0 || lowOptionalCoverage)
  ) {
    try {
      const retryAttrs = [
        ...missingRequired,
        ...missingOptional.slice(0, Math.max(0, 40 - missingRequired.length)),
      ];
      const retryAttrLines = retryAttrs.map((attr) => formatCompactAttributeLine(attr, hintText));
      const missingDimLabels = [
        needWeight ? 'packageWeight (kg, strictly > 0)' : '',
        needLength ? 'packageLength (cm, strictly > 0)' : '',
        needWidth ? 'packageWidth (cm, strictly > 0)' : '',
        needHeight ? 'packageHeight (cm, strictly > 0)' : '',
      ].filter(Boolean);

      const retryPrompt = [
        'Complete ONLY the missing shipping fields and category attributes listed below for this product.',
        `Product: ${params.product.name}${existingBrand ? ` (${existingBrand})` : ''}`,
        `Category: ${params.categoryName}`,
        descTrimmed ? `Summary: ${descTrimmed.slice(0, 1200)}` : '',
        meta?.highlights?.length ? `Highlights: ${meta.highlights.slice(0, 6).join(' | ')}` : '',
        '',
        missingDimLabels.length > 0
          ? `MISSING SHIPPING PARCEL FIELDS (MUST return realistic positive numbers for a packed shipping parcel — NEVER 0 or null): ${missingDimLabels.join(', ')}`
          : '',
        retryAttrLines.length > 0
          ? `MISSING ATTRIBUTES (fill EVERY [REQUIRED] and as many accurate [optional] as possible; use exact option strings):\n${retryAttrLines.join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const retrySchema = {
        type: 'object',
        properties: {
          packageWeight: { type: 'number', description: 'Packed shipping parcel weight in kg (strictly > 0).' },
          packageLength: { type: 'number', description: 'Packed shipping parcel length in cm (strictly > 0).' },
          packageWidth: { type: 'number', description: 'Packed shipping parcel width in cm (strictly > 0).' },
          packageHeight: { type: 'number', description: 'Packed shipping parcel height in cm (strictly > 0).' },
          attributeValues: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                value: { type: 'string' },
              },
              required: ['name', 'value'],
            },
          },
        },
        required: [
          ...(missingDimLabels.length > 0
            ? ['packageWeight', 'packageLength', 'packageWidth', 'packageHeight']
            : []),
          'attributeValues',
        ],
      };

      const retryInput: InteractionInputPart[] = [
        ...imageParts.slice(0, 1),
        { type: 'text', text: retryPrompt },
      ];
      const retryOut = await runJsonInteractionWithFallback(ai, {
        input: retryInput,
        systemInstruction:
          'You are completing missing Daraz listing fields. Always give realistic positive packed shipping weight (kg) and dimensions (cm) when requested (never 0), and return exact allowed dropdown options for category attributes.',
        schema: retrySchema,
        useGoogleSearch: false,
        timeoutMs: Math.min(25_000, remainingForRetryMs - 2_000),
        totalBudgetMs: remainingForRetryMs - 1_500,
        thinkingLevel: 'low',
        logContext: 'fill-listing-retry',
      });

      finalModelUsed = retryOut.modelUsed || finalModelUsed;
      const retryParsed = parseLooseGeminiJson<Record<string, unknown>>(retryOut.text);
      const retryRawAttrs = extractRawAttributeEntries(retryParsed);
      const retryFields = extractListingFieldsFromAiResponse(retryParsed, retryRawAttrs);

      if (!listingFields.packageWeight && retryFields.packageWeight) listingFields.packageWeight = retryFields.packageWeight;
      if (!listingFields.packageLength && retryFields.packageLength) listingFields.packageLength = retryFields.packageLength;
      if (!listingFields.packageWidth && retryFields.packageWidth) listingFields.packageWidth = retryFields.packageWidth;
      if (!listingFields.packageHeight && retryFields.packageHeight) listingFields.packageHeight = retryFields.packageHeight;
      if (!listingFields.urduName && retryFields.urduName) listingFields.urduName = retryFields.urduName;
      if (!listingFields.brand && retryFields.brand) listingFields.brand = retryFields.brand;
      if (!listingFields.productVolume && retryFields.productVolume) listingFields.productVolume = retryFields.productVolume;
      if (!listingFields.dangerousGoods && retryFields.dangerousGoods) listingFields.dangerousGoods = retryFields.dangerousGoods;
      if (!listingFields.sellerSku && retryFields.sellerSku) listingFields.sellerSku = retryFields.sellerSku;

      const retryMapped = mapAiAttributeValuesToSpecs(retryAttrs, retryRawAttrs);
      for (const [k, v] of Object.entries(retryMapped)) {
        if (!hasScalarValue(mappedAttributes[k])) {
          mappedAttributes[k] = v;
        }
      }
    } catch (retryErr) {
      const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      console.warn(`AI fill follow-up pass skipped after error: ${msg.slice(0, 180)}`);
    }
  }

  return {
    mappedAttributes,
    listingFields: {
      ...listingFields,
      dangerousGoods: listingFields.dangerousGoods ?? 'None',
    },
    webSources,
    modelUsed: finalModelUsed,
  };
}

export async function refineUserSuggestionsWithGemini(params: {
  uid: string;
  mode: 'refine' | 'research';
  language?: string;
  imageRefs?: string[];
  targetMarketplace?: TargetMarketplacePromptContext;
  draft: {
    title: string;
    urduName?: string;
    brand?: string;
    sku?: string;
    condition?: string;
    seoDescription?: string;
    keyFeatures: string[];
    highlights: string[];
    searchKeywords: string[];
    packageWeight?: number;
    packageLength?: number;
    packageWidth?: number;
    packageHeight?: number;
    productVolume?: string;
    dangerousGoods?: string;
    specifications: Array<{ key: string; value: string; source?: string }>;
  };
  missingQuestions: Array<{ field: string; question: string; reason: string }>;
  userAnswers: Record<string, string>;
  additionalSuggestion?: string;
}): Promise<AiRefineSuggestionsResult> {
  const ai = getGeminiClient();
  const outputLanguage = (params.language || 'English').trim() || 'English';
  const imageParts = await loadImageInputParts(params.imageRefs || [], params.uid, 2);
  const profile = params.targetMarketplace?.contentProfile || UNIVERSAL_CONTENT_PROFILE;
  const marketplaceLabel = params.targetMarketplace?.label || 'Universal Multi-Channel Catalog';

  const answeredEntries = Object.entries(params.userAnswers)
    .map(([field, ans]) => [field.trim(), ans.trim()] as const)
    .filter(([field, ans]) => field.length > 0 && ans.length > 0);
  const cleanSuggestion = (params.additionalSuggestion || '').trim();

  const promptLines =
    params.mode === 'research'
      ? [
          'MODE: WEB RESEARCH FOR MISSING DETAILS.',
          'Use Google Search to actively look up the product below and answer as many of the remaining missingQuestions as possible using verified online sources.',
          'For every question you find a verified answer for, record it in resolvedFromWeb, update the relevant structured field (brand, packageWeight in kg, packageLength/Width/Height in cm, productVolume, dangerousGoods, condition) and specifications (with source "web_search"), and REMOVE that question from remainingQuestions.',
          'Then refresh the listing copy (title, urduName, seoDescription, keyFeatures, highlights, searchKeywords, imageAltTexts, marketplaceAdaptation) so it naturally integrates the newly verified details in polished, high-converting SEO-friendly language.',
          'Keep ONLY truly unresolved questions (still unknown after web search) inside remainingQuestions (max 6).',
        ]
      : [
          'MODE: REFINE USER SUGGESTIONS INTO SEO-FRIENDLY LISTING COPY.',
          'The seller provided answers/suggestions (possibly in casual English, Urdu, or Roman Urdu).',
          '1. If the seller gave a new brand, model number, or clue — or if any other missingQuestions are still unanswered — use Google Search first to verify and enrich those product details.',
          '2. Rewrite EVERY user answer and the additionalSuggestion into clean, accurate, professional, SEO-friendly phrasing in the requested output language (without inventing false claims or certifications). Record each rewrite in refinedAnswers with field, originalAnswer, and seoValue.',
          '3. Update any matching structured fields accurately when confirmed by the user (e.g. "500 gram" -> packageWeight: 0.5, brand name -> brand, "12x8x4 cm" -> packageLength/Width/Height, "250 ml" -> productVolume, battery/flammable/liquid mentions -> dangerousGoods, condition -> condition).',
          '4. Weave the polished user facts smoothly into title, urduName (natural Urdu script), seoDescription, keyFeatures, highlights, searchKeywords, imageAltTexts, specifications (mark user-provided facts as source "user_provided", web-found as "web_search", keep existing verified specs), and marketplaceAdaptation.',
          '5. Record any previously unanswered question you solved via Google Search in resolvedFromWeb.',
          '6. Keep ONLY questions that remain BOTH unanswered by the user AND unfound via Google Search inside remainingQuestions (max 6). Do NOT invent new catalog categories.',
        ];

  const promptText = [
    ...promptLines,
    '',
    `Output Language: ${outputLanguage}`,
    `Target Marketplace: ${marketplaceLabel}${params.targetMarketplace?.storeName ? ` (Store: ${params.targetMarketplace.storeName})` : ''}`,
    `Title Max Length: ${profile.titleMaxLength} | Max Bullets: ${profile.maxBulletPoints} | Max Tags: ${profile.maxTags}`,
    `Uploaded Image Count Attached: ${imageParts.length}`,
    '',
    'Current Listing Draft:',
    `Title: ${params.draft.title || '(empty)'}`,
    params.draft.urduName ? `Urdu Name: ${params.draft.urduName}` : '',
    params.draft.brand ? `Brand: ${params.draft.brand}` : '',
    params.draft.sku ? `SKU: ${params.draft.sku}` : '',
    params.draft.condition ? `Condition: ${params.draft.condition}` : '',
    params.draft.packageWeight ? `Package Weight (kg): ${params.draft.packageWeight}` : '',
    params.draft.packageLength || params.draft.packageWidth || params.draft.packageHeight
      ? `Package Dimensions (cm): ${params.draft.packageLength || 0} x ${params.draft.packageWidth || 0} x ${params.draft.packageHeight || 0}`
      : '',
    params.draft.productVolume ? `Product Volume: ${params.draft.productVolume}` : '',
    params.draft.dangerousGoods ? `Dangerous Goods: ${params.draft.dangerousGoods}` : '',
    `Description:\n${params.draft.seoDescription || '(empty)'}`,
    params.draft.keyFeatures.length ? `Key Features: ${JSON.stringify(params.draft.keyFeatures)}` : '',
    params.draft.highlights.length ? `Highlights: ${JSON.stringify(params.draft.highlights)}` : '',
    params.draft.searchKeywords.length ? `Search Keywords: ${JSON.stringify(params.draft.searchKeywords)}` : '',
    params.draft.specifications.length
      ? `Current Specifications: ${JSON.stringify(params.draft.specifications)}`
      : '',
    '',
    params.missingQuestions.length > 0
      ? `Current Missing Info Questions:\n${JSON.stringify(params.missingQuestions)}`
      : 'Current Missing Info Questions: []',
    answeredEntries.length > 0
      ? `Seller Answers to Questions:\n${JSON.stringify(Object.fromEntries(answeredEntries))}`
      : 'Seller Answers to Questions: {}',
    cleanSuggestion ? `Seller Additional Suggestion / Note:\n${cleanSuggestion}` : '',
    imageParts.length > 0
      ? `Return ${imageParts.length} concise SEO-friendly imageAltTexts matching the attached images.`
      : 'Return [] for imageAltTexts.',
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      urduName: { type: 'string' },
      brand: { type: 'string' },
      condition: { type: 'string' },
      seoDescription: { type: 'string' },
      keyFeatures: { type: 'array', items: { type: 'string' } },
      highlights: { type: 'array', items: { type: 'string' } },
      searchKeywords: { type: 'array', items: { type: 'string' } },
      imageAltTexts: { type: 'array', items: { type: 'string' } },
      packageWeight: { type: 'number' },
      packageLength: { type: 'number' },
      packageWidth: { type: 'number' },
      packageHeight: { type: 'number' },
      productVolume: { type: 'string' },
      dangerousGoods: { type: 'string' },
      specifications: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            value: { type: 'string' },
            source: { type: 'string', description: 'visual, web_search, or user_provided' },
          },
          required: ['key', 'value', 'source'],
        },
      },
      refinedAnswers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            originalAnswer: { type: 'string' },
            seoValue: { type: 'string' },
          },
          required: ['field', 'originalAnswer', 'seoValue'],
        },
      },
      resolvedFromWeb: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            value: { type: 'string' },
            sourceNote: { type: 'string' },
          },
          required: ['field', 'value', 'sourceNote'],
        },
      },
      remainingQuestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            question: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['field', 'question', 'reason'],
        },
      },
      marketplaceAdaptation: {
        type: 'object',
        properties: {
          adaptedTitle: { type: 'string' },
          adaptedDescription: { type: 'string' },
          adaptedBullets: { type: 'array', items: { type: 'string' } },
          adaptedTags: { type: 'array', items: { type: 'string' } },
          formattingNotes: { type: 'string' },
        },
        required: [
          'adaptedTitle',
          'adaptedDescription',
          'adaptedBullets',
          'adaptedTags',
          'formattingNotes',
        ],
      },
      summary: { type: 'string', description: 'One concise sentence summarizing what was found online or refined.' },
    },
    required: [
      'title',
      'urduName',
      'seoDescription',
      'keyFeatures',
      'highlights',
      'searchKeywords',
      'specifications',
      'refinedAnswers',
      'resolvedFromWeb',
      'remainingQuestions',
      'summary',
    ],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed, webSources } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: true,
    timeoutMs: 30_000,
    totalBudgetMs: 75_000,
    thinkingLevel: 'low',
    logContext: 'refine-suggestions',
  });

  const parsed = parseLooseGeminiJson<
    Partial<AiRefineSuggestionsResult> & {
      marketplaceAdaptation?: {
        adaptedTitle?: string;
        adaptedDescription?: string;
        adaptedBullets?: string[];
        adaptedTags?: string[];
        formattingNotes?: string;
      };
    }
  >(text);

  const cleanTitle =
    (typeof parsed.title === 'string' && parsed.title.trim()) ||
    params.draft.title ||
    'Untitled Product Draft';
  const cleanUrdu =
    (typeof parsed.urduName === 'string' && parsed.urduName.trim()) || params.draft.urduName || '';
  const cleanDescription =
    (typeof parsed.seoDescription === 'string' && parsed.seoDescription.trim()) ||
    params.draft.seoDescription ||
    '';
  const cleanFeatures = toCleanStringArray(parsed.keyFeatures, 12);
  const cleanHighlights = toCleanStringArray(parsed.highlights, 10);
  const cleanKeywords = toCleanStringArray(parsed.searchKeywords, 20);

  const refinedAnswers = Array.isArray(parsed.refinedAnswers)
    ? parsed.refinedAnswers
        .filter(
          (r) =>
            r &&
            typeof r.field === 'string' &&
            typeof r.seoValue === 'string' &&
            r.field.trim() &&
            r.seoValue.trim()
        )
        .slice(0, 20)
        .map((r) => ({
          field: r.field.trim(),
          originalAnswer:
            typeof r.originalAnswer === 'string' && r.originalAnswer.trim()
              ? r.originalAnswer.trim()
              : params.userAnswers[r.field.trim()] || cleanSuggestion,
          seoValue: r.seoValue.trim(),
        }))
    : [];

  const resolvedFromWeb = Array.isArray(parsed.resolvedFromWeb)
    ? parsed.resolvedFromWeb
        .filter(
          (r) =>
            r &&
            typeof r.field === 'string' &&
            typeof r.value === 'string' &&
            r.field.trim() &&
            r.value.trim()
        )
        .slice(0, 15)
        .map((r) => ({
          field: r.field.trim(),
          value: r.value.trim(),
          sourceNote: typeof r.sourceNote === 'string' ? r.sourceNote.trim() : 'Verified via web search',
        }))
    : [];

  const clearedFields = new Set<string>([
    ...answeredEntries.map(([f]) => f.toLowerCase()),
    ...resolvedFromWeb.map((r) => r.field.toLowerCase()),
  ]);

  const rawRemaining = Array.isArray(parsed.remainingQuestions)
    ? parsed.remainingQuestions
    : params.missingQuestions;
  const remainingQuestions = rawRemaining
    .filter(
      (q) =>
        q &&
        typeof q.field === 'string' &&
        typeof q.question === 'string' &&
        q.field.trim() &&
        q.question.trim() &&
        !clearedFields.has(q.field.trim().toLowerCase())
    )
    .slice(0, 6)
    .map((q) => ({
      field: q.field.trim(),
      question: q.question.trim(),
      reason: typeof q.reason === 'string' ? q.reason.trim() : '',
    }));

  const specs = Array.isArray(parsed.specifications)
    ? parsed.specifications
        .filter((s) => s && typeof s.key === 'string' && typeof s.value === 'string' && s.key.trim() && s.value.trim())
        .slice(0, 40)
        .map((s) => ({
          key: s.key.trim(),
          value: s.value.trim(),
          source:
            s.source === 'web_search' || s.source === 'user_provided' || s.source === 'visual'
              ? s.source
              : ('user_provided' as const),
        }))
    : params.draft.specifications.map((s) => ({
        key: s.key,
        value: s.value,
        source:
          s.source === 'web_search' || s.source === 'visual' ? (s.source as 'web_search' | 'visual') : ('user_provided' as const),
      }));

  const adaptedRaw = parsed.marketplaceAdaptation;
  const marketplaceAdaptation: MarketplaceContentAdaptation | undefined = adaptedRaw
    ? {
        storeId: params.targetMarketplace?.storeId || '',
        storeName: params.targetMarketplace?.storeName || '',
        marketplaceType: params.targetMarketplace?.marketplaceType || 'universal',
        language: outputLanguage,
        adaptedTitle: (adaptedRaw.adaptedTitle || cleanTitle).trim(),
        adaptedDescription: (adaptedRaw.adaptedDescription || cleanDescription).trim(),
        adaptedBullets:
          Array.isArray(adaptedRaw.adaptedBullets) && adaptedRaw.adaptedBullets.length > 0
            ? toCleanStringArray(adaptedRaw.adaptedBullets, profile.maxBulletPoints)
            : cleanFeatures.slice(0, profile.maxBulletPoints),
        adaptedTags:
          Array.isArray(adaptedRaw.adaptedTags) && adaptedRaw.adaptedTags.length > 0
            ? toCleanStringArray(adaptedRaw.adaptedTags, profile.maxTags)
            : cleanKeywords.slice(0, profile.maxTags),
        formattingNotes:
          (typeof adaptedRaw.formattingNotes === 'string' && adaptedRaw.formattingNotes.trim()) ||
          `Updated for ${marketplaceLabel}.`,
      }
    : undefined;

  const altTexts =
    imageParts.length > 0 ? toCleanStringArray(parsed.imageAltTexts, imageParts.length) : undefined;

  const summary =
    (typeof parsed.summary === 'string' && parsed.summary.trim()) ||
    (params.mode === 'research'
      ? resolvedFromWeb.length > 0
        ? `Found ${resolvedFromWeb.length} detail(s) online and updated your SEO listing copy.`
        : 'Completed web search; remaining items still need your confirmation below.'
      : `Refined ${Math.max(refinedAnswers.length, answeredEntries.length + (cleanSuggestion ? 1 : 0))} suggestion(s) into SEO-friendly listing copy.`);

  return {
    title: cleanTitle,
    urduName: cleanUrdu,
    brand: typeof parsed.brand === 'string' && parsed.brand.trim() ? parsed.brand.trim() : undefined,
    condition:
      typeof parsed.condition === 'string' && parsed.condition.trim() ? parsed.condition.trim() : undefined,
    seoDescription: cleanDescription,
    keyFeatures: cleanFeatures.length > 0 ? cleanFeatures : params.draft.keyFeatures,
    highlights: cleanHighlights.length > 0 ? cleanHighlights : params.draft.highlights,
    searchKeywords: cleanKeywords.length > 0 ? cleanKeywords : params.draft.searchKeywords,
    ...(altTexts && altTexts.length > 0 ? { imageAltTexts: altTexts } : {}),
    packageWeight: parseWeightKg(parsed.packageWeight) || undefined,
    packageLength: parseDimensionCm(parsed.packageLength) || undefined,
    packageWidth: parseDimensionCm(parsed.packageWidth) || undefined,
    packageHeight: parseDimensionCm(parsed.packageHeight) || undefined,
    productVolume:
      typeof parsed.productVolume === 'string' && parsed.productVolume.trim()
        ? parsed.productVolume.trim().slice(0, 80)
        : undefined,
    dangerousGoods:
      typeof parsed.dangerousGoods === 'string' && parsed.dangerousGoods.trim()
        ? normalizeDangerousGoods(parsed.dangerousGoods)
        : undefined,
    specifications: specs,
    refinedAnswers,
    resolvedFromWeb,
    remainingQuestions,
    ...(marketplaceAdaptation ? { marketplaceAdaptation } : {}),
    webSources,
    modelUsed,
    summary,
  };
}

export async function adaptListingForMarketplaceWithGemini(params: {
  draft: {
    title: string;
    seoDescription: string;
    keyFeatures: string[];
    highlights: string[];
    searchKeywords: string[];
    specifications: Array<{ key: string; value: string }>;
    brand?: string;
    condition?: string;
  };
  language?: string;
  targetMarketplace: TargetMarketplacePromptContext;
}): Promise<MarketplaceContentAdaptation> {
  const ai = getGeminiClient();
  const outputLanguage = (params.language || 'English').trim() || 'English';
  const profile = params.targetMarketplace.contentProfile || UNIVERSAL_CONTENT_PROFILE;

  const prompt = [
    'Adapt the following verified universal product draft for the target marketplace without inventing any new claims, certifications, or specifications.',
    `Output Language: ${outputLanguage}`,
    `Target Marketplace: ${params.targetMarketplace.label}${params.targetMarketplace.storeName ? ` (Store: ${params.targetMarketplace.storeName})` : ''}`,
    `Title Max Length: ${profile.titleMaxLength}`,
    `Max Bullet Points: ${profile.maxBulletPoints}`,
    `Max Tags: ${profile.maxTags}`,
    `Description Format: ${profile.descriptionFormat}`,
    `Style Guidelines: ${profile.styleGuidelines}`,
    `Compliance Notes: ${profile.complianceNotes}`,
    '',
    `Universal Title: ${params.draft.title}`,
    params.draft.brand ? `Brand: ${params.draft.brand}` : '',
    params.draft.condition ? `Condition: ${params.draft.condition}` : '',
    `Universal Description:\n${params.draft.seoDescription}`,
    `Key Selling Points: ${JSON.stringify(params.draft.keyFeatures)}`,
    `Highlights: ${JSON.stringify(params.draft.highlights)}`,
    `Search Keywords: ${JSON.stringify(params.draft.searchKeywords)}`,
    `Verified Specs: ${JSON.stringify(params.draft.specifications)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      adaptedTitle: { type: 'string' },
      adaptedDescription: { type: 'string' },
      adaptedBullets: { type: 'array', items: { type: 'string' } },
      adaptedTags: { type: 'array', items: { type: 'string' } },
      formattingNotes: { type: 'string' },
    },
    required: [
      'adaptedTitle',
      'adaptedDescription',
      'adaptedBullets',
      'adaptedTags',
      'formattingNotes',
    ],
  };

  const { text } = await runJsonInteractionWithFallback(ai, {
    input: prompt,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: false,
    timeoutMs: 45_000,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<{
    adaptedTitle?: string;
    adaptedDescription?: string;
    adaptedBullets?: string[];
    adaptedTags?: string[];
    formattingNotes?: string;
  }>(text);

  return {
    storeId: params.targetMarketplace.storeId || '',
    storeName: params.targetMarketplace.storeName || '',
    marketplaceType: params.targetMarketplace.marketplaceType,
    language: outputLanguage,
    adaptedTitle: parsed.adaptedTitle || params.draft.title,
    adaptedDescription: parsed.adaptedDescription || params.draft.seoDescription,
    adaptedBullets: Array.isArray(parsed.adaptedBullets)
      ? toCleanStringArray(parsed.adaptedBullets, profile.maxBulletPoints)
      : params.draft.keyFeatures.slice(0, profile.maxBulletPoints),
    adaptedTags: Array.isArray(parsed.adaptedTags)
      ? toCleanStringArray(parsed.adaptedTags, profile.maxTags)
      : params.draft.searchKeywords.slice(0, profile.maxTags),
    formattingNotes:
      parsed.formattingNotes ||
      `Adapted for ${params.targetMarketplace.label} (${profile.descriptionFormat}).`,
  };
}

export async function enrichBulkProductTextWithGemini(params: {
  name: string;
  brand?: string;
  category?: string;
  description?: string;
  attributes?: Record<string, string | number | boolean>;
}): Promise<{
  title: string;
  seoDescription: string;
  keyFeatures: string[];
  searchKeywords: string[];
  suggestedCategory: string;
  highlights: string[];
}> {
  const ai = getGeminiClient();

  const prompt = [
    'Generate accurate SEO title, factual description, key features, search keywords, and highlights from this imported catalog row.',
    'Keep suggestedCategory equal to the Current Category if given, otherwise empty string "".',
    'Do NOT invent certifications or claims beyond the fields provided.',
    `Product Name: ${params.name}`,
    params.brand ? `Brand: ${params.brand}` : '',
    params.category ? `Current Category: ${params.category}` : '',
    params.description ? `Raw Description: ${params.description}` : '',
    params.attributes && Object.keys(params.attributes).length > 0
      ? `Confirmed Attributes: ${JSON.stringify(params.attributes)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      seoDescription: { type: 'string' },
      keyFeatures: { type: 'array', items: { type: 'string' } },
      searchKeywords: { type: 'array', items: { type: 'string' } },
      suggestedCategory: { type: 'string' },
      highlights: { type: 'array', items: { type: 'string' } },
    },
    required: [
      'title',
      'seoDescription',
      'keyFeatures',
      'searchKeywords',
      'suggestedCategory',
      'highlights',
    ],
  };

  const { text } = await runJsonInteractionWithFallback(ai, {
    input: prompt,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: false,
    timeoutMs: BULK_ITEM_TIMEOUT_MS,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<{
    title?: string;
    seoDescription?: string;
    keyFeatures?: string[];
    searchKeywords?: string[];
    suggestedCategory?: string;
    highlights?: string[];
  }>(text);

  return {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : params.name,
    seoDescription: typeof parsed.seoDescription === 'string' ? parsed.seoDescription.trim() : '',
    keyFeatures: toCleanStringArray(parsed.keyFeatures, 10),
    searchKeywords: toCleanStringArray(parsed.searchKeywords, 15),
    suggestedCategory: params.category?.trim() || '',
    highlights: toCleanStringArray(parsed.highlights, 8),
  };
}

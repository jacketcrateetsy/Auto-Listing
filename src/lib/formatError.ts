function extractRetryHint(text: string): string {
  const retryInMatch = text.match(/please retry in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i);
  if (retryInMatch) {
    const secs = Math.ceil(Number(retryInMatch[1]));
    if (Number.isFinite(secs) && secs > 0) {
      return `Please retry in about ${secs} seconds.`;
    }
  }
  const delayMatch = text.match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i);
  if (delayMatch) {
    const secs = Math.ceil(Number(delayMatch[1]));
    if (Number.isFinite(secs) && secs > 0) {
      return `Please retry in about ${secs} seconds.`;
    }
  }
  return '';
}

function tryFormatJsonError(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;

    // Firestore handleFirestoreError envelope
    if (typeof parsed.error === 'string' && typeof parsed.operationType === 'string') {
      const op = parsed.operationType;
      const target = typeof parsed.path === 'string' && parsed.path ? parsed.path : 'database';
      const inner = parsed.error.trim();
      if (/missing or insufficient permissions|permission[-_]denied/i.test(inner)) {
        return `Database permission denied while trying to ${op} "${target}". Verify you are signed in with a verified account.`;
      }
      if (/unsupported field value:\s*undefined/i.test(inner)) {
        return `Could not save to "${target}" because an empty/undefined field was passed. (${inner})`;
      }
      if (/no document to update/i.test(inner)) {
        return `Record "${target}" no longer exists in the database.`;
      }
      return `${inner} (${op} on ${target})`;
    }

    // Google / Gemini API nested error envelope
    if (parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)) {
      const nested = parsed.error as Record<string, unknown>;
      const code = nested.code !== undefined ? String(nested.code) : '';
      const status = typeof nested.status === 'string' ? nested.status : '';
      const message = typeof nested.message === 'string' ? nested.message.trim() : '';
      if (code === '429' || status === 'RESOURCE_EXHAUSTED' || /quota|rate[- ]limit|exceeded/i.test(message)) {
        const hint = extractRetryHint(trimmed);
        return `AI quota or rate limit reached (429). ${hint || 'The app will switch back automatically once the limit resets.'}`;
      }
      if (code === '503' || status === 'UNAVAILABLE') {
        return 'AI service is temporarily busy (503). Please try again in a few seconds.';
      }
      if (message) {
        return code ? `${message} (HTTP ${code})` : message;
      }
    }

    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Converts unknown errors (including Firestore JSON envelopes, Gemini JSON errors,
 * Daraz API errors, and network failures) into clear, readable messages while
 * preserving the real underlying reason and error code.
 */
export function formatErrorMessage(err: unknown, fallback = 'An unexpected error occurred.'): string {
  let raw = '';
  if (err instanceof Error) {
    raw = err.message || '';
  } else if (typeof err === 'string') {
    raw = err;
  } else if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    raw = (err as { message: string }).message;
  } else if (err !== undefined && err !== null) {
    try {
      raw = JSON.stringify(err);
    } catch {
      raw = String(err);
    }
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed === '[object Object]') {
    return fallback;
  }

  if (/^failed to fetch$/i.test(trimmed) || /networkerror when attempting to fetch/i.test(trimmed)) {
    return 'Network error: unable to reach the server. Check your connection or refresh the page and try again.';
  }

  if (/^the operation was aborted due to timeout\.?$/i.test(trimmed) || /^timeouterror$/i.test(trimmed)) {
    return 'Request timed out while waiting for the marketplace server. Please try again.';
  }

  const directJson = tryFormatJsonError(trimmed);
  if (directJson) {
    return directJson;
  }

  // Check for prefixed JSON error (e.g. "Image uploaded, but AI analysis failed: {...}")
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace > 0 && lastBrace > firstBrace) {
    const prefix = trimmed.slice(0, firstBrace).trim();
    const jsonPart = trimmed.slice(firstBrace, lastBrace + 1);
    const parsedPart = tryFormatJsonError(jsonPart);
    if (parsedPart) {
      return prefix.endsWith(':') ? `${prefix} ${parsedPart}` : `${prefix} — ${parsedPart}`;
    }
  }

  // Preserve clear, already-formatted multi-model failover quota messages from the backend
  if (/(?:^|:\s*)(?:both|all)\s+gemini models\b/i.test(trimmed)) {
    return trimmed;
  }

  // Friendly formatting for raw Gemini/quota messages without JSON wrapper
  if (/you exceeded your current quota/i.test(trimmed) || /resource_exhausted/i.test(trimmed)) {
    const hint = extractRetryHint(trimmed);
    return `AI quota or rate limit reached (429). ${hint || 'Please wait briefly and try again.'}`;
  }

  return trimmed;
}

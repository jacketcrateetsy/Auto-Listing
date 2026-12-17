import assert from 'node:assert/strict';
import dns from 'dns/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import type { RequestHandler } from 'express';
import { createApiApp } from '../server.ts';
import {
  DarazAdapter,
  buildDarazAuthorizeUrl,
  deriveDarazAuthorizeUrl,
  signDarazRequest,
  type DarazTokenExchangeResult,
} from '../server/adapters/DarazAdapter.ts';
import type { AdapterContext, StoreConnectionConfig } from '../server/adapters/types.ts';
import type { AuthenticatedRequest } from '../server/auth/verifyFirebaseToken.ts';
import { createUserRateLimiter } from '../server/middleware/rateLimit.ts';
import type {
  AuthContextForVault,
  CredentialStatusSummary,
  StoreSecretPayload,
} from '../server/services/credentialVault.ts';
import {
  DARAZ_OAUTH_COOKIE_NAME,
  DarazOAuthStateStore,
  classifyDarazOAuthError,
  escapeHtml,
  parseCookieHeader,
  renderDarazOAuthCallbackHtml,
  resolveDarazOAuthCallbackUrl,
  shouldUseSecureCrossSiteCookie,
} from '../server/services/darazOAuth.ts';

function makeAuthStub(uid = 'user_a', idToken = 'firebase-id-token-secret-xyz'): RequestHandler {
  return (req, _res, next) => {
    (req as AuthenticatedRequest).user = {
      uid,
      email: `${uid}@example.com`,
      emailVerified: true,
      idToken,
    };
    next();
  };
}

function makeDarazCtx(
  overrides: Partial<StoreConnectionConfig> = {},
  secrets: StoreSecretPayload = {}
): AdapterContext {
  return {
    store: {
      storeId: 'store_daraz_1',
      ownerId: 'user_a',
      displayName: 'Daraz Main',
      marketplaceType: 'daraz',
      apiBaseUrl: 'https://api.daraz.pk/rest',
      appKey: '501234',
      mode: 'live',
      ...overrides,
    },
    secrets: {
      appSecret: 'daraz_super_secret_999',
      ...secrets,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function extractSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof maybeGetSetCookie.getSetCookie === 'function') {
    return maybeGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function extractCookiePair(setCookies: string[], name: string): { pair: string; value: string; raw: string } {
  const match = setCookies.find((c) => c.startsWith(`${name}=`));
  assert.ok(match, `Expected Set-Cookie header starting with ${name}=`);
  const pair = match.split(';')[0];
  const value = pair.slice(name.length + 1);
  return { pair, value, raw: match };
}

describe('Daraz OAuth configuration and URL helpers', () => {
  it('resolves DARAZ_OAUTH_CALLBACK_URL, normalizes trailing slashes, falls back to APP_URL, and requires config in production', () => {
    assert.equal(
      resolveDarazOAuthCallbackUrl({
        DARAZ_OAUTH_CALLBACK_URL: 'https://api.example.com/api/daraz/oauth/callback///',
        APP_URL: 'https://ignored.example.com',
        NODE_ENV: 'production',
      }),
      'https://api.example.com/api/daraz/oauth/callback'
    );

    assert.equal(
      resolveDarazOAuthCallbackUrl({
        APP_URL: 'https://ais-dev-example.run.app/',
        RENDER_EXTERNAL_URL: 'https://ignored-render.onrender.com',
        NODE_ENV: 'production',
      }),
      'https://ais-dev-example.run.app/api/daraz/oauth/callback'
    );

    assert.equal(
      resolveDarazOAuthCallbackUrl({
        RENDER_EXTERNAL_URL: 'https://auto-listing.onrender.com/',
        NODE_ENV: 'production',
      }),
      'https://auto-listing.onrender.com/api/daraz/oauth/callback'
    );

    assert.equal(
      resolveDarazOAuthCallbackUrl({
        APP_URL: 'MY_APP_URL',
        RENDER_EXTERNAL_URL: 'https://auto-listing.onrender.com',
        NODE_ENV: 'production',
      }),
      'https://auto-listing.onrender.com/api/daraz/oauth/callback'
    );

    assert.throws(
      () =>
        resolveDarazOAuthCallbackUrl({
          RENDER_EXTERNAL_URL: 'http://auto-listing.onrender.com',
          NODE_ENV: 'production',
        }),
      /https:\/\//i
    );

    // Ignores MY_APP_URL placeholder and falls back to localhost outside production
    assert.equal(
      resolveDarazOAuthCallbackUrl({
        APP_URL: 'MY_APP_URL',
        PORT: '8080',
        NODE_ENV: 'development',
      }),
      'http://localhost:8080/api/daraz/oauth/callback'
    );

    assert.equal(
      resolveDarazOAuthCallbackUrl({
        DARAZ_OAUTH_CALLBACK_URL: 'http://127.0.0.1:3000/api/daraz/oauth/callback',
        NODE_ENV: 'test',
      }),
      'http://127.0.0.1:3000/api/daraz/oauth/callback'
    );

    // Rejects invalid, non-HTTPS, credentialed, query/hash, root-only, and missing-in-prod configs
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ DARAZ_OAUTH_CALLBACK_URL: 'http://api.example.com/cb' }),
      /https:\/\//i
    );
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ DARAZ_OAUTH_CALLBACK_URL: 'https://user:pass@api.example.com/cb' }),
      /credentials/i
    );
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ DARAZ_OAUTH_CALLBACK_URL: 'https://api.example.com/cb?x=1' }),
      /query/i
    );
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ DARAZ_OAUTH_CALLBACK_URL: 'https://api.example.com/cb#frag' }),
      /fragment/i
    );
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ DARAZ_OAUTH_CALLBACK_URL: 'https://api.example.com/' }),
      /callback path/i
    );
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ NODE_ENV: 'production' }),
      /DARAZ_OAUTH_CALLBACK_URL/i
    );
    assert.throws(
      () => resolveDarazOAuthCallbackUrl({ APP_URL: 'MY_APP_URL', NODE_ENV: 'production' }),
      /DARAZ_OAUTH_CALLBACK_URL/i
    );
  });

  it('derives and builds verified Daraz regional authorize URLs and rejects unsafe or non-Daraz hosts', () => {
    assert.equal(deriveDarazAuthorizeUrl('https://api.daraz.pk/rest'), 'https://api.daraz.pk/oauth/authorize');
    assert.equal(deriveDarazAuthorizeUrl('https://api.daraz.com.bd/rest'), 'https://api.daraz.com.bd/oauth/authorize');
    assert.equal(deriveDarazAuthorizeUrl('https://api.daraz.lk/rest'), 'https://api.daraz.lk/oauth/authorize');
    assert.equal(deriveDarazAuthorizeUrl('https://api.daraz.com.np/rest'), 'https://api.daraz.com.np/oauth/authorize');
    assert.equal(deriveDarazAuthorizeUrl('https://api.shop.com.mm/rest'), 'https://api.shop.com.mm/oauth/authorize');

    assert.throws(() => deriveDarazAuthorizeUrl('http://api.daraz.pk/rest'), /https:\/\//i);
    assert.throws(() => deriveDarazAuthorizeUrl('https://127.0.0.1/rest'), /unsafe|private/i);
    assert.throws(() => deriveDarazAuthorizeUrl('https://evil.example.com/rest'), /Unsupported Daraz API host/i);
    assert.throws(() => deriveDarazAuthorizeUrl('https://api.daraz.pk:8443/rest'), /Unsupported Daraz API host/i);

    const built = new URL(
      buildDarazAuthorizeUrl({
        apiBaseUrl: 'https://api.daraz.pk/rest',
        appKey: '501234',
        redirectUri: 'https://api.example.com/api/daraz/oauth/callback',
        state: 'a'.repeat(64),
      })
    );
    assert.equal(built.origin, 'https://api.daraz.pk');
    assert.equal(built.pathname, '/oauth/authorize');
    assert.equal(built.searchParams.get('response_type'), 'code');
    assert.equal(built.searchParams.get('force_auth'), 'true');
    assert.equal(built.searchParams.get('client_id'), '501234');
    assert.equal(built.searchParams.get('redirect_uri'), 'https://api.example.com/api/daraz/oauth/callback');
    assert.equal(built.searchParams.get('state'), 'a'.repeat(64));

    assert.throws(
      () =>
        buildDarazAuthorizeUrl({
          apiBaseUrl: 'https://api.daraz.pk/rest',
          appKey: '',
          redirectUri: 'https://api.example.com/api/daraz/oauth/callback',
          state: 'a'.repeat(64),
        }),
      /App Key/i
    );
  });

  it('parses cookies safely without prototype pollution and detects HTTPS forwarding', () => {
    const parsed = parseCookieHeader('foo=bar; __proto__=evil; encoded=a%20b; bad=%E0%A4%A; quoted="ok"');
    assert.equal(parsed.foo, 'bar');
    assert.equal(parsed.encoded, 'a b');
    assert.equal(parsed.bad, '%E0%A4%A');
    assert.equal(parsed.quoted, 'ok');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);

    assert.equal(shouldUseSecureCrossSiteCookie({ secure: true }), true);
    assert.equal(shouldUseSecureCrossSiteCookie({ headers: { 'x-forwarded-proto': 'https, http' } }), true);
    assert.equal(shouldUseSecureCrossSiteCookie({ headers: { 'x-forwarded-proto': 'http' } }), false);
    assert.equal(shouldUseSecureCrossSiteCookie({}), false);
  });

  it('enforces single-use, TTL, nonce binding, and maxEntries eviction in DarazOAuthStateStore', () => {
    let clock = 1_000_000;
    const store = new DarazOAuthStateStore({ ttlMs: 5_000, maxEntries: 2, now: () => clock });

    const first = store.create({
      ownerId: 'u1',
      storeId: 's1',
      idToken: 'tok1',
      openerOrigin: 'https://app.example.com',
      callbackUrl: 'https://api.example.com/api/daraz/oauth/callback',
      apiBaseUrl: 'https://api.daraz.pk/rest',
    });
    assert.match(first.state, /^[0-9a-f]{64}$/);
    assert.match(first.nonce, /^[0-9a-f]{64}$/);

    // Consumes once
    const consumed = store.consume(first.state, first.nonce);
    assert.ok(consumed);
    assert.equal(consumed.ownerId, 'u1');
    assert.equal(consumed.storeId, 's1');
    assert.equal(store.size, 0);

    // Replay rejected
    assert.equal(store.consume(first.state, first.nonce), null);

    // Mismatched nonce rejected and invalidates state
    const second = store.create({
      ownerId: 'u1',
      storeId: 's1',
      idToken: 'tok1',
      openerOrigin: 'https://app.example.com',
      callbackUrl: 'https://api.example.com/api/daraz/oauth/callback',
      apiBaseUrl: 'https://api.daraz.pk/rest',
    });
    assert.equal(store.consume(second.state, 'f'.repeat(64)), null);
    assert.equal(store.consume(second.state, second.nonce), null);

    // Expired state rejected
    const third = store.create({
      ownerId: 'u1',
      storeId: 's1',
      idToken: 'tok1',
      openerOrigin: 'https://app.example.com',
      callbackUrl: 'https://api.example.com/api/daraz/oauth/callback',
      apiBaseUrl: 'https://api.daraz.pk/rest',
    });
    clock += 6_000;
    assert.equal(store.consume(third.state, third.nonce), null);

    // Evicts oldest when exceeding maxEntries
    const a = store.create({
      ownerId: 'u1',
      storeId: 'sa',
      idToken: 't',
      openerOrigin: 'https://app.example.com',
      callbackUrl: 'https://api.example.com/cb',
      apiBaseUrl: 'https://api.daraz.pk/rest',
    });
    const b = store.create({
      ownerId: 'u1',
      storeId: 'sb',
      idToken: 't',
      openerOrigin: 'https://app.example.com',
      callbackUrl: 'https://api.example.com/cb',
      apiBaseUrl: 'https://api.daraz.pk/rest',
    });
    const c = store.create({
      ownerId: 'u1',
      storeId: 'sc',
      idToken: 't',
      openerOrigin: 'https://app.example.com',
      callbackUrl: 'https://api.example.com/cb',
      apiBaseUrl: 'https://api.daraz.pk/rest',
    });
    assert.equal(store.size, 2);
    assert.equal(store.consume(a.state, a.nonce), null);
    assert.ok(store.consume(b.state, b.nonce));
    assert.ok(store.consume(c.state, c.nonce));
  });

  it('escapes HTML, omits wildcard postMessage target, and maps errors without echoing raw input', () => {
    assert.equal(escapeHtml('<script>"x"&\'y\'</script>'), '&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');
    const classified = classifyDarazOAuthError('InvalidCode', 'secret_leaked_token_123 <script>');
    assert.match(classified, /invalid, expired, or has already been used/i);
    assert.ok(!classified.includes('secret_leaked_token_123'));
    assert.ok(!classified.includes('<script>'));

    const rendered = renderDarazOAuthCallbackHtml({
      success: false,
      storeId: 's1',
      error: '<b>bad</b> & </script><script>alert(1)</script>',
      targetOrigin: 'https://darazautolisting.vercel.app',
    });
    assert.ok(rendered.cspHeader.includes(`script-src 'nonce-${rendered.cspNonce}'`));
    assert.ok(!rendered.html.includes("postMessage(payload, '*')"));
    assert.ok(!rendered.html.includes('<script>alert(1)</script>'));
    assert.ok(rendered.html.includes('https://darazautolisting.vercel.app'));
  });
});

describe('DarazAdapter.exchangeAuthorizationCode (mocked network)', () => {
  const adapter = new DarazAdapter();

  beforeEach(() => {
    mock.method(
      dns,
      'lookup',
      (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup
    );
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it('sends signed POST form to /auth/token/create without access_token and returns tokens', async () => {
    const ctx = makeDarazCtx({}, { accessToken: 'old_unused_token' });
    let capturedUrl = '';
    let capturedBody = '';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      const headers = init?.headers as Record<string, string>;
      assert.match(headers['Content-Type'], /application\/x-www-form-urlencoded/i);
      capturedBody = String(init?.body || '');
      return jsonResponse({
        code: '0',
        access_token: 'new_live_access_token_777',
        refresh_token: 'new_live_refresh_token_888',
        expires_in: 604800,
        refresh_expires_in: 2592000,
        account: 'seller@example.pk',
        country: 'pk',
      });
    });

    const result = await adapter.exchangeAuthorizationCode(ctx, '0_501234_authcode_abc');
    assert.equal(result.ok, true);
    assert.equal(result.accessToken, 'new_live_access_token_777');
    assert.equal(result.refreshToken, 'new_live_refresh_token_888');
    assert.equal(result.expiresInSeconds, 604800);
    assert.equal(result.refreshExpiresInSeconds, 2592000);
    assert.equal(capturedUrl, 'https://api.daraz.pk/rest/auth/token/create');

    const params = new URLSearchParams(capturedBody);
    assert.equal(params.get('code'), '0_501234_authcode_abc');
    assert.equal(params.get('app_key'), '501234');
    assert.equal(params.get('sign_method'), 'sha256');
    assert.equal(params.get('access_token'), null);
    assert.equal(params.get('redirect_uri'), null);

    const timestamp = params.get('timestamp') || '';
    const expectedSign = signDarazRequest('daraz_super_secret_999', '/auth/token/create', {
      app_key: '501234',
      code: '0_501234_authcode_abc',
      sign_method: 'sha256',
      timestamp,
    });
    assert.equal(params.get('sign'), expectedSign);
  });

  it('handles expired code, HTTP 500, missing access_token, non-JSON, empty code, and missing appSecret without leaking secrets', async () => {
    const emptyCode = await adapter.exchangeAuthorizationCode(makeDarazCtx(), '   ');
    assert.equal(emptyCode.ok, false);

    const demoMode = await adapter.exchangeAuthorizationCode(makeDarazCtx({ mode: 'demo' }), 'code_1');
    assert.equal(demoMode.ok, false);

    const noSecret = await adapter.exchangeAuthorizationCode(makeDarazCtx({}, { appSecret: '' }), 'code_1');
    assert.equal(noSecret.ok, false);

    mock.method(globalThis, 'fetch', async () =>
      jsonResponse({
        code: 'InvalidCode',
        message: 'Code SECRET_CODE_12345 is expired for daraz_super_secret_999',
      })
    );
    const expired = await adapter.exchangeAuthorizationCode(makeDarazCtx(), 'SECRET_CODE_12345');
    assert.equal(expired.ok, false);
    assert.equal(expired.errorCode, 'InvalidCode');
    assert.ok(!expired.message.includes('SECRET_CODE_12345'));
    assert.ok(!expired.message.includes('daraz_super_secret_999'));

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => new Response('upstream error', { status: 500 }));
    const http500 = await adapter.exchangeAuthorizationCode(makeDarazCtx(), 'code_2');
    assert.equal(http500.ok, false);

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0' }));
    const missingToken = await adapter.exchangeAuthorizationCode(makeDarazCtx(), 'code_3');
    assert.equal(missingToken.ok, false);

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => new Response('not-json', { status: 200 }));
    const nonJson = await adapter.exchangeAuthorizationCode(makeDarazCtx(), 'code_4');
    assert.equal(nonJson.ok, false);
  });
});

describe('Daraz OAuth Express routes end-to-end (mocked vault and Daraz)', () => {
  let server: http.Server;
  let baseUrl = '';
  let clock = 2_000_000;
  const oauthStore = new DarazOAuthStateStore({ ttlMs: 60_000, now: () => clock });

  let storeConfig: StoreConnectionConfig;
  let vaultSecrets: StoreSecretPayload;
  let exchangeCalls: Array<{ storeId: string; code: string }> = [];
  let saveCalls: Array<{ auth: AuthContextForVault; storeId: string; payload: StoreSecretPayload; merge: boolean }> = [];
  let exchangeHandler: (ctx: AdapterContext, code: string) => Promise<DarazTokenExchangeResult>;
  let saveHandler: (
    auth: AuthContextForVault,
    storeId: string,
    payload: StoreSecretPayload,
    merge?: boolean
  ) => Promise<CredentialStatusSummary>;

  const CALLBACK_URL = 'https://api-prod.example.com/api/daraz/oauth/callback';
  const ALLOWED_ORIGIN = 'https://darazautolisting.vercel.app';
  const APP_SECRET = 'ultra_secret_daraz_app_secret_42';
  const ACCESS_TOKEN = 'secret_access_token_do_not_leak_99';
  const REFRESH_TOKEN = 'secret_refresh_token_do_not_leak_88';
  const AUTH_CODE = '0_501234_one_time_code_777';

  const resetFixtures = () => {
    storeConfig = {
      storeId: 'store_daraz_1',
      ownerId: 'user_a',
      displayName: 'Daraz PK Live',
      marketplaceType: 'daraz',
      apiBaseUrl: 'https://api.daraz.pk/rest',
      appKey: '501234',
      mode: 'live',
    };
    vaultSecrets = { appSecret: APP_SECRET };
    exchangeCalls = [];
    saveCalls = [];
    exchangeHandler = async (ctx, code) => {
      exchangeCalls.push({ storeId: ctx.store.storeId, code });
      return {
        ok: true,
        accessToken: ACCESS_TOKEN,
        refreshToken: REFRESH_TOKEN,
        expiresInSeconds: 604800,
        message: 'ok',
      };
    };
    saveHandler = async (auth, storeId, payload, merge = true) => {
      saveCalls.push({ auth, storeId, payload, merge });
      return {
        storeId,
        hasAppSecret: true,
        hasAccessToken: Boolean(payload.accessToken),
        hasRefreshToken: Boolean(payload.refreshToken),
        secretFingerprint: '••••k_99',
        storageBackend: 'firestore-aes-256-gcm',
        updatedAt: '2026-12-17T00:00:00.000Z',
      };
    };
  };

  before(async () => {
    resetFixtures();
    const app = createApiApp({
      allowedOrigins: new Set([ALLOWED_ORIGIN]),
      requireAuthMiddleware: makeAuthStub('user_a', 'firebase-id-tok-abc'),
      darazCallbackUrl: CALLBACK_URL,
      darazOAuthStore: oauthStore,
      getOwnedStore: async (_auth, storeId) => ({ ...storeConfig, storeId }),
      getDecryptedCredentials: async () => ({ ...vaultSecrets }),
      getCredentialStatus: async (_auth, storeId) => ({
        storeId,
        hasAppSecret: Boolean(vaultSecrets.appSecret),
        hasAccessToken: Boolean(vaultSecrets.accessToken),
        hasRefreshToken: Boolean(vaultSecrets.refreshToken),
        secretFingerprint: vaultSecrets.accessToken ? '••••k_99' : '',
        storageBackend: 'firestore-aes-256-gcm',
        updatedAt: '2026-12-17T00:00:00.000Z',
      }),
      exchangeDarazCode: (ctx, code) => exchangeHandler(ctx, code),
      saveCredentials: (auth, storeId, payload, merge) => saveHandler(auth, storeId, payload, merge),
      rateLimits: {
        oauthStart: createUserRateLimiter({ windowMs: 60_000, maxRequests: 100, keyPrefix: 'test-oauth-start' }),
        oauthCallback: createUserRateLimiter({ windowMs: 60_000, maxRequests: 100, keyPrefix: 'test-oauth-cb' }),
      },
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(() => {
    resetFixtures();
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function startOAuth(origin = ALLOWED_ORIGIN) {
    const res = await fetch(`${baseUrl}/api/daraz/oauth/url?storeId=store_daraz_1`, {
      headers: {
        Origin: origin,
        'X-Forwarded-Proto': 'https',
      },
    });
    const setCookies = extractSetCookieHeaders(res.headers);
    const body = (await res.json()) as { url?: string; callbackUrl?: string; error?: string };
    return { res, setCookies, body };
  }

  it('returns configured callback URL on GET /api/daraz/oauth/config', async () => {
    const res = await fetch(`${baseUrl}/api/daraz/oauth/config`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { callbackUrl: string };
    assert.equal(data.callbackUrl, CALLBACK_URL);
  });

  it('rejects ineligible stores, missing credentials, and disallowed origins on start', async () => {
    const badOrigin = await startOAuth('https://evil.example.com');
    assert.equal(badOrigin.res.status, 403);

    const badStoreId = await fetch(`${baseUrl}/api/daraz/oauth/url?storeId=bad/id`);
    assert.equal(badStoreId.status, 400);

    storeConfig.marketplaceType = 'shopify';
    assert.equal((await startOAuth()).res.status, 400);

    resetFixtures();
    storeConfig.mode = 'demo';
    assert.equal((await startOAuth()).res.status, 400);

    resetFixtures();
    storeConfig.appKey = '';
    assert.equal((await startOAuth()).res.status, 400);

    resetFixtures();
    vaultSecrets = {};
    assert.equal((await startOAuth()).res.status, 400);
  });

  it('sets HttpOnly SameSite=None Secure cookie (without Partitioned) and completes callback flow with and without trailing slash', async () => {
    for (const callbackPath of ['/api/daraz/oauth/callback', '/api/daraz/oauth/callback/']) {
      resetFixtures();
      const { res: startRes, setCookies, body } = await startOAuth();
      assert.equal(startRes.status, 200);
      assert.equal(startRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
      assert.equal(startRes.headers.get('access-control-allow-credentials'), 'true');
      assert.equal(body.callbackUrl, CALLBACK_URL);
      assert.ok(body.url);

      const { pair, raw } = extractCookiePair(setCookies, DARAZ_OAUTH_COOKIE_NAME);
      assert.match(raw, /HttpOnly/i);
      assert.match(raw, /SameSite=None/i);
      assert.match(raw, /Secure/i);
      assert.match(raw, /Path=\/api\/daraz\/oauth/i);
      assert.ok(!/Partitioned/i.test(raw));

      const state = new URL(body.url).searchParams.get('state') || '';
      assert.match(state, /^[0-9a-f]{64}$/);

      const cbRes = await fetch(
        `${baseUrl}${callbackPath}?code=${encodeURIComponent(AUTH_CODE)}&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: pair,
            'X-Forwarded-Proto': 'https',
          },
        }
      );
      assert.equal(cbRes.status, 200);
      assert.match(cbRes.headers.get('content-type') || '', /text\/html/i);
      assert.equal(cbRes.headers.get('cache-control'), 'no-store');
      assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer');
      assert.match(cbRes.headers.get('content-security-policy') || '', /script-src 'nonce-/);

      const html = await cbRes.text();
      assert.ok(html.includes('DARAZ_OAUTH_SUCCESS'));
      assert.ok(html.includes(ALLOWED_ORIGIN));
      assert.ok(!html.includes(ACCESS_TOKEN));
      assert.ok(!html.includes(REFRESH_TOKEN));
      assert.ok(!html.includes(APP_SECRET));
      assert.ok(!html.includes(AUTH_CODE));
      assert.ok(!html.includes('firebase-id-tok-abc'));

      assert.equal(exchangeCalls.length, 1);
      assert.equal(exchangeCalls[0].code, AUTH_CODE);
      assert.equal(saveCalls.length, 1);
      assert.equal(saveCalls[0].auth.ownerId, 'user_a');
      assert.equal(saveCalls[0].storeId, 'store_daraz_1');
      assert.equal(saveCalls[0].payload.accessToken, ACCESS_TOKEN);
      assert.equal(saveCalls[0].payload.refreshToken, REFRESH_TOKEN);
      assert.equal(saveCalls[0].merge, true);

      // Replaying the exact same state + cookie fails with 400 and skips token exchange
      const replay = await fetch(
        `${baseUrl}${callbackPath}?code=${encodeURIComponent(AUTH_CODE)}&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: pair } }
      );
      assert.equal(replay.status, 400);
      const replayHtml = await replay.text();
      assert.ok(replayHtml.includes('DARAZ_OAUTH_ERROR'));
      assert.equal(exchangeCalls.length, 1);
    }
  });

  it('rejects missing/invalid state, missing/mismatched cookie, expired state, provider error, and missing code', async () => {
    // Missing state
    const noState = await fetch(`${baseUrl}/api/daraz/oauth/callback?code=${AUTH_CODE}`);
    assert.equal(noState.status, 400);
    assert.equal(exchangeCalls.length, 0);

    // Mismatched cookie nonce
    const s1 = await startOAuth();
    const state1 = new URL(s1.body.url!).searchParams.get('state')!;
    const badCookie = await fetch(`${baseUrl}/api/daraz/oauth/callback?code=${AUTH_CODE}&state=${state1}`, {
      headers: { Cookie: `${DARAZ_OAUTH_COOKIE_NAME}=${'0'.repeat(64)}` },
    });
    assert.equal(badCookie.status, 400);
    assert.equal(exchangeCalls.length, 0);

    // Expired state
    const s2 = await startOAuth();
    const cookie2 = extractCookiePair(s2.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state2 = new URL(s2.body.url!).searchParams.get('state')!;
    clock += 120_000;
    const expired = await fetch(`${baseUrl}/api/daraz/oauth/callback?code=${AUTH_CODE}&state=${state2}`, {
      headers: { Cookie: cookie2 },
    });
    assert.equal(expired.status, 400);
    assert.equal(exchangeCalls.length, 0);

    // Provider error with HTML injection attempt
    const s3 = await startOAuth();
    const cookie3 = extractCookiePair(s3.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state3 = new URL(s3.body.url!).searchParams.get('state')!;
    const denied = await fetch(
      `${baseUrl}/api/daraz/oauth/callback?state=${state3}&error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}`,
      { headers: { Cookie: cookie3 } }
    );
    assert.equal(denied.status, 400);
    const deniedHtml = await denied.text();
    assert.ok(deniedHtml.includes('DARAZ_OAUTH_ERROR'));
    assert.ok(!deniedHtml.includes('<script>alert(1)</script>'));
    assert.equal(exchangeCalls.length, 0);

    // Missing code
    const s4 = await startOAuth();
    const cookie4 = extractCookiePair(s4.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state4 = new URL(s4.body.url!).searchParams.get('state')!;
    const noCode = await fetch(`${baseUrl}/api/daraz/oauth/callback?state=${state4}`, {
      headers: { Cookie: cookie4 },
    });
    assert.equal(noCode.status, 400);
    assert.equal(exchangeCalls.length, 0);
  });

  it('handles token exchange failures (400) and vault/session failures (500) without 502/503/504 or secret leakage', async () => {
    const s1 = await startOAuth();
    const cookie1 = extractCookiePair(s1.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state1 = new URL(s1.body.url!).searchParams.get('state')!;
    exchangeHandler = async () => ({
      ok: false,
      errorCode: 'InvalidCode',
      message: `Expired ${AUTH_CODE} ${APP_SECRET}`,
    });
    const exFail = await fetch(`${baseUrl}/api/daraz/oauth/callback?code=${AUTH_CODE}&state=${state1}`, {
      headers: { Cookie: cookie1 },
    });
    assert.equal(exFail.status, 400);
    const exHtml = await exFail.text();
    assert.ok(exHtml.includes('DARAZ_OAUTH_ERROR'));
    assert.match(exHtml, /invalid, expired, or has already been used/i);
    assert.ok(!exHtml.includes(AUTH_CODE));
    assert.ok(!exHtml.includes(APP_SECRET));
    assert.equal(saveCalls.length, 0);

    // Expired Firebase ID token while saving to vault
    const s2 = await startOAuth();
    const cookie2 = extractCookiePair(s2.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state2 = new URL(s2.body.url!).searchParams.get('state')!;
    resetFixtures();
    saveHandler = async () => {
      throw new Error('Failed to persist encrypted credentials in Firestore (HTTP 401).');
    };
    const saveFail = await fetch(`${baseUrl}/api/daraz/oauth/callback?code=${AUTH_CODE}&state=${state2}`, {
      headers: { Cookie: cookie2 },
    });
    assert.equal(saveFail.status, 500);
    const saveHtml = await saveFail.text();
    assert.ok(saveHtml.includes('DARAZ_OAUTH_ERROR'));
    assert.match(saveHtml, /sign-in session expired/i);
    assert.ok(!saveHtml.includes(ACCESS_TOKEN));
    assert.ok(!saveHtml.includes(REFRESH_TOKEN));
  });

  it('reports pending, success, and verified error outcomes via GET /api/daraz/oauth/status and ignores unauthenticated callback failures', async () => {
    const start1 = await startOAuth();
    const cookie1 = extractCookiePair(start1.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state1 = new URL(start1.body.url!).searchParams.get('state')!;

    const before = (await (await fetch(`${baseUrl}/api/daraz/oauth/status?storeId=store_daraz_1`)).json()) as {
      status: string;
      credentialStatus?: { hasAccessToken: boolean };
    };
    assert.equal(before.status, 'pending');
    assert.equal(before.credentialStatus?.hasAccessToken, false);

    // Missing cookie returns 400 and does NOT poison the authenticated store outcome
    const startNoCookie = await startOAuth();
    const stateNoCookie = new URL(startNoCookie.body.url!).searchParams.get('state')!;
    const missingCookieRes = await fetch(
      `${baseUrl}/api/daraz/oauth/callback?code=${encodeURIComponent(AUTH_CODE)}&state=${encodeURIComponent(stateNoCookie)}`
    );
    assert.equal(missingCookieRes.status, 400);
    const missingCookieHtml = await missingCookieRes.text();
    assert.match(missingCookieHtml, /security cookie/i);
    const afterMissingCookie = (await (
      await fetch(`${baseUrl}/api/daraz/oauth/status?storeId=store_daraz_1`)
    ).json()) as { status: string };
    assert.equal(afterMissingCookie.status, 'pending');

    // Successful callback records a one-time non-secret success outcome
    const okRes = await fetch(
      `${baseUrl}/api/daraz/oauth/callback?code=${encodeURIComponent(AUTH_CODE)}&state=${encodeURIComponent(state1)}`,
      { headers: { Cookie: cookie1 } }
    );
    assert.equal(okRes.status, 200);
    const statusSuccessText = await (
      await fetch(`${baseUrl}/api/daraz/oauth/status?storeId=store_daraz_1`)
    ).text();
    assert.ok(!statusSuccessText.includes(ACCESS_TOKEN));
    assert.ok(!statusSuccessText.includes(REFRESH_TOKEN));
    const statusSuccess = JSON.parse(statusSuccessText) as {
      status: string;
      credentialStatus?: { hasAccessToken: boolean };
    };
    assert.equal(statusSuccess.status, 'success');
    assert.equal(statusSuccess.credentialStatus?.hasAccessToken, true);

    // Consumed on first read
    const statusAfterConsume = (await (
      await fetch(`${baseUrl}/api/daraz/oauth/status?storeId=store_daraz_1`)
    ).json()) as { status: string };
    assert.equal(statusAfterConsume.status, 'pending');

    // Verified failed callback records a safe error outcome
    const start2 = await startOAuth();
    const cookie2 = extractCookiePair(start2.setCookies, DARAZ_OAUTH_COOKIE_NAME).pair;
    const state2 = new URL(start2.body.url!).searchParams.get('state')!;
    exchangeHandler = async () => ({ ok: false, errorCode: 'InvalidCode', message: `bad ${APP_SECRET}` });
    await fetch(
      `${baseUrl}/api/daraz/oauth/callback?code=${encodeURIComponent(AUTH_CODE)}&state=${encodeURIComponent(state2)}`,
      { headers: { Cookie: cookie2 } }
    );
    const statusErr = (await (await fetch(`${baseUrl}/api/daraz/oauth/status?storeId=store_daraz_1`)).json()) as {
      status: string;
      error?: string;
    };
    assert.equal(statusErr.status, 'error');
    assert.match(statusErr.error || '', /invalid, expired/i);
    assert.ok(!(statusErr.error || '').includes(APP_SECRET));
  });
});

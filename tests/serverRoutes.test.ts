import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { RequestHandler } from 'express';
import { createApiApp } from '../server.ts';
import type { MarketplaceAdapter } from '../server/adapters/types.ts';
import type { AuthenticatedRequest } from '../server/auth/verifyFirebaseToken.ts';
import { createUserRateLimiter } from '../server/middleware/rateLimit.ts';

function makeAuthStub(uid = 'user_a'): RequestHandler {
  return (req, _res, next) => {
    (req as AuthenticatedRequest).user = {
      uid,
      email: `${uid}@example.com`,
      emailVerified: true,
      idToken: 'fake-firebase-id-token',
    };
    next();
  };
}

describe('Express API route security and contract tests', () => {
  let server: http.Server;
  let baseUrl = '';

  let deleteMode: 'ok' | 'fail_500' | 'fail_403' = 'ok';
  let uploadShouldFail = false;
  let createCalls = 0;
  let updateCalls = 0;

  const fakeAdapter = {
    capabilities: {
      marketplaceType: 'daraz',
      label: 'Daraz Pakistan',
      defaultApiBaseUrl: 'https://api.daraz.pk/rest',
      supportsOAuth: true,
      supportsTokenRefresh: true,
      requiresCategoryAttributes: true,
      requiresImageUpload: true,
      authSummary: 'stub',
      contentProfile: {
        titleMaxLength: 255,
        maxBulletPoints: 5,
        maxTags: 10,
        descriptionFormat: 'plain_and_bullets',
        styleGuidelines: '',
        complianceNotes: '',
      },
    },
    authenticate: () => ({ headers: {}, authScheme: 'stub' }),
    testConnection: async () => ({ ok: true, isDemoMock: false, status: 'connected', message: 'ok', latencyMs: 1, capabilities: fakeAdapter.capabilities }),
    refreshToken: async () => ({ ok: false, isDemoMock: false, message: 'nope' }),
    fetchCategories: async () => ({ isDemoMock: false, categories: [] }),
    fetchAttributes: async () => ({ isDemoMock: false, attributes: [] }),
    uploadImages: async () => {
      if (uploadShouldFail) {
        return { ok: false, isDemoMock: false, uploadedUrls: [], error: 'Missing /image/upload permission' };
      }
      return { ok: true, isDemoMock: false, uploadedUrls: ['https://static-01.daraz.pk/p/1.jpg'] };
    },
    createProduct: async () => {
      createCalls += 1;
      return { ok: true, isDemoMock: false, status: 'published', externalListingId: '1001', message: 'created' };
    },
    updateProduct: async (_ctx: unknown, externalId: string) => {
      updateCalls += 1;
      return { ok: true, isDemoMock: false, status: 'published', externalListingId: externalId, message: 'updated' };
    },
    fetchListingStatus: async (_ctx: unknown, externalId: string) => ({
      ok: false,
      isDemoMock: false,
      externalListingId: externalId,
      marketplaceStatus: 'Unverified',
      message: 'unverified',
    }),
  } as unknown as MarketplaceAdapter;

  before(async () => {
    const app = createApiApp({
      allowedOrigins: new Set(['https://darazautolisting.vercel.app']),
      requireAuthMiddleware: makeAuthStub('user_a'),
      getAdapter: () => fakeAdapter,
      getOwnedStore: async (_auth, storeId) => ({
        storeId,
        ownerId: 'user_a',
        displayName: 'Daraz Store',
        marketplaceType: 'daraz',
        apiBaseUrl: 'https://api.daraz.pk/rest',
        appKey: '123',
        mode: 'live',
      }),
      verifyProduct: async () => {},
      getDecryptedCredentials: async () => ({ appSecret: 'sec', accessToken: 'tok' }),
      deleteCredentials: async (_auth, storeId) => {
        if (deleteMode === 'fail_500') {
          throw new Error('Failed to delete encrypted credentials (HTTP 500).');
        }
        if (deleteMode === 'fail_403') {
          throw new Error('Forbidden: Cannot delete encrypted credentials belonging to another user.');
        }
        return {
          storeId,
          deleted: true,
          alreadyAbsent: false,
          verified: true,
          backend: 'firestore-aes-256-gcm',
        };
      },
      enrichBulkItem: async (item) => {
        if (item.name === 'Slow') {
          await new Promise((r) => setTimeout(r, 90));
          throw new Error('AI request timed out');
        }
        return {
          title: `Enriched ${item.name}`,
          seoDescription: 'Desc',
          keyFeatures: ['Feature'],
          searchKeywords: ['kw'],
          suggestedCategory: 'General',
          highlights: ['Highlight'],
        };
      },
      bulkTotalBudgetMs: 80,
      rateLimits: {
        bulkEnrich: createUserRateLimiter({ windowMs: 60_000, maxRequests: 5, keyPrefix: 'test-bulk' }),
      },
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('enforces exact-origin CORS preflight without wildcard', async () => {
    const allowed = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://darazautolisting.vercel.app' },
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://darazautolisting.vercel.app');
    assert.notEqual(allowed.headers.get('access-control-allow-origin'), '*');
    assert.equal(allowed.headers.get('vary'), 'Origin');

    const denied = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example.com' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  });

  it('reports verified credential deletion and propagates 500/403 failures', async () => {
    deleteMode = 'ok';
    const okRes = await fetch(`${baseUrl}/api/stores/store_1/credentials`, { method: 'DELETE' });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; deleted: boolean; verified: boolean };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.deleted, true);
    assert.equal(okJson.verified, true);

    deleteMode = 'fail_500';
    const err500 = await fetch(`${baseUrl}/api/stores/store_1/credentials`, { method: 'DELETE' });
    assert.equal(err500.status, 500);
    const j500 = (await err500.json()) as { ok: boolean; error: string };
    assert.equal(j500.ok, false);
    assert.match(j500.error, /HTTP 500/);

    deleteMode = 'fail_403';
    const err403 = await fetch(`${baseUrl}/api/stores/store_1/credentials`, { method: 'DELETE' });
    assert.equal(err403.status, 403);
    const j403 = (await err403.json()) as { ok: boolean; error: string };
    assert.equal(j403.ok, false);
    assert.match(j403.error, /Forbidden/);
  });

  it('validates /api/ai/analyze-product image count and ownership', async () => {
    const tooMany = await fetch(`${baseUrl}/api/ai/analyze-product`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageRefs: Array.from({ length: 7 }, (_, i) => `/api/media/user_a/img_${i}.png`),
      }),
    });
    assert.equal(tooMany.status, 400);

    const crossUser = await fetch(`${baseUrl}/api/ai/analyze-product`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageRefs: ['/api/media/user_b/secret.png'] }),
    });
    assert.equal(crossUser.status, 403);
  });

  it('rejects cross-user GET /api/media/:uid/:filename with 403', async () => {
    const res = await fetch(`${baseUrl}/api/media/user_b/secret.png`);
    assert.equal(res.status, 403);
  });

  it('blocks publish on image upload failure, rejects cross-user media, and routes externalListingId to updateProduct', async () => {
    const baseBody = {
      userConfirmed: true,
      store: { storeId: 'store_1' },
      product: { id: 'prod_1', name: 'Widget', sku: 'W-1', price: 100, stockQuantity: 5, images: ['/api/media/user_a/a.png'] },
      mappedCategoryId: '101',
    };

    const crossUser = await fetch(`${baseUrl}/api/adapters/daraz/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...baseBody,
        product: { ...baseBody.product, images: ['/api/media/user_b/a.png'] },
      }),
    });
    assert.equal(crossUser.status, 403);

    uploadShouldFail = true;
    createCalls = 0;
    const blocked = await fetch(`${baseUrl}/api/adapters/daraz/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baseBody),
    });
    assert.equal(blocked.status, 400);
    const blockedJson = (await blocked.json()) as { ok: boolean; status: string };
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.status, 'failed');
    assert.equal(createCalls, 0);

    uploadShouldFail = false;
    createCalls = 0;
    updateCalls = 0;
    const updated = await fetch(`${baseUrl}/api/adapters/daraz/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...baseBody, externalListingId: '99999' }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updateCalls, 1);
    assert.equal(createCalls, 0);
  });

  it('validates /api/ai/bulk-enrich bounds, reports partial failure/budget skip, and enforces 429 rate limit', async () => {
    // 1. Empty array -> 400
    const empty = await fetch(`${baseUrl}/api/ai/bulk-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [] }),
    });
    assert.equal(empty.status, 400);

    // 2. 21 items -> 400
    const tooBig = await fetch(`${baseUrl}/api/ai/bulk-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: Array.from({ length: 21 }, (_, i) => ({ sku: `S-${i}`, name: `Item ${i}` })),
      }),
    });
    assert.equal(tooBig.status, 400);

    // 3. Invalid item -> 400
    const badItem = await fetch(`${baseUrl}/api/ai/bulk-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ sku: '', name: 123 }] }),
    });
    assert.equal(badItem.status, 400);

    // 4. Partial failure + batch budget skip -> 200
    const partial = await fetch(`${baseUrl}/api/ai/bulk-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { sku: 'SKU-OK', name: 'Good' },
          { sku: 'SKU-FAIL', name: 'Slow' },
          { sku: 'SKU-SKIP', name: 'After Budget' },
        ],
      }),
    });
    assert.equal(partial.status, 200);
    const partialJson = (await partial.json()) as {
      results: Array<{ ok: boolean; sku: string; error?: string }>;
      summary: { total: number; succeeded: number; failed: number };
    };
    assert.deepEqual(partialJson.summary, { total: 3, succeeded: 1, failed: 2 });
    assert.equal(partialJson.results[0].ok, true);
    assert.equal(partialJson.results[1].ok, false);
    assert.equal(partialJson.results[2].ok, false);
    assert.match(partialJson.results[2].error || '', /budget/i);

    // 5. Fifth request consumed
    const fifth = await fetch(`${baseUrl}/api/ai/bulk-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ sku: 'S-5', name: 'Five' }] }),
    });
    assert.equal(fifth.status, 200);

    // 6. Sixth request hits 429 rate limit
    const limited = await fetch(`${baseUrl}/api/ai/bulk-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ sku: 'S-6', name: 'Six' }] }),
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  });
});

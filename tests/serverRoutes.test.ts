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
  let lastUploadedImages: string[] = [];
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
    uploadImages: async (_ctx: unknown, images: string[]) => {
      lastUploadedImages = images;
      if (uploadShouldFail) {
        return { ok: false, isDemoMock: false, uploadedUrls: [], error: 'Missing /image/upload permission' };
      }
      return { ok: true, isDemoMock: false, uploadedUrls: images.map((_, i) => `https://static-01.daraz.pk/p/${i + 1}.jpg`) };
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
      selectCategory: async (params) => ({
        categoryId: params.candidates[0].id,
        categoryName: params.candidates[0].name,
        reason: 'Closest title match',
        modelUsed: 'gemini-4-hydrogen',
      }),
      fillListingFields: async () => ({
        mappedAttributes: { color_family: 'Black', Hazmat: 'None' },
        listingFields: {
          urduName: 'وائرلیس ایئر بڈز',
          brand: 'No Brand',
          packageWeight: 0.25,
          packageLength: 12,
          packageWidth: 9,
          packageHeight: 4,
          dangerousGoods: 'None',
        },
        webSources: [{ title: 'Specs', url: 'https://example.com/specs' }],
        modelUsed: 'gemini-4-hydrogen',
      }),
      refineSuggestions: async (params) => ({
        title: `${params.draft.title || 'Product'} - SEO Optimized`,
        urduName: 'ایس ای او پروڈکٹ',
        brand: params.draft.brand || 'No Brand',
        seoDescription: 'Polished SEO description integrating verified details.',
        keyFeatures: ['Durable build'],
        highlights: ['Verified online'],
        searchKeywords: ['seo product', 'daraz'],
        packageWeight: params.mode === 'refine' ? 0.5 : 0.25,
        specifications: [{ key: 'Material', value: 'Genuine Leather', source: params.mode === 'refine' ? 'user_provided' : 'web_search' }],
        refinedAnswers:
          params.mode === 'refine'
            ? Object.entries(params.userAnswers).map(([field, originalAnswer]) => ({
                field,
                originalAnswer,
                seoValue: '12-Month Brand Warranty',
              }))
            : [],
        resolvedFromWeb:
          params.mode === 'research'
            ? [{ field: 'Material', value: 'Genuine Leather', sourceNote: 'Official specs' }]
            : [],
        remainingQuestions: [],
        webSources: [{ title: 'Official Product Page', url: 'https://example.com/product' }],
        modelUsed: 'gemini-4-hydrogen',
        summary:
          params.mode === 'research'
            ? 'Found 1 detail online.'
            : 'Refined user suggestions into SEO-friendly copy.',
      }),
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

    const crossVideo = await fetch(`${baseUrl}/api/adapters/daraz/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...baseBody,
        mappedAttributes: { video: '/api/media/user_b/vid_1.mp4' },
      }),
    });
    assert.equal(crossVideo.status, 403);

    const crossAttrVideo = await fetch(`${baseUrl}/api/adapters/daraz/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...baseBody,
        product: { ...baseBody.product, attributes: { videoUrl: '/api/media/user_b/vid_1.mp4' } },
      }),
    });
    assert.equal(crossAttrVideo.status, 403);

    const badVideoMime = await fetch(`${baseUrl}/api/media/upload-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/x-msvideo' },
      body: Buffer.from('not-allowed'),
    });
    assert.equal(badVideoMime.status, 400);

    const spoofedVideo = await fetch(`${baseUrl}/api/media/upload-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: Buffer.from('this-is-not-an-mp4-file'),
    });
    assert.equal(spoofedVideo.status, 400);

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

    // Owned dedicated buyerPromotionImage is prepended first for Daraz publish (deduplicated)
    lastUploadedImages = [];
    const withPromo = await fetch(`${baseUrl}/api/adapters/daraz/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...baseBody,
        product: {
          ...baseBody.product,
          images: ['/api/media/user_a/a.png', '/api/media/user_a/b.png'],
          attributes: { buyerPromotionImage: '/api/media/user_a/promo.jpg' },
        },
      }),
    });
    assert.equal(withPromo.status, 200);
    assert.deepEqual(lastUploadedImages, [
      '/api/media/user_a/promo.jpg',
      '/api/media/user_a/a.png',
      '/api/media/user_a/b.png',
    ]);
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

  it('validates /api/ai/select-category and /api/ai/fill-listing-fields inputs, ownership, and responses', async () => {
    // select-category: missing productTitle -> 400
    const noTitle = await fetch(`${baseUrl}/api/ai/select-category`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        candidates: [{ id: '101', name: 'Earbuds', path: 'Audio > Earbuds', leaf: true }],
      }),
    });
    assert.equal(noTitle.status, 400);

    // select-category: empty candidates -> 400
    const noCandidates = await fetch(`${baseUrl}/api/ai/select-category`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ productTitle: 'Wireless Earbuds', candidates: [] }),
    });
    assert.equal(noCandidates.status, 400);

    // select-category: cross-user media -> 403
    const crossSelect = await fetch(`${baseUrl}/api/ai/select-category`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productTitle: 'Wireless Earbuds',
        imageRefs: ['/api/media/user_b/x.png'],
        candidates: [{ id: '101', name: 'Earbuds', path: 'Audio > Earbuds', leaf: true }],
      }),
    });
    assert.equal(crossSelect.status, 403);

    // select-category: valid -> 200
    const okSelect = await fetch(`${baseUrl}/api/ai/select-category`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productTitle: 'Wireless Earbuds',
        imageRefs: ['/api/media/user_a/x.png'],
        candidates: [{ id: '101', name: 'Earbuds', path: 'Audio > Earbuds', leaf: true }],
      }),
    });
    assert.equal(okSelect.status, 200);
    const okSelectJson = (await okSelect.json()) as {
      categoryId: string;
      categoryName: string;
      reason: string;
      modelUsed?: string;
    };
    assert.equal(okSelectJson.categoryId, '101');
    assert.equal(okSelectJson.categoryName, 'Earbuds');
    assert.equal(okSelectJson.reason, 'Closest title match');
    assert.equal(okSelectJson.modelUsed, 'gemini-4-hydrogen');

    // fill-listing-fields: missing categoryName -> 400
    const noCat = await fetch(`${baseUrl}/api/ai/fill-listing-fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ product: { name: 'Wireless Earbuds' } }),
    });
    assert.equal(noCat.status, 400);

    // fill-listing-fields: missing product.name -> 400
    const noProdName = await fetch(`${baseUrl}/api/ai/fill-listing-fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ categoryName: 'Earbuds', product: { name: '   ' } }),
    });
    assert.equal(noProdName.status, 400);

    // fill-listing-fields: cross-user media -> 403
    const crossFill = await fetch(`${baseUrl}/api/ai/fill-listing-fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        categoryName: 'Earbuds',
        imageRefs: ['/api/media/user_b/x.png'],
        product: { name: 'Wireless Earbuds' },
      }),
    });
    assert.equal(crossFill.status, 403);

    // fill-listing-fields: valid -> 200
    const okFill = await fetch(`${baseUrl}/api/ai/fill-listing-fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        categoryName: 'Earbuds',
        imageRefs: ['/api/media/user_a/x.png'],
        product: { name: 'Wireless Earbuds', price: 2500 },
        attributes: [{ name: 'color_family', label: 'Color', required: true, inputType: 'select', options: ['Black', 'White'] }],
        existingValues: {},
      }),
    });
    assert.equal(okFill.status, 200);
    const okFillJson = (await okFill.json()) as {
      mappedAttributes: Record<string, string | number | boolean>;
      listingFields: { packageWeight?: number; brand?: string };
      webSources?: Array<{ url: string }>;
      modelUsed?: string;
    };
    assert.equal(okFillJson.mappedAttributes.color_family, 'Black');
    assert.equal(okFillJson.listingFields.packageWeight, 0.25);
    assert.equal(okFillJson.listingFields.brand, 'No Brand');
    assert.equal(okFillJson.webSources?.[0]?.url, 'https://example.com/specs');
    assert.equal(okFillJson.modelUsed, 'gemini-4-hydrogen');
  });

  it('validates /api/ai/refine-suggestions inputs, ownership, web research, and SEO refinement', async () => {
    // Missing draft title/description/image -> 400
    const emptyDraft = await fetch(`${baseUrl}/api/ai/refine-suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'research', draft: { title: '   ' } }),
    });
    assert.equal(emptyDraft.status, 400);

    // Invalid mode -> 400
    const badMode = await fetch(`${baseUrl}/api/ai/refine-suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'unknown', draft: { title: 'Leather Wallet' } }),
    });
    assert.equal(badMode.status, 400);

    // Refine mode with no answers or suggestion -> 400
    const noAnswers = await fetch(`${baseUrl}/api/ai/refine-suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'refine',
        draft: { title: 'Leather Wallet' },
        userAnswers: { Warranty: '   ' },
        additionalSuggestion: '   ',
      }),
    });
    assert.equal(noAnswers.status, 400);

    // Cross-user media -> 403
    const crossUser = await fetch(`${baseUrl}/api/ai/refine-suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'research',
        imageRefs: ['/api/media/user_b/x.png'],
        draft: { title: 'Leather Wallet' },
      }),
    });
    assert.equal(crossUser.status, 403);

    // Valid research mode -> 200
    const okResearch = await fetch(`${baseUrl}/api/ai/refine-suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'research',
        imageRefs: ['/api/media/user_a/x.png'],
        draft: { title: 'Leather Wallet' },
        missingQuestions: [{ field: 'Material', question: 'What is the material?', reason: 'Not confirmed' }],
      }),
    });
    assert.equal(okResearch.status, 200);
    const researchJson = (await okResearch.json()) as {
      resolvedFromWeb: Array<{ field: string; value: string }>;
      remainingQuestions: unknown[];
      webSources: Array<{ url: string }>;
      modelUsed?: string;
    };
    assert.equal(researchJson.resolvedFromWeb[0]?.field, 'Material');
    assert.equal(researchJson.remainingQuestions.length, 0);
    assert.equal(researchJson.webSources[0]?.url, 'https://example.com/product');
    assert.equal(researchJson.modelUsed, 'gemini-4-hydrogen');

    // Valid refine mode -> 200
    const okRefine = await fetch(`${baseUrl}/api/ai/refine-suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'refine',
        draft: { title: 'Leather Wallet' },
        userAnswers: { Warranty: '12 mahine ki warranty h' },
        additionalSuggestion: 'pure leather black color, 500 gram',
      }),
    });
    assert.equal(okRefine.status, 200);
    const refineJson = (await okRefine.json()) as {
      title: string;
      packageWeight?: number;
      refinedAnswers: Array<{ field: string; seoValue: string }>;
      remainingQuestions: unknown[];
    };
    assert.match(refineJson.title, /SEO Optimized/);
    assert.equal(refineJson.packageWeight, 0.5);
    assert.equal(refineJson.refinedAnswers[0]?.seoValue, '12-Month Brand Warranty');
    assert.equal(refineJson.remainingQuestions.length, 0);
  });
});

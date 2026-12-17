import assert from 'node:assert/strict';
import dns from 'dns/promises';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { CustomMarketplaceAdapter } from '../server/adapters/CustomMarketplaceAdapter.ts';
import { ShopifyAdapter } from '../server/adapters/ShopifyAdapter.ts';
import { WooCommerceAdapter } from '../server/adapters/WooCommerceAdapter.ts';
import type { AdapterContext, AdapterListingPayload } from '../server/adapters/types.ts';

function makePayload(): AdapterListingPayload {
  return {
    product: {
      id: 'prod_1',
      ownerId: 'user_a',
      name: 'Desk Lamp',
      description: 'Warm LED desk lamp',
      images: ['https://cdn.example.com/lamp.jpg'],
      brand: 'Luma',
      sku: 'LAMP-01',
      price: 35,
      currency: 'USD',
      stockQuantity: 10,
      weight: 0.8,
      dimensions: { length: 20, width: 12, height: 30, unit: 'cm' },
      category: 'Lighting',
      attributes: {},
      variants: [],
      status: 'ready',
    },
    mappedCategoryId: '15',
    mappedCategoryName: 'Lighting',
    mappedAttributes: { vendor: 'Luma' },
    listingTitle: 'Desk Lamp',
    listingPrice: 35,
    listingStock: 10,
    uploadedImageUrls: ['https://cdn.example.com/lamp.jpg'],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Shopify, WooCommerce, and Custom adapters live safeguards', () => {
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

  it('ShopifyAdapter blocks private /api/media/, updates via PUT without calling createProduct, and returns Unverified on missing status', async () => {
    const adapter = new ShopifyAdapter();
    const ctx: AdapterContext = {
      store: {
        storeId: 's_shp',
        ownerId: 'user_a',
        displayName: 'Shop',
        marketplaceType: 'shopify',
        apiBaseUrl: 'https://demo.myshopify.com/admin/api/2025-01',
        mode: 'live',
      },
      secrets: { accessToken: 'shpat_123' },
    };

    const upload = await adapter.uploadImages(ctx, ['/api/media/user_a/pic.png']);
    assert.equal(upload.ok, false);
    assert.deepEqual(upload.uploadedUrls, []);

    const createSpy = mock.method(adapter, 'createProduct');
    let method = '';
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      method = init?.method || 'GET';
      if (method === 'PUT') {
        return jsonResponse({ product: { id: 777, handle: 'desk-lamp' } });
      }
      return jsonResponse({ product: {} });
    });

    const updated = await adapter.updateProduct(ctx, '777', makePayload());
    assert.equal(updated.ok, true);
    assert.equal(method, 'PUT');
    assert.equal(createSpy.mock.callCount(), 0);

    const status = await adapter.fetchListingStatus(ctx, '777');
    assert.equal(status.ok, false);
    assert.equal(status.marketplaceStatus, 'Unverified');
  });

  it('WooCommerceAdapter blocks private /api/media/, updates via PUT without calling createProduct, and returns Unverified on missing status', async () => {
    const adapter = new WooCommerceAdapter();
    const ctx: AdapterContext = {
      store: {
        storeId: 's_woo',
        ownerId: 'user_a',
        displayName: 'Woo',
        marketplaceType: 'woocommerce',
        apiBaseUrl: 'https://shop.example.com/wp-json/wc/v3',
        appKey: 'ck_123',
        mode: 'live',
      },
      secrets: { appSecret: 'cs_456' },
    };

    const upload = await adapter.uploadImages(ctx, ['/api/media/user_a/pic.png']);
    assert.equal(upload.ok, false);
    assert.deepEqual(upload.uploadedUrls, []);

    const createSpy = mock.method(adapter, 'createProduct');
    let method = '';
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      method = init?.method || 'GET';
      if (method === 'PUT') {
        return jsonResponse({ id: 88, permalink: 'https://shop.example.com/product/lamp/' });
      }
      return jsonResponse({});
    });

    const updated = await adapter.updateProduct(ctx, '88', makePayload());
    assert.equal(updated.ok, true);
    assert.equal(method, 'PUT');
    assert.equal(createSpy.mock.callCount(), 0);

    const status = await adapter.fetchListingStatus(ctx, '88');
    assert.equal(status.ok, false);
    assert.equal(status.marketplaceStatus, 'Unverified');
  });

  it('CustomMarketplaceAdapter blocks non-HTTPS images, rejects missing create id, updates via PUT, and returns Unverified on missing status', async () => {
    const adapter = new CustomMarketplaceAdapter();
    const ctx: AdapterContext = {
      store: {
        storeId: 's_cst',
        ownerId: 'user_a',
        displayName: 'Custom',
        marketplaceType: 'custom',
        apiBaseUrl: 'https://api.example.com/v1',
        mode: 'live',
      },
      secrets: { accessToken: 'tok_123' },
    };

    const uploadLocal = await adapter.uploadImages(ctx, ['/api/media/user_a/pic.png']);
    assert.equal(uploadLocal.ok, false);
    const uploadHttp = await adapter.uploadImages(ctx, ['http://cdn.example.com/a.jpg']);
    assert.equal(uploadHttp.ok, false);

    mock.method(globalThis, 'fetch', async () => jsonResponse({ ok: true }));
    const missingId = await adapter.createProduct(ctx, makePayload());
    assert.equal(missingId.ok, false);
    assert.equal(missingId.status, 'failed');
    assert.equal(missingId.externalListingId, undefined);

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    const createSpy = mock.method(adapter, 'createProduct');
    let method = '';
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      method = init?.method || 'GET';
      if (method === 'PUT') return jsonResponse({ id: 'ext_9' });
      return jsonResponse({});
    });

    const updated = await adapter.updateProduct(ctx, 'ext_9', makePayload());
    assert.equal(updated.ok, true);
    assert.equal(method, 'PUT');
    assert.equal(createSpy.mock.callCount(), 0);

    const status = await adapter.fetchListingStatus(ctx, 'ext_9');
    assert.equal(status.ok, false);
    assert.equal(status.marketplaceStatus, 'Unverified');
  });
});

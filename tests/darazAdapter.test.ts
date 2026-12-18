import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'dns/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import {
  DARAZ_MAX_IMAGE_UPLOAD_BYTES,
  DARAZ_SIGN_METHOD,
  DarazAdapter,
  buildDarazCreateProductXml,
  buildDarazMigrateImageXml,
  buildDarazSignatureBase,
  buildDarazUpdateProductXml,
  clearDarazCategoryCacheForTesting,
  escapeXml,
  flattenDarazCategoryTree,
  isDarazHostedImageUrl,
  isDarazSuccessCode,
  isValidXmlTagName,
  searchDarazCategories,
  signDarazRequest,
} from '../server/adapters/DarazAdapter.ts';
import type { AdapterContext, AdapterListingPayload } from '../server/adapters/types.ts';
import {
  LocalMediaStorageProvider,
  setMediaStorageProviderForTesting,
} from '../server/services/mediaStorage.ts';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const VALID_WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x12, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
]);

function makeCtx(overrides: Partial<AdapterContext['store']> = {}, secretsOverride: AdapterContext['secrets'] = {}): AdapterContext {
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
      appSecret: 'super_secret_app_key_value',
      accessToken: '50000800_access_token_value',
      refreshToken: '50000900_refresh_token_value',
      ...secretsOverride,
    },
  };
}

function makePayload(overrides: Partial<AdapterListingPayload> = {}): AdapterListingPayload {
  return {
    product: {
      id: 'prod_1',
      ownerId: 'user_a',
      name: 'Alpha & Beta <Pro> "Earbuds" \'X\'',
      description: 'Crisp sound & deep bass <20Hz-20kHz>.\u0000\u0007',
      images: ['/api/media/user_a/item.png'],
      brand: 'Sonic & Co',
      sku: 'SKU-100',
      price: 2499,
      currency: 'PKR',
      stockQuantity: 15,
      weight: 0.35,
      dimensions: { length: 10, width: 5, height: 2, unit: 'cm' },
      category: 'Audio',
      attributes: {},
      variants: [],
      status: 'ready',
    },
    mappedCategoryId: '10100401',
    mappedCategoryName: 'Wireless Earbuds',
    mappedAttributes: {
      warranty_type: 'Seller Warranty',
      color_family: 'Black & Silver',
    },
    listingTitle: 'Alpha & Beta <Pro> "Earbuds" \'X\'',
    listingPrice: 2499,
    listingStock: 15,
    uploadedImageUrls: ['https://static-01.daraz.pk/p/abc123.jpg'],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DarazAdapter signing and helpers', () => {
  it('builds canonical ASCII-sorted signature base excluding sign and undefined values', () => {
    const base = buildDarazSignatureBase('/product/create', {
      timestamp: '1700000000000',
      app_key: '123456',
      sign_method: DARAZ_SIGN_METHOD,
      access_token: 'tok_abc',
      payload: '<Request/>',
      sign: 'SHOULD_BE_IGNORED',
      optional: undefined,
      emptyVal: '',
      Z_upper: '1',
      a_lower: '2',
    });
    assert.equal(
      base,
      '/product/createZ_upper1a_lower2access_tokentok_abcapp_key123456emptyValpayload<Request/>sign_methodsha256timestamp1700000000000'
    );
  });

  it('produces uppercase HMAC-SHA256 hex digest matching crypto reference', () => {
    const secret = 'test_secret_987';
    const params = {
      app_key: '123456',
      timestamp: '1700000000000',
      sign_method: DARAZ_SIGN_METHOD,
      access_token: 'tok_xyz',
      payload: '<Request><Product/></Request>',
    };
    const expected = crypto
      .createHmac('sha256', Buffer.from(secret, 'utf8'))
      .update(Buffer.from(buildDarazSignatureBase('/product/create', params), 'utf8'))
      .digest('hex')
      .toUpperCase();

    const actual = signDarazRequest(secret, '/product/create', params);
    assert.equal(actual, expected);
    assert.match(actual, /^[0-9A-F]{64}$/);
  });

  it('normalizes missing leading slash on apiPath and rejects empty secret', () => {
    const withSlash = signDarazRequest('sec', '/seller/get', { app_key: '1' });
    const withoutSlash = signDarazRequest('sec', 'seller/get', { app_key: '1' });
    assert.equal(withSlash, withoutSlash);
    assert.throws(() => signDarazRequest('', '/seller/get', { app_key: '1' }), /App Secret is required/);
  });

  it('omits access_token when includeAccessToken is false in authenticate()', () => {
    const adapter = new DarazAdapter();
    const auth = adapter.authenticate(
      makeCtx(),
      '/auth/token/refresh',
      { refresh_token: 'rt_1', sign: 'forged' },
      { includeAccessToken: false, timestamp: '1700000000000' }
    );
    assert.ok(auth.queryParams);
    assert.equal(auth.queryParams.access_token, undefined);
    assert.equal(auth.queryParams.sign_method, 'sha256');
    assert.equal(auth.queryParams.refresh_token, 'rt_1');
    assert.equal(
      auth.queryParams.sign,
      signDarazRequest('super_secret_app_key_value', '/auth/token/refresh', {
        app_key: '501234',
        timestamp: '1700000000000',
        sign_method: 'sha256',
        refresh_token: 'rt_1',
      })
    );
  });

  it('returns UNSIGNED_DEMO in demo mode without appSecret and throws in live mode', () => {
    const adapter = new DarazAdapter();
    const demoAuth = adapter.authenticate(makeCtx({ mode: 'demo', appKey: '' }, { appSecret: '' }), '/seller/get');
    assert.equal(demoAuth.queryParams?.sign, 'UNSIGNED_DEMO');
    assert.equal(demoAuth.queryParams?.app_key, 'DEMO_APP_KEY');

    assert.throws(
      () => adapter.authenticate(makeCtx({ mode: 'live' }, { appSecret: '' }), '/seller/get'),
      /require an App Secret/
    );
  });

  it('validates Daraz success codes and Daraz-hosted CDN URLs', () => {
    assert.equal(isDarazSuccessCode('0'), true);
    assert.equal(isDarazSuccessCode(0), true);
    assert.equal(isDarazSuccessCode(''), false);
    assert.equal(isDarazSuccessCode(undefined), false);
    assert.equal(isDarazSuccessCode('InvalidSignature'), false);
    assert.equal(isDarazSuccessCode('1'), false);

    assert.equal(isDarazHostedImageUrl('https://static-01.daraz.pk/p/a.jpg'), true);
    assert.equal(isDarazHostedImageUrl('https://pk-live-21.slatic.net/kf/a.png'), true);
    assert.equal(isDarazHostedImageUrl('http://static-01.daraz.pk/p/a.jpg'), false);
    assert.equal(isDarazHostedImageUrl('https://example.com/a.jpg'), false);
    assert.equal(isDarazHostedImageUrl('/api/media/user_a/a.jpg'), false);
  });
});

describe('Daraz XML payload generation', () => {
  it('escapes all five XML entities and strips illegal XML 1.0 control characters', () => {
    const escaped = escapeXml('A & B < C > D "E" \'F\'\u0000\u0008\u000B\u000C\u001F\n\t');
    assert.equal(escaped, 'A &amp; B &lt; C &gt; D &quot;E&quot; &apos;F&apos;\n\t');
  });

  it('validates XML tag names strictly', () => {
    assert.equal(isValidXmlTagName('color_family'), true);
    assert.equal(isValidXmlTagName('warranty.type-1'), true);
    assert.equal(isValidXmlTagName(''), false);
    assert.equal(isValidXmlTagName('1invalid'), false);
    assert.equal(isValidXmlTagName('bad tag'), false);
    assert.equal(isValidXmlTagName('a<b'), false);
    assert.equal(isValidXmlTagName('xmlLang'), false);
    assert.equal(isValidXmlTagName('XML_DATA'), false);
  });

  it('builds escaped create XML with single SKU, images, dimensions, and attributes', () => {
    const xml = buildDarazCreateProductXml(makePayload());
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><Request><Product>'));
    assert.ok(xml.endsWith('</Product></Request>'));
    assert.ok(xml.includes('<PrimaryCategory>10100401</PrimaryCategory>'));
    assert.ok(xml.includes('<name>Alpha &amp; Beta &lt;Pro&gt; &quot;Earbuds&quot; &apos;X&apos;</name>'));
    assert.ok(xml.includes('<description>Crisp sound &amp; deep bass &lt;20Hz-20kHz&gt;.</description>'));
    assert.ok(xml.includes('<brand>Sonic &amp; Co</brand>'));
    assert.ok(xml.includes('<color_family>Black &amp; Silver</color_family>'));
    assert.ok(xml.includes('<warranty_type>Seller Warranty</warranty_type>'));
    assert.ok(xml.includes('<SellerSku>SKU-100</SellerSku>'));
    assert.ok(xml.includes('<quantity>15</quantity>'));
    assert.ok(xml.includes('<price>2499</price>'));
    assert.ok(xml.includes('<package_weight>0.35</package_weight>'));
    assert.ok(xml.includes('<package_length>10</package_length>'));
    assert.ok(xml.includes('<package_width>5</package_width>'));
    assert.ok(xml.includes('<package_height>2</package_height>'));
    assert.ok(xml.includes('<Images><Image>https://static-01.daraz.pk/p/abc123.jpg</Image></Images>'));
  });

  it('converts inches and millimeters to cm and supports multi-variant SKUs', () => {
    const base = makePayload();
    base.product.dimensions = { length: 10, width: 2, height: 1, unit: 'in' };
    base.product.brand = '';
    base.product.variants = [
      {
        id: 'v1',
        sku: 'SKU-RED',
        title: 'Red',
        price: 1500,
        stockQuantity: 4,
        options: { color_family: 'Red', 'bad key!': 'ignored', xmlTag: 'ignored' },
      },
      {
        id: 'v2',
        sku: 'SKU-BLUE',
        title: 'Blue',
        price: 1600,
        stockQuantity: 0,
        options: { color_family: 'Blue' },
      },
    ];
    const xmlIn = buildDarazCreateProductXml(base);
    assert.ok(xmlIn.includes('<brand>No Brand</brand>'));
    assert.ok(xmlIn.includes('<package_length>25.4</package_length>'));
    assert.ok(xmlIn.includes('<package_width>5.08</package_width>'));
    assert.ok(xmlIn.includes('<package_height>2.54</package_height>'));
    assert.ok(xmlIn.includes('<SellerSku>SKU-RED</SellerSku>'));
    assert.ok(xmlIn.includes('<SellerSku>SKU-BLUE</SellerSku>'));
    assert.ok(!xmlIn.includes('bad key!'));
    assert.ok(!xmlIn.includes('xmlTag'));

    base.product.dimensions = { length: 120, width: 50, height: 25, unit: 'mm' };
    const xmlMm = buildDarazCreateProductXml(base);
    assert.ok(xmlMm.includes('<package_length>12</package_length>'));
    assert.ok(xmlMm.includes('<package_width>5</package_width>'));
    assert.ok(xmlMm.includes('<package_height>2.5</package_height>'));
  });

  it('rejects missing category, invalid mapped attribute tag name, and empty SellerSku', () => {
    assert.throws(() => buildDarazCreateProductXml(makePayload({ mappedCategoryId: '' })), /PrimaryCategory/);
    assert.throws(
      () => buildDarazCreateProductXml(makePayload({ mappedAttributes: { 'invalid<tag>': 'x' } })),
      /Invalid Daraz attribute key/
    );
    const noSku = makePayload();
    noSku.product.sku = '   ';
    assert.throws(() => buildDarazCreateProductXml(noSku), /SellerSku/);
  });

  it('builds update XML with ItemId (and no PrimaryCategory) and escapes migrate image URL', () => {
    const updateXml = buildDarazUpdateProductXml('99887766', makePayload());
    assert.ok(updateXml.includes('<ItemId>99887766</ItemId>'));
    assert.ok(!updateXml.includes('<PrimaryCategory>'));
    assert.throws(() => buildDarazUpdateProductXml('  ', makePayload()), /ItemId/);

    const migrateXml = buildDarazMigrateImageXml('https://cdn.example.com/a.jpg?w=800&h=600');
    assert.equal(
      migrateXml,
      '<?xml version="1.0" encoding="UTF-8"?><Request><Image><Url>https://cdn.example.com/a.jpg?w=800&amp;h=600</Url></Image></Request>'
    );
  });

  it('flattens recursive Daraz category tree preserving full paths and leaf flags', () => {
    const flat = flattenDarazCategoryTree([
      {
        category_id: 1,
        name: 'Electronics',
        leaf: false,
        children: [
          {
            category_id: 10,
            name: 'Audio',
            leaf: false,
            children: [{ category_id: 101, name: 'Earbuds', leaf: true }],
          },
          { category_id: 11, name: 'Cables', leaf: true },
        ],
      },
    ]);
    assert.equal(flat.length, 4);
    assert.deepEqual(flat[2], {
      id: '101',
      name: 'Earbuds',
      path: 'Electronics > Audio > Earbuds',
      leaf: true,
    });
  });

  it('scores multi-word product titles in searchDarazCategories with stemming and stopwords', () => {
    const pool = [
      { id: '1', name: 'Wireless Earbuds', path: 'TV, Audio & Wearables > Headphones > Wireless Earbuds', leaf: true },
      { id: '2', name: 'Phone Cases', path: 'Mobiles > Accessories > Phone Cases', leaf: true },
      { id: '3', name: 'Mechanical Keyboards', path: 'Computers > Keyboards > Mechanical Keyboards', leaf: true },
    ];
    const results = searchDarazCategories(pool, 'Premium Bluetooth Wireless Earbud with Charging Case for Gaming');
    assert.ok(results.length >= 1);
    assert.equal(results[0].id, '1');
  });

  it('emits special_price and highlights HTML while skipping internal app attribute keys', () => {
    const payload = makePayload({
      mappedAttributes: {
        warranty_type: 'No Warranty',
        Cost: '1200',
        urduName: 'وائرلیس ایئربڈز',
        productVolume: '200 cm³',
        dangerousGoods: 'None',
        specialPrice: 1999,
      },
    });
    payload.product.attributes = { specialPrice: 1999, Cost: 1200 };
    payload.product.aiMetadata = {
      keyFeatures: [],
      searchKeywords: [],
      highlights: ['Active noise cancellation', 'USB-C fast charging'],
      suggestedCategory: '',
      missingInfoQuestions: [],
      missingInfoConfirmed: true,
    };

    const xml = buildDarazCreateProductXml(payload);
    assert.ok(xml.includes('<special_price>1999</special_price>'));
    assert.ok(xml.includes('<special_from_date>'));
    assert.ok(xml.includes('<special_to_date>'));
    assert.ok(xml.includes('<short_description>'));
    assert.ok(xml.includes('Active noise cancellation'));
    assert.ok(!xml.includes('<Cost>'));
    assert.ok(!xml.includes('<urduName>'));
    assert.ok(!xml.includes('<productVolume>'));
    assert.ok(!xml.includes('<dangerousGoods>'));
  });
});

describe('DarazAdapter live and demo operations (mocked network)', () => {
  const adapter = new DarazAdapter();
  let tempDir = '';
  let localProvider: LocalMediaStorageProvider;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daraz-adapter-test-'));
    localProvider = new LocalMediaStorageProvider(tempDir);
    setMediaStorageProviderForTesting(localProvider);
  });

  beforeEach(() => {
    clearDarazCategoryCacheForTesting();
    mock.method(
      dns,
      'lookup',
      (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup
    );
  });

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    setMediaStorageProviderForTesting(null);
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('separates Demo Mode from Live Mode without calling fetch', async () => {
    const fetchMock = mock.method(globalThis, 'fetch', async () => {
      throw new Error('fetch should not be called in demo mode');
    });
    const demoCtx = makeCtx({ mode: 'demo' }, {});

    const conn = await adapter.testConnection(demoCtx);
    assert.equal(conn.ok, true);
    assert.equal(conn.isDemoMock, true);
    assert.equal(conn.status, 'demo');

    const cats = await adapter.fetchCategories(demoCtx, 'earbuds');
    assert.equal(cats.isDemoMock, true);
    assert.ok(cats.categories.length > 0);

    const upload = await adapter.uploadImages(demoCtx, ['/api/media/user_a/a.png']);
    assert.equal(upload.ok, true);
    assert.equal(upload.isDemoMock, true);
    assert.match(upload.uploadedUrls[0], /^https:\/\/demo-cdn\.daraz\.pk\//);

    const created = await adapter.createProduct(demoCtx, makePayload());
    assert.equal(created.ok, true);
    assert.equal(created.isDemoMock, true);
    assert.equal(created.status, 'demo_published');
    assert.match(created.externalListingId || '', /^DRZ-DEMO-/);

    const updated = await adapter.updateProduct(demoCtx, 'DRZ-DEMO-1', makePayload());
    assert.equal(updated.ok, true);
    assert.equal(updated.isDemoMock, true);

    const status = await adapter.fetchListingStatus(demoCtx, 'DRZ-DEMO-1');
    assert.equal(status.ok, true);
    assert.equal(status.isDemoMock, true);

    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it('reports exact missing credentials in live testConnection without calling fetch', async () => {
    const fetchMock = mock.method(globalThis, 'fetch', async () => {
      throw new Error('fetch should not be called when required live credentials are missing');
    });

    const missingSecret = await adapter.testConnection(makeCtx({}, { appSecret: '   ' }));
    assert.equal(missingSecret.ok, false);
    assert.equal(missingSecret.status, 'error');
    assert.match(missingSecret.message, /Live Daraz mode requires App Key, App Secret, and Access Token\./);
    assert.match(missingSecret.message, /Missing: App Secret\./);

    const missingToken = await adapter.testConnection(makeCtx({}, { accessToken: undefined }));
    assert.equal(missingToken.ok, false);
    assert.match(missingToken.message, /Missing: Access Token\./);

    const missingAll = await adapter.testConnection(
      makeCtx({ appKey: '' }, { appSecret: '', accessToken: '' })
    );
    assert.equal(missingAll.ok, false);
    assert.match(missingAll.message, /Missing: App Key, App Secret, Access Token\./);

    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it('uploads owned PNG bytes via multipart FormData with signed fields excluding binary file', async () => {
    await localProvider.save('user_a', 'sample.png', VALID_PNG_BYTES);
    let capturedUrl = '';
    const capturedForms: FormData[] = [];
    const ctx = makeCtx();

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.body instanceof FormData);
      capturedForms.push(init.body);
      return jsonResponse({
        code: '0',
        data: { image: { hash_code: 'h1', url: 'https://pk-live-21.slatic.net/kf/uploaded.png' } },
      });
    });

    const result = await adapter.uploadImages(ctx, ['/api/media/user_a/sample.png']);
    assert.equal(result.ok, true);
    assert.equal(result.isDemoMock, false);
    assert.deepEqual(result.uploadedUrls, ['https://pk-live-21.slatic.net/kf/uploaded.png']);
    assert.equal(capturedUrl, 'https://api.daraz.pk/rest/image/upload');
    assert.equal(capturedForms.length, 1);
    const capturedForm = capturedForms[0];

    const fileEntry = capturedForm.get('image');
    assert.ok(fileEntry instanceof Blob);
    assert.equal(fileEntry.size, VALID_PNG_BYTES.length);

    const sign = String(capturedForm.get('sign') || '');
    const timestamp = String(capturedForm.get('timestamp') || '');
    const expectedSign = signDarazRequest(ctx.secrets.appSecret!, '/image/upload', {
      app_key: ctx.store.appKey!,
      access_token: ctx.secrets.accessToken!,
      sign_method: 'sha256',
      timestamp,
    });
    assert.equal(sign, expectedSign);
  });

  it('rejects cross-user media, unsupported MIME (WebP), oversized files, non-HTTPS refs, and API failures in uploadImages', async () => {
    await localProvider.save('user_b', 'other.png', VALID_PNG_BYTES);
    await localProvider.save('user_a', 'pic.webp', VALID_WEBP_BYTES);
    await localProvider.save('user_a', 'huge.png', Buffer.concat([VALID_PNG_BYTES, Buffer.alloc(DARAZ_MAX_IMAGE_UPLOAD_BYTES)]));
    await localProvider.save('user_a', 'ok.png', VALID_PNG_BYTES);
    const ctx = makeCtx();

    const crossUser = await adapter.uploadImages(ctx, ['/api/media/user_b/other.png']);
    assert.equal(crossUser.ok, false);
    assert.deepEqual(crossUser.uploadedUrls, []);
    assert.match(crossUser.error || '', /Forbidden/i);

    const webp = await adapter.uploadImages(ctx, ['/api/media/user_a/pic.webp']);
    assert.equal(webp.ok, false);
    assert.match(webp.error || '', /JPEG and PNG/i);

    const huge = await adapter.uploadImages(ctx, ['/api/media/user_a/huge.png']);
    assert.equal(huge.ok, false);
    assert.match(huge.error || '', /3 MB/i);

    const nonHttps = await adapter.uploadImages(ctx, ['http://example.com/a.jpg']);
    assert.equal(nonHttps.ok, false);
    assert.deepEqual(nonHttps.uploadedUrls, []);

    mock.method(globalThis, 'fetch', async () =>
      jsonResponse({ code: 'ApiCallLimit', message: 'Insufficient permission for /image/upload' })
    );
    const apiErr = await adapter.uploadImages(ctx, ['/api/media/user_a/ok.png']);
    assert.equal(apiErr.ok, false);
    assert.deepEqual(apiErr.uploadedUrls, []);
    assert.match(apiErr.error || '', /Insufficient permission/);

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0', data: { image: {} } }));
    const missingUrl = await adapter.uploadImages(ctx, ['/api/media/user_a/ok.png']);
    assert.equal(missingUrl.ok, false);
    assert.deepEqual(missingUrl.uploadedUrls, []);
  });

  it('passes through Daraz CDN URLs and migrates external HTTPS URLs via /image/migrate', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body || '') });
      return jsonResponse({
        code: '0',
        data: { image: { url: 'https://static-01.daraz.pk/p/migrated.jpg' } },
      });
    });

    const res = await adapter.uploadImages(makeCtx(), [
      'https://pk-live-21.slatic.net/kf/already.jpg',
      'https://cdn.example.com/ext.jpg',
    ]);
    assert.equal(res.ok, true);
    assert.deepEqual(res.uploadedUrls, [
      'https://pk-live-21.slatic.net/kf/already.jpg',
      'https://static-01.daraz.pk/p/migrated.jpg',
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.daraz.pk/rest/image/migrate');
    const parsedBody = new URLSearchParams(calls[0].body);
    assert.ok((parsedBody.get('payload') || '').includes('<Url>https://cdn.example.com/ext.jpg</Url>'));
  });

  it('blocks createProduct on non-HTTPS images, handles valid response, missing item_id, missing code, and HTTP 500', async () => {
    const ctx = makeCtx();
    const fetchMock = mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0', data: { item_id: 556677 } }));

    const blocked = await adapter.createProduct(
      ctx,
      makePayload({ uploadedImageUrls: ['/api/media/user_a/local.png'] })
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'failed');
    assert.equal(fetchMock.mock.callCount(), 0);

    // Valid response with form-encoded XML payload
    let sentBody = '';
    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(input), 'https://api.daraz.pk/rest/product/create');
      assert.equal(init?.method, 'POST');
      sentBody = String(init?.body || '');
      return jsonResponse({ code: '0', request_id: 'req-1', data: { item_id: 55667788, sku_list: [] } });
    });
    const okRes = await adapter.createProduct(ctx, makePayload());
    assert.equal(okRes.ok, true);
    assert.equal(okRes.isDemoMock, false);
    assert.equal(okRes.status, 'published');
    assert.equal(okRes.externalListingId, '55667788');
    assert.equal(okRes.externalListingUrl, 'https://www.daraz.pk/products/-i55667788.html');
    const form = new URLSearchParams(sentBody);
    assert.ok((form.get('payload') || '').startsWith('<?xml version="1.0"'));

    // Missing item_id must NEVER fabricate DRZ-* ID
    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0', request_id: 'req-2', data: {} }));
    const missingId = await adapter.createProduct(ctx, makePayload());
    assert.equal(missingId.ok, false);
    assert.equal(missingId.status, 'failed');
    assert.equal(missingId.externalListingId, undefined);
    assert.equal(missingId.rawSummary?.unverified, true);

    // Missing code
    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => jsonResponse({ data: { item_id: 999 } }));
    const missingCode = await adapter.createProduct(ctx, makePayload());
    assert.equal(missingCode.ok, false);
    assert.equal(missingCode.status, 'failed');

    // HTTP 500
    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => new Response('gateway failure', { status: 500 }));
    const httpErr = await adapter.createProduct(ctx, makePayload());
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.status, 'failed');
  });

  it('updateProduct calls /product/update with ItemId and never calls createProduct', async () => {
    const createSpy = mock.method(adapter, 'createProduct');
    let calledUrl = '';
    let payloadXml = '';

    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      calledUrl = String(input);
      payloadXml = new URLSearchParams(String(init?.body || '')).get('payload') || '';
      return jsonResponse({ code: '0', request_id: 'req-upd' });
    });

    const emptyId = await adapter.updateProduct(makeCtx(), '', makePayload());
    assert.equal(emptyId.ok, false);
    assert.equal(emptyId.status, 'failed');

    const res = await adapter.updateProduct(makeCtx(), '445566', makePayload());
    assert.equal(res.ok, true);
    assert.equal(res.status, 'published');
    assert.equal(res.externalListingId, '445566');
    assert.equal(calledUrl, 'https://api.daraz.pk/rest/product/update');
    assert.ok(payloadXml.includes('<ItemId>445566</ItemId>'));
    assert.equal(createSpy.mock.callCount(), 0);
  });

  it('fetchListingStatus returns Unverified when status is missing and real status when present', async () => {
    mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0', data: {} }));
    const missing = await adapter.fetchListingStatus(makeCtx(), '445566');
    assert.equal(missing.ok, false);
    assert.equal(missing.marketplaceStatus, 'Unverified');

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0', data: { status: 'Inactive' } }));
    const live = await adapter.fetchListingStatus(makeCtx(), '445566');
    assert.equal(live.ok, true);
    assert.equal(live.marketplaceStatus, 'Inactive');
  });

  it('fetchCategories returns filtered leaf categories in live mode and refreshToken sends POST form without access_token', async () => {
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/category/tree/get')) {
        return jsonResponse({
          code: '0',
          data: [
            {
              category_id: 1,
              name: 'Audio',
              leaf: false,
              children: [
                { category_id: 101, name: 'Wireless Earbuds', leaf: true },
                { category_id: 102, name: 'Speakers', leaf: true },
              ],
            },
          ],
        });
      }
      if (url.includes('/auth/token/refresh')) {
        assert.equal(init?.method, 'POST');
        const body = new URLSearchParams(String(init?.body || ''));
        assert.equal(body.get('access_token'), null);
        assert.equal(body.get('refresh_token'), '50000900_refresh_token_value');
        return jsonResponse({ code: '0', access_token: 'new_at_123', refresh_token: 'new_rt_456', expires_in: 3600 });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const cats = await adapter.fetchCategories(makeCtx(), 'earbuds');
    assert.equal(cats.isDemoMock, false);
    assert.equal(cats.categories.length, 1);
    assert.equal(cats.categories[0].id, '101');

    const refreshed = await adapter.refreshToken(makeCtx());
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.newAccessToken, 'new_at_123');
    assert.equal(refreshed.newRefreshToken, 'new_rt_456');

    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async () => jsonResponse({ code: '0' }));
    const missingToken = await adapter.refreshToken(makeCtx());
    assert.equal(missingToken.ok, false);
  });

  it('blocks live createProduct before network call when package weight or dimensions are missing', async () => {
    const fetchMock = mock.method(globalThis, 'fetch', async () =>
      jsonResponse({ code: '0', data: { item_id: 999 } })
    );

    const noWeight = makePayload();
    noWeight.product.weight = 0;
    const resWeight = await adapter.createProduct(makeCtx(), noWeight);
    assert.equal(resWeight.ok, false);
    assert.equal(resWeight.status, 'failed');
    assert.match(resWeight.message, /Package Weight/i);

    const noLength = makePayload();
    noLength.product.dimensions = { length: 0, width: 5, height: 2, unit: 'cm' };
    const resLength = await adapter.createProduct(makeCtx(), noLength);
    assert.equal(resLength.ok, false);
    assert.equal(resLength.status, 'failed');
    assert.match(resLength.message, /Package Length/i);

    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it('normalizes live fetchAttributes mandatory flags, input types, and deduplicated options with enName fallback', async () => {
    mock.method(globalThis, 'fetch', async () =>
      jsonResponse({
        code: '0',
        data: [
          { name: 'optional_note', label: 'Note', is_mandatory: 0, input_type: 'text' },
          {
            name: 'color_family',
            label: 'Color Family',
            is_mandatory: '1',
            input_type: 'singleSelect',
            options: [
              { name: ' Black ' },
              { name: 'Black' },
              { name: '', enName: 'White' },
              'Blue',
            ],
          },
          { name: 'is_waterproof', label: 'Waterproof', is_mandatory: true, input_type: 'boolean' },
          { name: 'battery_mah', label: 'Battery', is_mandatory: 0, input_type: 'numeric' },
        ],
      })
    );

    const res = await adapter.fetchAttributes(makeCtx(), '101');
    assert.equal(res.isDemoMock, false);
    assert.equal(res.attributes.length, 4);
    // Required attributes sorted first
    assert.equal(res.attributes[0].required, true);
    assert.equal(res.attributes[1].required, true);
    const color = res.attributes.find((a) => a.name === 'color_family');
    assert.ok(color);
    assert.equal(color.inputType, 'select');
    assert.deepEqual(color.options, ['Black', 'White', 'Blue']);
    const waterproof = res.attributes.find((a) => a.name === 'is_waterproof');
    assert.equal(waterproof?.inputType, 'boolean');
    const battery = res.attributes.find((a) => a.name === 'battery_mah');
    assert.equal(battery?.inputType, 'number');
  });

  it('parses wrapped data, subCategories, alternate keys, string/numeric leaf flags, and deduplicates IDs', () => {
    const flat = flattenDarazCategoryTree({
      categories: [
        {
          categoryId: '10',
          categoryName: 'Fashion',
          leaf: 'false',
          subCategories: [
            { id: 100, category_name: 'T-Shirts', leaf: 1 },
            { category_id: 100, name: 'T-Shirts Duplicate', leaf: 'true' },
            { category_id: 101, enName: 'Jeans', leaf: '1' },
          ],
        },
      ],
    });
    assert.equal(flat.length, 3);
    assert.deepEqual(flat[1], {
      id: '100',
      name: 'T-Shirts',
      path: 'Fashion > T-Shirts',
      leaf: true,
    });
    assert.equal(flat[2].id, '101');
    assert.equal(flat[2].leaf, true);

    const byId = searchDarazCategories(flat, '101');
    assert.equal(byId[0]?.id, '101');
  });

  it('never caches empty live category responses and retries with language_code=en_US before throwing', async () => {
    let calls = 0;
    mock.method(globalThis, 'fetch', async () => {
      calls += 1;
      return jsonResponse({ code: '0', data: [] });
    });

    await assert.rejects(
      () => adapter.fetchCategories(makeCtx(), ''),
      /returned 0 categories/i
    );
    assert.equal(calls, 2);

    // Subsequent call must still hit fetch (empty result was not cached)
    mock.restoreAll();
    mock.method(dns, 'lookup', (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup);
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input);
      assert.ok(url.startsWith('https://api.daraz.pk/rest/category/tree/get'));
      return jsonResponse({
        code: '0',
        data: [{ category_id: 501, name: 'Chargers', leaf: true }],
      });
    });

    const recovered = await adapter.fetchCategories(
      makeCtx({ apiBaseUrl: 'https://api.daraz.pk', appKey: '  123456  ' }, { appSecret: '  secret_val  ' }),
      ''
    );
    assert.equal(recovered.categories.length, 1);
    assert.equal(recovered.categories[0].id, '501');
  });

  it('retries live fetchCategories without access_token when Daraz rejects an expired token', async () => {
    const seenTokens: Array<string | null> = [];
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      seenTokens.push(parsed.searchParams.get('access_token'));
      if (parsed.searchParams.get('access_token')) {
        return jsonResponse({ code: 'IllegalAccessToken', message: 'The access token has expired.' });
      }
      return jsonResponse({
        code: '0',
        data: [{ category_id: 777, name: 'Smartwatches', leaf: true }],
      });
    });

    const res = await adapter.fetchCategories(makeCtx(), 'watch');
    assert.equal(res.categories.length, 1);
    assert.equal(res.categories[0].id, '777');
    assert.equal(seenTokens.length, 2);
    assert.ok(seenTokens[0]);
    assert.equal(seenTokens[1], null);
  });

  it('deduplicates concurrent live fetchCategories calls into a single upstream request', async () => {
    let fetchCount = 0;
    mock.method(globalThis, 'fetch', async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      return jsonResponse({
        code: '0',
        data: [
          { category_id: 801, name: 'Earbuds', leaf: true },
          { category_id: 802, name: 'Keyboards', leaf: true },
        ],
      });
    });

    const [a, b] = await Promise.all([
      adapter.fetchCategories(makeCtx(), 'earbuds'),
      adapter.fetchCategories(makeCtx(), 'keyboard'),
    ]);
    assert.equal(fetchCount, 1);
    assert.equal(a.categories[0]?.id, '801');
    assert.equal(b.categories[0]?.id, '802');
  });

  it('skips img/image input_type attributes and retries fetchAttributes without access_token on token error', async () => {
    const seenTokens: Array<string | null> = [];
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      seenTokens.push(parsed.searchParams.get('access_token'));
      if (parsed.searchParams.get('access_token')) {
        return jsonResponse({ code: 'IllegalAccessToken', message: 'Expired access token.' });
      }
      return jsonResponse({
        code: '0',
        data: [
          { name: 'promo_banner', label: 'Promo Banner', is_mandatory: 0, input_type: 'img' },
          { name: 'size_chart', label: 'Size Chart', is_mandatory: 0, input_type: 'image' },
          {
            name: 'material',
            label: 'Material',
            is_mandatory: 1,
            input_type: 'singleSelect',
            options: [{ value: 'Cotton' }],
          },
        ],
      });
    });

    const res = await adapter.fetchAttributes(makeCtx(), '901');
    assert.equal(seenTokens.length, 2);
    assert.ok(seenTokens[0]);
    assert.equal(seenTokens[1], null);
    assert.equal(res.attributes.length, 1);
    assert.equal(res.attributes[0].name, 'material');
    assert.deepEqual(res.attributes[0].options, ['Cotton']);
  });
});

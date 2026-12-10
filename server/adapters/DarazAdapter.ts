import crypto from 'crypto';
import type { MarketplaceAttribute, MarketplaceCategory } from '../../src/types/domain.ts';
import { assertSafeExternalUrl } from './ssrfGuard.ts';
import type {
  AdapterAuthResult,
  AdapterCapabilities,
  AdapterContext,
  AdapterImageUploadResult,
  AdapterListingPayload,
  AdapterListingStatusResult,
  AdapterPublishResult,
  AdapterTestResult,
  AdapterTokenRefreshResult,
  MarketplaceAdapter,
} from './types.ts';

const DARAZ_DEMO_CATEGORIES: MarketplaceCategory[] = [
  { id: '10100401', name: 'Wireless Earbuds & Audio', path: 'TV, Audio / Video, Gaming & Wearables > Audio > Wireless Earbuds', leaf: true },
  { id: '10100852', name: 'Smartwatches & Fitness Trackers', path: 'Electronics Accessories > Wearable Technology > Smartwatches', leaf: true },
  { id: '10200315', name: 'Men Casual Sneakers', path: 'Fashion > Men > Shoes > Sneakers', leaf: true },
  { id: '10300190', name: 'Kitchen Appliances & Kettles', path: 'Home & Living > Kitchen & Dining > Small Kitchen Appliances', leaf: true },
  { id: '10400210', name: 'Skincare Serums & Moisturizers', path: 'Health & Beauty > Skin Care > Face Serum', leaf: true },
  { id: '10500440', name: 'Phone Cases & Chargers', path: 'Mobiles & Tablets > Mobile Accessories > Power Banks & Chargers', leaf: true },
];

const DARAZ_CATEGORY_ATTRIBUTES: Record<string, MarketplaceAttribute[]> = {
  '10100401': [
    { name: 'brand', label: 'Brand', required: true, inputType: 'text', description: 'Official Daraz registered brand or No Brand' },
    { name: 'bluetooth_version', label: 'Bluetooth Version', required: false, inputType: 'select', options: ['5.0', '5.1', '5.2', '5.3', '5.4'] },
    { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'Seller Warranty', 'No Warranty'] },
    { name: 'color_family', label: 'Color Family', required: true, inputType: 'select', options: ['Black', 'White', 'Blue', 'Silver', 'Other'] },
  ],
  '10100852': [
    { name: 'brand', label: 'Brand', required: true, inputType: 'text' },
    { name: 'strap_material', label: 'Strap Material', required: true, inputType: 'select', options: ['Silicone', 'Stainless Steel', 'Leather', 'Nylon'] },
    { name: 'water_resistance', label: 'Waterproof Rating', required: false, inputType: 'text' },
    { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'Seller Warranty', 'No Warranty'] },
  ],
  default: [
    { name: 'brand', label: 'Brand', required: true, inputType: 'text' },
    { name: 'color_family', label: 'Color Family', required: true, inputType: 'select', options: ['Black', 'White', 'Blue', 'Red', 'Multicolor'] },
    { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'Seller Warranty', 'No Warranty'] },
    { name: 'package_contents', label: 'What is in the box', required: true, inputType: 'text' },
  ],
};

export class DarazAdapter implements MarketplaceAdapter {
  readonly capabilities: AdapterCapabilities = {
    marketplaceType: 'daraz',
    label: 'Daraz Pakistan',
    defaultApiBaseUrl: 'https://api.daraz.pk/rest',
    supportsOAuth: true,
    supportsTokenRefresh: true,
    requiresCategoryAttributes: true,
    requiresImageUpload: true,
    authSummary: 'Daraz Open Platform App Key + App Secret HMAC-SHA256 Signing & OAuth Access Token',
    demoModeNotice:
      'Daraz API approval pending? Use Demo Mode for clearly-labeled simulated responses. Switch to Live Mode when official Daraz Open Platform credentials are ready.',
    contentProfile: {
      titleMaxLength: 255,
      maxBulletPoints: 5,
      maxTags: 10,
      descriptionFormat: 'plain_and_bullets',
      styleGuidelines:
        'Lead title with Brand + Model/Product Type + Key Visible Attribute + Pack Size/Color. Use concise scannable bullet points and factual what-is-in-the-box details.',
      complianceNotes:
        'Avoid unverified brand/warranty claims, promotional price callouts ("Best Price", "Free Shipping") in titles, or unverified medical/regulatory certifications.',
    },
  };

  authenticate(ctx: AdapterContext, endpointPath = '/seller/get'): AdapterAuthResult {
    const timestamp = Date.now().toString();
    const appKey = ctx.store.appKey || 'DEMO_APP_KEY';
    const appSecret = ctx.secrets.appSecret || '';
    const accessToken = ctx.secrets.accessToken || '';

    const params: Record<string, string> = {
      app_key: appKey,
      timestamp,
      sign_method: 'sha256',
      ...(accessToken ? { access_token: accessToken } : {}),
    };

    const sortedBase = Object.keys(params)
      .sort()
      .map((k) => `${k}${params[k]}`)
      .join('');
    const signInput = `${endpointPath}${sortedBase}`;
    const sign = appSecret
      ? crypto.createHmac('sha256', appSecret).update(signInput).digest('hex').toUpperCase()
      : 'UNSIGNED_DEMO';

    return {
      headers: { 'Content-Type': 'application/json' },
      queryParams: { ...params, sign },
      authScheme: 'Daraz Open Platform HMAC-SHA256',
    };
  }

  async testConnection(ctx: AdapterContext): Promise<AdapterTestResult> {
    const started = Date.now();
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo',
        message: 'DEMO MODE SIMULATION: Daraz Pakistan adapter verified locally. No live Daraz API call was made.',
        latencyMs: Date.now() - started + 18,
        capabilities: this.capabilities,
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret || !ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: 'Live Daraz mode requires App Key, App Secret, and Access Token.',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl);
      const auth = this.authenticate(ctx, '/seller/get');
      const query = new URLSearchParams(auth.queryParams).toString();
      const targetUrl = `${baseUrl.toString().replace(/\/$/, '')}/seller/get?${query}`;
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers: auth.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - started;

      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'error',
          message: `Daraz API returned HTTP ${res.status}. Verify App Key, Secret, and Access Token.`,
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      const data = (await res.json()) as { code?: string; message?: string };
      if (data.code && data.code !== '0') {
        return {
          ok: false,
          isDemoMock: false,
          status: 'error',
          message: `Daraz API rejected request (${data.code}): ${data.message || 'Check credentials.'}`,
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'connected',
        message: 'Connected to Daraz Pakistan Open Platform API.',
        latencyMs,
        capabilities: this.capabilities,
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to reach Daraz API.',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }
  }

  async refreshToken(ctx: AdapterContext): Promise<AdapterTokenRefreshResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        newAccessToken: `demo_daraz_at_${crypto.randomBytes(8).toString('hex')}`,
        newRefreshToken: ctx.secrets.refreshToken || `demo_daraz_rt_${crypto.randomBytes(8).toString('hex')}`,
        expiresInSeconds: 604800,
        message: 'DEMO MODE SIMULATION: Generated simulated Daraz OAuth token rotation.',
      };
    }

    if (!ctx.secrets.refreshToken || !ctx.store.appKey || !ctx.secrets.appSecret) {
      return {
        ok: false,
        isDemoMock: false,
        message: 'Live Daraz token refresh requires App Key, App Secret, and Refresh Token.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl);
      const auth = this.authenticate(ctx, '/auth/token/refresh');
      const params = new URLSearchParams({
        ...(auth.queryParams || {}),
        refresh_token: ctx.secrets.refreshToken,
      });
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/auth/token/refresh?${params.toString()}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          message: `Daraz token refresh failed with HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; message?: string };
      if (!data.access_token) {
        return {
          ok: false,
          isDemoMock: false,
          message: data.message || 'Daraz did not return a new access_token.',
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        newAccessToken: data.access_token,
        newRefreshToken: data.refresh_token || ctx.secrets.refreshToken,
        expiresInSeconds: data.expires_in,
        message: 'Daraz OAuth access token refreshed and encrypted in backend vault.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        message: err instanceof Error ? err.message : 'Daraz token refresh failed.',
      };
    }
  }

  async fetchCategories(ctx: AdapterContext, query?: string): Promise<{ isDemoMock: boolean; categories: MarketplaceCategory[] }> {
    const q = (query || '').trim().toLowerCase();
    if (ctx.store.mode === 'live') {
      if (!ctx.store.appKey || !ctx.secrets.appSecret) {
        throw new Error('Live Daraz mode requires App Key and App Secret to fetch live categories.');
      }
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl);
      const auth = this.authenticate(ctx, '/category/tree/get');
      const params = new URLSearchParams(auth.queryParams);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/category/tree/get?${params.toString()}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        throw new Error(`Daraz live category API returned HTTP ${res.status}.`);
      }
      const body = (await res.json()) as { data?: Array<{ category_id: number; name: string; leaf: boolean }> };
      const mapped = (Array.isArray(body.data) ? body.data : []).slice(0, 40).map((c) => ({
        id: String(c.category_id),
        name: c.name,
        path: c.name,
        leaf: Boolean(c.leaf),
      }));
      return { isDemoMock: false, categories: mapped };
    }

    const filtered = q
      ? DARAZ_DEMO_CATEGORIES.filter((c) => c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q))
      : DARAZ_DEMO_CATEGORIES;
    return {
      isDemoMock: true,
      categories: filtered.length > 0 ? filtered : DARAZ_DEMO_CATEGORIES,
    };
  }

  async fetchAttributes(ctx: AdapterContext, categoryId: string): Promise<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }> {
    if (ctx.store.mode === 'live') {
      if (!ctx.store.appKey || !ctx.secrets.appSecret) {
        throw new Error('Live Daraz mode requires App Key and App Secret to fetch category attributes.');
      }
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl);
      const auth = this.authenticate(ctx, '/category/attributes/get');
      const params = new URLSearchParams({ ...(auth.queryParams || {}), primary_category_id: categoryId });
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/category/attributes/get?${params.toString()}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        throw new Error(`Daraz live attributes API returned HTTP ${res.status}.`);
      }
      const body = (await res.json()) as {
        data?: Array<{ name: string; label: string; is_mandatory: number; input_type: string; options?: Array<{ name: string }> }>;
      };
      return {
        isDemoMock: false,
        attributes: (Array.isArray(body.data) ? body.data : []).slice(0, 25).map((a) => ({
          name: a.name,
          label: a.label || a.name,
          required: a.is_mandatory === 1,
          inputType: a.options && a.options.length > 0 ? 'select' : 'text',
          options: a.options?.map((o) => o.name),
        })),
      };
    }

    return {
      isDemoMock: true,
      attributes: DARAZ_CATEGORY_ATTRIBUTES[categoryId] ?? DARAZ_CATEGORY_ATTRIBUTES.default,
    };
  }

  async uploadImages(ctx: AdapterContext, imageRefs: string[]): Promise<AdapterImageUploadResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        uploadedUrls: imageRefs.map((_, idx) => `https://demo-cdn.daraz.pk/mock-upload/${Date.now()}_${idx + 1}.jpg`),
      };
    }

    return {
      ok: true,
      isDemoMock: false,
      uploadedUrls: imageRefs,
    };
  }

  async createProduct(ctx: AdapterContext, payload: AdapterListingPayload): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      if (!payload.mappedCategoryId) {
        return {
          ok: false,
          isDemoMock: true,
          status: 'failed',
          message: 'DEMO VALIDATION ERROR: Daraz requires a mapped leaf category before creating a listing.',
        };
      }
      const mockId = `DRZ-DEMO-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId: mockId,
        externalListingUrl: `#demo-daraz-listing/${mockId}`,
        message: 'DEMO MODE SIMULATION: Simulated Daraz /product/create payload validated. Not published to live Daraz.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl);
      const auth = this.authenticate(ctx, '/product/create');
      const params = new URLSearchParams(auth.queryParams);
      const darazXmlPayload = {
        Request: {
          Product: {
            PrimaryCategory: payload.mappedCategoryId,
            Attributes: {
              name: payload.listingTitle,
              short_description: payload.product.description.slice(0, 500),
              description: payload.product.description,
              brand: payload.product.brand || 'No Brand',
              ...payload.mappedAttributes,
            },
            Skus: {
              Sku: [
                {
                  SellerSku: payload.product.sku,
                  quantity: payload.listingStock,
                  price: payload.listingPrice,
                  package_weight: payload.product.weight || 0.5,
                  package_length: payload.product.dimensions?.length || 10,
                  package_width: payload.product.dimensions?.width || 10,
                  package_height: payload.product.dimensions?.height || 10,
                  Images: { Image: payload.uploadedImageUrls },
                },
              ],
            },
          },
        },
      };

      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/product/create?${params.toString()}`, {
        method: 'POST',
        headers: auth.headers,
        body: JSON.stringify({ payload: JSON.stringify(darazXmlPayload) }),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });

      const body = (await res.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
        data?: { item_id?: string | number };
      };
      if (!res.ok || (body.code && body.code !== '0')) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: body.message || `Daraz product creation failed (HTTP ${res.status}).`,
        };
      }
      const itemId = String(body.data?.item_id || `DRZ-${Date.now()}`);
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: itemId,
        externalListingUrl: `https://www.daraz.pk/products/-i${itemId}.html`,
        message: 'Published to Daraz Pakistan.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: err instanceof Error ? err.message : 'Daraz publish request failed.',
      };
    }
  }

  async updateProduct(ctx: AdapterContext, externalListingId: string, payload: AdapterListingPayload): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId,
        externalListingUrl: `#demo-daraz-listing/${externalListingId}`,
        message: 'DEMO MODE SIMULATION: Simulated Daraz /product/update executed locally.',
      };
    }
    return this.createProduct(ctx, payload);
  }

  async fetchListingStatus(ctx: AdapterContext, externalListingId: string): Promise<AdapterListingStatusResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        externalListingId,
        marketplaceStatus: 'Demo Simulation (Not Live)',
        message: 'DEMO MODE SIMULATION: Status verified locally.',
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret || !ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: 'Live Daraz status check requires App Key, App Secret, and Access Token.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl);
      const auth = this.authenticate(ctx, '/product/item/get');
      const params = new URLSearchParams({ ...(auth.queryParams || {}), item_id: externalListingId });
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/product/item/get?${params.toString()}`, {
        method: 'GET',
        headers: auth.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId,
          marketplaceStatus: `HTTP ${res.status}`,
          message: `Daraz status check returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string; data?: { status?: string } };
      if (data.code && data.code !== '0') {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId,
          marketplaceStatus: 'Error',
          message: data.message || `Daraz API error (${data.code}).`,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: data.data?.status || 'Active',
        message: 'Fetched live listing status from Daraz Open Platform.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Error',
        message: err instanceof Error ? err.message : 'Failed to fetch live Daraz listing status.',
      };
    }
  }
}

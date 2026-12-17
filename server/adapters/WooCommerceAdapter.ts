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

const WOO_CATEGORIES: MarketplaceCategory[] = [
  { id: '15', name: 'Electronics', path: 'Shop > Electronics', leaf: true },
  { id: '22', name: 'Clothing & Footwear', path: 'Shop > Clothing & Footwear', leaf: true },
  { id: '31', name: 'Home & Kitchen', path: 'Shop > Home & Kitchen', leaf: true },
  { id: '44', name: 'Health & Beauty', path: 'Shop > Health & Beauty', leaf: true },
  { id: '58', name: 'Accessories', path: 'Shop > Accessories', leaf: true },
];

const WOO_ATTRIBUTES: MarketplaceAttribute[] = [
  { name: 'tax_status', label: 'Tax Status', required: true, inputType: 'select', options: ['taxable', 'shipping', 'none'] },
  { name: 'catalog_visibility', label: 'Catalog Visibility', required: true, inputType: 'select', options: ['visible', 'catalog', 'search', 'hidden'] },
  { name: 'manage_stock', label: 'Manage Stock', required: true, inputType: 'boolean' },
  { name: 'brand', label: 'Brand Attribute', required: false, inputType: 'text' },
];

export class WooCommerceAdapter implements MarketplaceAdapter {
  readonly capabilities: AdapterCapabilities = {
    marketplaceType: 'woocommerce',
    label: 'WooCommerce',
    defaultApiBaseUrl: 'https://your-site.com/wp-json/wc/v3',
    supportsOAuth: false,
    supportsTokenRefresh: false,
    requiresCategoryAttributes: false,
    requiresImageUpload: false,
    authSummary: 'WooCommerce REST API v3 Consumer Key + Consumer Secret (HTTPS Basic Auth)',
    contentProfile: {
      titleMaxLength: 200,
      maxBulletPoints: 6,
      maxTags: 12,
      descriptionFormat: 'rich_html',
      styleGuidelines:
        'Provide a concise short summary plus structured full description with clear specification highlights and WooCommerce product tags/attributes.',
      complianceNotes:
        'Include verified shipping dimensions/weight notes where available and avoid fabricated warranty or compliance claims.',
    },
  };

  authenticate(ctx: AdapterContext): AdapterAuthResult {
    const key = ctx.store.appKey || '';
    const secret = ctx.secrets.appSecret || '';
    const encoded = Buffer.from(`${key}:${secret}`).toString('base64');
    return {
      headers: {
        'Content-Type': 'application/json',
        ...(key && secret ? { Authorization: `Basic ${encoded}` } : {}),
      },
      authScheme: 'WooCommerce Consumer Key/Secret Basic Auth',
    };
  }

  async testConnection(ctx: AdapterContext): Promise<AdapterTestResult> {
    const started = Date.now();
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo',
        message: 'DEMO MODE SIMULATION: WooCommerce REST v3 adapter verified locally.',
        latencyMs: Date.now() - started + 15,
        capabilities: this.capabilities,
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: 'Live WooCommerce mode requires Consumer Key (App Key) and Consumer Secret (App Secret).',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/system_status`, {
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
          message: `WooCommerce API returned HTTP ${res.status}. Verify Consumer Key/Secret and REST API permissions.`,
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'connected',
        message: 'Connected to WooCommerce REST API v3.',
        latencyMs,
        capabilities: this.capabilities,
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to connect to WooCommerce.',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }
  }

  async refreshToken(): Promise<AdapterTokenRefreshResult> {
    return {
      ok: false,
      isDemoMock: false,
      message: 'WooCommerce uses static Consumer Key/Secret pairs and does not require OAuth token refresh.',
    };
  }

  async fetchCategories(ctx: AdapterContext, query?: string): Promise<{ isDemoMock: boolean; categories: MarketplaceCategory[] }> {
    if (ctx.store.mode === 'live') {
      if (!ctx.store.appKey || !ctx.secrets.appSecret) {
        throw new Error('Live WooCommerce mode requires Consumer Key and Consumer Secret to fetch categories.');
      }
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/products/categories?per_page=50`, {
        headers: auth.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        throw new Error(`WooCommerce live categories API returned HTTP ${res.status}.`);
      }
      const items = (await res.json()) as Array<{ id: number; name: string }>;
      return {
        isDemoMock: false,
        categories: (Array.isArray(items) ? items : []).map((c) => ({
          id: String(c.id),
          name: c.name,
          path: c.name,
          leaf: true,
        })),
      };
    }

    const q = (query || '').trim().toLowerCase();
    const filtered = q ? WOO_CATEGORIES.filter((c) => c.name.toLowerCase().includes(q)) : WOO_CATEGORIES;
    return {
      isDemoMock: true,
      categories: filtered.length > 0 ? filtered : WOO_CATEGORIES,
    };
  }

  async fetchAttributes(ctx: AdapterContext): Promise<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }> {
    return {
      isDemoMock: ctx.store.mode === 'demo',
      attributes: WOO_ATTRIBUTES,
    };
  }

  async uploadImages(ctx: AdapterContext, imageRefs: string[]): Promise<AdapterImageUploadResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        uploadedUrls: imageRefs,
      };
    }
    const httpsUrls: string[] = [];
    const localRefs: string[] = [];
    for (const ref of imageRefs) {
      if (ref.startsWith('https://')) {
        httpsUrls.push(ref);
      } else if (ref.startsWith('/api/media/')) {
        localRefs.push(ref);
      }
    }
    if (localRefs.length > 0) {
      return {
        ok: false,
        isDemoMock: false,
        uploadedUrls: [],
        error:
          'WooCommerce live adapter requires publicly reachable HTTPS image URLs (private /api/media/ uploads cannot be fetched by WooCommerce).',
      };
    }
    return {
      ok: true,
      isDemoMock: false,
      uploadedUrls: httpsUrls,
    };
  }

  private buildWooProductBody(payload: AdapterListingPayload) {
    const parsedCategoryId = Number(payload.mappedCategoryId);
    return {
      name: payload.listingTitle,
      type: 'simple',
      regular_price: String(payload.listingPrice),
      description: payload.product.description,
      sku: payload.product.sku,
      manage_stock: true,
      stock_quantity: payload.listingStock,
      weight: payload.product.weight ? String(payload.product.weight) : '',
      categories: Number.isInteger(parsedCategoryId) && parsedCategoryId > 0 ? [{ id: parsedCategoryId }] : [],
      images: payload.uploadedImageUrls.filter((u) => u.startsWith('https://')).map((src) => ({ src })),
    };
  }

  async createProduct(ctx: AdapterContext, payload: AdapterListingPayload): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      const mockId = `WOO-DEMO-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId: mockId,
        externalListingUrl: `#demo-woo-product/${mockId}`,
        message: 'DEMO MODE SIMULATION: WooCommerce /wp-json/wc/v3/products payload validated locally.',
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Live WooCommerce publishing requires Consumer Key and Consumer Secret.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const body = this.buildWooProductBody(payload);

      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/products`, {
        method: 'POST',
        headers: auth.headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: number; permalink?: string; message?: string };
      if (!res.ok || !json.id) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: json.message || `WooCommerce publish failed (HTTP ${res.status}): missing product id.`,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: String(json.id),
        externalListingUrl: json.permalink || `${baseUrl.origin}/?p=${json.id}`,
        message: 'Published to WooCommerce store.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: err instanceof Error ? err.message : 'WooCommerce publish request failed.',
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
        externalListingUrl: `#demo-woo-product/${externalListingId}`,
        message: 'DEMO MODE SIMULATION: Simulated WooCommerce product update executed locally.',
      };
    }
    const cleanId = (externalListingId || '').trim();
    if (!cleanId) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Cannot update WooCommerce product: missing externalListingId. Refusing to create a duplicate.',
      };
    }
    if (!ctx.store.appKey || !ctx.secrets.appSecret) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        externalListingId: cleanId,
        message: 'Live WooCommerce update requires Consumer Key and Consumer Secret.',
      };
    }
    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const body = this.buildWooProductBody(payload);
      const res = await fetch(
        `${baseUrl.toString().replace(/\/$/, '')}/products/${encodeURIComponent(cleanId)}`,
        {
          method: 'PUT',
          headers: auth.headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(12000),
        }
      );
      const json = (await res.json().catch(() => ({}))) as { id?: number; permalink?: string; message?: string };
      if (!res.ok || !json.id) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          externalListingId: cleanId,
          message: json.message || `WooCommerce update failed (HTTP ${res.status}): unverified response.`,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: String(json.id),
        externalListingUrl: json.permalink || `${baseUrl.origin}/?p=${json.id}`,
        message: 'Updated existing product in WooCommerce store.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        externalListingId: cleanId,
        message: err instanceof Error ? err.message : 'WooCommerce update request failed.',
      };
    }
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

    if (!ctx.store.appKey || !ctx.secrets.appSecret) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: 'Live WooCommerce status check requires Consumer Key and Consumer Secret.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(
        `${baseUrl.toString().replace(/\/$/, '')}/products/${encodeURIComponent(externalListingId)}`,
        {
          method: 'GET',
          headers: auth.headers,
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        }
      );
      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId,
          marketplaceStatus: 'Unverified',
          message: `WooCommerce status lookup returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as { status?: string };
      const statusText = typeof data.status === 'string' ? data.status.trim() : '';
      if (!statusText) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId,
          marketplaceStatus: 'Unverified',
          message: 'WooCommerce response did not include a product status.',
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: statusText,
        message: 'Fetched live product status from WooCommerce REST API v3.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: err instanceof Error ? err.message : 'Failed to fetch live WooCommerce status.',
      };
    }
  }
}

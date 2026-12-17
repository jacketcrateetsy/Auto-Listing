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

const SHOPIFY_TAXONOMY: MarketplaceCategory[] = [
  { id: 'shopify_electronics', name: 'Electronics & Audio', path: 'Shopify Taxonomy > Electronics > Audio', leaf: true },
  { id: 'shopify_apparel', name: 'Apparel & Footwear', path: 'Shopify Taxonomy > Apparel & Accessories > Shoes', leaf: true },
  { id: 'shopify_home', name: 'Home & Kitchen', path: 'Shopify Taxonomy > Home & Garden > Kitchen', leaf: true },
  { id: 'shopify_beauty', name: 'Beauty & Personal Care', path: 'Shopify Taxonomy > Health & Beauty > Skin Care', leaf: true },
  { id: 'shopify_accessories', name: 'Mobile & Tech Accessories', path: 'Shopify Taxonomy > Electronics > Accessories', leaf: true },
];

const SHOPIFY_ATTRIBUTES: MarketplaceAttribute[] = [
  { name: 'vendor', label: 'Vendor / Brand', required: true, inputType: 'text' },
  { name: 'product_type', label: 'Product Type', required: true, inputType: 'text' },
  { name: 'tags', label: 'Search Tags (comma-separated)', required: false, inputType: 'text' },
  { name: 'published_scope', label: 'Sales Channel Scope', required: true, inputType: 'select', options: ['global', 'web'] },
];

export class ShopifyAdapter implements MarketplaceAdapter {
  readonly capabilities: AdapterCapabilities = {
    marketplaceType: 'shopify',
    label: 'Shopify',
    defaultApiBaseUrl: 'https://your-store.myshopify.com/admin/api/2025-01',
    supportsOAuth: true,
    supportsTokenRefresh: false,
    requiresCategoryAttributes: false,
    requiresImageUpload: false,
    authSummary: 'Shopify Admin API Access Token (X-Shopify-Access-Token) / Custom App OAuth',
    contentProfile: {
      titleMaxLength: 255,
      maxBulletPoints: 6,
      maxTags: 12,
      descriptionFormat: 'rich_html',
      styleGuidelines:
        'Use clean brand-forward storefront storytelling in the description with scannable feature bullets, clear variant/sizing guidance, and search-friendly Shopify product tags.',
      complianceNotes:
        'Ensure handle/title clarity for D2C shoppers, accurate variant inventory messaging, and factual material/care instructions only when verified.',
    },
  };

  authenticate(ctx: AdapterContext): AdapterAuthResult {
    return {
      headers: {
        'Content-Type': 'application/json',
        ...(ctx.secrets.accessToken ? { 'X-Shopify-Access-Token': ctx.secrets.accessToken } : {}),
      },
      authScheme: 'X-Shopify-Access-Token Header',
    };
  }

  async testConnection(ctx: AdapterContext): Promise<AdapterTestResult> {
    const started = Date.now();
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo',
        message: 'DEMO MODE SIMULATION: Shopify Admin API adapter verified locally.',
        latencyMs: Date.now() - started + 14,
        capabilities: this.capabilities,
      };
    }

    if (!ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: 'Live Shopify mode requires an Admin API Access Token.',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/shop.json`, {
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
          message: `Shopify API returned HTTP ${res.status}. Verify store domain and Admin API token.`,
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      const data = (await res.json()) as { shop?: { name?: string } };
      return {
        ok: true,
        isDemoMock: false,
        status: 'connected',
        message: `Connected to Shopify store: ${data.shop?.name || ctx.store.displayName}.`,
        latencyMs,
        capabilities: this.capabilities,
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to connect to Shopify.',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }
  }

  async refreshToken(): Promise<AdapterTokenRefreshResult> {
    return {
      ok: false,
      isDemoMock: false,
      message: 'Shopify offline Admin API tokens are non-expiring and do not use refresh tokens.',
    };
  }

  async fetchCategories(_ctx: AdapterContext, query?: string): Promise<{ isDemoMock: boolean; categories: MarketplaceCategory[] }> {
    const q = (query || '').trim().toLowerCase();
    const categories = q
      ? SHOPIFY_TAXONOMY.filter((c) => c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q))
      : SHOPIFY_TAXONOMY;
    return {
      isDemoMock: _ctx.store.mode === 'demo',
      categories: categories.length > 0 ? categories : SHOPIFY_TAXONOMY,
    };
  }

  async fetchAttributes(ctx: AdapterContext): Promise<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }> {
    return {
      isDemoMock: ctx.store.mode === 'demo',
      attributes: SHOPIFY_ATTRIBUTES,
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
          'Shopify live adapter requires publicly reachable HTTPS image URLs (private /api/media/ uploads cannot be fetched by Shopify).',
      };
    }
    return {
      ok: true,
      isDemoMock: false,
      uploadedUrls: httpsUrls,
    };
  }

  private buildShopifyProductBody(payload: AdapterListingPayload, existingId?: string) {
    const product: Record<string, unknown> = {
      ...(existingId ? { id: Number(existingId) || existingId } : {}),
      title: payload.listingTitle,
      body_html: payload.product.description,
      vendor: String(payload.mappedAttributes.vendor || payload.product.brand || ''),
      product_type: String(payload.mappedAttributes.product_type || payload.mappedCategoryName || ''),
      tags: String(payload.mappedAttributes.tags || ''),
      variants: [
        {
          sku: payload.product.sku,
          price: String(payload.listingPrice),
          inventory_management: 'shopify',
          inventory_quantity: payload.listingStock,
          weight: payload.product.weight || 0,
          weight_unit: 'kg',
        },
      ],
      images: payload.uploadedImageUrls.filter((u) => u.startsWith('https://')).map((src) => ({ src })),
    };
    if (!existingId) {
      product.status = 'active';
    }
    return { product };
  }

  async createProduct(ctx: AdapterContext, payload: AdapterListingPayload): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      const mockId = `SHP-DEMO-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId: mockId,
        externalListingUrl: `#demo-shopify-product/${mockId}`,
        message: 'DEMO MODE SIMULATION: Shopify /products.json payload validated locally. Not published to live Shopify.',
      };
    }

    if (!ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Live Shopify publishing requires an Admin API Access Token.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const body = this.buildShopifyProductBody(payload);

      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/products.json`, {
        method: 'POST',
        headers: auth.headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => ({}))) as {
        product?: { id?: number; handle?: string };
        errors?: unknown;
      };
      if (!res.ok || !json.product?.id) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: `Shopify error (HTTP ${res.status}): ${JSON.stringify(json.errors || 'Missing product.id in response.')}`,
        };
      }
      const shopOrigin = baseUrl.origin;
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: String(json.product.id),
        externalListingUrl: `${shopOrigin}/products/${json.product.handle || json.product.id}`,
        message: 'Published to Shopify Admin API.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: err instanceof Error ? err.message : 'Shopify publish request failed.',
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
        externalListingUrl: `#demo-shopify-product/${externalListingId}`,
        message: 'DEMO MODE SIMULATION: Simulated Shopify product update executed locally.',
      };
    }
    const cleanId = (externalListingId || '').trim();
    if (!cleanId) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Cannot update Shopify product: missing externalListingId. Refusing to create a duplicate.',
      };
    }
    if (!ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        externalListingId: cleanId,
        message: 'Live Shopify update requires an Admin API Access Token.',
      };
    }
    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const body = this.buildShopifyProductBody(payload, cleanId);
      const res = await fetch(
        `${baseUrl.toString().replace(/\/$/, '')}/products/${encodeURIComponent(cleanId)}.json`,
        {
          method: 'PUT',
          headers: auth.headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(12000),
        }
      );
      const json = (await res.json().catch(() => ({}))) as {
        product?: { id?: number; handle?: string };
        errors?: unknown;
      };
      if (!res.ok || !json.product?.id) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          externalListingId: cleanId,
          message: `Shopify update error (HTTP ${res.status}): ${JSON.stringify(json.errors || 'Unverified update response.')}`,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: String(json.product.id),
        externalListingUrl: `${baseUrl.origin}/products/${json.product.handle || json.product.id}`,
        message: 'Updated existing product in Shopify Admin API.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        externalListingId: cleanId,
        message: err instanceof Error ? err.message : 'Shopify update request failed.',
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

    if (!ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: 'Live Shopify status check requires an Admin API Access Token.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(
        `${baseUrl.toString().replace(/\/$/, '')}/products/${encodeURIComponent(externalListingId)}.json`,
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
          message: `Shopify status lookup returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as { product?: { status?: string } };
      const statusText = typeof data.product?.status === 'string' ? data.product.status.trim() : '';
      if (!statusText) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId,
          marketplaceStatus: 'Unverified',
          message: 'Shopify response did not include a product status.',
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: statusText,
        message: 'Fetched live product status from Shopify Admin API.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: err instanceof Error ? err.message : 'Failed to fetch live Shopify status.',
      };
    }
  }
}

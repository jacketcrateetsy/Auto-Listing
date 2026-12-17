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

const CUSTOM_CATEGORIES: MarketplaceCategory[] = [
  { id: 'cat_general', name: 'General Catalog', path: 'Catalog > General', leaf: true },
  { id: 'cat_electronics', name: 'Consumer Electronics', path: 'Catalog > Consumer Electronics', leaf: true },
  { id: 'cat_lifestyle', name: 'Lifestyle & Home', path: 'Catalog > Lifestyle & Home', leaf: true },
  { id: 'cat_fashion', name: 'Fashion & Apparel', path: 'Catalog > Fashion & Apparel', leaf: true },
];

const CUSTOM_ATTRIBUTES: MarketplaceAttribute[] = [
  { name: 'brand', label: 'Brand Name', required: true, inputType: 'text' },
  { name: 'condition', label: 'Condition', required: true, inputType: 'select', options: ['New', 'Refurbished', 'Open Box'] },
  { name: 'fulfillment_channel', label: 'Fulfillment Channel', required: false, inputType: 'select', options: ['Merchant Fulfilled', 'Marketplace Warehouse'] },
];

export class CustomMarketplaceAdapter implements MarketplaceAdapter {
  readonly capabilities: AdapterCapabilities = {
    marketplaceType: 'custom',
    label: 'Custom Marketplace API',
    defaultApiBaseUrl: 'https://api.your-marketplace.com/v1',
    supportsOAuth: true,
    supportsTokenRefresh: true,
    requiresCategoryAttributes: true,
    requiresImageUpload: false,
    authSummary: 'Configurable Bearer Access Token, App Key/Secret, or Custom Auth Header',
    contentProfile: {
      titleMaxLength: 180,
      maxBulletPoints: 5,
      maxTags: 10,
      descriptionFormat: 'structured_rest',
      styleGuidelines:
        'Use a neutral, clean, API-friendly product title and structured factual description with clean key-value attributes suitable for custom REST integrations.',
      complianceNotes:
        'Keep copy platform-neutral without marketplace-specific promotional phrasing; only state verified specifications.',
    },
  };

  authenticate(ctx: AdapterContext): AdapterAuthResult {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (ctx.secrets.accessToken) {
      headers.Authorization = `Bearer ${ctx.secrets.accessToken}`;
    }
    if (ctx.store.appKey) {
      headers['X-Client-Id'] = ctx.store.appKey;
    }
    if (ctx.secrets.customHeaderName && ctx.secrets.customHeaderValue) {
      const headerName = ctx.secrets.customHeaderName.trim();
      const lowerName = headerName.toLowerCase();
      const forbidden = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
      if (/^[a-zA-Z0-9-]{1,64}$/.test(headerName) && !forbidden.has(lowerName)) {
        headers[headerName] = ctx.secrets.customHeaderValue.replace(/[\r\n]/g, '');
      }
    }
    return {
      headers,
      authScheme: 'Configurable REST Bearer / Header Auth',
    };
  }

  async testConnection(ctx: AdapterContext): Promise<AdapterTestResult> {
    const started = Date.now();
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo',
        message: 'DEMO MODE SIMULATION: Custom Marketplace REST contract verified locally.',
        latencyMs: Date.now() - started + 12,
        capabilities: this.capabilities,
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/health`, {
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
          message: `Custom endpoint responded with HTTP ${res.status}. Check API Base URL and credentials.`,
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'connected',
        message: 'Connected to Custom Marketplace API.',
        latencyMs,
        capabilities: this.capabilities,
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to connect to Custom Marketplace API.',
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
        newAccessToken: `demo_custom_at_${crypto.randomBytes(8).toString('hex')}`,
        newRefreshToken: ctx.secrets.refreshToken || `demo_custom_rt_${crypto.randomBytes(8).toString('hex')}`,
        expiresInSeconds: 3600,
        message: 'DEMO MODE SIMULATION: Simulated Custom API OAuth token refresh.',
      };
    }
    return {
      ok: false,
      isDemoMock: false,
      message: 'Configure your custom OAuth refresh endpoint or update Access Token in credentials.',
    };
  }

  async fetchCategories(ctx: AdapterContext, query?: string): Promise<{ isDemoMock: boolean; categories: MarketplaceCategory[] }> {
    const q = (query || '').trim().toLowerCase();
    const filtered = q ? CUSTOM_CATEGORIES.filter((c) => c.name.toLowerCase().includes(q)) : CUSTOM_CATEGORIES;
    return {
      isDemoMock: ctx.store.mode === 'demo',
      categories: filtered.length > 0 ? filtered : CUSTOM_CATEGORIES,
    };
  }

  async fetchAttributes(ctx: AdapterContext): Promise<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }> {
    return {
      isDemoMock: ctx.store.mode === 'demo',
      attributes: CUSTOM_ATTRIBUTES,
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
    const nonHttps: string[] = [];
    for (const ref of imageRefs) {
      if (ref.startsWith('https://')) {
        httpsUrls.push(ref);
      } else {
        nonHttps.push(ref);
      }
    }
    if (nonHttps.length > 0) {
      return {
        ok: false,
        isDemoMock: false,
        uploadedUrls: [],
        error:
          'Custom Marketplace live adapter requires publicly reachable HTTPS image URLs (private /api/media/ paths cannot be uploaded automatically).',
      };
    }
    return {
      ok: true,
      isDemoMock: false,
      uploadedUrls: httpsUrls,
    };
  }

  private buildCustomBody(payload: AdapterListingPayload) {
    return {
      sku: payload.product.sku,
      title: payload.listingTitle,
      description: payload.product.description,
      price: payload.listingPrice,
      currency: payload.product.currency,
      stockQuantity: payload.listingStock,
      categoryId: payload.mappedCategoryId,
      attributes: payload.mappedAttributes,
      images: payload.uploadedImageUrls,
    };
  }

  async createProduct(ctx: AdapterContext, payload: AdapterListingPayload): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      const mockId = `CST-DEMO-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId: mockId,
        externalListingUrl: `#demo-custom-listing/${mockId}`,
        message: 'DEMO MODE SIMULATION: Custom Marketplace /products payload validated locally.',
      };
    }

    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/products`, {
        method: 'POST',
        headers: auth.headers,
        body: JSON.stringify(this.buildCustomBody(payload)),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string | number; url?: string; message?: string };
      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: json.message || `Custom API returned HTTP ${res.status}.`,
        };
      }
      const createdId =
        json.id !== undefined && json.id !== null && String(json.id).trim() !== ''
          ? String(json.id).trim()
          : '';
      if (!createdId) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: 'Unverified Custom API response: missing listing id. Check target marketplace before retrying.',
          rawSummary: { unverified: true },
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: createdId,
        externalListingUrl: json.url || `${baseUrl.origin}/products/${encodeURIComponent(createdId)}`,
        message: 'Published to Custom Marketplace API.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: err instanceof Error ? err.message : 'Custom API publish failed.',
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
        externalListingUrl: `#demo-custom-listing/${externalListingId}`,
        message: 'DEMO MODE SIMULATION: Simulated Custom API product update executed locally.',
      };
    }
    const cleanId = (externalListingId || '').trim();
    if (!cleanId) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Cannot update Custom API listing: missing externalListingId. Refusing to create a duplicate.',
      };
    }
    try {
      const baseUrl = await assertSafeExternalUrl(ctx.store.apiBaseUrl);
      const auth = this.authenticate(ctx);
      const res = await fetch(
        `${baseUrl.toString().replace(/\/$/, '')}/products/${encodeURIComponent(cleanId)}`,
        {
          method: 'PUT',
          headers: auth.headers,
          body: JSON.stringify(this.buildCustomBody(payload)),
          redirect: 'error',
          signal: AbortSignal.timeout(12000),
        }
      );
      const json = (await res.json().catch(() => ({}))) as { id?: string | number; url?: string; message?: string };
      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          externalListingId: cleanId,
          message: json.message || `Custom API update returned HTTP ${res.status}.`,
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: cleanId,
        externalListingUrl: json.url || `${baseUrl.origin}/products/${encodeURIComponent(cleanId)}`,
        message: 'Updated existing listing in Custom Marketplace API.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        externalListingId: cleanId,
        message: err instanceof Error ? err.message : 'Custom API update failed.',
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
          message: `Custom Marketplace status check returned HTTP ${res.status}.`,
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
          message: 'Custom Marketplace response did not include a listing status.',
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: statusText,
        message: 'Fetched live listing status from Custom Marketplace API.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: err instanceof Error ? err.message : 'Failed to fetch live Custom Marketplace status.',
      };
    }
  }
}

import type {
  AdapterContentProfile,
  ConnectionMode,
  MarketplaceAttribute,
  MarketplaceCategory,
  MarketplaceType,
  UniversalProduct,
} from '../../src/types/domain.ts';
import type { StoreSecretPayload } from '../services/credentialVault.ts';

export interface StoreConnectionConfig {
  storeId: string;
  ownerId: string;
  displayName: string;
  marketplaceType: MarketplaceType;
  apiBaseUrl: string;
  appKey?: string;
  accountIdentifier?: string;
  mode: ConnectionMode;
}

export interface AdapterContext {
  store: StoreConnectionConfig;
  secrets: StoreSecretPayload;
}

export interface AdapterAuthResult {
  headers: Record<string, string>;
  queryParams?: Record<string, string>;
  authScheme: string;
}

export interface AdapterTestResult {
  ok: boolean;
  isDemoMock: boolean;
  status: 'connected' | 'demo' | 'error';
  message: string;
  latencyMs: number;
  capabilities: AdapterCapabilities;
}

export interface AdapterImageUploadResult {
  ok: boolean;
  isDemoMock: boolean;
  uploadedUrls: string[];
  error?: string;
  warnings?: string[];
}

export interface AdapterListingPayload {
  product: UniversalProduct;
  mappedCategoryId: string;
  mappedCategoryName: string;
  mappedAttributes: Record<string, string | number | boolean>;
  listingTitle: string;
  listingPrice: number;
  listingStock: number;
  uploadedImageUrls: string[];
}

export interface AdapterPublishResult {
  ok: boolean;
  isDemoMock: boolean;
  status: 'published' | 'demo_published' | 'failed';
  externalListingId?: string;
  externalListingUrl?: string;
  message: string;
  rawSummary?: Record<string, unknown>;
}

export interface AdapterListingStatusResult {
  ok: boolean;
  isDemoMock: boolean;
  externalListingId: string;
  marketplaceStatus: string;
  message: string;
}

export interface AdapterTokenRefreshResult {
  ok: boolean;
  isDemoMock: boolean;
  newAccessToken?: string;
  newRefreshToken?: string;
  expiresInSeconds?: number;
  message: string;
}

export interface AdapterCapabilities {
  marketplaceType: MarketplaceType;
  label: string;
  defaultApiBaseUrl: string;
  supportsOAuth: boolean;
  supportsTokenRefresh: boolean;
  requiresCategoryAttributes: boolean;
  requiresImageUpload: boolean;
  authSummary: string;
  demoModeNotice?: string;
  contentProfile: AdapterContentProfile;
}

export interface MarketplaceAdapter {
  readonly capabilities: AdapterCapabilities;
  authenticate(
    ctx: AdapterContext,
    endpointPath?: string,
    businessParams?: Record<string, string>
  ): AdapterAuthResult;
  testConnection(ctx: AdapterContext): Promise<AdapterTestResult>;
  refreshToken(ctx: AdapterContext): Promise<AdapterTokenRefreshResult>;
  fetchCategories(ctx: AdapterContext, query?: string): Promise<{ isDemoMock: boolean; categories: MarketplaceCategory[] }>;
  fetchAttributes(ctx: AdapterContext, categoryId: string): Promise<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }>;
  uploadImages(ctx: AdapterContext, imageRefs: string[]): Promise<AdapterImageUploadResult>;
  createProduct(ctx: AdapterContext, payload: AdapterListingPayload): Promise<AdapterPublishResult>;
  updateProduct(ctx: AdapterContext, externalListingId: string, payload: AdapterListingPayload): Promise<AdapterPublishResult>;
  fetchListingStatus(ctx: AdapterContext, externalListingId: string): Promise<AdapterListingStatusResult>;
}

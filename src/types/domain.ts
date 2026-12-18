export type MarketplaceType = 'daraz' | 'shopify' | 'woocommerce' | 'custom';

export type ConnectionMode = 'demo' | 'live';

export type StoreStatus = 'connected' | 'disconnected' | 'error' | 'demo';

export type ProductStatus = 'draft' | 'ready' | 'archived';

export type ListingStatus =
  | 'draft'
  | 'queued'
  | 'publishing'
  | 'published'
  | 'demo_published'
  | 'failed';

export type BulkJobStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'completed_with_errors'
  | 'failed';

export interface StoreConnection {
  id: string;
  ownerId: string;
  displayName: string;
  marketplaceType: MarketplaceType;
  apiBaseUrl: string;
  appKey?: string;
  accountIdentifier?: string;
  mode: ConnectionMode;
  status: StoreStatus;
  oauthSupported: boolean;
  oauthConnected: boolean;
  hasAppSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  secretFingerprint?: string;
  lastTestedAt?: string;
  lastTestMessage?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StoreCredentialStatus {
  storeId: string;
  hasAppSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  secretFingerprint: string;
  storageBackend: 'firestore-aes-256-gcm' | 'gcp-secret-manager';
  updatedAt: string;
}

export interface ApplicationSettings {
  ownerId: string;
  defaultCurrency: 'PKR' | 'USD' | 'EUR' | 'GBP';
  defaultIntegrationMode: ConnectionMode;
  requireAiConfirmation: boolean;
  requirePublishConfirmation: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface VaultHealthSummary {
  algorithm: 'aes-256-gcm';
  storageBackend: 'firestore-aes-256-gcm' | 'gcp-secret-manager';
  gcpSecretManagerEnabled: boolean;
  gcpProjectIdConfigured: boolean;
  masterKeyConfigured: boolean;
  masterKeyValid: boolean;
  masterKeySource: 'env' | 'preview-fallback' | 'invalid';
  keyFormat: 'hex-256' | 'passphrase-scrypt' | 'dev-preview-fallback' | 'invalid';
  environment: string;
  validationMessage: string;
  mediaStorage?: {
    backend: 'local' | 'gcs';
    persistent: boolean;
    bucketConfigured: boolean;
    warning?: string;
  };
}

export interface ProductDimensions {
  length: number;
  width: number;
  height: number;
  unit: 'cm' | 'in' | 'mm';
}

export interface ProductVariant {
  id: string;
  sku: string;
  title: string;
  price: number;
  stockQuantity: number;
  options: Record<string, string>;
}

export interface AdapterContentProfile {
  titleMaxLength: number;
  maxBulletPoints: number;
  maxTags: number;
  descriptionFormat: 'plain_and_bullets' | 'rich_html' | 'structured_rest';
  styleGuidelines: string;
  complianceNotes: string;
}

export interface ProductImageAltText {
  imageRef: string;
  altText: string;
}

export interface MarketplaceContentAdaptation {
  storeId?: string;
  storeName?: string;
  marketplaceType: MarketplaceType | 'universal';
  language: string;
  adaptedTitle: string;
  adaptedDescription: string;
  adaptedBullets: string[];
  adaptedTags: string[];
  formattingNotes: string;
}

export interface AiWebSource {
  title?: string;
  url: string;
}

export interface ProductAiMetadata {
  keyFeatures: string[];
  searchKeywords: string[];
  highlights: string[];
  suggestedCategory: string;
  missingInfoQuestions: Array<{
    field: string;
    question: string;
    reason: string;
    confirmedAnswer?: string;
  }>;
  missingInfoConfirmed: boolean;
  generatedAt?: string;
  language?: string;
  rawSupplierInfo?: string;
  visibleCharacteristics?: string[];
  imageAltTexts?: ProductImageAltText[];
  targetStoreId?: string;
  marketplaceAdaptation?: MarketplaceContentAdaptation;
  urduName?: string;
  buyerPromotionImage?: string;
  videoUrl?: string;
  specialPrice?: number;
  productVolume?: string;
  dangerousGoods?: string;
  webSources?: AiWebSource[];
  modelUsed?: string;
}

export interface UniversalProduct {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  images: string[];
  brand: string;
  sku: string;
  price: number;
  currency: string;
  stockQuantity: number;
  weight: number;
  dimensions: ProductDimensions;
  category: string;
  attributes: Record<string, string | number | boolean>;
  variants: ProductVariant[];
  aiMetadata?: ProductAiMetadata;
  status: ProductStatus;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface MarketplaceCategory {
  id: string;
  name: string;
  path: string;
  leaf: boolean;
}

export interface MarketplaceAttribute {
  name: string;
  label: string;
  required: boolean;
  inputType: 'text' | 'number' | 'select' | 'boolean';
  options?: string[];
  description?: string;
}

export interface MarketplaceListing {
  id: string;
  ownerId: string;
  productId: string;
  storeId: string;
  marketplaceType: MarketplaceType;
  storeName: string;
  productName: string;
  productSku: string;
  mappedCategoryId: string;
  mappedCategoryName: string;
  mappedAttributes: Record<string, string | number | boolean>;
  listingTitle: string;
  listingPrice: number;
  listingStock: number;
  mode: ConnectionMode;
  isDemoMock: boolean;
  status: ListingStatus;
  externalListingId?: string;
  externalListingUrl?: string;
  errorMessage?: string;
  retryCount: number;
  batchId?: string;
  userConfirmed: boolean;
  publishedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface BulkListingFailure {
  productId: string;
  productName: string;
  sku: string;
  storeId: string;
  storeName: string;
  error: string;
}

export interface BulkListingJob {
  id: string;
  ownerId: string;
  name: string;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  status: BulkJobStatus;
  targetStoreIds: string[];
  mode: ConnectionMode;
  failures: BulkListingFailure[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ActivityLog {
  id: string;
  ownerId: string;
  action: string;
  entityType: 'store' | 'product' | 'listing' | 'ai' | 'bulk' | 'credentials';
  entityName: string;
  status: 'success' | 'warning' | 'error' | 'info' | 'demo';
  details: string;
  createdAt?: unknown;
}

export interface AiGeneratedProductAnalysis {
  title: string;
  urduName?: string;
  brand?: string;
  suggestedSku?: string;
  seoDescription: string;
  keyFeatures: string[];
  searchKeywords: string[];
  suggestedCategory: string;
  specifications: Array<{
    key: string;
    value: string;
    source: 'visual' | 'user_provided' | 'web_search';
  }>;
  highlights: string[];
  visibleCharacteristics: string[];
  imageAltTexts: string[];
  packageWeight?: number;
  packageLength?: number;
  packageWidth?: number;
  packageHeight?: number;
  productVolume?: string;
  dangerousGoods?: string;
  suggestedPrice?: number;
  specialPrice?: number;
  language: string;
  marketplaceAdaptation?: MarketplaceContentAdaptation;
  webSources?: AiWebSource[];
  modelUsed?: string;
  missingInfoQuestions: Array<{
    field: string;
    question: string;
    reason: string;
  }>;
}

export interface AiSelectCategoryResult {
  categoryId: string;
  categoryName: string;
  reason: string;
  modelUsed?: string;
}

export interface AiFillListingFieldsResult {
  mappedAttributes: Record<string, string | number | boolean>;
  listingFields: {
    listingTitle?: string;
    urduName?: string;
    brand?: string;
    description?: string;
    highlights?: string[];
    packageWeight?: number;
    packageLength?: number;
    packageWidth?: number;
    packageHeight?: number;
    productVolume?: string;
    dangerousGoods?: string;
    sellerSku?: string;
  };
  webSources?: AiWebSource[];
  modelUsed?: string;
}

export interface AiRefineSuggestionsResult {
  title: string;
  urduName: string;
  brand?: string;
  condition?: string;
  seoDescription: string;
  keyFeatures: string[];
  highlights: string[];
  searchKeywords: string[];
  imageAltTexts?: string[];
  packageWeight?: number;
  packageLength?: number;
  packageWidth?: number;
  packageHeight?: number;
  productVolume?: string;
  dangerousGoods?: string;
  specifications: Array<{
    key: string;
    value: string;
    source: 'visual' | 'user_provided' | 'web_search';
  }>;
  refinedAnswers: Array<{
    field: string;
    originalAnswer: string;
    seoValue: string;
  }>;
  resolvedFromWeb: Array<{
    field: string;
    value: string;
    sourceNote: string;
  }>;
  remainingQuestions: Array<{
    field: string;
    question: string;
    reason: string;
  }>;
  marketplaceAdaptation?: MarketplaceContentAdaptation;
  webSources: AiWebSource[];
  modelUsed?: string;
  summary: string;
}


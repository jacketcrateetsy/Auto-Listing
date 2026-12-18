import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  ExternalLink,
  Eye,
  Globe,
  ImagePlus,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import {
  DANGEROUS_GOODS_FLAGS,
  DANGEROUS_GOODS_LABELS,
  INTERNAL_PRODUCT_ATTRIBUTE_KEYS,
  computePackageVolumeLabel,
  extractDarazProductFields,
  formatDangerousGoodsDisplay,
  isDarazSupportedImageRef,
  normalizeDangerousGoods,
  parseDangerousGoodsFlags,
  validateDarazListingFields,
  type DangerousGoodsFlag,
} from '../lib/darazFields';
import { formatErrorMessage } from '../lib/formatError';
import { IMAGE_FILE_INPUT_ACCEPT, prepareImageDataUrl } from '../lib/imageUpload';
import {
  clearOwnedCollection,
  createListingDocument,
  deleteListingDocument,
  safeLogActivity,
  updateListingDocument,
  updateProductDocument,
} from '../services/firestoreService';
import type {
  AiFillListingFieldsResult,
  AiSelectCategoryResult,
  AiWebSource,
  MarketplaceAttribute,
  MarketplaceCategory,
  MarketplaceListing,
  ProductAiMetadata,
  StoreConnection,
  UniversalProduct,
} from '../types/domain';
import { ProductVideoUploader } from './ProductVideoUploader';
import { SecureMediaImage, cacheUploadedMediaPreview } from './SecureMediaImage';
import { marketplaceLabel, StatusText } from './StatusText';

interface ListingWorkflowViewProps {
  products: UniversalProduct[];
  stores: StoreConnection[];
  listings: MarketplaceListing[];
  initialProductId?: string | null;
}

interface EditableFieldSnapshot {
  listingTitle: string;
  urduName: string;
  brand: string;
  listingPrice: string;
  specialPrice: string;
  listingStock: string;
  sellerSku: string;
  productVolume: string;
  description: string;
  highlightsText: string;
  packageWeight: string;
  packageLength: string;
  packageWidth: string;
  packageHeight: string;
  dangerousGoods: string;
  buyerPromotionImage: string;
  videoUrl: string;
}

const DEDICATED_CORE_ATTR_KEYS = new Set([
  'name',
  'description',
  'short_description',
  'brand',
  'sellersku',
  'price',
  'quantity',
  'special_price',
]);

const XML_TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function isDedicatedCoreAttr(attrName: string): boolean {
  const lower = attrName.trim().toLowerCase();
  if (DEDICATED_CORE_ATTR_KEYS.has(lower)) return true;
  if (/^package_(weight|length|width|height)$/.test(lower)) return true;
  return false;
}

function getSyncedFieldLabel(attrName: string): string | null {
  const lower = attrName.toLowerCase();
  if (lower === 'name_ur') return 'Synced with Urdu Name';
  if (/^video(_?url)?$/i.test(attrName)) return 'Synced with Product Video';
  if (/hazmat|dangerous/i.test(attrName)) return 'Synced with Dangerous Goods';
  return null;
}

function isHazmatAttr(attrName: string): boolean {
  return /hazmat|dangerous/i.test(attrName);
}

function isVideoAttr(attrName: string): boolean {
  return /^video(_?url)?$/i.test(attrName);
}

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test((url || '').trim());
}

const PLACEHOLDER_ATTR_RE =
  /^(?:null|undefined|n\/a|na|unknown|not available|not applicable|not specified|not known|not provided|not found|tbd|todo|-+|—+|\?+)$/i;

function isPlaceholderAttrValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return PLACEHOLDER_ATTR_RE.test(trimmed);
}

function stripInternalAttributes(
  raw: Record<string, string | number | boolean> | undefined
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!k || INTERNAL_PRODUCT_ATTRIBUTE_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out[k] = v;
  }
  return out;
}

function sanitizeScalarRecord(
  raw: Record<string, string | number | boolean>,
  maxKeys: number,
  maxValueLen: number
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= maxKeys) break;
    if (!k || k.length > 80) continue;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!trimmed) continue;
      out[k] = trimmed.slice(0, maxValueLen);
      count += 1;
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) continue;
      out[k] = v;
      count += 1;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count += 1;
    }
  }
  return out;
}

function matchHazmatOption(dangerousGoods: string, options: string[]): string | null {
  const normalized = normalizeDangerousGoods(dangerousGoods);
  const flags = parseDangerousGoodsFlags(normalized);

  if (flags.length === 0) {
    const exactNone = options.find((o) => /^none$/i.test(o.trim()));
    if (exactNone) return exactNone;
    const altNone = options.find((o) => /^(no|not applicable|n\/a|non[- ]?hazmat)$/i.test(o.trim()));
    if (altNone) return altNone;
    return null;
  }

  const exactNorm = options.find((o) => o.trim().toLowerCase() === normalized.toLowerCase());
  if (exactNorm) return exactNorm;

  const keywords = flags.map((f) => f.toLowerCase());
  const allMatch = options.find((o) => {
    const lower = o.toLowerCase();
    return keywords.every((kw) => lower.includes(kw));
  });
  if (allMatch) return allMatch;

  const firstMatch = options.find((o) => o.toLowerCase().includes(keywords[0]));
  if (firstMatch) return firstMatch;

  return null;
}

function ensureCategoryInList(
  list: MarketplaceCategory[],
  categoryId: string,
  categoryName: string,
  categoryPath?: string
): MarketplaceCategory[] {
  const cleanId = String(categoryId ?? '').trim();
  if (!cleanId) return list;
  if (list.some((c) => String(c.id).trim() === cleanId)) return list;
  return [
    {
      id: cleanId,
      name: categoryName || cleanId,
      path: categoryPath || categoryName || `Category ${cleanId}`,
      leaf: true,
    },
    ...list,
  ];
}

function buildCategoryFallbackQueries(rawTitle: string): string[] {
  const clean = (rawTitle || '').trim().slice(0, 120);
  if (!clean) return [''];
  const words = clean.split(/\s+/).filter(Boolean);
  const longestWords = [...words]
    .map((w) => w.replace(/[^A-Za-z0-9]+/g, ''))
    .filter((w) => w.length >= 4)
    .sort((a, b) => b.length - a.length)
    .slice(0, 2);
  const lastWord = words.length > 1 ? words[words.length - 1].replace(/[^A-Za-z0-9]+/g, '') : '';
  const candidates = [
    clean,
    words.slice(0, 3).join(' '),
    words.length > 3 ? words.slice(-3).join(' ') : '',
    lastWord.length >= 3 ? lastWord : '',
    ...longestWords,
  ];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const item of candidates) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(trimmed);
  }
  queries.push('');
  return queries;
}

function buildStoreRef(store: StoreConnection, uid: string) {
  return {
    storeId: store.id,
    ownerId: uid,
    displayName: store.displayName,
    marketplaceType: store.marketplaceType,
    apiBaseUrl: store.apiBaseUrl,
    appKey: store.appKey,
    mode: store.mode,
  };
}

function snapshotFromProduct(
  product: UniversalProduct,
  store: StoreConnection | null
): EditableFieldSnapshot {
  const f = extractDarazProductFields(product);
  const adapted = product.aiMetadata?.marketplaceAdaptation;
  const matchesStore =
    adapted &&
    store &&
    (adapted.storeId === store.id || adapted.marketplaceType === store.marketplaceType);

  return {
    listingTitle: matchesStore && adapted.adaptedTitle ? adapted.adaptedTitle : f.title,
    urduName: f.urduName,
    brand: f.brand,
    listingPrice: f.price > 0 ? String(f.price) : String(product.price ?? 0),
    specialPrice: f.specialPrice > 0 ? String(f.specialPrice) : '',
    listingStock: String(f.stock),
    sellerSku: f.sellerSku,
    productVolume: f.productVolume,
    description: matchesStore && adapted.adaptedDescription ? adapted.adaptedDescription : f.description,
    highlightsText: (
      matchesStore && Array.isArray(adapted.adaptedBullets) && adapted.adaptedBullets.length > 0
        ? adapted.adaptedBullets
        : f.highlights
    ).join('\n'),
    packageWeight: f.packageWeight > 0 ? String(f.packageWeight) : '',
    packageLength: f.packageLength > 0 ? String(f.packageLength) : '',
    packageWidth: f.packageWidth > 0 ? String(f.packageWidth) : '',
    packageHeight: f.packageHeight > 0 ? String(f.packageHeight) : '',
    dangerousGoods: f.dangerousGoods || 'None',
    buyerPromotionImage: f.buyerPromotionImage,
    videoUrl: f.videoUrl,
  };
}

function formatNumInput(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '';
  return String(Math.round(value * 1000) / 1000);
}

export function ListingWorkflowView({
  products,
  stores,
  listings,
  initialProductId,
}: ListingWorkflowViewProps) {
  const { user } = useAuth();
  const [selectedProductId, setSelectedProductId] = useState(initialProductId || '');
  const [selectedStoreId, setSelectedStoreId] = useState('');
  const [activeEditingListingId, setActiveEditingListingId] = useState<string | null>(null);
  const [editTrigger, setEditTrigger] = useState(0);

  // Category & attribute mapping
  const [categories, setCategories] = useState<MarketplaceCategory[]>([]);
  const [categoryQuery, setCategoryQuery] = useState('');
  const [attributes, setAttributes] = useState<MarketplaceAttribute[]>([]);
  const [mappedCategoryId, setMappedCategoryId] = useState('');
  const [mappedCategoryName, setMappedCategoryName] = useState('');
  const [mappedAttributes, setMappedAttributes] = useState<Record<string, string | number | boolean>>({});

  // Editable Daraz listing fields
  const [listingTitle, setListingTitle] = useState('');
  const [urduName, setUrduName] = useState('');
  const [brand, setBrand] = useState('');
  const [listingPrice, setListingPrice] = useState('0');
  const [specialPrice, setSpecialPrice] = useState('');
  const [listingStock, setListingStock] = useState('0');
  const [sellerSku, setSellerSku] = useState('');
  const [productVolume, setProductVolume] = useState('');
  const [description, setDescription] = useState('');
  const [highlightsText, setHighlightsText] = useState('');
  const [packageWeight, setPackageWeight] = useState('');
  const [packageLength, setPackageLength] = useState('');
  const [packageWidth, setPackageWidth] = useState('');
  const [packageHeight, setPackageHeight] = useState('');
  const [dangerousGoods, setDangerousGoods] = useState('None');
  const [buyerPromotionImage, setBuyerPromotionImage] = useState('');
  const [videoUrl, setVideoUrl] = useState('');

  // Async & AI status
  const [loadingCategories, setLoadingCategories] = useState(false);
  const [loadingAttributes, setLoadingAttributes] = useState(false);
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [uploadingPromo, setUploadingPromo] = useState(false);
  const [promoUploadError, setPromoUploadError] = useState<string | null>(null);
  const [promoImageFailed, setPromoImageFailed] = useState(false);
  const [aiPicking, setAiPicking] = useState(false);
  const [aiFilling, setAiFilling] = useState(false);
  const [aiNote, setAiNote] = useState('');
  const [categoryStatus, setCategoryStatus] = useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);
  const [attributeStatus, setAttributeStatus] = useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);
  const [webSources, setWebSources] = useState<AiWebSource[]>([]);

  // Publish & history action state
  const [userConfirmed, setUserConfirmed] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [checkingStatusId, setCheckingStatusId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmClearListings, setConfirmClearListings] = useState(false);
  const [clearingListings, setClearingListings] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'info'; message: string } | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'draft' | 'published' | 'demo_published' | 'failed'>('all');

  // Race-condition & duplicate-fetch guards
  const runIdRef = useRef(0);
  const autoMappedKeyRef = useRef('');
  const activeAutoMapKeyRef = useRef('');
  const autoFillRestoredRef = useRef(false);
  const restoredSnapRef = useRef<EditableFieldSnapshot | null>(null);
  const skipNextAttrFetchRef = useRef('');
  const mappedCategoryIdRef = useRef('');
  const mappedCategoryNameRef = useRef('');
  const mappedAttributesRef = useRef(mappedAttributes);
  const selectedProductIdRef = useRef(selectedProductId);
  const aiFillingRef = useRef(false);
  const userClearedStoreRef = useRef(false);
  const lastSearchedQueryRef = useRef('');
  const editingListingRef = useRef<MarketplaceListing | null>(null);
  const productsRef = useRef(products);
  const storesRef = useRef(stores);
  const listingsRef = useRef(listings);
  productsRef.current = products;
  storesRef.current = stores;
  listingsRef.current = listings;
  mappedCategoryIdRef.current = mappedCategoryId;
  mappedCategoryNameRef.current = mappedCategoryName;
  mappedAttributesRef.current = mappedAttributes;
  selectedProductIdRef.current = selectedProductId;
  aiFillingRef.current = aiFilling;

  const setMappedCategoryIdSync = (id: string) => {
    mappedCategoryIdRef.current = id;
    setMappedCategoryId(id);
  };

  useEffect(() => {
    if (initialProductId) {
      setSelectedProductId(initialProductId);
      setActiveEditingListingId(null);
      autoMappedKeyRef.current = '';
      skipNextAttrFetchRef.current = '';
      userClearedStoreRef.current = false;
      setCategoryStatus(null);
      setAttributeStatus(null);
    }
  }, [initialProductId]);

  const selectedProduct = products.find((p) => p.id === selectedProductId) || null;
  const selectedStore = stores.find((s) => s.id === selectedStoreId) || null;
  const hasSelectedProduct = Boolean(selectedProduct);
  const hasSelectedStore = Boolean(selectedStore);

  // Auto-select the product's target store (or the sole connected store) so category mapping starts automatically
  useEffect(() => {
    if (userClearedStoreRef.current) return;
    if (selectedStoreId && stores.some((s) => s.id === selectedStoreId)) return;
    const preferredStoreId =
      selectedProduct?.aiMetadata?.targetStoreId ||
      selectedProduct?.aiMetadata?.marketplaceAdaptation?.storeId ||
      '';
    if (preferredStoreId && stores.some((s) => s.id === preferredStoreId)) {
      setSelectedStoreId(preferredStoreId);
      return;
    }
    if (stores.length === 1) {
      setSelectedStoreId(stores[0].id);
    }
  }, [
    selectedStoreId,
    selectedProduct?.id,
    selectedProduct?.aiMetadata?.targetStoreId,
    selectedProduct?.aiMetadata?.marketplaceAdaptation?.storeId,
    stores,
  ]);

  const existingListing =
    selectedProduct && selectedStore
      ? listings.find(
          (l) =>
            l.productId === selectedProduct.id &&
            l.storeId === selectedStore.id &&
            Boolean(l.externalListingId)
        ) || null
      : null;

  const activeEditingListing =
    activeEditingListingId && selectedProduct && selectedStore
      ? listings.find(
          (l) =>
            l.id === activeEditingListingId &&
            l.productId === selectedProduct.id &&
            l.storeId === selectedStore.id &&
            !l.externalListingId
        ) || null
      : null;

  const applySnapshot = (snap: EditableFieldSnapshot) => {
    setListingTitle(snap.listingTitle);
    setUrduName(snap.urduName);
    setBrand(snap.brand);
    setListingPrice(snap.listingPrice);
    setSpecialPrice(snap.specialPrice);
    setListingStock(snap.listingStock);
    setSellerSku(snap.sellerSku);
    setProductVolume(snap.productVolume);
    setDescription(snap.description);
    setHighlightsText(snap.highlightsText);
    setPackageWeight(snap.packageWeight);
    setPackageLength(snap.packageLength);
    setPackageWidth(snap.packageWidth);
    setPackageHeight(snap.packageHeight);
    setDangerousGoods(snap.dangerousGoods);
    setBuyerPromotionImage(snap.buyerPromotionImage);
    setPromoUploadError(null);
    setPromoImageFailed(false);
    setVideoUrl(snap.videoUrl);
  };

  const getCurrentSnapshot = (): EditableFieldSnapshot => ({
    listingTitle,
    urduName,
    brand,
    listingPrice,
    specialPrice,
    listingStock,
    sellerSku,
    productVolume,
    description,
    highlightsText,
    packageWeight,
    packageLength,
    packageWidth,
    packageHeight,
    dangerousGoods,
    buyerPromotionImage,
    videoUrl,
  });

  const beginWorkflowRun = () => {
    const runId = ++runIdRef.current;
    activeAutoMapKeyRef.current = '';
    autoFillRestoredRef.current = false;
    restoredSnapRef.current = null;
    setLoadingCategories(false);
    setAiPicking(false);
    setLoadingAttributes(false);
    setAiFilling(false);
    return runId;
  };

  const fetchStoreCategories = async (
    store: StoreConnection,
    uid: string,
    query: string
  ): Promise<MarketplaceCategory[]> => {
    const res = await apiRequest<{ isDemoMock: boolean; categories: MarketplaceCategory[] }>(
      `/api/adapters/${store.marketplaceType}/categories`,
      {
        method: 'POST',
        body: {
          store: buildStoreRef(store, uid),
          query: (query || '').trim().slice(0, 200),
        },
      }
    );
    if (!res || !Array.isArray(res.categories)) {
      throw new Error('Server returned an unexpected response while loading categories. Please refresh and try again.');
    }
    const seen = new Set<string>();
    const normalized: MarketplaceCategory[] = [];
    for (const c of res.categories) {
      const id = String(c?.id ?? '').trim();
      const name = String(c?.name ?? '').trim();
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      normalized.push({
        id,
        name,
        path: String(c?.path || c?.name || '').trim(),
        leaf: c?.leaf !== false,
      });
    }
    return normalized;
  };

  const fetchCategoriesWithFallback = async (
    store: StoreConnection,
    uid: string,
    rawQuery: string,
    runId: number
  ): Promise<{ categories: MarketplaceCategory[]; matchedQuery: string } | null> => {
    const queries = buildCategoryFallbackQueries(rawQuery);
    for (const q of queries) {
      const found = await fetchStoreCategories(store, uid, q);
      if (runId !== runIdRef.current) return null;
      if (found.length > 0) {
        return { categories: found, matchedQuery: q };
      }
    }
    return { categories: [], matchedQuery: '' };
  };

  const fetchCategoryAttributes = async (
    store: StoreConnection,
    uid: string,
    categoryId: string
  ): Promise<MarketplaceAttribute[]> => {
    const res = await apiRequest<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }>(
      `/api/adapters/${store.marketplaceType}/attributes`,
      {
        method: 'POST',
        body: {
          store: buildStoreRef(store, uid),
          categoryId: String(categoryId).trim(),
        },
      }
    );
    return Array.isArray(res.attributes) ? res.attributes : [];
  };

  const runAiFillAttributes = async (
    store: StoreConnection,
    product: UniversalProduct,
    categoryName: string,
    fetchedAttrs: MarketplaceAttribute[],
    snapshot: EditableFieldSnapshot,
    snapshotMapped: Record<string, string | number | boolean>,
    runId: number
  ) => {
    if (!user || !categoryName.trim()) return;
    setAiFilling(true);
    setAttributeStatus(null);
    const targetAttrsForAi = fetchedAttrs
      .filter((a) => !isDedicatedCoreAttr(a.name))
      .sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)))
      .slice(0, 100);

    try {
      const attrByName = new Map(fetchedAttrs.map((a) => [a.name, a]));
      const sanitizedProdAttrs = sanitizeScalarRecord(product.attributes || {}, 80, 1000);
      const rawExisting = sanitizeScalarRecord(stripInternalAttributes(snapshotMapped), 120, 1000);
      const sanitizedExisting: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(rawExisting)) {
        const spec = attrByName.get(k);
        if (spec?.inputType === 'select' && Array.isArray(spec.options) && spec.options.length > 0) {
          if (!spec.options.includes(String(v))) continue;
        } else if (isPlaceholderAttrValue(v)) {
          continue;
        }
        sanitizedExisting[k] = v;
      }
      const snapWeight = Number(snapshot.packageWeight);
      const snapLength = Number(snapshot.packageLength);
      const snapWidth = Number(snapshot.packageWidth);
      const snapHeight = Number(snapshot.packageHeight);

      const highlightsList = snapshot.highlightsText.trim()
        ? snapshot.highlightsText
            .split('\n')
            .map((h) => h.replace(/^[•\-*]\s*/, '').trim())
            .filter(Boolean)
            .slice(0, 20)
            .map((h) => h.slice(0, 400))
        : (product.aiMetadata?.highlights || [])
            .map((h) => String(h).trim().slice(0, 400))
            .filter(Boolean)
            .slice(0, 20);
      const keyFeaturesList = (product.aiMetadata?.keyFeatures || [])
        .map((f) => String(f).trim().slice(0, 400))
        .filter(Boolean)
        .slice(0, 20);
      const visibleCharsList = (product.aiMetadata?.visibleCharacteristics || [])
        .map((c) => String(c).trim().slice(0, 300))
        .filter(Boolean)
        .slice(0, 20);
      const keywordsList = (product.aiMetadata?.searchKeywords || [])
        .map((k) => String(k).trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 30);
      const rawSupplier = (product.aiMetadata?.rawSupplierInfo || '').trim().slice(0, 4000);
      const aiMetadataPayload =
        highlightsList.length > 0 ||
        keyFeaturesList.length > 0 ||
        visibleCharsList.length > 0 ||
        keywordsList.length > 0 ||
        rawSupplier
          ? {
              ...(highlightsList.length > 0 ? { highlights: highlightsList } : {}),
              ...(keyFeaturesList.length > 0 ? { keyFeatures: keyFeaturesList } : {}),
              ...(visibleCharsList.length > 0 ? { visibleCharacteristics: visibleCharsList } : {}),
              ...(keywordsList.length > 0 ? { searchKeywords: keywordsList } : {}),
              ...(rawSupplier ? { rawSupplierInfo: rawSupplier } : {}),
            }
          : undefined;

      const payload = {
        storeId: store.id,
        categoryName: categoryName.trim().slice(0, 300),
        imageRefs: (product.images || []).slice(0, 4),
        product: {
          name: (snapshot.listingTitle || product.name || '').trim().slice(0, 300),
          description: (snapshot.description || product.description || '').slice(0, 10000),
          brand: snapshot.brand.trim().slice(0, 120),
          sku: snapshot.sellerSku.trim().slice(0, 80),
          price: Math.max(0, Number(snapshot.listingPrice) || product.price || 0),
          currency: (product.currency || 'PKR').slice(0, 10),
          stockQuantity: Math.max(0, Math.floor(Number(snapshot.listingStock) || product.stockQuantity || 0)),
          weight: Number.isFinite(snapWeight) && snapWeight > 0 ? snapWeight : 0,
          dimensions: {
            length: Number.isFinite(snapLength) && snapLength > 0 ? snapLength : 0,
            width: Number.isFinite(snapWidth) && snapWidth > 0 ? snapWidth : 0,
            height: Number.isFinite(snapHeight) && snapHeight > 0 ? snapHeight : 0,
            unit: 'cm' as const,
          },
          attributes: sanitizedProdAttrs,
          ...(aiMetadataPayload ? { aiMetadata: aiMetadataPayload } : {}),
        },
        attributes: targetAttrsForAi.map((a) => ({
          name: a.name,
          label: a.label,
          required: Boolean(a.required),
          inputType: a.inputType,
          ...(Array.isArray(a.options) && a.options.length > 0 ? { options: a.options.slice(0, 500) } : {}),
        })),
        existingValues: sanitizedExisting,
      };

      const res = await apiRequest<AiFillListingFieldsResult>('/api/ai/fill-listing-fields', {
        method: 'POST',
        body: payload,
      });

      if (runId !== runIdRef.current) return;

      const aiMapped = stripInternalAttributes(res.mappedAttributes || {});
      const lf = res.listingFields || {};

      // Fill blank/zero editable Daraz fields without clobbering existing user values
      const nextUrdu = !snapshot.urduName.trim() && lf.urduName?.trim() ? lf.urduName.trim() : snapshot.urduName;
      const trimmedSnapBrand = snapshot.brand.trim();
      const brandIsDefault = !trimmedSnapBrand || /^no brand$/i.test(trimmedSnapBrand);
      const lfBrand = lf.brand?.trim() || '';
      const nextBrand =
        brandIsDefault && lfBrand && !isPlaceholderAttrValue(lfBrand) && !/^no brand$/i.test(lfBrand)
          ? lfBrand
          : !trimmedSnapBrand && lfBrand && !isPlaceholderAttrValue(lfBrand)
            ? lfBrand
            : snapshot.brand;
      const nextDesc = !snapshot.description.trim() && lf.description?.trim() ? lf.description.trim() : snapshot.description;
      const nextHighlights =
        !snapshot.highlightsText.trim() && Array.isArray(lf.highlights) && lf.highlights.length > 0
          ? lf.highlights.map((h) => String(h).trim()).filter(Boolean).join('\n')
          : snapshot.highlightsText;
      const hadWeight = Number.isFinite(snapWeight) && snapWeight > 0;
      const hadLength = Number.isFinite(snapLength) && snapLength > 0;
      const hadWidth = Number.isFinite(snapWidth) && snapWidth > 0;
      const hadHeight = Number.isFinite(snapHeight) && snapHeight > 0;

      const nextWeight =
        !hadWeight && lf.packageWeight && lf.packageWeight > 0
          ? formatNumInput(lf.packageWeight)
          : snapshot.packageWeight;
      const nextLength =
        !hadLength && lf.packageLength && lf.packageLength > 0
          ? formatNumInput(lf.packageLength)
          : snapshot.packageLength;
      const nextWidth =
        !hadWidth && lf.packageWidth && lf.packageWidth > 0
          ? formatNumInput(lf.packageWidth)
          : snapshot.packageWidth;
      const nextHeight =
        !hadHeight && lf.packageHeight && lf.packageHeight > 0
          ? formatNumInput(lf.packageHeight)
          : snapshot.packageHeight;
      const autoComputedVolume = computePackageVolumeLabel(
        Number(nextLength),
        Number(nextWidth),
        Number(nextHeight)
      );
      const nextVolume = !snapshot.productVolume.trim()
        ? lf.productVolume?.trim() || autoComputedVolume || ''
        : snapshot.productVolume;
      const nextSku =
        !snapshot.sellerSku.trim() && lf.sellerSku?.trim() ? lf.sellerSku.trim() : snapshot.sellerSku;
      const prevDanger = normalizeDangerousGoods(snapshot.dangerousGoods || 'None');
      const nextDangerous =
        lf.dangerousGoods?.trim() && prevDanger === 'None'
          ? normalizeDangerousGoods(lf.dangerousGoods)
          : prevDanger;
      const dangerUpgraded = nextDangerous !== prevDanger;

      if (nextUrdu !== snapshot.urduName) setUrduName(nextUrdu);
      if (nextBrand !== snapshot.brand) setBrand(nextBrand);
      if (nextDesc !== snapshot.description) setDescription(nextDesc);
      if (nextHighlights !== snapshot.highlightsText) setHighlightsText(nextHighlights);
      if (nextWeight !== snapshot.packageWeight) setPackageWeight(nextWeight);
      if (nextLength !== snapshot.packageLength) setPackageLength(nextLength);
      if (nextWidth !== snapshot.packageWidth) setPackageWidth(nextWidth);
      if (nextHeight !== snapshot.packageHeight) setPackageHeight(nextHeight);
      if (nextVolume !== snapshot.productVolume) setProductVolume(nextVolume);
      if (nextSku !== snapshot.sellerSku) setSellerSku(nextSku);
      if (nextDangerous !== snapshot.dangerousGoods) setDangerousGoods(nextDangerous);

      const mergeAiMapped = (
        prev: Record<string, string | number | boolean>
      ): Record<string, string | number | boolean> => {
        const merged = { ...prev };
        for (const [k, aiVal] of Object.entries(aiMapped)) {
          const cur = prev[k];
          const spec = attrByName.get(k);
          const curEmpty =
            cur === undefined ||
            cur === null ||
            String(cur).trim() === '' ||
            (spec?.inputType !== 'select' && isPlaceholderAttrValue(cur));
          const curInvalidSelect =
            !curEmpty &&
            spec?.inputType === 'select' &&
            Array.isArray(spec.options) &&
            spec.options.length > 0 &&
            !spec.options.includes(String(cur));
          if (curEmpty || curInvalidSelect) {
            merged[k] = aiVal;
          }
        }
        if (nextBrand.trim()) merged.brand = nextBrand.trim();
        for (const attr of fetchedAttrs) {
          const existing = merged[attr.name];
          const isEmpty = existing === undefined || existing === null || String(existing).trim() === '';
          if (attr.name.toLowerCase() === 'name_ur' && isEmpty && nextUrdu.trim()) {
            merged[attr.name] = nextUrdu.trim();
          } else if (isVideoAttr(attr.name) && isEmpty && isSafeHttpUrl(snapshot.videoUrl)) {
            merged[attr.name] = snapshot.videoUrl.trim();
          } else if (isHazmatAttr(attr.name) && (isEmpty || dangerUpgraded)) {
            if (attr.inputType === 'select' && Array.isArray(attr.options) && attr.options.length > 0) {
              const matched = matchHazmatOption(nextDangerous, attr.options);
              if (matched) merged[attr.name] = matched;
            } else {
              merged[attr.name] = nextDangerous;
            }
          }
        }
        return merged;
      };

      setMappedAttributes(mergeAiMapped);

      const validSources = Array.isArray(res.webSources)
        ? res.webSources.filter((s) => s && typeof s.url === 'string' && isSafeHttpUrl(s.url))
        : [];
      if (validSources.length > 0) {
        setWebSources(validSources.slice(0, 12));
      }

      const finalMapped = mergeAiMapped(snapshotMapped);
      const isPopulated = (attr: MarketplaceAttribute, val: unknown): boolean => {
        if (val === undefined || val === null || String(val).trim() === '') return false;
        if (attr.inputType === 'select' && Array.isArray(attr.options) && attr.options.length > 0) {
          return attr.options.includes(String(val));
        }
        return !isPlaceholderAttrValue(val);
      };
      const totalFilledAttrs = targetAttrsForAi.filter((a) => isPopulated(a, finalMapped[a.name])).length;
      const missingRequiredLabels = targetAttrsForAi
        .filter((a) => a.required && !isPopulated(a, finalMapped[a.name]))
        .map((a) => a.label);
      const shippingReadyCount = [nextWeight, nextLength, nextWidth, nextHeight].filter(
        (v) => Number(v) > 0
      ).length;
      const shippingAddedCount = [
        !hadWeight && Number(nextWeight) > 0,
        !hadLength && Number(nextLength) > 0,
        !hadWidth && Number(nextWidth) > 0,
        !hadHeight && Number(nextHeight) > 0,
      ].filter(Boolean).length;

      const modelTag = res.modelUsed ? ` (${res.modelUsed})` : '';
      const srcTag = validSources.length > 0 ? ` using ${validSources.length} web source(s)` : '';
      const shippingTag =
        shippingAddedCount > 0
          ? `Package weight/dimensions filled (${shippingReadyCount}/4 ready — verify on a scale before dispatch)`
          : shippingReadyCount === 4
            ? 'Package weight/dimensions 4/4 ready'
            : `Package weight/dimensions ${shippingReadyCount}/4 ready`;
      const missingReqTag =
        missingRequiredLabels.length > 0
          ? ` Still needed: ${missingRequiredLabels.slice(0, 4).join(', ')}${missingRequiredLabels.length > 4 ? ` (+${missingRequiredLabels.length - 4} more)` : ''}.`
          : '';

      const summaryMsg =
        targetAttrsForAi.length === 0
          ? `AI filled missing details for "${categoryName}": ${shippingTag}${srcTag}${modelTag}.`
          : `AI filled ${totalFilledAttrs}/${targetAttrsForAi.length} attribute(s) for "${categoryName}" · ${shippingTag}${srcTag}${modelTag}.${missingReqTag}`;
      const isAllGood =
        shippingReadyCount === 4 &&
        missingRequiredLabels.length === 0 &&
        (targetAttrsForAi.length === 0 || totalFilledAttrs > 0);
      setAttributeStatus({
        tone: isAllGood ? 'success' : 'info',
        message: summaryMsg,
      });
      setAiNote((prev) => {
        const prefix = prev ? `${prev} · ` : '';
        return `${prefix}${totalFilledAttrs}/${targetAttrsForAi.length} attributes, ${shippingReadyCount}/4 shipping dims ready${modelTag}.`;
      });
    } catch (err) {
      if (runId !== runIdRef.current) return;
      const message = `AI attribute fill failed: ${formatErrorMessage(err, 'Could not auto-fill attributes.')}`;
      setAttributeStatus({ tone: 'error', message });
      setFeedback({ tone: 'error', message });
    } finally {
      if (runId === runIdRef.current) {
        setAiFilling(false);
      }
    }
  };

  const loadAttributesAndAiFill = async (
    store: StoreConnection,
    product: UniversalProduct | null,
    categoryId: string,
    categoryName: string,
    snapshot: EditableFieldSnapshot,
    baseMapped: Record<string, string | number | boolean>,
    runId: number
  ) => {
    if (!user || !categoryId) return;
    setLoadingAttributes(true);
    setAttributeStatus(null);
    let fetchedAttrs: MarketplaceAttribute[] = [];
    try {
      fetchedAttrs = await fetchCategoryAttributes(store, user.uid, categoryId);
      if (runId !== runIdRef.current) return;
      setAttributes(fetchedAttrs);
    } catch (err) {
      if (runId !== runIdRef.current) return;
      setAttributes([]);
      const message = `Failed to load category attributes: ${formatErrorMessage(err)}`;
      setAttributeStatus({ tone: 'error', message });
      setFeedback({ tone: 'error', message });
      return;
    } finally {
      if (runId === runIdRef.current) {
        setLoadingAttributes(false);
      }
    }

    if (product) {
      await runAiFillAttributes(store, product, categoryName, fetchedAttrs, snapshot, baseMapped, runId);
    }
  };

  const handleAiPickCategoryAndFill = async (opts?: {
    store?: StoreConnection;
    product?: UniversalProduct;
    snapshot?: EditableFieldSnapshot;
    mapped?: Record<string, string | number | boolean>;
    title?: string;
    useExistingCategories?: boolean;
  }) => {
    const store = opts?.store || selectedStore;
    const product = opts?.product || selectedProduct;
    if (!user || !store || !product) return;

    const snapshot = opts?.snapshot || getCurrentSnapshot();
    const baseMapped = opts?.mapped || mappedAttributesRef.current;
    const runId = beginWorkflowRun();
    activeAutoMapKeyRef.current = `${product.id}:${store.id}`;

    setAiPicking(true);
    setFeedback(null);
    setCategoryStatus(null);
    setAttributeStatus(null);
    setAiNote('');

    try {
      const titleToSearch = (opts?.title ?? (snapshot.listingTitle || product.name || '')).trim().slice(0, 120);
      let cats: MarketplaceCategory[] = [];
      let matchedQuery = titleToSearch;

      if (opts?.useExistingCategories && categories.length > 0) {
        cats = categories;
      } else {
        setLoadingCategories(true);
        setCategoryQuery(titleToSearch);
        const searchResult = await fetchCategoriesWithFallback(store, user.uid, titleToSearch, runId);
        if (!searchResult || runId !== runIdRef.current) return;
        cats = searchResult.categories;
        matchedQuery = searchResult.matchedQuery;
        lastSearchedQueryRef.current = titleToSearch;
        setCategories(cats);
        setLoadingCategories(false);
      }

      if (cats.length === 0) {
        autoMappedKeyRef.current = '';
        const message = `No categories were returned by ${store.displayName}. Verify your store connection or search with a different keyword.`;
        setCategoryStatus({ tone: 'error', message });
        setFeedback({ tone: 'error', message });
        return;
      }

      const leafCats = cats.filter((c) => c.leaf !== false);
      const candidatePool = (leafCats.length > 0 ? leafCats : cats).slice(0, 150);

      let picked: MarketplaceCategory | undefined;
      let pickReason = '';
      let pickModel = '';

      if (candidatePool.length === 1) {
        picked = candidatePool[0];
        pickReason = 'Only matching category returned.';
      } else {
        try {
          const aiPick = await apiRequest<AiSelectCategoryResult>('/api/ai/select-category', {
            method: 'POST',
            body: {
              storeId: store.id,
              productTitle: (snapshot.listingTitle || product.name || '').trim().slice(0, 300),
              description: (snapshot.description || product.description || '').slice(0, 4000),
              brand: (snapshot.brand || product.brand || '').trim().slice(0, 120),
              imageRefs: (product.images || []).slice(0, 1),
              candidates: candidatePool.map((c) => ({
                id: String(c.id),
                name: c.name,
                path: c.path,
                leaf: c.leaf,
              })),
            },
          });
          if (runId !== runIdRef.current) return;
          const chosenId = String(aiPick.categoryId ?? '').trim();
          picked =
            cats.find((c) => String(c.id) === chosenId) ||
            candidatePool.find((c) => String(c.id) === chosenId);
          pickReason = aiPick.reason || '';
          pickModel = aiPick.modelUsed || '';
        } catch (err) {
          if (runId !== runIdRef.current) return;
          autoMappedKeyRef.current = '';
          setMappedCategoryIdSync('');
          setMappedCategoryName('');
          setAttributes([]);
          const message = `AI category selection failed: ${formatErrorMessage(err, 'Select a category manually from the dropdown below.')}`;
          setCategoryStatus({ tone: 'error', message });
          setFeedback({ tone: 'error', message });
          return;
        }
      }

      if (!picked) {
        autoMappedKeyRef.current = '';
        setMappedCategoryIdSync('');
        setMappedCategoryName('');
        setAttributes([]);
        const message = 'AI could not match an exact category from the dropdown. Please choose one manually.';
        setCategoryStatus({ tone: 'info', message });
        setFeedback({ tone: 'info', message });
        return;
      }

      const pickedId = String(picked.id).trim();
      const pickedName = picked.name || picked.path || pickedId;
      setCategories(ensureCategoryInList(cats, pickedId, pickedName, picked.path));
      skipNextAttrFetchRef.current =
        String(mappedCategoryIdRef.current) !== pickedId ? `${store.id}:${pickedId}` : '';
      setMappedCategoryIdSync(pickedId);
      setMappedCategoryName(pickedName);
      const broadenedNote =
        !opts?.useExistingCategories && titleToSearch && matchedQuery.toLowerCase() !== titleToSearch.toLowerCase()
          ? matchedQuery
            ? ` (matched via "${matchedQuery}")`
            : ' (broadened search)'
          : '';
      const pickSummary = `AI selected "${picked.path || pickedName}"${broadenedNote}${pickReason ? ` — ${pickReason}` : ''}${pickModel ? ` (${pickModel})` : ''}`;
      setCategoryStatus({ tone: 'success', message: pickSummary });
      setAiNote(pickSummary);
      setAiPicking(false);

      await loadAttributesAndAiFill(store, product, pickedId, pickedName, snapshot, baseMapped, runId);
    } catch (err) {
      if (runId !== runIdRef.current) return;
      autoMappedKeyRef.current = '';
      const message = formatErrorMessage(err, 'Failed to search categories or auto-fill listing fields.');
      setCategoryStatus({ tone: 'error', message });
      setFeedback({ tone: 'error', message });
    } finally {
      if (runId === runIdRef.current) {
        activeAutoMapKeyRef.current = '';
        setLoadingCategories(false);
        setAiPicking(false);
      }
    }
  };

  // Hydrate fields & trigger AI category search/pick/fill when (product, store) changes
  useEffect(() => {
    const product = productsRef.current.find((p) => p.id === selectedProductId) || null;
    const store = storesRef.current.find((s) => s.id === selectedStoreId) || null;

    const pendingEdit =
      editingListingRef.current &&
      product &&
      store &&
      editingListingRef.current.productId === product.id &&
      editingListingRef.current.storeId === store.id
        ? editingListingRef.current
        : null;
    if (pendingEdit) {
      editingListingRef.current = null;
    }

    if (!product) {
      setWebSources([]);
    }

    if (product && !store) {
      const snap = snapshotFromProduct(product, null);
      applySnapshot(snap);
      const clean = stripInternalAttributes(product.attributes);
      if (snap.brand.trim()) clean.brand = snap.brand.trim();
      setMappedAttributes(clean);
      setWebSources(
        Array.isArray(product.aiMetadata?.webSources)
          ? product.aiMetadata.webSources.filter((s) => isSafeHttpUrl(s.url))
          : []
      );
      autoMappedKeyRef.current = '';
      autoFillRestoredRef.current = false;
      restoredSnapRef.current = null;
      skipNextAttrFetchRef.current = '';
      setCategories([]);
      setAttributes([]);
      setMappedCategoryIdSync('');
      setMappedCategoryName('');
      setCategoryStatus(null);
      setAttributeStatus(null);
      return;
    }

    if (!user || !store) {
      autoMappedKeyRef.current = '';
      autoFillRestoredRef.current = false;
      restoredSnapRef.current = null;
      skipNextAttrFetchRef.current = '';
      setCategories([]);
      setAttributes([]);
      setMappedCategoryIdSync('');
      setMappedCategoryName('');
      setCategoryStatus(null);
      setAttributeStatus(null);
      return;
    }

    // Store selected, no product yet: load initial category list
    if (!product) {
      const runId = beginWorkflowRun();
      autoMappedKeyRef.current = '';
      skipNextAttrFetchRef.current = '';
      setLoadingCategories(true);
      setMappedCategoryIdSync('');
      setMappedCategoryName('');
      setAttributes([]);
      setCategoryQuery('');
      setCategoryStatus(null);
      setAttributeStatus(null);
      lastSearchedQueryRef.current = '';
      fetchStoreCategories(store, user.uid, '')
        .then((cats) => {
          if (runId !== runIdRef.current) return;
          setCategories(cats);
          if (cats.length === 0) {
            setCategoryStatus({
              tone: 'error',
              message: `No categories were returned by ${store.displayName}. Verify your store connection and credentials, then click Reload.`,
            });
          }
        })
        .catch((err) => {
          if (runId !== runIdRef.current) return;
          const message = `Failed to load marketplace categories: ${formatErrorMessage(err)}`;
          setCategoryStatus({ tone: 'error', message });
          setFeedback({ tone: 'error', message });
        })
        .finally(() => {
          if (runId === runIdRef.current) setLoadingCategories(false);
        });
      return;
    }

    // Both product and store selected
    const baseSnap = snapshotFromProduct(product, store);
    const liveExisting =
      listingsRef.current.find(
        (l) => l.productId === product.id && l.storeId === store.id && Boolean(l.externalListingId)
      ) || null;
    const restoredListing = pendingEdit || liveExisting;

    setWebSources(
      Array.isArray(product.aiMetadata?.webSources)
        ? product.aiMetadata.webSources.filter((s) => isSafeHttpUrl(s.url))
        : []
    );

    if (restoredListing) {
      const restoredSnap: EditableFieldSnapshot = {
        ...baseSnap,
        listingTitle: restoredListing.listingTitle || baseSnap.listingTitle,
        listingPrice: String(restoredListing.listingPrice),
        listingStock: String(restoredListing.listingStock),
        brand:
          baseSnap.brand ||
          (typeof restoredListing.mappedAttributes?.brand === 'string'
            ? restoredListing.mappedAttributes.brand.trim()
            : ''),
      };
      applySnapshot(restoredSnap);
      const restoredMapped = stripInternalAttributes({
        ...stripInternalAttributes(product.attributes),
        ...stripInternalAttributes(restoredListing.mappedAttributes),
      });
      if (restoredSnap.brand.trim()) restoredMapped.brand = restoredSnap.brand.trim();
      setMappedAttributes(restoredMapped);
      setUserConfirmed(false);

      const catId = String(restoredListing.mappedCategoryId || '').trim();
      const catName = restoredListing.mappedCategoryName || '';
      skipNextAttrFetchRef.current = '';
      setMappedCategoryIdSync(catId);
      setMappedCategoryName(catName);
      setCategoryStatus(null);
      setAttributeStatus(null);
      if (!catId) setAttributes([]);

      if (pendingEdit?.errorMessage) {
        setFeedback({
          tone: 'info',
          message: `Loaded listing to fix: ${formatErrorMessage(pendingEdit.errorMessage)}`,
        });
      }

      if (!catId) {
        autoMappedKeyRef.current = `${product.id}:${store.id}`;
        autoFillRestoredRef.current = false;
        restoredSnapRef.current = null;
        void handleAiPickCategoryAndFill({
          store,
          product,
          snapshot: restoredSnap,
          mapped: restoredMapped,
          title: restoredSnap.listingTitle || product.name,
        });
        return;
      }

      const runId = beginWorkflowRun();
      const hasNonBrandAttrs = Object.entries(restoredMapped).some(
        ([k, v]) =>
          k.toLowerCase() !== 'brand' &&
          v !== undefined &&
          v !== null &&
          String(v).trim() !== '' &&
          !isPlaceholderAttrValue(v)
      );
      if (!liveExisting && !hasNonBrandAttrs) {
        autoFillRestoredRef.current = true;
        restoredSnapRef.current = restoredSnap;
      }
      const searchSeed = (catName || restoredSnap.listingTitle || product.name || '').trim().slice(0, 120);
      setCategoryQuery(searchSeed);
      lastSearchedQueryRef.current = searchSeed;
      setLoadingCategories(true);
      fetchCategoriesWithFallback(store, user.uid, searchSeed, runId)
        .then((res) => {
          if (!res || runId !== runIdRef.current) return;
          setCategories(ensureCategoryInList(res.categories, catId, catName));
          if (res.categories.length === 0) {
            setCategoryStatus({
              tone: 'info',
              message: `Only the saved category is shown because ${store.displayName} returned no additional categories. Click Reload to retry.`,
            });
          }
        })
        .catch((err) => {
          if (runId !== runIdRef.current) return;
          if (catId) setCategories(ensureCategoryInList([], catId, catName));
          const message = `Failed to load marketplace categories: ${formatErrorMessage(err)}`;
          setCategoryStatus({ tone: 'error', message });
          setFeedback({ tone: 'error', message });
        })
        .finally(() => {
          if (runId === runIdRef.current) setLoadingCategories(false);
        });
      return;
    }

    // Fresh (product, store) mapping
    const pairKey = `${product.id}:${store.id}`;
    if (activeAutoMapKeyRef.current === pairKey && autoMappedKeyRef.current === pairKey) {
      return;
    }

    autoFillRestoredRef.current = false;
    restoredSnapRef.current = null;
    applySnapshot(baseSnap);
    const freshMapped = stripInternalAttributes(product.attributes);
    if (baseSnap.brand.trim()) freshMapped.brand = baseSnap.brand.trim();
    skipNextAttrFetchRef.current = '';
    setMappedAttributes(freshMapped);
    setMappedCategoryIdSync('');
    setMappedCategoryName('');
    setAttributes([]);
    setCategoryStatus(null);
    setAttributeStatus(null);
    setUserConfirmed(false);

    if (autoMappedKeyRef.current !== pairKey) {
      autoMappedKeyRef.current = pairKey;
      void handleAiPickCategoryAndFill({
        store,
        product,
        snapshot: baseSnap,
        mapped: freshMapped,
        title: baseSnap.listingTitle || product.name,
      });
    } else {
      const runId = beginWorkflowRun();
      const searchSeed = (baseSnap.listingTitle || product.name || '').trim().slice(0, 120);
      setCategoryQuery(searchSeed);
      lastSearchedQueryRef.current = searchSeed;
      setLoadingCategories(true);
      fetchCategoriesWithFallback(store, user.uid, searchSeed, runId)
        .then((res) => {
          if (!res || runId !== runIdRef.current) return;
          setCategories(res.categories);
          if (res.categories.length === 0) {
            setCategoryStatus({
              tone: 'error',
              message: `No categories were returned by ${store.displayName}. Verify your store connection and credentials, then click Reload.`,
            });
          }
        })
        .catch((err) => {
          if (runId !== runIdRef.current) return;
          const message = `Failed to load marketplace categories: ${formatErrorMessage(err)}`;
          setCategoryStatus({ tone: 'error', message });
          setFeedback({ tone: 'error', message });
        })
        .finally(() => {
          if (runId === runIdRef.current) setLoadingCategories(false);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProductId, selectedStoreId, hasSelectedProduct, hasSelectedStore, user?.uid, editTrigger]);

  // Fetch category attributes when restoring an existing listing with a saved category
  useEffect(() => {
    const store = storesRef.current.find((s) => s.id === selectedStoreId) || null;
    if (!user || !store || !mappedCategoryId) {
      setAttributes([]);
      return;
    }

    const skipKey = `${store.id}:${mappedCategoryId}`;
    if (skipNextAttrFetchRef.current === skipKey) {
      skipNextAttrFetchRef.current = '';
      return;
    }

    let cancelled = false;
    const effectRunId = runIdRef.current;
    setLoadingAttributes(true);
    if (!aiFillingRef.current) {
      setAttributeStatus(null);
    }
    fetchCategoryAttributes(store, user.uid, mappedCategoryId)
      .then((fetched) => {
        if (cancelled || effectRunId !== runIdRef.current) return;
        setAttributes(fetched);
        if (autoFillRestoredRef.current) {
          autoFillRestoredRef.current = false;
          const snap = restoredSnapRef.current || getCurrentSnapshot();
          restoredSnapRef.current = null;
          const product = productsRef.current.find((p) => p.id === selectedProductIdRef.current) || null;
          if (product) {
            void runAiFillAttributes(
              store,
              product,
              mappedCategoryNameRef.current || mappedCategoryId,
              fetched,
              snap,
              mappedAttributesRef.current,
              effectRunId
            );
          }
        }
      })
      .catch((err) => {
        if (!cancelled && effectRunId === runIdRef.current) {
          autoFillRestoredRef.current = false;
          restoredSnapRef.current = null;
          setAttributes([]);
          const message = `Failed to load category attributes: ${formatErrorMessage(err)}`;
          setAttributeStatus({ tone: 'error', message });
          setFeedback({ tone: 'error', message });
        }
      })
      .finally(() => {
        if (!cancelled && effectRunId === runIdRef.current) setLoadingAttributes(false);
      });

    return () => {
      cancelled = true;
    };
  }, [mappedCategoryId, selectedStoreId, user?.uid]);

  // When attributes load, fill EMPTY synced slots (and always keep hidden `brand` in sync)
  useEffect(() => {
    if (attributes.length === 0) return;
    setMappedAttributes((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const attr of attributes) {
        const lower = attr.name.toLowerCase();
        const current = prev[attr.name];
        const isEmpty = current === undefined || current === null || String(current).trim() === '';
        if (lower === 'brand') {
          const val = brand.trim();
          if (val && prev[attr.name] !== val) {
            next[attr.name] = val;
            changed = true;
          }
        } else if (lower === 'name_ur' && isEmpty && urduName.trim()) {
          next[attr.name] = urduName.trim();
          changed = true;
        } else if (isVideoAttr(attr.name) && isEmpty && isSafeHttpUrl(videoUrl)) {
          next[attr.name] = videoUrl.trim();
          changed = true;
        } else if (isHazmatAttr(attr.name) && isEmpty) {
          if (attr.inputType === 'select' && Array.isArray(attr.options) && attr.options.length > 0) {
            const matched = matchHazmatOption(dangerousGoods, attr.options);
            if (matched) {
              next[attr.name] = matched;
              changed = true;
            }
          } else {
            next[attr.name] = normalizeDangerousGoods(dangerousGoods);
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
    // Only fill empty slots when attribute schema arrives; explicit edits sync via field handlers
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attributes]);

  // Dedicated field change handlers that sync matching Daraz attribute keys
  const handleBrandChange = (value: string) => {
    setBrand(value);
    setMappedAttributes((prev) => {
      const next: Record<string, string | number | boolean> = { ...prev, brand: value.trim() };
      for (const attr of attributes) {
        if (attr.name.toLowerCase() === 'brand') {
          next[attr.name] = value.trim();
        }
      }
      return next;
    });
  };

  const handleUrduNameChange = (value: string) => {
    setUrduName(value);
    const matching = attributes.filter((a) => a.name.toLowerCase() === 'name_ur');
    if (matching.length > 0) {
      setMappedAttributes((prev) => {
        const next = { ...prev };
        for (const attr of matching) next[attr.name] = value.trim();
        return next;
      });
    }
  };

  const handleVideoUrlChange = (value: string) => {
    setVideoUrl(value);
    const matching = attributes.filter((a) => isVideoAttr(a.name));
    if (matching.length > 0) {
      const publicUrl = isSafeHttpUrl(value) ? value.trim() : '';
      setMappedAttributes((prev) => {
        const next = { ...prev };
        for (const attr of matching) next[attr.name] = publicUrl;
        return next;
      });
    }
  };

  const syncHazmatToAttributes = (nextDangerous: string) => {
    const matching = attributes.filter((a) => isHazmatAttr(a.name));
    if (matching.length === 0) return;
    setMappedAttributes((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const attr of matching) {
        if (attr.inputType === 'select' && Array.isArray(attr.options) && attr.options.length > 0) {
          const matched = matchHazmatOption(nextDangerous, attr.options);
          if (matched && prev[attr.name] !== matched) {
            next[attr.name] = matched;
            changed = true;
          }
        } else if (prev[attr.name] !== nextDangerous) {
          next[attr.name] = nextDangerous;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const handleToggleDangerousGoods = (flag: DangerousGoodsFlag | 'None') => {
    if (flag === 'None') {
      setDangerousGoods('None');
      syncHazmatToAttributes('None');
      return;
    }
    const current = new Set(parseDangerousGoodsFlags(dangerousGoods));
    if (current.has(flag)) {
      current.delete(flag);
    } else {
      current.add(flag);
    }
    const ordered = DANGEROUS_GOODS_FLAGS.filter((f) => current.has(f));
    const nextValue = ordered.length === 0 ? 'None' : ordered.join(',');
    setDangerousGoods(nextValue);
    syncHazmatToAttributes(nextValue);
  };

  const handleManualCategoryChange = async (nextIdRaw: string) => {
    const nextId = String(nextIdRaw || '').trim();
    const runId = beginWorkflowRun();
    setCategoryStatus(null);
    setAttributeStatus(null);
    setFeedback(null);

    if (!nextId) {
      skipNextAttrFetchRef.current = '';
      setMappedCategoryIdSync('');
      setMappedCategoryName('');
      setAttributes([]);
      return;
    }

    const cat = categories.find((c) => String(c.id) === nextId);
    const nextName = cat?.name || cat?.path || nextId;
    if (selectedStore) {
      skipNextAttrFetchRef.current =
        String(mappedCategoryIdRef.current) !== nextId ? `${selectedStore.id}:${nextId}` : '';
    }
    setMappedCategoryIdSync(nextId);
    setMappedCategoryName(nextName);

    if (!user || !selectedStore) return;

    await loadAttributesAndAiFill(
      selectedStore,
      selectedProduct,
      nextId,
      nextName,
      getCurrentSnapshot(),
      mappedAttributesRef.current,
      runId
    );
  };

  const handlePromoImageUpload = async (file: File | null) => {
    if (!file || uploadingPromo) return;
    setUploadingPromo(true);
    setPromoUploadError(null);
    setPromoImageFailed(false);
    try {
      const dataUrl = await prepareImageDataUrl(file);
      const res = await apiRequest<{ url: string }>('/api/media/upload', {
        method: 'POST',
        body: { dataUrl },
      });
      cacheUploadedMediaPreview(res.url, dataUrl);
      setBuyerPromotionImage(res.url);
    } catch (err) {
      const msg = formatErrorMessage(err, `Failed to upload "${file.name}".`);
      setPromoUploadError(msg);
      setFeedback({ tone: 'error', message: msg });
    } finally {
      setUploadingPromo(false);
    }
  };

  const handleSearchCategories = async (queryOverride?: string) => {
    if (!user || !selectedStore) return;
    const q = (queryOverride !== undefined ? queryOverride : categoryQuery).trim();
    if (queryOverride !== undefined && queryOverride !== categoryQuery) {
      setCategoryQuery(queryOverride);
    }
    const runId = beginWorkflowRun();
    setLoadingCategories(true);
    setFeedback(null);
    setCategoryStatus(null);
    try {
      const cats = await fetchStoreCategories(selectedStore, user.uid, q);
      if (runId !== runIdRef.current) return;
      lastSearchedQueryRef.current = q;
      setCategories(cats);
      setLoadingCategories(false);

      if (cats.length === 0) {
        if (mappedCategoryId) {
          skipNextAttrFetchRef.current = '';
          setMappedCategoryIdSync('');
          setMappedCategoryName('');
          setAttributes([]);
        }
        const message = q
          ? `No categories matched "${q}". Try a shorter keyword or click Reload to load all categories.`
          : `No categories were returned by ${selectedStore.displayName}. Verify your store connection and credentials, then click Reload.`;
        const tone = q ? 'info' : 'error';
        setCategoryStatus({ tone, message });
        setFeedback({ tone, message });
        return;
      }

      if (cats.length === 1) {
        const only = cats[0];
        const onlyId = String(only.id);
        const onlyName = only.name || only.path || onlyId;
        skipNextAttrFetchRef.current =
          String(mappedCategoryIdRef.current) !== onlyId ? `${selectedStore.id}:${onlyId}` : '';
        setMappedCategoryIdSync(onlyId);
        setMappedCategoryName(onlyName);
        setCategoryStatus({
          tone: 'success',
          message: `Selected "${only.path || onlyName}" (only matching category).`,
        });
        await loadAttributesAndAiFill(
          selectedStore,
          selectedProduct,
          onlyId,
          onlyName,
          getCurrentSnapshot(),
          mappedAttributesRef.current,
          runId
        );
        return;
      }

      if (mappedCategoryId && !cats.some((c) => String(c.id) === String(mappedCategoryId))) {
        skipNextAttrFetchRef.current = '';
        setMappedCategoryIdSync('');
        setMappedCategoryName('');
        setAttributes([]);
      }
      if (selectedProduct) {
        setCategoryStatus({
          tone: 'info',
          message: `Found ${cats.length} matching categories. Select one below or click "AI Pick".`,
        });
      }
    } catch (err) {
      if (runId !== runIdRef.current) return;
      const message = `Category search failed: ${formatErrorMessage(err)}`;
      setCategoryStatus({ tone: 'error', message });
      setFeedback({ tone: 'error', message });
    } finally {
      if (runId === runIdRef.current) setLoadingCategories(false);
    }
  };

  const handleAiFillCurrentCategory = async (allowWithoutCategory = false) => {
    if (!user || !selectedStore || !selectedProduct) return;
    if (!mappedCategoryId && !allowWithoutCategory) return;
    const runId = beginWorkflowRun();
    setFeedback(null);
    setAttributeStatus(null);
    if (!mappedCategoryId) {
      await runAiFillAttributes(
        selectedStore,
        selectedProduct,
        'General Product',
        [],
        getCurrentSnapshot(),
        mappedAttributesRef.current,
        runId
      );
      return;
    }
    const catName =
      mappedCategoryName ||
      categories.find((c) => String(c.id) === String(mappedCategoryId))?.name ||
      mappedCategoryId;
    if (attributes.length === 0) {
      await loadAttributesAndAiFill(
        selectedStore,
        selectedProduct,
        mappedCategoryId,
        catName,
        getCurrentSnapshot(),
        mappedAttributesRef.current,
        runId
      );
      return;
    }
    await runAiFillAttributes(
      selectedStore,
      selectedProduct,
      catName,
      attributes,
      getCurrentSnapshot(),
      mappedAttributesRef.current,
      runId
    );
  };

  const buildUpdatedProductPayload = (base: UniversalProduct): {
    updates: Partial<Omit<UniversalProduct, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>;
    mergedProduct: UniversalProduct;
  } => {
    const numericPrice = Math.max(0, Number(listingPrice) || 0);
    const numericStock = Math.max(0, Math.floor(Number(listingStock) || 0));
    const parsedSpecial = specialPrice.trim() !== '' ? Number(specialPrice) : 0;
    const validSpecial = Number.isFinite(parsedSpecial) && parsedSpecial > 0 ? parsedSpecial : 0;
    const numericWeight = Math.max(0, Number(packageWeight) || 0);
    const numericLength = Math.max(0, Number(packageLength) || 0);
    const numericWidth = Math.max(0, Number(packageWidth) || 0);
    const numericHeight = Math.max(0, Number(packageHeight) || 0);
    const cleanBrand = brand.trim().slice(0, 120);
    const cleanSku = sellerSku.trim().slice(0, 80) || base.sku;
    const cleanDesc = description.trim().slice(0, 10000);
    const cleanUrdu = urduName.trim().slice(0, 250);
    const cleanVolume = productVolume.trim().slice(0, 120);
    const cleanPromo = buyerPromotionImage.trim().slice(0, 500);
    const cleanVideo = videoUrl.trim().slice(0, 500);
    const cleanDangerous = normalizeDangerousGoods(dangerousGoods);
    const highlights = highlightsText
      .split('\n')
      .map((h) => h.replace(/^[•\-*]\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 15);

    const nextAttrs: Record<string, string | number | boolean> = { ...(base.attributes || {}) };
    delete nextAttrs.urduName;
    delete nextAttrs.specialPrice;
    delete nextAttrs.productVolume;
    delete nextAttrs.buyerPromotionImage;
    delete nextAttrs.videoUrl;
    if (cleanUrdu) nextAttrs.urduName = cleanUrdu;
    if (validSpecial > 0) nextAttrs.specialPrice = validSpecial;
    if (cleanVolume) nextAttrs.productVolume = cleanVolume;
    if (cleanPromo) nextAttrs.buyerPromotionImage = cleanPromo;
    if (cleanVideo) nextAttrs.videoUrl = cleanVideo;
    nextAttrs.dangerousGoods = cleanDangerous;

    const prevMeta = base.aiMetadata;
    const nextMeta: ProductAiMetadata = prevMeta
      ? {
          ...prevMeta,
          highlights,
          dangerousGoods: cleanDangerous,
          ...(webSources.length > 0 ? { webSources: webSources.slice(0, 12) } : {}),
        }
      : {
          keyFeatures: [],
          searchKeywords: [],
          highlights,
          suggestedCategory: '',
          missingInfoQuestions: [],
          missingInfoConfirmed: true,
          dangerousGoods: cleanDangerous,
          ...(webSources.length > 0 ? { webSources: webSources.slice(0, 12) } : {}),
        };

    if (cleanUrdu) nextMeta.urduName = cleanUrdu;
    else delete nextMeta.urduName;
    if (validSpecial > 0) nextMeta.specialPrice = validSpecial;
    else delete nextMeta.specialPrice;
    if (cleanVolume) nextMeta.productVolume = cleanVolume;
    else delete nextMeta.productVolume;
    if (cleanPromo) nextMeta.buyerPromotionImage = cleanPromo;
    else delete nextMeta.buyerPromotionImage;
    if (cleanVideo) nextMeta.videoUrl = cleanVideo;
    else delete nextMeta.videoUrl;

    const updates: Partial<Omit<UniversalProduct, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>> = {
      brand: cleanBrand,
      sku: cleanSku,
      price: numericPrice,
      stockQuantity: numericStock,
      description: cleanDesc,
      weight: numericWeight,
      dimensions: {
        length: numericLength,
        width: numericWidth,
        height: numericHeight,
        unit: 'cm',
      },
      attributes: nextAttrs,
      aiMetadata: nextMeta,
    };

    return {
      updates,
      mergedProduct: { ...base, ...updates },
    };
  };

  const buildPublishMappedAttributes = (
    store: StoreConnection
  ): Record<string, string | number | boolean> => {
    const cleaned = stripInternalAttributes(mappedAttributes);
    if (brand.trim()) cleaned.brand = brand.trim();

    if (store.marketplaceType === 'daraz') {
      const allowedAttrNames = new Set(attributes.map((a) => a.name));
      const filtered: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(cleaned)) {
        if (!XML_TAG_NAME_RE.test(k)) continue;
        if (allowedAttrNames.size > 0 && k !== 'brand' && !allowedAttrNames.has(k)) continue;
        if (isVideoAttr(k) && typeof v === 'string' && v.trim().startsWith('/api/media/')) continue;
        filtered[k] = v;
      }
      return sanitizeScalarRecord(filtered, 100, 1000);
    }

    return sanitizeScalarRecord(cleaned, 100, 1000);
  };

  // Strict Validation Gate
  const validationErrors: string[] = [];
  if (!selectedProduct) validationErrors.push('Select a universal product.');
  if (!selectedStore) validationErrors.push('Select a destination store.');
  if (selectedStore && (selectedStore.status === 'disconnected' || selectedStore.status === 'error')) {
    validationErrors.push(
      `Selected store is ${selectedStore.status}. Test or reconnect it in Store Connections.`
    );
  }

  if (selectedProduct && selectedStore) {
    if (selectedStore.marketplaceType === 'daraz') {
      const parsedSpecial = specialPrice.trim() !== '' ? Number(specialPrice) : 0;
      const parsedStock = listingStock.trim() === '' ? -1 : Number(listingStock);
      validationErrors.push(
        ...validateDarazListingFields({
          title: listingTitle,
          mappedCategoryId,
          brand,
          requireExplicitBrand: true,
          price: Number(listingPrice) || 0,
          specialPrice: parsedSpecial,
          stock: parsedStock,
          sellerSku,
          variantSkus: selectedProduct.variants?.map((v) => v.sku),
          description,
          images: selectedProduct.images || [],
          packageWeight: Number(packageWeight) || 0,
          packageLength: Number(packageLength) || 0,
          packageWidth: Number(packageWidth) || 0,
          packageHeight: Number(packageHeight) || 0,
          dimensionUnit: 'cm',
          dangerousGoods,
          requireDangerousGoods: true,
          videoUrl,
          attributes,
          mappedAttributes,
          enforceImageFormat: selectedStore.mode === 'live',
        })
      );
    } else {
      if (!listingTitle.trim()) validationErrors.push('Listing title cannot be empty.');
      if ((Number(listingPrice) || 0) <= 0) validationErrors.push('Listing price must be greater than 0.');
      if (!sellerSku.trim()) validationErrors.push('Seller SKU cannot be empty.');
      if (!mappedCategoryId) validationErrors.push('Select a destination marketplace category.');
      for (const attr of attributes) {
        if (!attr.required || isDedicatedCoreAttr(attr.name)) continue;
        const val = mappedAttributes[attr.name];
        if (val === undefined || val === null || String(val).trim() === '') {
          validationErrors.push(`Required attribute missing: ${attr.label}`);
        }
      }
    }
  }

  const isBusyLoading =
    loadingCategories || loadingAttributes || aiPicking || aiFilling || uploadingVideo || uploadingPromo;
  const isPublishDisabled =
    submitting || savingDraft || isBusyLoading || validationErrors.length > 0 || !userConfirmed;

  const handleSaveDraft = async () => {
    if (!user || !selectedProduct || !selectedStore || savingDraft || submitting || uploadingVideo || uploadingPromo) return;
    setSavingDraft(true);
    setFeedback(null);
    try {
      const { updates, mergedProduct } = buildUpdatedProductPayload(selectedProduct);
      await updateProductDocument(selectedProduct.id, updates);

      const cleanMapped = buildPublishMappedAttributes(selectedStore);
      const numericPrice = Math.max(0, Number(listingPrice) || 0);
      const numericStock = Math.max(0, Math.floor(Number(listingStock) || 0));
      const cleanTitle = listingTitle.trim() || mergedProduct.name;

      if (activeEditingListing && activeEditingListing.status === 'draft') {
        await updateListingDocument(activeEditingListing.id, {
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes: cleanMapped,
          listingTitle: cleanTitle,
          listingPrice: numericPrice,
          listingStock: numericStock,
          userConfirmed: false,
        });
      } else {
        const draftId = await createListingDocument(user.uid, {
          productId: selectedProduct.id,
          storeId: selectedStore.id,
          marketplaceType: selectedStore.marketplaceType,
          storeName: selectedStore.displayName,
          productName: mergedProduct.name,
          productSku: mergedProduct.sku,
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes: cleanMapped,
          listingTitle: cleanTitle,
          listingPrice: numericPrice,
          listingStock: numericStock,
          mode: selectedStore.mode,
          isDemoMock: selectedStore.mode === 'demo',
          status: 'draft',
          retryCount: 0,
          userConfirmed: false,
        });
        setActiveEditingListingId(draftId);
      }

      await safeLogActivity(user.uid, {
        action: 'Saved Draft Listing',
        entityType: 'listing',
        entityName: `${cleanTitle} -> ${selectedStore.displayName}`,
        status: 'info',
        details: 'Saved product fields and mapped listing draft prior to publishing.',
      });
      setFeedback({ tone: 'info', message: 'Product fields and listing saved as Draft.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: `Failed to save draft: ${formatErrorMessage(err)}`,
      });
    } finally {
      setSavingDraft(false);
    }
  };

  const handleSubmitListing = async () => {
    if (!user || !selectedProduct || !selectedStore || isPublishDisabled) return;

    setSubmitting(true);
    setFeedback(null);

    const targetListing = existingListing || activeEditingListing;
    let listingId: string | null = targetListing?.id || null;

    try {
      const { updates, mergedProduct } = buildUpdatedProductPayload(selectedProduct);
      await updateProductDocument(selectedProduct.id, updates);

      const cleanMapped = buildPublishMappedAttributes(selectedStore);
      const numericPrice = Math.max(0, Number(listingPrice) || 0);
      const numericStock = Math.max(0, Math.floor(Number(listingStock) || 0));
      const cleanTitle = listingTitle.trim() || mergedProduct.name;

      if (targetListing) {
        listingId = targetListing.id;
        // Two separate updates match the two field-scoped branches in firestore.rules.
        await updateListingDocument(targetListing.id, {
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes: cleanMapped,
          listingTitle: cleanTitle,
          listingPrice: numericPrice,
          listingStock: numericStock,
          userConfirmed: true,
        });
        await updateListingDocument(targetListing.id, {
          status: 'publishing',
          mode: selectedStore.mode,
          isDemoMock: selectedStore.mode === 'demo',
          errorMessage: '',
          userConfirmed: true,
        });
      } else {
        listingId = await createListingDocument(user.uid, {
          productId: selectedProduct.id,
          storeId: selectedStore.id,
          marketplaceType: selectedStore.marketplaceType,
          storeName: selectedStore.displayName,
          productName: mergedProduct.name,
          productSku: mergedProduct.sku,
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes: cleanMapped,
          listingTitle: cleanTitle,
          listingPrice: numericPrice,
          listingStock: numericStock,
          mode: selectedStore.mode,
          isDemoMock: selectedStore.mode === 'demo',
          status: 'publishing',
          retryCount: 0,
          userConfirmed: true,
        });
      }

      const res = await apiRequest<{
        ok: boolean;
        isDemoMock: boolean;
        status: 'published' | 'demo_published' | 'failed';
        externalListingId?: string;
        externalListingUrl?: string;
        message: string;
      }>(`/api/adapters/${selectedStore.marketplaceType}/publish`, {
        method: 'POST',
        body: {
          store: buildStoreRef(selectedStore, user.uid),
          product: mergedProduct,
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes: cleanMapped,
          listingTitle: cleanTitle,
          listingPrice: numericPrice,
          listingStock: numericStock,
          userConfirmed: true,
          externalListingId: existingListing?.externalListingId || undefined,
        },
      });

      const readableMessage = res.ok ? res.message : formatErrorMessage(res.message, 'Publish failed.');
      const resolvedExternalId = res.externalListingId || existingListing?.externalListingId || '';
      await updateListingDocument(listingId, {
        status: res.ok ? res.status : 'failed',
        isDemoMock: res.isDemoMock,
        externalListingId: resolvedExternalId,
        externalListingUrl: res.externalListingUrl || existingListing?.externalListingUrl || '',
        errorMessage: res.ok ? '' : readableMessage,
        publishedAt: res.ok ? new Date().toISOString() : existingListing?.publishedAt || '',
      });

      await safeLogActivity(user.uid, {
        action: res.ok
          ? res.isDemoMock
            ? existingListing
              ? 'Simulated Demo Listing Update'
              : 'Simulated Demo Listing'
            : existingListing
              ? 'Updated Live Listing'
              : 'Published Live Listing'
          : 'Listing Publish Failed',
        entityType: 'listing',
        entityName: `${cleanTitle} -> ${selectedStore.displayName}`,
        status: res.ok ? (res.isDemoMock ? 'demo' : 'success') : 'error',
        details: readableMessage,
      });

      setFeedback({
        tone: res.ok ? 'success' : 'error',
        message: readableMessage,
      });
      if (res.ok) {
        setUserConfirmed(false);
        setActiveEditingListingId(null);
      }
    } catch (err) {
      const errorMessage = formatErrorMessage(err, 'Listing submission failed.');
      if (listingId) {
        await updateListingDocument(listingId, {
          status: 'failed',
          errorMessage,
          ...(existingListing?.externalListingId
            ? { externalListingId: existingListing.externalListingId }
            : {}),
        }).catch(() => undefined);
      }
      setFeedback({
        tone: 'error',
        message: errorMessage,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditHistoryListing = (listing: MarketplaceListing) => {
    const store = stores.find((s) => s.id === listing.storeId);
    const product = products.find((p) => p.id === listing.productId);
    if (!store || !product) {
      setFeedback({
        tone: 'error',
        message: 'Cannot edit: the original store or product was deleted.',
      });
      return;
    }
    editingListingRef.current = listing;
    autoMappedKeyRef.current = `${listing.productId}:${listing.storeId}`;
    skipNextAttrFetchRef.current = '';
    setActiveEditingListingId(listing.externalListingId ? null : listing.id);
    setSelectedProductId(listing.productId);
    setSelectedStoreId(listing.storeId);
    setEditTrigger((n) => n + 1);
    setAiNote('');
    setConfirmDeleteId(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleRetryListing = async (listing: MarketplaceListing) => {
    if (!user || retryingId) return;
    const store = stores.find((s) => s.id === listing.storeId);
    const product = products.find((p) => p.id === listing.productId);
    if (!store || !product) {
      setFeedback({
        tone: 'error',
        message: 'Cannot retry: original store or product was deleted.',
      });
      return;
    }

    if (store.marketplaceType === 'daraz') {
      const f = extractDarazProductFields(product);
      const missing = validateDarazListingFields({
        title: listing.listingTitle || f.title,
        mappedCategoryId: listing.mappedCategoryId || '',
        brand:
          f.brand ||
          (typeof listing.mappedAttributes?.brand === 'string' ? listing.mappedAttributes.brand : ''),
        requireExplicitBrand: true,
        price: Number(listing.listingPrice) || f.price,
        specialPrice: f.specialPrice,
        stock: Number(listing.listingStock),
        sellerSku: f.sellerSku,
        variantSkus: product.variants?.map((v) => v.sku),
        description: f.description,
        images: f.images,
        packageWeight: f.packageWeight,
        packageLength: f.packageLength,
        packageWidth: f.packageWidth,
        packageHeight: f.packageHeight,
        dimensionUnit: 'cm',
        dangerousGoods: f.dangerousGoods,
        requireDangerousGoods: true,
        videoUrl: f.videoUrl,
        enforceImageFormat: store.mode === 'live',
      });
      if (missing.length > 0) {
        handleEditHistoryListing(listing);
        setFeedback({
          tone: 'error',
          message: `Cannot retry yet — ${missing.length} required field(s) missing: ${missing.slice(0, 3).join(' ')}`,
        });
        return;
      }
    }

    setRetryingId(listing.id);
    setFeedback(null);
    const nextRetryCount = (listing.retryCount || 0) + 1;
    try {
      const res = await apiRequest<{
        ok: boolean;
        isDemoMock: boolean;
        status: 'published' | 'demo_published' | 'failed';
        externalListingId?: string;
        externalListingUrl?: string;
        message: string;
      }>(`/api/adapters/${store.marketplaceType}/publish`, {
        method: 'POST',
        body: {
          store: buildStoreRef(store, user.uid),
          product,
          mappedCategoryId: listing.mappedCategoryId,
          mappedCategoryName: listing.mappedCategoryName,
          mappedAttributes: sanitizeScalarRecord(stripInternalAttributes(listing.mappedAttributes), 100, 1000),
          listingTitle: listing.listingTitle,
          listingPrice: listing.listingPrice,
          listingStock: listing.listingStock,
          userConfirmed: true,
          externalListingId: listing.externalListingId || undefined,
        },
      });

      const readableMessage = res.ok ? res.message : formatErrorMessage(res.message, 'Retry failed.');
      await updateListingDocument(listing.id, {
        status: res.ok ? res.status : 'failed',
        isDemoMock: res.isDemoMock,
        externalListingId: res.externalListingId || listing.externalListingId || '',
        externalListingUrl: res.externalListingUrl || listing.externalListingUrl || '',
        errorMessage: res.ok ? '' : readableMessage,
        retryCount: nextRetryCount,
        publishedAt: res.ok ? new Date().toISOString() : listing.publishedAt || '',
      });

      await safeLogActivity(user.uid, {
        action: 'Retried Listing Submission',
        entityType: 'listing',
        entityName: listing.listingTitle,
        status: res.ok ? (res.isDemoMock ? 'demo' : 'success') : 'error',
        details: readableMessage,
      });

      setFeedback({ tone: res.ok ? 'success' : 'error', message: readableMessage });
    } catch (err) {
      const errorMessage = formatErrorMessage(err, 'Retry failed.');
      await updateListingDocument(listing.id, {
        status: 'failed',
        errorMessage,
        retryCount: nextRetryCount,
      }).catch(() => undefined);
      setFeedback({
        tone: 'error',
        message: errorMessage,
      });
    } finally {
      setRetryingId(null);
    }
  };

  const handleCheckStatus = async (listing: MarketplaceListing) => {
    if (!user || !listing.externalListingId) return;
    const store = stores.find((s) => s.id === listing.storeId);
    if (!store) return;
    setCheckingStatusId(listing.id);
    try {
      const res = await apiRequest<{
        ok: boolean;
        isDemoMock: boolean;
        marketplaceStatus: string;
        message: string;
      }>(`/api/adapters/${store.marketplaceType}/status`, {
        method: 'POST',
        body: {
          store: buildStoreRef(store, user.uid),
          externalListingId: listing.externalListingId,
        },
      });
      setFeedback({
        tone: res.ok ? 'info' : 'error',
        message: `${listing.listingTitle} (${listing.externalListingId}): ${res.marketplaceStatus} — ${formatErrorMessage(res.message)}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: formatErrorMessage(err, 'Failed to fetch listing status.'),
      });
    } finally {
      setCheckingStatusId(null);
    }
  };

  const handleDeleteListing = async (listing: MarketplaceListing) => {
    if (!user || deletingId) return;
    setDeletingId(listing.id);
    setFeedback(null);
    try {
      await deleteListingDocument(listing.id);
      if (activeEditingListingId === listing.id) {
        setActiveEditingListingId(null);
      }
      await safeLogActivity(user.uid, {
        action: 'Deleted Listing Record',
        entityType: 'listing',
        entityName: `${listing.listingTitle} -> ${listing.storeName}`,
        status: 'info',
        details: 'Permanently deleted listing record from workspace database.',
      });
      setFeedback({ tone: 'info', message: `Deleted listing "${listing.listingTitle}" from database.` });
      setConfirmDeleteId(null);
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: `Failed to delete listing: ${formatErrorMessage(err)}`,
      });
    } finally {
      setDeletingId(null);
    }
  };

  const handleClearAllListings = async () => {
    if (!user || clearingListings) return;
    setClearingListings(true);
    setFeedback(null);
    try {
      const deleted = await clearOwnedCollection('listings', user.uid);
      setActiveEditingListingId(null);
      setConfirmClearListings(false);
      await safeLogActivity(user.uid, {
        action: 'Cleared Publishing History',
        entityType: 'listing',
        entityName: `${deleted} listing record(s)`,
        status: 'info',
        details: 'Permanently deleted all listing records from workspace database.',
      });
      setFeedback({
        tone: 'info',
        message: `Permanently cleared ${deleted} listing record(s) from the database.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: `Failed to clear listings: ${formatErrorMessage(err)}`,
      });
    } finally {
      setClearingListings(false);
    }
  };

  const filteredListings = listings.filter((l) =>
    statusFilter === 'all' ? true : l.status === statusFilter
  );

  const visibleAttributes = attributes.filter((attr) => !isDedicatedCoreAttr(attr.name));
  const altTextMap = new Map<string, string>(
    (selectedProduct?.aiMetadata?.imageAltTexts || []).map((entry) => [entry.imageRef, entry.altText])
  );
  const computedVolume = computePackageVolumeLabel(
    Number(packageLength) || 0,
    Number(packageWidth) || 0,
    Number(packageHeight) || 0
  );
  const activeDangerFlags = new Set(parseDangerousGoodsFlags(dangerousGoods));
  const isDangerNone = activeDangerFlags.size === 0;
  const parsedPreviewPrice = Number(listingPrice) || 0;
  const parsedPreviewSpecial = specialPrice.trim() !== '' ? Number(specialPrice) : 0;
  const hasValidSpecial =
    Number.isFinite(parsedPreviewSpecial) &&
    parsedPreviewSpecial > 0 &&
    parsedPreviewSpecial < parsedPreviewPrice;

  const feedbackBanner = feedback ? (
    <div
      className={`p-3.5 rounded-lg border text-xs break-words ${
        feedback.tone === 'error'
          ? 'bg-red-50 border-red-200 text-red-800'
          : feedback.tone === 'success'
            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
            : 'bg-blue-50 border-blue-200 text-blue-800'
      }`}
    >
      {feedback.message}
    </div>
  ) : null;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
          Listing Workflow
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Search marketplace categories, let AI pick the best category and fill required fields and
          attributes, review all shipping details, and confirm before publishing.
        </p>
      </div>

      {feedbackBanner}

      {/* Mapping & Preview Builder */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-slate-900">
              Configure Target Store & Field Mapping
            </h2>
            {selectedProduct && selectedStore && (
              <button
                type="button"
                onClick={() => void handleAiPickCategoryAndFill()}
                disabled={aiPicking || aiFilling || loadingCategories || loadingAttributes}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-lg cursor-pointer self-start sm:self-auto"
              >
                {aiPicking || aiFilling ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>
                  {aiPicking
                    ? 'AI Picking Category...'
                    : aiFilling
                      ? 'AI Filling Fields...'
                      : 'AI Search Category & Fill All Fields'}
                </span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                1. Universal Product
              </label>
              <select
                value={selectedProductId}
                onChange={(e) => {
                  autoMappedKeyRef.current = '';
                  skipNextAttrFetchRef.current = '';
                  userClearedStoreRef.current = false;
                  setSelectedProductId(e.target.value);
                  setActiveEditingListingId(null);
                  setUserConfirmed(false);
                  setFeedback(null);
                  setCategoryStatus(null);
                  setAttributeStatus(null);
                  setAiNote('');
                }}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                <option value="">Select a product...</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.sku})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                2. Destination Store
              </label>
              <select
                value={selectedStoreId}
                onChange={(e) => {
                  autoMappedKeyRef.current = '';
                  skipNextAttrFetchRef.current = '';
                  userClearedStoreRef.current = e.target.value === '';
                  setSelectedStoreId(e.target.value);
                  setActiveEditingListingId(null);
                  setUserConfirmed(false);
                  setFeedback(null);
                  setCategoryStatus(null);
                  setAttributeStatus(null);
                  setAiNote('');
                }}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                <option value="">Select a connected store...</option>
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.displayName} · {marketplaceLabel(s.marketplaceType)} ({s.mode.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {aiNote && (
            <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-lg flex items-start gap-2 text-xs text-indigo-900">
              <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0 text-indigo-600" />
              <span>{aiNote}</span>
            </div>
          )}

          {selectedStore && (
            <>
              {/* 3. Destination Category Search + Dropdown */}
              <div className="space-y-2 pt-2 border-t border-slate-100">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-slate-700">
                    3. Destination Category ({marketplaceLabel(selectedStore.marketplaceType)}){' '}
                    <span className="text-red-600">*</span>
                  </label>
                  <span className="text-xs text-slate-400">
                    {loadingCategories
                      ? 'Searching categories...'
                      : aiPicking
                        ? 'AI choosing best match...'
                        : `${categories.length} option(s)`}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={categoryQuery}
                      onChange={(e) => setCategoryQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleSearchCategories();
                        }
                      }}
                      placeholder="Search category by product title or keyword..."
                      className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSearchCategories()}
                    disabled={loadingCategories || aiPicking}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    {loadingCategories ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>Search</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSearchCategories('')}
                    disabled={loadingCategories || aiPicking}
                    title="Reload all categories"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingCategories ? 'animate-spin' : ''}`} />
                    <span className="hidden sm:inline">Reload</span>
                  </button>
                  {selectedProduct && (
                    <button
                      type="button"
                      onClick={() => {
                        const trimmedQuery = categoryQuery.trim();
                        const reuse =
                          categories.length > 0 &&
                          trimmedQuery.length > 0 &&
                          trimmedQuery === lastSearchedQueryRef.current;
                        void handleAiPickCategoryAndFill({
                          title: trimmedQuery || listingTitle || selectedProduct.name,
                          useExistingCategories: reuse,
                        });
                      }}
                      disabled={loadingCategories || aiPicking || aiFilling || loadingAttributes}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-lg hover:bg-indigo-100 disabled:opacity-50 cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      {aiPicking ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      <span>{aiPicking ? 'Picking...' : 'AI Pick'}</span>
                    </button>
                  )}
                </div>

                <select
                  value={mappedCategoryId}
                  onChange={(e) => void handleManualCategoryChange(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="">
                    {loadingCategories
                      ? 'Loading categories...'
                      : categories.length === 0
                        ? 'No categories loaded — search or click Reload'
                        : 'Select a category...'}
                  </option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.path}
                    </option>
                  ))}
                </select>

                {categoryStatus && (
                  <div
                    className={`p-2.5 rounded-lg border text-xs break-words flex items-start gap-2 ${
                      categoryStatus.tone === 'error'
                        ? 'bg-red-50 border-red-200 text-red-800'
                        : categoryStatus.tone === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-blue-50 border-blue-200 text-blue-800'
                    }`}
                  >
                    {categoryStatus.tone === 'error' ? (
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    ) : categoryStatus.tone === 'success' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    )}
                    <span>{categoryStatus.message}</span>
                  </div>
                )}
              </div>

              {/* 4. Listing Details, Pricing & Shipping */}
              {selectedProduct && (
                <div className="space-y-4 pt-2 border-t border-slate-100">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-medium text-slate-700">
                      4. Listing Details, Pricing & Shipping
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleAiFillCurrentCategory(true)}
                      disabled={aiFilling || aiPicking || loadingAttributes}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-md hover:bg-indigo-100 disabled:opacity-50 cursor-pointer"
                    >
                      {aiFilling ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Sparkles className="w-3 h-3" />
                      )}
                      <span>{aiFilling ? 'Filling...' : 'AI Fill Missing'}</span>
                    </button>
                  </div>
                  {!mappedCategoryId && attributeStatus && (
                    <div
                      className={`p-2.5 rounded-lg border text-xs break-words flex items-start gap-2 ${
                        attributeStatus.tone === 'error'
                          ? 'bg-red-50 border-red-200 text-red-800'
                          : attributeStatus.tone === 'success'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            : 'bg-blue-50 border-blue-200 text-blue-800'
                      }`}
                    >
                      {attributeStatus.tone === 'error' ? (
                        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      ) : attributeStatus.tone === 'success' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      )}
                      <span>{attributeStatus.message}</span>
                    </div>
                  )}

                  {/* Product Images & Buyer Promotion Image */}
                  <div className="space-y-3 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-700">
                        Product Images ({selectedProduct.images.length}) <span className="text-red-600">*</span>
                      </span>
                    </div>
                    {selectedProduct.images.length === 0 ? (
                      <p className="text-xs text-red-700">
                        No images attached. Add at least 1 JPEG/PNG image in AI Generator or Products.
                      </p>
                    ) : (
                      <div className="flex items-start gap-2.5 overflow-x-auto pb-1">
                        {selectedProduct.images.map((img, idx) => {
                          const isPromo = buyerPromotionImage === img;
                          const alt = altTextMap.get(img) || `${selectedProduct.name} image ${idx + 1}`;
                          const unsupportedLive =
                            selectedStore.mode === 'live' &&
                            selectedStore.marketplaceType === 'daraz' &&
                            !isDarazSupportedImageRef(img);
                          return (
                            <button
                              key={`${img}-${idx}`}
                              type="button"
                              onClick={() => {
                                setBuyerPromotionImage(img);
                                setPromoUploadError(null);
                                setPromoImageFailed(false);
                              }}
                              title={`Click to set as Buyer Promotion Image · Alt: ${alt}`}
                              className="group flex flex-col items-center gap-1 shrink-0 w-16 cursor-pointer"
                            >
                              <div
                                className={`relative w-14 h-14 rounded-md overflow-hidden border bg-white ${
                                  isPromo
                                    ? 'border-blue-600 ring-2 ring-blue-500/40'
                                    : unsupportedLive
                                      ? 'border-red-400'
                                      : 'border-slate-200 group-hover:border-slate-400'
                                }`}
                              >
                                <SecureMediaImage
                                  src={img}
                                  alt={alt}
                                  className="w-full h-full object-cover"
                                />
                                {isPromo && (
                                  <span className="absolute bottom-0 inset-x-0 bg-blue-600/90 text-white text-[9px] font-medium text-center py-0.5">
                                    Promo
                                  </span>
                                )}
                              </div>
                              <span
                                className={`text-[10px] w-full truncate text-center ${
                                  unsupportedLive ? 'text-red-600 font-medium' : 'text-slate-500'
                                }`}
                              >
                                {unsupportedLive ? 'Unsupported' : alt}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Dedicated Buyer Promotion Image Card (always visible) */}
                    <div className="pt-2.5 border-t border-slate-200 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-700">
                          Buyer Promotion Image (Optional)
                        </span>
                        <div className="flex items-center gap-2">
                          <label className="relative inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 cursor-pointer">
                            <input
                              type="file"
                              accept={IMAGE_FILE_INPUT_ACCEPT}
                              disabled={uploadingPromo}
                              onChange={(e) => {
                                const file = e.target.files?.[0] || null;
                                e.target.value = '';
                                void handlePromoImageUpload(file);
                              }}
                              className="sr-only"
                            />
                            {uploadingPromo ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                <span>Uploading...</span>
                              </>
                            ) : (
                              <>
                                <ImagePlus className="w-3 h-3" />
                                <span>{buyerPromotionImage ? 'Replace Image' : 'Upload Dedicated Image'}</span>
                              </>
                            )}
                          </label>
                          {buyerPromotionImage && (
                            <button
                              type="button"
                              onClick={() => {
                                setBuyerPromotionImage('');
                                setPromoUploadError(null);
                                setPromoImageFailed(false);
                              }}
                              className="text-xs text-slate-500 hover:text-red-600 cursor-pointer"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      </div>

                      {promoUploadError && (
                        <div className="p-2 bg-red-50 border border-red-200 rounded-md text-xs text-red-800 flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>{promoUploadError}</span>
                        </div>
                      )}

                      {buyerPromotionImage ? (
                        <div className="flex items-center gap-3 p-2 bg-white border border-blue-200 rounded-lg">
                          <div className="relative w-16 h-16 rounded-md border border-blue-600 overflow-hidden bg-slate-50 shrink-0">
                            <SecureMediaImage
                              src={buyerPromotionImage}
                              alt="Selected buyer promotion image"
                              className="w-full h-full object-cover"
                              onLoadStatusChange={(status) => setPromoImageFailed(status === 'error')}
                            />
                            <span className="absolute bottom-0 inset-x-0 bg-blue-600/90 text-white text-[9px] font-medium text-center py-0.5">
                              Promo
                            </span>
                          </div>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <p className="text-xs font-medium text-slate-800">
                              {selectedProduct.images.includes(buyerPromotionImage)
                                ? 'Selected from product images'
                                : 'Dedicated uploaded promotion image'}
                            </p>
                            {promoImageFailed ? (
                              <p className="text-[11px] text-amber-700 flex items-start gap-1">
                                <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                                <span>
                                  Preview could not be loaded. Re-upload the promotion image or pick a product image above.
                                </span>
                              </p>
                            ) : (
                              <p className="text-[11px] text-slate-500">
                                Uploaded first to Daraz when publishing. Save draft or publish to keep this change.
                              </p>
                            )}
                          </div>
                        </div>
                      ) : (
                        <p className="text-[11px] text-slate-500">
                          Upload a dedicated promo image or click any product image above to set it as the Buyer Promotion Image.
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Product Name & Urdu Product Name */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Product Name <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="text"
                        value={listingTitle}
                        onChange={(e) => setListingTitle(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                        placeholder="Enter marketplace listing title"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Urdu Product Name
                      </label>
                      <input
                        type="text"
                        dir="rtl"
                        value={urduName}
                        onChange={(e) => handleUrduNameChange(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg text-right"
                        placeholder="پروڈکٹ کا اردو نام"
                      />
                    </div>
                  </div>

                  {/* Brand & Seller SKU */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-medium text-slate-700">
                          Brand <span className="text-red-600">*</span>
                        </label>
                        <button
                          type="button"
                          onClick={() => handleBrandChange('No Brand')}
                          className="text-[11px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                        >
                          Use "No Brand"
                        </button>
                      </div>
                      <input
                        type="text"
                        value={brand}
                        onChange={(e) => handleBrandChange(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                        placeholder='e.g. Samsung or "No Brand"'
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Seller SKU <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="text"
                        value={sellerSku}
                        onChange={(e) => setSellerSku(e.target.value)}
                        className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                        placeholder="e.g. SKU-1001"
                      />
                    </div>
                  </div>

                  {/* Price, Special Price, Stock */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Price ({selectedProduct.currency || 'PKR'}) <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={listingPrice}
                        onChange={(e) => setListingPrice(e.target.value)}
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Special Price (Optional)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={specialPrice}
                        onChange={(e) => setSpecialPrice(e.target.value)}
                        placeholder="Lower than price"
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Stock <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        value={listingStock}
                        onChange={(e) => setListingStock(e.target.value)}
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>

                  {/* Package Weight & Dimensions */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Package Weight (kg) <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.001"
                        value={packageWeight}
                        onChange={(e) => setPackageWeight(e.target.value)}
                        placeholder="e.g. 0.5"
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Length (cm) <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        value={packageLength}
                        onChange={(e) => setPackageLength(e.target.value)}
                        placeholder="cm"
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Width (cm) <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        value={packageWidth}
                        onChange={(e) => setPackageWidth(e.target.value)}
                        placeholder="cm"
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Height (cm) <span className="text-red-600">*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        value={packageHeight}
                        onChange={(e) => setPackageHeight(e.target.value)}
                        placeholder="cm"
                        className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>

                  {/* Product Volume & Product Video */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-medium text-slate-700">
                          Product Volume (Optional)
                        </label>
                        {computedVolume && (
                          <button
                            type="button"
                            onClick={() => setProductVolume(computedVolume)}
                            className="text-[11px] text-blue-600 hover:text-blue-700 cursor-pointer"
                          >
                            Use {computedVolume}
                          </button>
                        )}
                      </div>
                      <input
                        type="text"
                        value={productVolume}
                        onChange={(e) => setProductVolume(e.target.value)}
                        placeholder="e.g. 250 ml or 1200 cm³"
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                      />
                    </div>
                    <ProductVideoUploader
                      value={videoUrl}
                      onChange={handleVideoUrlChange}
                      disabled={submitting || savingDraft}
                      onUploadingChange={setUploadingVideo}
                      label="Product Video (Optional)"
                      marketplaceNote={
                        selectedStore?.mode === 'live'
                          ? 'Saved with your product. Live Daraz publishing proceeds without uploading this local file automatically; you can also attach it in Seller Center.'
                          : undefined
                      }
                    />
                  </div>

                  {/* Dangerous Goods */}
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1.5">
                      Dangerous Goods <span className="text-red-600">*</span>
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleToggleDangerousGoods('None')}
                        className={`px-2.5 py-1.5 text-xs font-medium rounded-md border cursor-pointer ${
                          isDangerNone
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        None
                      </button>
                      {DANGEROUS_GOODS_FLAGS.map((flag) => {
                        const active = activeDangerFlags.has(flag);
                        return (
                          <button
                            key={flag}
                            type="button"
                            onClick={() => handleToggleDangerousGoods(flag)}
                            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border cursor-pointer ${
                              active
                                ? 'bg-amber-600 text-white border-amber-600'
                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                            }`}
                          >
                            {DANGEROUS_GOODS_LABELS[flag]}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Highlights & Product Description */}
                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Highlights (one bullet per line)
                      </label>
                      <textarea
                        rows={3}
                        value={highlightsText}
                        onChange={(e) => setHighlightsText(e.target.value)}
                        placeholder="Key product highlight&#10;Material or capacity detail&#10;What is included in the box"
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Product Description <span className="text-red-600">*</span>
                      </label>
                      <textarea
                        rows={4}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder="Detailed product description..."
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* 5. Marketplace-Specific Attributes */}
              <div className="space-y-3 pt-2 border-t border-slate-100">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-slate-700">
                    5. Marketplace-Specific Attributes
                    {loadingAttributes ? (
                      <span className="ml-2 font-normal text-slate-400">Loading attributes...</span>
                    ) : aiFilling ? (
                      <span className="ml-2 font-normal text-indigo-600">
                        AI choosing & filling attributes...
                      </span>
                    ) : null}
                  </div>
                  {selectedProduct && mappedCategoryId && (
                    <button
                      type="button"
                      onClick={() => void handleAiFillCurrentCategory()}
                      disabled={aiFilling || aiPicking || loadingAttributes}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-md hover:bg-indigo-100 disabled:opacity-50 cursor-pointer"
                    >
                      {aiFilling ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Sparkles className="w-3 h-3" />
                      )}
                      <span>{aiFilling ? 'Filling...' : 'AI Fill Attributes & Details'}</span>
                    </button>
                  )}
                </div>

                {mappedCategoryId && attributeStatus && (
                  <div
                    className={`p-2.5 rounded-lg border text-xs break-words flex items-start gap-2 ${
                      attributeStatus.tone === 'error'
                        ? 'bg-red-50 border-red-200 text-red-800'
                        : attributeStatus.tone === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-blue-50 border-blue-200 text-blue-800'
                    }`}
                  >
                    {attributeStatus.tone === 'error' ? (
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    ) : attributeStatus.tone === 'success' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    )}
                    <span>{attributeStatus.message}</span>
                  </div>
                )}

                {aiFilling && !loadingAttributes && visibleAttributes.length > 0 && (
                  <div className="p-2.5 rounded-lg border border-indigo-200 bg-indigo-50 text-xs text-indigo-800 flex items-center gap-2">
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>AI is selecting the best attribute values for {mappedCategoryName || 'this category'}...</span>
                  </div>
                )}

                {!mappedCategoryId ? (
                  <p className="text-xs text-slate-500 py-4 text-center border border-dashed border-slate-200 rounded-lg">
                    Select a destination category above to load its marketplace attributes.
                  </p>
                ) : loadingAttributes ? (
                  <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-500">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Fetching required attributes for {mappedCategoryName}...</span>
                  </div>
                ) : visibleAttributes.length === 0 ? (
                  <p className="text-xs text-slate-500 py-3">
                    No extra category-specific attributes beyond the core fields above.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {visibleAttributes.map((attr) => {
                      const syncLabel = getSyncedFieldLabel(attr.name);
                      return (
                        <div key={attr.name}>
                          <div className="flex items-center justify-between gap-1 mb-1">
                            <label className="text-xs font-medium text-slate-700 truncate">
                              {attr.label} {attr.required && <span className="text-red-600">*</span>}
                            </label>
                            {syncLabel && (
                              <span className="text-[10px] text-blue-600 shrink-0">{syncLabel}</span>
                            )}
                          </div>
                          {attr.inputType === 'select' && attr.options && attr.options.length > 0 ? (
                            <select
                              value={String(mappedAttributes[attr.name] ?? '')}
                              onChange={(e) =>
                                setMappedAttributes((prev) => ({ ...prev, [attr.name]: e.target.value }))
                              }
                              className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                            >
                              <option value="">Select...</option>
                              {mappedAttributes[attr.name] &&
                                !attr.options.includes(String(mappedAttributes[attr.name])) && (
                                  <option value={String(mappedAttributes[attr.name])}>
                                    {String(mappedAttributes[attr.name])}
                                  </option>
                                )}
                              {attr.options.map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </select>
                          ) : attr.inputType === 'boolean' ? (
                            <select
                              value={
                                mappedAttributes[attr.name] === undefined ||
                                mappedAttributes[attr.name] === ''
                                  ? ''
                                  : String(mappedAttributes[attr.name])
                              }
                              onChange={(e) =>
                                setMappedAttributes((prev) => ({
                                  ...prev,
                                  [attr.name]: e.target.value === '' ? '' : e.target.value === 'true',
                                }))
                              }
                              className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                            >
                              <option value="">Select...</option>
                              <option value="true">Yes</option>
                              <option value="false">No</option>
                            </select>
                          ) : (
                            <input
                              type={attr.inputType === 'number' ? 'number' : 'text'}
                              dir={attr.name.toLowerCase() === 'name_ur' ? 'rtl' : undefined}
                              value={String(mappedAttributes[attr.name] ?? '')}
                              onChange={(e) =>
                                setMappedAttributes((prev) => ({ ...prev, [attr.name]: e.target.value }))
                              }
                              className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Web Research Sources */}
                {webSources.length > 0 && (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <Globe className="w-3.5 h-3.5 text-blue-600" />
                      <span>Web Research Sources ({webSources.length})</span>
                    </div>
                    <ul className="space-y-1 text-xs">
                      {webSources.map((src) => (
                        <li key={src.url} className="truncate">
                          <a
                            href={src.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-blue-600 hover:underline max-w-full"
                          >
                            <ExternalLink className="w-3 h-3 shrink-0" />
                            <span className="truncate">{src.title || src.url}</span>
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Right: Preview, Validation & User Confirmation Gate */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5 lg:sticky lg:top-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
              <Eye className="w-4 h-4 text-slate-500" />
              <span>Marketplace Listing Preview</span>
            </h2>
            {selectedStore && (
              <StatusText
                tone={selectedStore.mode === 'demo' ? 'demo' : 'success'}
                label={selectedStore.mode === 'demo' ? 'Demo Simulation' : 'Live Publish'}
              />
            )}
          </div>

          {!selectedProduct || !selectedStore ? (
            <p className="text-xs text-slate-500 py-8 text-center">
              Select both a universal product and a destination store to preview the mapped listing
              and run field validation.
            </p>
          ) : (
            <>
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3 text-xs">
                <div className="flex items-start gap-3">
                  <div className="w-16 h-16 rounded-lg overflow-hidden border border-slate-200 bg-white shrink-0">
                    <SecureMediaImage
                      src={buyerPromotionImage || selectedProduct.images[0] || ''}
                      alt={
                        altTextMap.get(buyerPromotionImage || selectedProduct.images[0] || '') ||
                        listingTitle ||
                        selectedProduct.name
                      }
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="font-semibold text-sm text-slate-900 break-words">
                      {listingTitle || selectedProduct.name}
                    </div>
                    {urduName.trim() && (
                      <div dir="rtl" className="text-xs text-slate-700 text-right break-words">
                        {urduName.trim()}
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-1 text-slate-600">
                  <div>
                    Store:{' '}
                    <span className="font-medium text-slate-900">{selectedStore.displayName}</span> (
                    {marketplaceLabel(selectedStore.marketplaceType)})
                  </div>
                  <div>
                    Category:{' '}
                    <span className="font-medium text-slate-900">
                      {mappedCategoryName || 'Unmapped'}
                    </span>
                  </div>
                  <div>
                    Brand: <span className="font-medium text-slate-900">{brand.trim() || 'Missing'}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums text-slate-800">
                  <span>SKU: {sellerSku.trim() || 'Missing'}</span>
                  <span>
                    Price:{' '}
                    {hasValidSpecial ? (
                      <>
                        <span className="line-through text-slate-400 mr-1">
                          {selectedProduct.currency || 'PKR'} {parsedPreviewPrice.toLocaleString()}
                        </span>
                        <span className="font-semibold text-emerald-700">
                          {selectedProduct.currency || 'PKR'} {parsedPreviewSpecial.toLocaleString()}
                        </span>
                      </>
                    ) : (
                      <>
                        {selectedProduct.currency || 'PKR'} {parsedPreviewPrice.toLocaleString()}
                      </>
                    )}
                  </span>
                  <span>Stock: {listingStock || '0'}</span>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-600">
                  <span>
                    Weight:{' '}
                    <span className="font-mono text-slate-900">
                      {Number(packageWeight) > 0 ? `${packageWeight} kg` : 'Missing'}
                    </span>
                  </span>
                  <span>
                    Size:{' '}
                    <span className="font-mono text-slate-900">
                      {Number(packageLength) > 0 && Number(packageWidth) > 0 && Number(packageHeight) > 0
                        ? `${packageLength} × ${packageWidth} × ${packageHeight} cm`
                        : 'Missing'}
                    </span>
                  </span>
                  <span>
                    Hazmat:{' '}
                    <span className="font-medium text-slate-900">
                      {formatDangerousGoodsDisplay(dangerousGoods)}
                    </span>
                  </span>
                  {videoUrl.trim() && (
                    <span>
                      Video: <span className="font-medium text-slate-900">Attached</span>
                    </span>
                  )}
                </div>

                <div className="pt-2 border-t border-slate-200 text-slate-600 line-clamp-3 break-words">
                  {description.trim() || 'No description provided.'}
                </div>
              </div>

              {selectedStore.mode === 'demo' && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
                  This store is in <strong>Demo Mode</strong>. Submitting executes a simulated adapter
                  request and records the result as a clearly-labeled Demo Simulation (never a real
                  published product).
                </div>
              )}

              {/* Validation Report */}
              {isBusyLoading ? (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-center gap-2 text-xs text-slate-700">
                  <Loader2 className="w-4 h-4 animate-spin shrink-0 text-indigo-600" />
                  <span>
                    {aiPicking
                      ? 'AI is selecting the best category from the marketplace dropdown...'
                      : aiFilling
                        ? 'AI is filling required attributes and missing fields...'
                        : 'Loading marketplace categories and attributes...'}
                  </span>
                </div>
              ) : validationErrors.length > 0 ? (
                <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-red-800">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      Publish Blocked — {validationErrors.length} Required Field
                      {validationErrors.length === 1 ? '' : 's'} Missing
                    </span>
                  </div>
                  <ul className="list-disc pl-5 text-xs text-red-700 space-y-0.5 max-h-52 overflow-y-auto">
                    {validationErrors.map((err) => (
                      <li key={err}>{err}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg flex items-center gap-2 text-xs text-emerald-800">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>All required marketplace fields validated.</span>
                </div>
              )}

              {existingListing && (
                <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-900">
                  Existing listing detected (
                  <span className="font-mono">{existingListing.externalListingId}</span>). Submitting
                  will update that listing instead of creating a duplicate.
                </div>
              )}

              {!existingListing && activeEditingListing && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700 flex items-center justify-between gap-2">
                  <span>
                    Editing saved <strong>{activeEditingListing.status}</strong> listing.
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveEditingListingId(null)}
                    className="text-blue-600 hover:underline cursor-pointer shrink-0"
                  >
                    Create new instead
                  </button>
                </div>
              )}

              {/* Explicit Confirmation Gate */}
              <label
                className={`flex items-start gap-2.5 p-3 border rounded-lg cursor-pointer ${
                  validationErrors.length === 0 && !isBusyLoading && !userConfirmed
                    ? 'border-amber-300 bg-amber-50/70'
                    : 'border-slate-200'
                }`}
              >
                <input
                  type="checkbox"
                  checked={userConfirmed}
                  onChange={(e) => setUserConfirmed(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <span className="text-xs text-slate-700 leading-relaxed">
                  I have reviewed the mapped category, required attributes, price, inventory, weight,
                  and dimensions and confirm{' '}
                  {existingListing ? 'updating the existing listing on' : 'submission to'}{' '}
                  <strong>{selectedStore.displayName}</strong>.
                </span>
              </label>

              {feedbackBanner}

              {validationErrors.length === 0 && !isBusyLoading && !userConfirmed && (
                <p className="text-xs text-amber-800 text-right">
                  Tick the confirmation box above to enable Publish.
                </p>
              )}

              <div className="flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleSaveDraft()}
                  disabled={savingDraft || submitting}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  {savingDraft ? 'Saving...' : 'Save Draft'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSubmitListing()}
                  disabled={isPublishDisabled}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
                >
                  {submitting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {submitting
                      ? 'Submitting...'
                      : existingListing
                        ? selectedStore.mode === 'demo'
                          ? 'Run Demo Update'
                          : 'Update Existing Listing'
                        : selectedStore.mode === 'demo'
                          ? 'Run Demo Publish'
                          : 'Publish to Marketplace'}
                  </span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Publishing Results & Safe Retry Tracker */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Publishing History & Retry Queue
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Track live published listings, clearly labeled Demo Mode simulations, edit failed
              entries, or delete records from the database.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
            {listings.length > 0 && (
              confirmClearListings ? (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-red-50 border border-red-200 rounded-lg text-xs">
                  <span className="text-red-800 font-medium">Delete all {listings.length}?</span>
                  <button
                    type="button"
                    onClick={() => void handleClearAllListings()}
                    disabled={clearingListings}
                    className="px-2 py-0.5 font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded cursor-pointer"
                  >
                    {clearingListings ? 'Clearing...' : 'Confirm'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearListings(false)}
                    disabled={clearingListings}
                    className="px-2 py-0.5 text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearListings(true)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-lg hover:bg-red-50 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear All</span>
                </button>
              )
            )}
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(['all', 'draft', 'published', 'demo_published', 'failed'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setStatusFilter(f)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                    statusFilter === f ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  {f === 'all'
                    ? 'All'
                    : f === 'demo_published'
                      ? 'Demo Simulation'
                      : f.charAt(0).toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filteredListings.length === 0 ? (
          <p className="text-xs text-slate-500 py-8 text-center border border-dashed border-slate-200 rounded-lg">
            No listings match this filter yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pr-4">Listing Title</th>
                  <th className="py-2.5 pr-4">Store</th>
                  <th className="py-2.5 pr-4 text-right">Price</th>
                  <th className="py-2.5 pr-4">Status</th>
                  <th className="py-2.5 pr-4">External Reference / Error</th>
                  <th className="py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredListings.map((l) => (
                  <tr key={l.id} className="hover:bg-slate-50/70 align-top">
                    <td className="py-3 pr-4 max-w-[220px]">
                      <div className="font-medium text-slate-900 truncate">{l.listingTitle}</div>
                      <div className="text-slate-500 font-mono mt-0.5">{l.productSku}</div>
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap text-slate-700">
                      {l.storeName} · {marketplaceLabel(l.marketplaceType)}
                    </td>
                    <td className="py-3 pr-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                      {Number(l.listingPrice).toLocaleString()}
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <StatusText
                        tone={
                          l.status === 'published'
                            ? 'success'
                            : l.status === 'demo_published'
                              ? 'demo'
                              : l.status === 'failed'
                                ? 'error'
                                : 'warning'
                        }
                        label={
                          l.status === 'published'
                            ? 'Published (Live)'
                            : l.status === 'demo_published'
                              ? 'Demo Simulation (Not Live)'
                              : l.status === 'failed'
                                ? `Failed (${l.retryCount} retries)`
                                : l.status.charAt(0).toUpperCase() + l.status.slice(1)
                        }
                      />
                    </td>
                    <td className="py-3 pr-4 max-w-[300px]">
                      {l.errorMessage ? (
                        <span
                          title={l.errorMessage}
                          className="text-red-700 break-words whitespace-normal block"
                        >
                          {formatErrorMessage(l.errorMessage)}
                        </span>
                      ) : l.externalListingId ? (
                        <span className="font-mono text-slate-600">{l.externalListingId}</span>
                      ) : (
                        <span className="text-slate-400">Draft</span>
                      )}
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {l.externalListingId && (
                          <button
                            type="button"
                            onClick={() => void handleCheckStatus(l)}
                            disabled={checkingStatusId === l.id}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                          >
                            <RefreshCw
                              className={`w-3 h-3 ${checkingStatusId === l.id ? 'animate-spin' : ''}`}
                            />
                            <span>Status</span>
                          </button>
                        )}
                        {(l.status === 'failed' || l.status === 'draft') && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleEditHistoryListing(l)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRetryListing(l)}
                              disabled={retryingId === l.id}
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-600 border border-blue-200 bg-blue-50/50 rounded-md hover:bg-blue-50 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>{retryingId === l.id ? 'Retrying...' : 'Retry Safely'}</span>
                            </button>
                          </>
                        )}
                        {confirmDeleteId === l.id ? (
                          <div className="inline-flex items-center gap-1 pl-1">
                            <button
                              type="button"
                              onClick={() => void handleDeleteListing(l)}
                              disabled={deletingId === l.id}
                              className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-md cursor-pointer"
                            >
                              {deletingId === l.id ? '...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              disabled={deletingId === l.id}
                              className="px-1.5 py-1 text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(l.id)}
                            title="Delete listing record from database"
                            className="inline-flex items-center p-1.5 text-slate-400 hover:text-red-600 border border-transparent hover:border-red-200 hover:bg-red-50 rounded-md cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

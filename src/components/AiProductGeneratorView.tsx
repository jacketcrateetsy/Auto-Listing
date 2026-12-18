import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Eye,
  FileEdit,
  Globe,
  ImagePlus,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Store,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import {
  DANGEROUS_GOODS_FLAGS,
  DANGEROUS_GOODS_LABELS,
  INTERNAL_PRODUCT_ATTRIBUTE_KEYS,
  computePackageVolumeLabel,
  normalizeDangerousGoods,
  parseDangerousGoodsFlags,
  type DangerousGoodsFlag,
} from '../lib/darazFields';
import { formatErrorMessage } from '../lib/formatError';
import {
  createProductDocument,
  safeLogActivity,
  updateProductDocument,
} from '../services/firestoreService';
import type {
  AdapterContentProfile,
  AiGeneratedProductAnalysis,
  AiRefineSuggestionsResult,
  AiWebSource,
  MarketplaceContentAdaptation,
  MarketplaceType,
  ProductStatus,
  ProductVariant,
  StoreConnection,
  UniversalProduct,
} from '../types/domain';
import type { WorkspaceTab } from './DashboardView';
import { SecureMediaImage } from './SecureMediaImage';
import { marketplaceLabel, StatusText } from './StatusText';

interface AiProductGeneratorViewProps {
  stores: StoreConnection[];
  products: UniversalProduct[];
  editingProductId?: string | null;
  onSelectEditingProduct?: (productId: string | null) => void;
  onSavedToCatalog: (tab: WorkspaceTab) => void;
  onOpenListingWorkflow: (productId: string) => void;
}

interface AdapterDefinitionSummary {
  marketplaceType: MarketplaceType;
  label: string;
  contentProfile: AdapterContentProfile;
}

const SUPPORTED_LANGUAGES = [
  'English',
  'Urdu',
  'Arabic',
  'Spanish',
  'French',
  'German',
  'Turkish',
  'Chinese (Simplified)',
] as const;

const CONDITION_OPTIONS = [
  '',
  'New',
  'Refurbished',
  'Open Box',
  'Used - Like New',
  'Used',
] as const;

const MAX_UPLOAD_IMAGE_BYTES = 3 * 1024 * 1024;
const TARGET_COMPRESSED_BYTES = Math.floor(2.7 * 1024 * 1024);

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function detectImageMimeFromBytes(
  bytes: Uint8Array
): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return 0;
  const b64 = dataUrl.slice(commaIdx + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function convertImageFileToJpegDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const naturalW = img.naturalWidth || img.width;
        const naturalH = img.naturalHeight || img.height;
        if (!naturalW || !naturalH) {
          reject(new Error(`Could not read dimensions of "${file.name}".`));
          return;
        }
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Browser canvas is unavailable to process this image.'));
          return;
        }

        const attempts = [
          { maxDim: 2048, quality: 0.9 },
          { maxDim: 2048, quality: 0.78 },
          { maxDim: 1600, quality: 0.72 },
          { maxDim: 1280, quality: 0.65 },
          { maxDim: 1024, quality: 0.6 },
          { maxDim: 800, quality: 0.55 },
        ];

        for (const { maxDim, quality } of attempts) {
          const scale = Math.min(1, maxDim / Math.max(naturalW, naturalH));
          canvas.width = Math.max(1, Math.round(naturalW * scale));
          canvas.height = Math.max(1, Math.round(naturalH * scale));
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          if (
            dataUrl.startsWith('data:image/jpeg;base64,') &&
            estimateBase64Bytes(dataUrl) <= TARGET_COMPRESSED_BYTES
          ) {
            resolve(dataUrl);
            return;
          }
        }

        reject(
          new Error(
            `"${file.name}" is still too large after compression. Please upload an image under 3 MB for Daraz compatibility.`
          )
        );
      } catch {
        reject(new Error(`Failed to process "${file.name}".`));
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(
        new Error(
          `"${file.name}" is not a supported image. Please upload a JPEG, PNG, WebP, or GIF image.`
        )
      );
    };
    img.src = objectUrl;
  });
}

async function prepareImageDataUrl(file: File): Promise<string> {
  if (file.size === 0) {
    throw new Error(`"${file.name}" is empty.`);
  }
  if (file.type === 'image/svg+xml') {
    throw new Error('SVG files are not supported. Please upload a JPEG, PNG, WebP, or GIF image.');
  }

  const headerBytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const detectedMime = detectImageMimeFromBytes(headerBytes);

  if (
    (detectedMime === 'image/jpeg' || detectedMime === 'image/png') &&
    file.size <= MAX_UPLOAD_IMAGE_BYTES
  ) {
    const rawDataUrl = await readFileAsDataUrl(file);
    const commaIdx = rawDataUrl.indexOf(',');
    if (commaIdx !== -1) {
      return `data:${detectedMime};base64,${rawDataUrl.slice(commaIdx + 1)}`;
    }
  }

  return convertImageFileToJpegDataUrl(file);
}

function generateAutoSku(): string {
  return `SKU-${Date.now().toString(36).toUpperCase()}`;
}

export function AiProductGeneratorView({
  stores,
  products,
  editingProductId,
  onSelectEditingProduct,
  onSavedToCatalog,
  onOpenListingWorkflow,
}: AiProductGeneratorViewProps) {
  const { user } = useAuth();

  // Adapter metadata from backend registry (no hardcoded marketplace rules in UI)
  const [adapterProfiles, setAdapterProfiles] = useState<
    Record<string, AdapterDefinitionSummary>
  >({});

  // Reopened saved product tracking
  const [activeProductId, setActiveProductId] = useState<string | null>(
    editingProductId || null
  );
  const lastSavedIdRef = useRef<string | null>(null);
  const justCreatedIdRef = useRef<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  // Source Input State (optional fields can remain empty)
  const [productTitleHint, setProductTitleHint] = useState('');
  const [rawSupplierInfo, setRawSupplierInfo] = useState('');
  const [userNotes, setUserNotes] = useState('');
  const [brandHint, setBrandHint] = useState('');
  const [condition, setCondition] = useState('');
  const [selectedLanguage, setSelectedLanguage] = useState('English');
  const [customLanguage, setCustomLanguage] = useState('');
  const [selectedStoreId, setSelectedStoreId] = useState('');

  // Images & per-image alt texts
  const [imageUrls, setImageUrls] = useState<string[]>([]);
  const [imageAltTexts, setImageAltTexts] = useState<string[]>([]);
  const [buyerPromotionImage, setBuyerPromotionImage] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadingPromo, setUploadingPromo] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Core Catalog / Pricing / Inventory / Daraz Fields
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState('');
  const [specialPrice, setSpecialPrice] = useState('');
  const [cost, setCost] = useState('');
  const [currency, setCurrency] = useState('PKR');
  const [stockQuantity, setStockQuantity] = useState('');
  const [weight, setWeight] = useState('');
  const [length, setLength] = useState('');
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  const [productVolume, setProductVolume] = useState('');
  const [dangerousGoods, setDangerousGoods] = useState('None');
  const [catalogStatus, setCatalogStatus] = useState<ProductStatus>('ready');

  // Editable Generated / Catalog Fields
  const [title, setTitle] = useState('');
  const [urduName, setUrduName] = useState('');
  const [seoDescription, setSeoDescription] = useState('');
  const [suggestedCategory, setSuggestedCategory] = useState('');
  const [keyFeaturesText, setKeyFeaturesText] = useState('');
  const [highlightsText, setHighlightsText] = useState('');
  const [keywordsText, setKeywordsText] = useState('');
  const [visibleCharacteristicsText, setVisibleCharacteristicsText] = useState('');
  const [webSources, setWebSources] = useState<AiWebSource[]>([]);
  const [modelUsed, setModelUsed] = useState('');
  const [specs, setSpecs] = useState<Array<{ key: string; value: string; source: string }>>([]);
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [missingQuestions, setMissingQuestions] = useState<
    Array<{ field: string; question: string; reason: string; confirmedAnswer?: string }>
  >([]);
  const [missingAnswers, setMissingAnswers] = useState<Record<string, string>>({});

  // Marketplace-Adapted Copy
  const [marketplaceAdaptation, setMarketplaceAdaptation] =
    useState<MarketplaceContentAdaptation | null>(null);
  const [adaptedBulletsText, setAdaptedBulletsText] = useState('');
  const [adaptedTagsText, setAdaptedTagsText] = useState('');

  // UI & Workflow State
  const [rightTab, setRightTab] = useState<'editor' | 'preview'>('editor');
  const [previewImageIdx, setPreviewImageIdx] = useState(0);
  const [analyzing, setAnalyzing] = useState(false);
  const [adapting, setAdapting] = useState(false);
  const [refining, setRefining] = useState<'research' | 'refine' | null>(null);
  const [additionalSuggestion, setAdditionalSuggestion] = useState('');
  const [refineSummary, setRefineSummary] = useState('');
  const [refinedPreview, setRefinedPreview] = useState<
    Array<{ field: string; originalAnswer: string; seoValue: string }>
  >([]);
  const [resolvedFromWeb, setResolvedFromWeb] = useState<
    Array<{ field: string; value: string; sourceNote: string }>
  >([]);
  const [refineError, setRefineError] = useState<string | null>(null);
  const [confirmedAccurate, setConfirmedAccurate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<{
    message: string;
    productId: string;
  } | null>(null);

  useEffect(() => {
    apiRequest<{ adapters: AdapterDefinitionSummary[] }>('/api/adapters/definitions')
      .then((res) => {
        const map: Record<string, AdapterDefinitionSummary> = {};
        for (const a of res.adapters || []) {
          map[a.marketplaceType] = a;
        }
        setAdapterProfiles(map);
      })
      .catch(() => {
        // Non-blocking metadata fetch
      });
  }, []);

  const effectiveLanguage =
    selectedLanguage === '__custom__'
      ? customLanguage.trim() || 'English'
      : selectedLanguage;

  const selectedStore = useMemo(
    () => stores.find((s) => s.id === selectedStoreId) || null,
    [stores, selectedStoreId]
  );

  const activeAdapterProfile: AdapterContentProfile | null = selectedStore
    ? adapterProfiles[selectedStore.marketplaceType]?.contentProfile || null
    : null;

  const loadProductIntoEditor = (product: UniversalProduct) => {
    setActiveProductId(product.id);
    setError(null);
    setUploadError(null);
    setSavedNotice(null);
    setAdditionalSuggestion('');
    setRefineSummary('');
    setRefinedPreview([]);
    setResolvedFromWeb([]);
    setRefineError(null);

    const meta = product.aiMetadata;
    const attrs = product.attributes || {};

    setProductTitleHint(product.name || '');
    setTitle(product.name || '');
    setUrduName(String(attrs.urduName ?? meta?.urduName ?? '').trim());
    setSeoDescription(product.description || '');
    setRawSupplierInfo(meta?.rawSupplierInfo || '');
    setBrandHint(product.brand || '');
    setSku(product.sku || '');
    setPrice(product.price ? String(product.price) : '');
    const rawSpecial =
      attrs.specialPrice !== undefined && attrs.specialPrice !== ''
        ? Number(attrs.specialPrice)
        : Number(meta?.specialPrice || 0);
    setSpecialPrice(Number.isFinite(rawSpecial) && rawSpecial > 0 ? String(rawSpecial) : '');
    setCost(attrs.Cost !== undefined && attrs.Cost !== '' ? String(attrs.Cost) : '');
    setCondition(typeof attrs.Condition === 'string' ? attrs.Condition : '');
    setCurrency(product.currency || 'PKR');
    setStockQuantity(
      product.stockQuantity !== undefined ? String(product.stockQuantity) : ''
    );
    setWeight(product.weight ? String(product.weight) : '');
    setLength(product.dimensions?.length ? String(product.dimensions.length) : '');
    setWidth(product.dimensions?.width ? String(product.dimensions.width) : '');
    setHeight(product.dimensions?.height ? String(product.dimensions.height) : '');
    setProductVolume(String(attrs.productVolume ?? meta?.productVolume ?? '').trim());
    setDangerousGoods(normalizeDangerousGoods(attrs.dangerousGoods ?? meta?.dangerousGoods ?? 'None'));
    setBuyerPromotionImage(String(attrs.buyerPromotionImage ?? meta?.buyerPromotionImage ?? '').trim());
    setVideoUrl(String(attrs.videoUrl ?? meta?.videoUrl ?? '').trim());
    setWebSources(Array.isArray(meta?.webSources) ? meta.webSources : []);
    setModelUsed(meta?.modelUsed || '');
    // Do NOT restore AI-suggested category if the saved catalog product has none.
    setSuggestedCategory(product.category || '');
    setCatalogStatus(product.status || 'ready');

    const imgs = Array.isArray(product.images) ? product.images : [];
    setImageUrls(imgs);
    setImageAltTexts(
      imgs.map((imgUrl, idx) => {
        const match = meta?.imageAltTexts?.find((item) => item.imageRef === imgUrl);
        return match?.altText || meta?.imageAltTexts?.[idx]?.altText || '';
      })
    );
    setPreviewImageIdx(0);

    setKeyFeaturesText((meta?.keyFeatures || []).join('\n'));
    setHighlightsText((meta?.highlights || []).join('\n'));
    setKeywordsText((meta?.searchKeywords || []).join(', '));
    setVisibleCharacteristicsText((meta?.visibleCharacteristics || []).join('\n'));

    const loadedSpecs = Object.entries(attrs)
      .filter(([k]) => !INTERNAL_PRODUCT_ATTRIBUTE_KEYS.has(k))
      .map(([key, value]) => ({
        key,
        value: String(value),
        source: 'user_provided',
      }));
    setSpecs(loadedSpecs);

    setVariants(Array.isArray(product.variants) ? product.variants : []);

    const questions = meta?.missingInfoQuestions || [];
    setMissingQuestions(questions);
    const ansMap: Record<string, string> = {};
    for (const q of questions) {
      if (q.confirmedAnswer) {
        ansMap[q.field] = q.confirmedAnswer;
      }
    }
    setMissingAnswers(ansMap);
    setConfirmedAccurate(Boolean(meta?.missingInfoConfirmed));

    const lang = meta?.language || 'English';
    if ((SUPPORTED_LANGUAGES as readonly string[]).includes(lang)) {
      setSelectedLanguage(lang);
      setCustomLanguage('');
    } else {
      setSelectedLanguage('__custom__');
      setCustomLanguage(lang);
    }

    if (meta?.targetStoreId && stores.some((s) => s.id === meta.targetStoreId)) {
      setSelectedStoreId(meta.targetStoreId);
    } else if (meta?.marketplaceAdaptation?.storeId) {
      setSelectedStoreId(meta.marketplaceAdaptation.storeId);
    }

    if (meta?.marketplaceAdaptation) {
      setMarketplaceAdaptation(meta.marketplaceAdaptation);
      setAdaptedBulletsText((meta.marketplaceAdaptation.adaptedBullets || []).join('\n'));
      setAdaptedTagsText((meta.marketplaceAdaptation.adaptedTags || []).join(', '));
    } else {
      setMarketplaceAdaptation(null);
      setAdaptedBulletsText('');
      setAdaptedTagsText('');
    }
  };

  useEffect(() => {
    if (!editingProductId) return;
    if (editingProductId === lastSavedIdRef.current) {
      lastSavedIdRef.current = null;
      return;
    }
    const found = products.find((p) => p.id === editingProductId);
    if (found) {
      loadProductIntoEditor(found);
    } else if (editingProductId !== justCreatedIdRef.current) {
      setActiveProductId(null);
      onSelectEditingProduct?.(null);
    }
  }, [editingProductId]);

  const handleResetToNewDraft = () => {
    lastSavedIdRef.current = null;
    justCreatedIdRef.current = null;
    setActiveProductId(null);
    onSelectEditingProduct?.(null);
    setProductTitleHint('');
    setRawSupplierInfo('');
    setUserNotes('');
    setBrandHint('');
    setCondition('');
    setSelectedLanguage('English');
    setCustomLanguage('');
    setImageUrls([]);
    setImageAltTexts([]);
    setBuyerPromotionImage('');
    setVideoUrl('');
    setPreviewImageIdx(0);
    setSku('');
    setPrice('');
    setSpecialPrice('');
    setCost('');
    setStockQuantity('');
    setWeight('');
    setLength('');
    setWidth('');
    setHeight('');
    setProductVolume('');
    setDangerousGoods('None');
    setCatalogStatus('ready');
    setTitle('');
    setUrduName('');
    setSeoDescription('');
    setSuggestedCategory('');
    setKeyFeaturesText('');
    setHighlightsText('');
    setKeywordsText('');
    setVisibleCharacteristicsText('');
    setWebSources([]);
    setModelUsed('');
    setSpecs([]);
    setVariants([]);
    setMissingQuestions([]);
    setMissingAnswers({});
    setMarketplaceAdaptation(null);
    setAdaptedBulletsText('');
    setAdaptedTagsText('');
    setConfirmedAccurate(false);
    setAdditionalSuggestion('');
    setRefineSummary('');
    setRefinedPreview([]);
    setResolvedFromWeb([]);
    setRefineError(null);
    setError(null);
    setUploadError(null);
    setSavedNotice(null);
  };

  const runProductAnalysis = async (
    urlsToAnalyze: string[],
    currentAltTexts: string[],
    source: 'auto' | 'manual'
  ) => {
    if (!user) return;
    setAnalyzing(true);
    setError(null);
    setRefineError(null);
    setRefineSummary('');
    setRefinedPreview([]);
    setResolvedFromWeb([]);
    if (source === 'manual') {
      setUploadError(null);
    }
    setSavedNotice(null);
    setConfirmedAccurate(false);

    try {
      const result = await apiRequest<AiGeneratedProductAnalysis>('/api/ai/analyze-product', {
        method: 'POST',
        body: {
          imageRefs: urlsToAnalyze,
          productTitleHint: productTitleHint.trim() || (source === 'manual' ? title.trim() : ''),
          rawSupplierInfo: rawSupplierInfo.trim(),
          userNotes: userNotes.trim(),
          brandHint: brandHint.trim(),
          condition: condition.trim(),
          sku: sku.trim(),
          price: price !== '' ? Number(price) : undefined,
          cost: cost !== '' ? Number(cost) : undefined,
          stockQuantity: stockQuantity !== '' ? Number(stockQuantity) : undefined,
          currency,
          language: effectiveLanguage,
          storeId: selectedStore?.id || undefined,
        },
      });

      setTitle(result.title);
      setProductTitleHint(result.title);
      if (result.urduName?.trim()) {
        setUrduName(result.urduName.trim());
      }
      if (result.brand?.trim() && !brandHint.trim()) {
        setBrandHint(result.brand.trim());
      }
      if (result.suggestedSku?.trim() && !sku.trim()) {
        setSku(result.suggestedSku.trim());
      }
      const nextPrice =
        result.suggestedPrice && result.suggestedPrice > 0 && (!price.trim() || Number(price) <= 0)
          ? result.suggestedPrice
          : Number(price) || 0;
      if (result.suggestedPrice && result.suggestedPrice > 0 && (!price.trim() || Number(price) <= 0)) {
        setPrice(String(result.suggestedPrice));
      }
      if (
        result.specialPrice &&
        result.specialPrice > 0 &&
        (nextPrice <= 0 || result.specialPrice < nextPrice) &&
        (!specialPrice.trim() || Number(specialPrice) <= 0)
      ) {
        setSpecialPrice(String(result.specialPrice));
      }
      if (result.packageWeight && result.packageWeight > 0 && (!weight.trim() || Number(weight) <= 0)) {
        setWeight(String(result.packageWeight));
      }
      if (result.packageLength && result.packageLength > 0 && (!length.trim() || Number(length) <= 0)) {
        setLength(String(result.packageLength));
      }
      if (result.packageWidth && result.packageWidth > 0 && (!width.trim() || Number(width) <= 0)) {
        setWidth(String(result.packageWidth));
      }
      if (result.packageHeight && result.packageHeight > 0 && (!height.trim() || Number(height) <= 0)) {
        setHeight(String(result.packageHeight));
      }
      if (result.productVolume?.trim()) {
        setProductVolume(result.productVolume.trim());
      }
      if (result.dangerousGoods?.trim()) {
        setDangerousGoods(normalizeDangerousGoods(result.dangerousGoods));
      }

      setSeoDescription(result.seoDescription);
      // Intentionally do NOT auto-fill `suggestedCategory` during AI image analysis;
      // Daraz category is chosen from the live Daraz dropdown inside Listing Workflow.
      setKeyFeaturesText(result.keyFeatures.join('\n'));
      setHighlightsText(result.highlights.join('\n'));
      setKeywordsText(result.searchKeywords.join(', '));
      setVisibleCharacteristicsText((result.visibleCharacteristics || []).join('\n'));
      setSpecs(result.specifications);
      setMissingQuestions(result.missingInfoQuestions);
      setMissingAnswers({});
      setWebSources(Array.isArray(result.webSources) ? result.webSources : []);
      setModelUsed(result.modelUsed || '');

      if (urlsToAnalyze.length > 0) {
        setImageAltTexts(
          urlsToAnalyze.map((_, idx) => result.imageAltTexts?.[idx] || currentAltTexts[idx] || '')
        );
      }

      if (result.marketplaceAdaptation) {
        setMarketplaceAdaptation(result.marketplaceAdaptation);
        setAdaptedBulletsText((result.marketplaceAdaptation.adaptedBullets || []).join('\n'));
        setAdaptedTagsText((result.marketplaceAdaptation.adaptedTags || []).join(', '));
      }

      setRightTab('editor');
      const sourceNote =
        result.webSources && result.webSources.length > 0
          ? ` Checked ${result.webSources.length} web source(s).`
          : '';
      const modelNote = result.modelUsed ? ` (${result.modelUsed})` : '';
      setSavedNotice({
        message:
          source === 'auto'
            ? `Image uploaded and analyzed${modelNote}.${sourceNote} Review the SEO-friendly Daraz fields below, refine any remaining details if needed, and save to catalog.`
            : `AI analysis complete${modelNote}.${sourceNote} Generated web-researched SEO title, Urdu name, Daraz fields, highlights, specs, and alt text.`,
        productId: '',
      });

      void safeLogActivity(user.uid, {
        action:
          source === 'auto'
            ? 'Generated AI Product Listing via Auto-Upload'
            : 'Generated AI Product Listing',
        entityType: 'ai',
        entityName: result.title,
        status: 'info',
        details: `Language: ${effectiveLanguage}. Model: ${result.modelUsed || 'default'}. Analyzed ${urlsToAnalyze.length} image(s); ${result.webSources?.length || 0} web source(s); ${result.missingInfoQuestions.length} confirmation item(s).`,
      });
    } catch (err) {
      const msg = formatErrorMessage(
        err,
        source === 'auto' ? 'AI image analysis failed.' : 'AI product analysis failed.'
      );
      setError(msg);
      if (source === 'auto') {
        setUploadError(`Image uploaded, but AI analysis failed: ${msg}`);
      }
    } finally {
      setAnalyzing(false);
    }
  };

  const handleFilesSelected = async (files: FileList | File[] | null) => {
    const fileList = files ? Array.from(files) : [];
    if (fileList.length === 0 || uploading || analyzing) return;

    const remaining = Math.max(0, 6 - imageUrls.length);
    if (remaining === 0) {
      setUploadError('Maximum 6 images can be attached per product.');
      return;
    }

    setUploading(true);
    setUploadError(null);
    setError(null);
    const nextUrls: string[] = [];
    let firstFailure: string | null = null;

    try {
      for (const file of fileList.slice(0, remaining)) {
        try {
          const dataUrl = await prepareImageDataUrl(file);
          const res = await apiRequest<{ url: string }>('/api/media/upload', {
            method: 'POST',
            body: { dataUrl },
          });
          nextUrls.push(res.url);
        } catch (fileErr) {
          if (!firstFailure) {
            firstFailure = formatErrorMessage(fileErr, `Failed to upload "${file.name}".`);
          }
        }
      }

      if (nextUrls.length > 0) {
        const combinedUrls = [...imageUrls, ...nextUrls].slice(0, 6);
        const combinedAlts = [...imageAltTexts, ...nextUrls.map(() => '')].slice(0, 6);
        setImageUrls(combinedUrls);
        setImageAltTexts(combinedAlts);
        if (firstFailure) {
          setUploadError(firstFailure);
        }
        setUploading(false);

        if (user && combinedUrls.length > 0) {
          await runProductAnalysis(combinedUrls, combinedAlts, 'auto');
        }
      } else if (firstFailure) {
        setUploadError(firstFailure);
        setError(firstFailure);
      }
    } finally {
      setUploading(false);
    }
  };

  const handlePromoImageUpload = async (file: File | null) => {
    if (!file || uploadingPromo) return;
    setUploadingPromo(true);
    setUploadError(null);
    setError(null);
    try {
      const dataUrl = await prepareImageDataUrl(file);
      const res = await apiRequest<{ url: string }>('/api/media/upload', {
        method: 'POST',
        body: { dataUrl },
      });
      setBuyerPromotionImage(res.url);
    } catch (err) {
      const msg = formatErrorMessage(err, `Failed to upload "${file.name}".`);
      setUploadError(msg);
      setError(msg);
    } finally {
      setUploadingPromo(false);
    }
  };

  const toggleDangerousGoods = (flag: DangerousGoodsFlag | 'None') => {
    if (flag === 'None') {
      setDangerousGoods('None');
      return;
    }
    const current = new Set(parseDangerousGoodsFlags(dangerousGoods));
    if (current.has(flag)) {
      current.delete(flag);
    } else {
      current.add(flag);
    }
    const ordered = DANGEROUS_GOODS_FLAGS.filter((f) => current.has(f));
    setDangerousGoods(ordered.length > 0 ? ordered.join(',') : 'None');
  };

  const handleRemoveImage = (index: number) => {
    const removedUrl = imageUrls[index];
    setImageUrls((prev) => prev.filter((_, i) => i !== index));
    setImageAltTexts((prev) => prev.filter((_, i) => i !== index));
    if (removedUrl && buyerPromotionImage === removedUrl) {
      setBuyerPromotionImage('');
    }
    setPreviewImageIdx(0);
  };

  const handleSetPrimaryImage = (index: number) => {
    if (index === 0 || index >= imageUrls.length) return;
    setImageUrls((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      return [item, ...copy];
    });
    setImageAltTexts((prev) => {
      const copy = [...prev];
      const [alt] = copy.splice(index, 1);
      return [alt || '', ...copy];
    });
    setPreviewImageIdx(0);
  };

  const handleAnalyze = async () => {
    if (!user || analyzing) return;
    if (
      imageUrls.length === 0 &&
      !productTitleHint.trim() &&
      !rawSupplierInfo.trim() &&
      !userNotes.trim()
    ) {
      setError(
        'Provide at least one product image, a basic product title, or raw supplier description to run AI generation.'
      );
      return;
    }
    await runProductAnalysis(imageUrls, imageAltTexts, 'manual');
  };

  const handleAdaptForStore = async () => {
    if (!user || adapting) return;
    const effectiveTitle = title.trim() || productTitleHint.trim();
    if (!effectiveTitle && !seoDescription.trim()) {
      setError('Enter or generate a product title or description before adapting for a store.');
      return;
    }

    setAdapting(true);
    setError(null);
    try {
      const res = await apiRequest<{ marketplaceAdaptation: MarketplaceContentAdaptation }>(
        '/api/ai/adapt-listing',
        {
          method: 'POST',
          body: {
            storeId: selectedStore?.id || undefined,
            language: effectiveLanguage,
            draft: {
              title: effectiveTitle,
              seoDescription: seoDescription.trim(),
              keyFeatures: keyFeaturesText
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean),
              highlights: highlightsText
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean),
              searchKeywords: keywordsText
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              specifications: specs
                .filter((s) => s.key.trim() && s.value.trim())
                .map((s) => ({ key: s.key.trim(), value: s.value.trim() })),
              brand: brandHint.trim(),
              condition: condition.trim(),
            },
          },
        }
      );

      setMarketplaceAdaptation(res.marketplaceAdaptation);
      setAdaptedBulletsText((res.marketplaceAdaptation.adaptedBullets || []).join('\n'));
      setAdaptedTagsText((res.marketplaceAdaptation.adaptedTags || []).join(', '));
    } catch (err) {
      setError(formatErrorMessage(err, 'Failed to adapt listing for selected store.'));
    } finally {
      setAdapting(false);
    }
  };

  const handleRefineOrResearch = async (mode: 'research' | 'refine') => {
    if (!user || refining || analyzing || saving) return;
    const effectiveTitle = title.trim() || productTitleHint.trim();
    if (!effectiveTitle && !seoDescription.trim() && imageUrls.length === 0) {
      setRefineError(
        'Upload a product image or enter a title/description before searching the web or refining suggestions.'
      );
      return;
    }

    const submittedAnswers: Record<string, string> = {};
    for (const [field, val] of Object.entries(missingAnswers)) {
      const k = field.trim();
      const v = val.trim();
      if (k && v) {
        submittedAnswers[k] = v;
      }
    }
    const cleanNote = additionalSuggestion.trim();

    if (mode === 'refine' && Object.keys(submittedAnswers).length === 0 && !cleanNote) {
      setRefineError('Enter an answer to at least one question or write a suggestion first.');
      return;
    }

    setRefining(mode);
    setRefineError(null);
    setError(null);
    setRefineSummary('');
    setRefinedPreview([]);
    setResolvedFromWeb([]);

    try {
      const res = await apiRequest<AiRefineSuggestionsResult>('/api/ai/refine-suggestions', {
        method: 'POST',
        body: {
          mode,
          storeId: selectedStore?.id || undefined,
          language: effectiveLanguage,
          imageRefs: imageUrls.slice(0, 2),
          draft: {
            title: effectiveTitle,
            urduName: urduName.trim() || undefined,
            brand: brandHint.trim() || undefined,
            sku: sku.trim() || undefined,
            condition: condition.trim() || undefined,
            seoDescription: seoDescription.trim(),
            keyFeatures: keyFeaturesText
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
            highlights: highlightsText
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
            searchKeywords: keywordsText
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            packageWeight: weight !== '' && Number(weight) > 0 ? Number(weight) : undefined,
            packageLength: length !== '' && Number(length) > 0 ? Number(length) : undefined,
            packageWidth: width !== '' && Number(width) > 0 ? Number(width) : undefined,
            packageHeight: height !== '' && Number(height) > 0 ? Number(height) : undefined,
            productVolume: productVolume.trim() || undefined,
            dangerousGoods: normalizeDangerousGoods(dangerousGoods),
            specifications: specs
              .filter((s) => s.key.trim() && s.value.trim())
              .map((s) => ({ key: s.key.trim(), value: s.value.trim(), source: s.source })),
          },
          missingQuestions: missingQuestions.map((q) => ({
            field: q.field,
            question: q.question,
            reason: q.reason,
          })),
          userAnswers: submittedAnswers,
          additionalSuggestion: cleanNote || undefined,
        },
      });

      if (res.title?.trim()) {
        setTitle(res.title.trim());
        setProductTitleHint(res.title.trim());
      }
      if (res.urduName?.trim()) setUrduName(res.urduName.trim());
      if (res.brand?.trim()) setBrandHint(res.brand.trim());
      if (res.condition?.trim()) setCondition(res.condition.trim());
      if (res.seoDescription?.trim()) setSeoDescription(res.seoDescription.trim());
      if (Array.isArray(res.keyFeatures) && res.keyFeatures.length > 0) {
        setKeyFeaturesText(res.keyFeatures.join('\n'));
      }
      if (Array.isArray(res.highlights) && res.highlights.length > 0) {
        setHighlightsText(res.highlights.join('\n'));
      }
      if (Array.isArray(res.searchKeywords) && res.searchKeywords.length > 0) {
        setKeywordsText(res.searchKeywords.join(', '));
      }
      if (res.packageWeight && res.packageWeight > 0) setWeight(String(res.packageWeight));
      if (res.packageLength && res.packageLength > 0) setLength(String(res.packageLength));
      if (res.packageWidth && res.packageWidth > 0) setWidth(String(res.packageWidth));
      if (res.packageHeight && res.packageHeight > 0) setHeight(String(res.packageHeight));
      if (res.productVolume?.trim()) setProductVolume(res.productVolume.trim());
      if (res.dangerousGoods?.trim()) {
        setDangerousGoods(normalizeDangerousGoods(res.dangerousGoods));
      }
      if (Array.isArray(res.specifications)) {
        setSpecs(res.specifications);
      }
      if (Array.isArray(res.imageAltTexts) && res.imageAltTexts.length > 0 && imageUrls.length > 0) {
        setImageAltTexts((prev) =>
          imageUrls.map((_, idx) => res.imageAltTexts?.[idx]?.trim() || prev[idx] || '')
        );
      }
      if (res.marketplaceAdaptation) {
        setMarketplaceAdaptation(res.marketplaceAdaptation);
        setAdaptedBulletsText((res.marketplaceAdaptation.adaptedBullets || []).join('\n'));
        setAdaptedTagsText((res.marketplaceAdaptation.adaptedTags || []).join(', '));
      }
      if (Array.isArray(res.webSources) && res.webSources.length > 0) {
        setWebSources((prev) => {
          const seen = new Set(prev.map((s) => s.url));
          const merged = [...prev];
          for (const src of res.webSources) {
            if (src?.url && /^https?:\/\//i.test(src.url) && !seen.has(src.url)) {
              seen.add(src.url);
              merged.push(src);
            }
          }
          return merged.slice(0, 12);
        });
      }
      if (res.modelUsed) setModelUsed(res.modelUsed);

      // Keep suggestedCategory untouched — Daraz category is chosen inside Listing Workflow.
      const remaining = Array.isArray(res.remainingQuestions) ? res.remainingQuestions : [];
      setMissingQuestions(remaining);
      setMissingAnswers((prev) => {
        const next: Record<string, string> = {};
        const submittedKeys = new Set(Object.keys(submittedAnswers).map((k) => k.toLowerCase()));
        for (const q of remaining) {
          const key = q.field.trim();
          if (!submittedKeys.has(key.toLowerCase()) && prev[q.field]) {
            next[q.field] = prev[q.field];
          }
        }
        return next;
      });
      if (mode === 'refine') {
        setAdditionalSuggestion('');
      }

      setRefineSummary(res.summary || 'Listing updated with SEO-friendly details.');
      setRefinedPreview(Array.isArray(res.refinedAnswers) ? res.refinedAnswers : []);
      setResolvedFromWeb(Array.isArray(res.resolvedFromWeb) ? res.resolvedFromWeb : []);

      void safeLogActivity(user.uid, {
        action:
          mode === 'research'
            ? 'Researched Missing Product Details Online'
            : 'Refined Seller Suggestions for SEO',
        entityType: 'ai',
        entityName: res.title || effectiveTitle || 'Product Draft',
        status: 'info',
        details: res.summary || 'Updated listing draft with AI.',
      });
    } catch (err) {
      setRefineError(
        formatErrorMessage(
          err,
          mode === 'research'
            ? 'Failed to search the web for missing product details.'
            : 'Failed to refine your suggestions into SEO-friendly copy.'
        )
      );
    } finally {
      setRefining(null);
    }
  };

  const addSpecRow = () => {
    setSpecs((prev) => [...prev, { key: '', value: '', source: 'user_provided' }]);
  };

  const addVariantRow = () => {
    const baseSku = sku.trim() || 'SKU';
    setVariants((prev) => [
      ...prev,
      {
        id: `var_${Date.now().toString(36)}_${prev.length + 1}`,
        sku: `${baseSku}-V${prev.length + 1}`,
        title: `Variant ${prev.length + 1}`,
        price: Number(price) || 0,
        stockQuantity: Math.max(0, Math.floor(Number(stockQuantity) || 0)),
        options: { Option: `Option ${prev.length + 1}` },
      },
    ]);
  };

  const persistProduct = async (): Promise<string | null> => {
    if (saving) return null;
    if (!user) {
      setError('You must be signed in to save products to your catalog.');
      return null;
    }

    const finalTitle = (title.trim() || productTitleHint.trim()).slice(0, 200);
    if (!finalTitle) {
      setError('Enter a product title before saving to your catalog.');
      setRightTab('editor');
      setTimeout(() => {
        titleInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        titleInputRef.current?.focus();
      }, 0);
      return null;
    }

    setSaving(true);
    setError(null);
    setSavedNotice(null);

    try {
      const attributes: Record<string, string | number | boolean> = {};
      for (const s of specs) {
        if (s.key.trim() && s.value.trim()) {
          attributes[s.key.trim()] = s.value.trim();
        }
      }
      if (condition.trim()) {
        attributes.Condition = condition.trim();
      }
      if (cost !== '' && !Number.isNaN(Number(cost)) && Number(cost) >= 0) {
        attributes.Cost = Number(cost);
      }
      const parsedSpecialPrice =
        specialPrice !== '' && Number.isFinite(Number(specialPrice)) && Number(specialPrice) > 0
          ? Number(specialPrice)
          : 0;
      const cleanUrduName = urduName.trim().slice(0, 250);
      const cleanPromoImg = buyerPromotionImage.trim().slice(0, 500);
      const cleanVideoUrl = videoUrl.trim().slice(0, 500);
      const cleanVolume = productVolume.trim().slice(0, 120);
      const cleanDangerous = normalizeDangerousGoods(dangerousGoods);

      if (cleanUrduName) attributes.urduName = cleanUrduName;
      if (cleanPromoImg) attributes.buyerPromotionImage = cleanPromoImg;
      if (cleanVideoUrl) attributes.videoUrl = cleanVideoUrl;
      if (parsedSpecialPrice > 0) attributes.specialPrice = parsedSpecialPrice;
      if (cleanVolume) attributes.productVolume = cleanVolume;
      attributes.dangerousGoods = cleanDangerous;

      for (const q of missingQuestions) {
        const cleanKey = (q.field || '').trim();
        const ans = missingAnswers[q.field]?.trim();
        if (cleanKey && ans) {
          attributes[cleanKey] = ans;
        }
      }

      const keyFeatures = keyFeaturesText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const searchKeywords = keywordsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const highlights = highlightsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const visibleCharacteristics = visibleCharacteristicsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const finalSku = sku.trim() || generateAutoSku();
      if (!sku.trim()) setSku(finalSku);

      const adaptedPayload: MarketplaceContentAdaptation | undefined = marketplaceAdaptation
        ? {
            ...marketplaceAdaptation,
            storeId: selectedStore?.id || marketplaceAdaptation.storeId || '',
            storeName: selectedStore?.displayName || marketplaceAdaptation.storeName || '',
            marketplaceType:
              selectedStore?.marketplaceType || marketplaceAdaptation.marketplaceType || 'universal',
            language: effectiveLanguage,
            adaptedTitle: marketplaceAdaptation.adaptedTitle || finalTitle,
            adaptedDescription: marketplaceAdaptation.adaptedDescription || seoDescription.trim(),
            adaptedBullets: adaptedBulletsText
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
            adaptedTags: adaptedTagsText
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            formattingNotes: marketplaceAdaptation.formattingNotes || 'Marketplace adapted draft.',
          }
        : undefined;

      const safeImages = imageUrls
        .map((u) => u.trim())
        .filter((u) => u.length > 0 && u.length <= 500)
        .slice(0, 10);
      const safeNum = (raw: string) => {
        const n = Number(raw);
        return Number.isFinite(n) && n > 0 ? n : 0;
      };
      const cleanCategory = suggestedCategory.trim();
      const productPayload: Omit<UniversalProduct, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'> = {
        name: finalTitle,
        description: seoDescription.trim() || rawSupplierInfo.trim(),
        images: safeImages,
        brand: brandHint.trim() || String(attributes.Brand || attributes.brand || ''),
        sku: finalSku.slice(0, 80),
        price: safeNum(price),
        currency: currency.trim() || 'PKR',
        stockQuantity: Math.floor(safeNum(stockQuantity)),
        weight: safeNum(weight),
        dimensions: {
          length: safeNum(length),
          width: safeNum(width),
          height: safeNum(height),
          unit: 'cm' as const,
        },
        category: cleanCategory,
        attributes,
        variants: variants.slice(0, 30),
        aiMetadata: {
          keyFeatures,
          searchKeywords,
          highlights,
          suggestedCategory: cleanCategory,
          missingInfoQuestions: missingQuestions.map((q) => ({
            field: q.field || '',
            question: q.question || '',
            reason: q.reason || '',
            confirmedAnswer: missingAnswers[q.field] || '',
          })),
          missingInfoConfirmed: confirmedAccurate,
          generatedAt: new Date().toISOString(),
          language: effectiveLanguage,
          rawSupplierInfo: rawSupplierInfo.trim(),
          visibleCharacteristics,
          imageAltTexts: imageUrls.map((url, idx) => ({
            imageRef: url,
            altText: (imageAltTexts[idx] || '').trim(),
          })),
          ...(cleanUrduName ? { urduName: cleanUrduName } : {}),
          ...(cleanPromoImg ? { buyerPromotionImage: cleanPromoImg } : {}),
          ...(cleanVideoUrl ? { videoUrl: cleanVideoUrl } : {}),
          ...(parsedSpecialPrice > 0 ? { specialPrice: parsedSpecialPrice } : {}),
          ...(cleanVolume ? { productVolume: cleanVolume } : {}),
          dangerousGoods: cleanDangerous,
          ...(webSources.length > 0 ? { webSources: webSources.slice(0, 12) } : {}),
          ...(modelUsed ? { modelUsed } : {}),
          ...(selectedStore?.id ? { targetStoreId: selectedStore.id } : {}),
          ...(adaptedPayload ? { marketplaceAdaptation: adaptedPayload } : {}),
        },
        status: catalogStatus,
      };

      let savedId = activeProductId;
      const existsInCatalog = Boolean(
        savedId &&
          (products.some((p) => p.id === savedId) || justCreatedIdRef.current === savedId)
      );
      if (savedId && !existsInCatalog) {
        savedId = null;
        setActiveProductId(null);
      }

      const saveAsNew = async (): Promise<string> => {
        const newId = await createProductDocument(user.uid, productPayload);
        justCreatedIdRef.current = newId;
        lastSavedIdRef.current = newId;
        setActiveProductId(newId);
        onSelectEditingProduct?.(newId);
        void safeLogActivity(user.uid, {
          action: 'Saved AI Product to Universal Catalog',
          entityType: 'product',
          entityName: productPayload.name,
          status: 'success',
          details: `SKU ${productPayload.sku} saved (${effectiveLanguage}).`,
        });
        setSavedNotice({
          message: confirmedAccurate
            ? 'Product saved to Universal Catalog and ready for marketplace listing.'
            : 'Product saved to Universal Catalog. Review specs before publishing to a marketplace.',
          productId: newId,
        });
        return newId;
      };

      if (savedId) {
        try {
          await updateProductDocument(savedId, productPayload);
          lastSavedIdRef.current = savedId;
          void safeLogActivity(user.uid, {
            action: 'Updated AI Product in Catalog',
            entityType: 'product',
            entityName: productPayload.name,
            status: 'success',
            details: `Updated SKU ${productPayload.sku} (${effectiveLanguage}).`,
          });
          setSavedNotice({
            message: 'Saved changes to existing Universal Catalog product.',
            productId: savedId,
          });
        } catch (updateErr) {
          const msg = updateErr instanceof Error ? updateErr.message : String(updateErr ?? '');
          if (/no document to update|not[- ]found/i.test(msg)) {
            savedId = await saveAsNew();
          } else {
            throw updateErr;
          }
        }
      } else {
        savedId = await saveAsNew();
      }

      return savedId;
    } catch (err) {
      setError(formatErrorMessage(err, 'Failed to save product.'));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await persistProduct();
  };

  const handleSaveAndOpenWorkflow = async () => {
    const savedId = await persistProduct();
    if (savedId) {
      onOpenListingWorkflow(savedId);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  // Preview calculations
  const previewTitle =
    marketplaceAdaptation?.adaptedTitle?.trim() ||
    title.trim() ||
    productTitleHint.trim() ||
    'Untitled Product Draft';
  const previewDescription =
    marketplaceAdaptation?.adaptedDescription?.trim() ||
    seoDescription.trim() ||
    rawSupplierInfo.trim() ||
    'No product description entered yet.';
  const previewBullets = (
    adaptedBulletsText.trim() ? adaptedBulletsText : keyFeaturesText
  )
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const previewTags = (adaptedTagsText.trim() ? adaptedTagsText : keywordsText)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const numericPrice = Number(price) || 0;
  const numericCost = Number(cost) || 0;
  const hasProfitMetrics = numericPrice > 0 && cost !== '' && numericCost >= 0;
  const marginPct =
    hasProfitMetrics && numericPrice > 0
      ? (((numericPrice - numericCost) / numericPrice) * 100).toFixed(1)
      : null;

  const titleMaxLength = activeAdapterProfile?.titleMaxLength || 200;
  const hasDraftContent = Boolean(
    title.trim() || productTitleHint.trim() || seoDescription.trim() || imageUrls.length > 0
  );
  const hasPendingSuggestions =
    Object.values(missingAnswers).some((v) => v.trim().length > 0) ||
    additionalSuggestion.trim().length > 0;
  const safeWebSources = webSources.filter((src) => /^https?:\/\//i.test((src?.url || '').trim()));

  return (
    <div className="space-y-6">
      {/* Header & Reopen Saved Product Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
            AI Product Listing Generator
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Generate multi-language SEO copy, extract visible image traits and alt text, adapt
            content for any connected store, and edit every field before saving.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {products.length > 0 && (
            <select
              value={activeProductId || ''}
              onChange={(e) => {
                const id = e.target.value;
                if (!id) {
                  handleResetToNewDraft();
                } else {
                  const found = products.find((p) => p.id === id);
                  if (found) {
                    onSelectEditingProduct?.(found.id);
                    loadProductIntoEditor(found);
                  }
                }
              }}
              aria-label="Reopen saved product"
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg max-w-[260px]"
            >
              <option value="">Reopen Saved Product...</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.sku})
                </option>
              ))}
            </select>
          )}

          {activeProductId && (
            <button
              type="button"
              onClick={handleResetToNewDraft}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>New Blank Draft</span>
            </button>
          )}
        </div>
      </div>

      {activeProductId && (
        <div className="p-3 bg-slate-100 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-slate-700">
            <FileEdit className="w-4 h-4 text-blue-600 shrink-0" />
            <span>
              Editing saved product:{' '}
              <strong className="text-slate-900">{title || productTitleHint || 'Untitled'}</strong>{' '}
              {sku && <span className="font-mono text-slate-500">({sku})</span>}
            </span>
          </div>
          <span className="text-slate-500">
            Saving will update this record in your Universal Catalog.
          </span>
        </div>
      )}

      {error && (
        <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {savedNotice && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{savedNotice.message}</span>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => onSavedToCatalog('products')}
              className="font-medium underline whitespace-nowrap cursor-pointer"
            >
              View Universal Catalog
            </button>
            {savedNotice.productId && (
              <button
                type="button"
                onClick={() => onOpenListingWorkflow(savedNotice.productId)}
                className="inline-flex items-center gap-1 font-semibold text-emerald-900 underline whitespace-nowrap cursor-pointer"
              >
                <span>Open in Listing Workflow</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN: Inputs, Images & AI Configuration */}
        <section className="xl:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              1. Product Input & Media
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Enter any known product details and upload images. Optional fields can be left empty.
            </p>
          </div>

          {/* Product Name & Supplier Info */}
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Product Title or Basic Name
              </label>
              <input
                type="text"
                value={productTitleHint}
                onChange={(e) => {
                  setProductTitleHint(e.target.value);
                  if (!title.trim()) setTitle(e.target.value);
                }}
                placeholder="e.g., Wireless Noise-Canceling Headphones or Ceramic Mug"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Product Description or Raw Supplier Info (Optional)
              </label>
              <textarea
                rows={3}
                value={rawSupplierInfo}
                onChange={(e) => setRawSupplierInfo(e.target.value)}
                placeholder="Paste raw supplier specs, wholesale sheet text, or rough description..."
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Verified Facts & Packaging Notes (Optional)
              </label>
              <textarea
                rows={2}
                value={userNotes}
                onChange={(e) => setUserNotes(e.target.value)}
                placeholder="Confirmed materials, box contents, model numbers, or dimensions..."
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
          </div>

          {/* Brand, Condition, SKU, Pricing, Inventory & Daraz Shipping Fields */}
          <div className="pt-3 border-t border-slate-100 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">
                    Brand <span className="text-red-600">*</span>
                  </label>
                  {!brandHint.trim() && (
                    <button
                      type="button"
                      onClick={() => setBrandHint('No Brand')}
                      className="text-[11px] text-blue-600 hover:underline cursor-pointer"
                    >
                      Use &quot;No Brand&quot;
                    </button>
                  )}
                </div>
                <input
                  type="text"
                  value={brandHint}
                  onChange={(e) => setBrandHint(e.target.value)}
                  placeholder='Brand name or "No Brand"'
                  className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Condition (Optional)
                </label>
                <select
                  value={condition}
                  onChange={(e) => setCondition(e.target.value)}
                  className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  {CONDITION_OPTIONS.map((opt) => (
                    <option key={opt || 'unspecified'} value={opt}>
                      {opt || 'Leave unspecified'}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Seller SKU
                </label>
                <input
                  type="text"
                  value={sku}
                  onChange={(e) => setSku(e.target.value)}
                  placeholder="Auto if blank"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Currency</label>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                >
                  <option value="PKR">PKR</option>
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                  <option value="GBP">GBP</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Stock <span className="text-red-600">*</span>
                </label>
                <input
                  type="number"
                  min="0"
                  value={stockQuantity}
                  onChange={(e) => setStockQuantity(e.target.value)}
                  placeholder="0"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Price <span className="text-red-600">*</span>
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Special Price (Optional)
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={specialPrice}
                  onChange={(e) => setSpecialPrice(e.target.value)}
                  placeholder="Sale price"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Cost (Optional)
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={cost}
                  onChange={(e) => setCost(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Package Weight (kg) <span className="text-red-600">*</span>
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.001"
                  value={weight}
                  onChange={(e) => setWeight(e.target.value)}
                  placeholder="e.g. 0.5"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
              <div className="col-span-2">
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">
                    Product Volume (Optional)
                  </label>
                  {(() => {
                    const computed = computePackageVolumeLabel(Number(length), Number(width), Number(height));
                    if (!computed || productVolume.trim()) return null;
                    return (
                      <button
                        type="button"
                        onClick={() => setProductVolume(computed)}
                        className="text-[11px] text-blue-600 hover:underline cursor-pointer"
                      >
                        Use {computed}
                      </button>
                    );
                  })()}
                </div>
                <input
                  type="text"
                  value={productVolume}
                  onChange={(e) => setProductVolume(e.target.value)}
                  placeholder="e.g., 500 ml or 1200 cm³"
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Package Length × Width × Height (cm) <span className="text-red-600">*</span>
              </label>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={length}
                  onChange={(e) => setLength(e.target.value)}
                  placeholder="Length (cm)"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={width}
                  onChange={(e) => setWidth(e.target.value)}
                  placeholder="Width (cm)"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={height}
                  onChange={(e) => setHeight(e.target.value)}
                  placeholder="Height (cm)"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Dangerous Goods <span className="text-red-600">*</span>
              </label>
              <div className="flex flex-wrap gap-1.5">
                {(() => {
                  const activeFlags = new Set(parseDangerousGoodsFlags(dangerousGoods));
                  const isNone = activeFlags.size === 0;
                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => toggleDangerousGoods('None')}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md border cursor-pointer transition-colors ${
                          isNone
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        None
                      </button>
                      {DANGEROUS_GOODS_FLAGS.map((flag) => {
                        const selected = activeFlags.has(flag);
                        return (
                          <button
                            key={flag}
                            type="button"
                            onClick={() => toggleDangerousGoods(flag)}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md border cursor-pointer transition-colors ${
                              selected
                                ? 'bg-amber-600 text-white border-amber-600'
                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                            }`}
                          >
                            {DANGEROUS_GOODS_LABELS[flag]}
                          </button>
                        );
                      })}
                    </>
                  );
                })()}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Upload Video URL (Optional)
              </label>
              <input
                type="url"
                value={videoUrl}
                onChange={(e) => setVideoUrl(e.target.value)}
                placeholder="https://... (product demo video link)"
                className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
              />
            </div>
          </div>

          {/* Image Upload + Alt Text */}
          <div className="pt-3 border-t border-slate-100 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-700">
                Product Images ({imageUrls.length} / 6)
              </span>
              <span className="text-xs text-slate-400">JPEG / PNG (auto-convert)</span>
            </div>

            <label
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!uploading && !analyzing && imageUrls.length < 6) {
                  setIsDragging(true);
                }
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setIsDragging(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setIsDragging(false);
                const dropped = Array.from(e.dataTransfer.files ?? []);
                void handleFilesSelected(dropped);
              }}
              className={`relative block border-2 border-dashed rounded-xl p-5 text-center transition-colors ${
                uploading || analyzing || imageUrls.length >= 6
                  ? 'border-slate-200 bg-slate-50/70 cursor-not-allowed opacity-75'
                  : isDragging
                    ? 'border-blue-500 bg-blue-50/60 cursor-pointer'
                    : 'border-slate-200 hover:border-blue-400 cursor-pointer'
              }`}
            >
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif,.jpg,.jpeg,.jfif,.png,.webp,.gif,.avif"
                multiple
                disabled={uploading || analyzing || imageUrls.length >= 6}
                onChange={(e) => {
                  const selected = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  void handleFilesSelected(selected);
                }}
                className="sr-only"
              />
              {uploading || analyzing ? (
                <Loader2 className="w-6 h-6 text-blue-600 mx-auto animate-spin" />
              ) : (
                <ImagePlus className="w-6 h-6 text-slate-400 mx-auto" />
              )}
              <div className="mt-1.5 text-xs font-medium text-slate-700">
                {uploading
                  ? 'Uploading images securely...'
                  : analyzing
                    ? 'Analyzing product images with AI...'
                    : imageUrls.length >= 6
                      ? 'Maximum 6 images attached'
                      : 'Click or drag & drop product photos'}
              </div>
              {!uploading && !analyzing && imageUrls.length < 6 && (
                <div className="mt-0.5 text-[11px] text-slate-400">
                  JPEG/PNG, up to 3 MB (WebP &amp; large images auto-converted for Daraz)
                </div>
              )}
            </label>

            {uploadError && (
              <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{uploadError}</span>
              </div>
            )}

            {imageUrls.length > 0 && (
              <div className="space-y-2.5">
                {imageUrls.map((url, idx) => (
                  <div
                    key={`${url}-${idx}`}
                    className="p-2.5 border border-slate-200 rounded-lg bg-slate-50/70 flex items-start gap-3"
                  >
                    <div className="w-16 h-16 rounded-md border border-slate-200 overflow-hidden bg-white shrink-0">
                      <SecureMediaImage
                        src={url}
                        alt={imageAltTexts[idx] || `Product image ${idx + 1}`}
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-700">
                          {idx === 0 ? 'Primary Image (#1)' : `Image #${idx + 1}`}
                        </span>
                        <div className="flex items-center gap-2">
                          {idx > 0 && (
                            <button
                              type="button"
                              onClick={() => handleSetPrimaryImage(idx)}
                              disabled={uploading}
                              className="text-xs text-blue-600 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              Make Primary
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleRemoveImage(idx)}
                            disabled={uploading}
                            className="text-slate-400 hover:text-red-600 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                            title="Remove image"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      <input
                        type="text"
                        value={imageAltTexts[idx] || ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          setImageAltTexts((prev) =>
                            imageUrls.map((_, i) => (i === idx ? val : prev[i] || ''))
                          );
                        }}
                        placeholder="Image alt text (auto-suggested by AI or enter manually)"
                        className="w-full px-2.5 py-1 text-xs bg-white border border-slate-200 rounded-md"
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Buyer Promotion Image Picker */}
            <div className="pt-2 border-t border-slate-100 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-700">
                  Buyer Promotion Image (Optional)
                </span>
                <div className="flex items-center gap-2">
                  <label className="text-xs font-medium text-blue-600 hover:underline cursor-pointer">
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp,image/gif,.jpg,.jpeg,.png,.webp,.gif"
                      disabled={uploadingPromo}
                      onChange={(e) => {
                        const file = e.target.files?.[0] || null;
                        e.target.value = '';
                        void handlePromoImageUpload(file);
                      }}
                      className="sr-only"
                    />
                    {uploadingPromo ? 'Uploading...' : 'Upload Dedicated Image'}
                  </label>
                  {buyerPromotionImage && (
                    <button
                      type="button"
                      onClick={() => setBuyerPromotionImage('')}
                      className="text-xs text-slate-500 hover:text-red-600 cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                {imageUrls.map((url, idx) => {
                  const selected = buyerPromotionImage === url;
                  return (
                    <button
                      key={`promo-${url}-${idx}`}
                      type="button"
                      onClick={() => setBuyerPromotionImage(selected ? '' : url)}
                      title={`Select Image #${idx + 1} as Buyer Promotion Image`}
                      className={`w-12 h-12 rounded-md border overflow-hidden shrink-0 cursor-pointer ${
                        selected ? 'border-blue-600 ring-2 ring-blue-500/40' : 'border-slate-200'
                      }`}
                    >
                      <SecureMediaImage
                        src={url}
                        alt={`Promo option ${idx + 1}`}
                        className="w-full h-full object-cover"
                      />
                    </button>
                  );
                })}
                {buyerPromotionImage && !imageUrls.includes(buyerPromotionImage) && (
                  <div className="w-12 h-12 rounded-md border border-blue-600 ring-2 ring-blue-500/40 overflow-hidden shrink-0">
                    <SecureMediaImage
                      src={buyerPromotionImage}
                      alt="Dedicated buyer promotion image"
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}
                {imageUrls.length === 0 && !buyerPromotionImage && (
                  <span className="text-[11px] text-slate-400">
                    Upload product images above to choose one, or upload a separate promotional photo.
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Language & Connected Store Selection */}
          <div className="pt-3 border-t border-slate-100 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 mb-1">
                  <Globe className="w-3.5 h-3.5 text-slate-400" />
                  <span>Listing Language</span>
                </label>
                <select
                  value={selectedLanguage}
                  onChange={(e) => setSelectedLanguage(e.target.value)}
                  className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  {SUPPORTED_LANGUAGES.map((lang) => (
                    <option key={lang} value={lang}>
                      {lang}
                    </option>
                  ))}
                  <option value="__custom__">Other Language...</option>
                </select>
              </div>

              <div>
                <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 mb-1">
                  <Store className="w-3.5 h-3.5 text-slate-400" />
                  <span>Target Connected Store</span>
                </label>
                <select
                  value={selectedStoreId}
                  onChange={(e) => setSelectedStoreId(e.target.value)}
                  className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="">Universal Catalog (All Marketplaces)</option>
                  {stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.displayName} · {marketplaceLabel(s.marketplaceType)} ({s.mode.toUpperCase()})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {selectedLanguage === '__custom__' && (
              <input
                type="text"
                value={customLanguage}
                onChange={(e) => setCustomLanguage(e.target.value)}
                placeholder="Enter target language (e.g., Portuguese, Malay, Japanese)"
                className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg"
              />
            )}

            {selectedStore && (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-slate-800">
                    {selectedStore.displayName} ({marketplaceLabel(selectedStore.marketplaceType)})
                  </span>
                  <StatusText
                    tone={selectedStore.mode === 'demo' ? 'demo' : 'success'}
                    label={selectedStore.mode === 'demo' ? 'DEMO MODE' : 'LIVE STORE'}
                  />
                </div>
                {activeAdapterProfile && (
                  <p className="text-slate-600 leading-relaxed">
                    Adapter guidelines: Max {activeAdapterProfile.titleMaxLength} title chars ·{' '}
                    {activeAdapterProfile.maxBulletPoints} bullets · {activeAdapterProfile.maxTags}{' '}
                    tags. {activeAdapterProfile.styleGuidelines}
                  </p>
                )}
              </div>
            )}

            {stores.length === 0 && (
              <p className="text-xs text-slate-500">
                No stores connected yet. Generating in Universal Catalog mode—connect stores anytime
                in Store Connections.
              </p>
            )}
          </div>

          {/* Primary AI Actions */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleAnalyze()}
              disabled={analyzing || uploading}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
            >
              {analyzing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Sparkles className="w-4 h-4" />
              )}
              <span>
                {analyzing
                  ? 'Analyzing Images & Generating Listing...'
                  : 'Analyze & Generate AI Listing'}
              </span>
            </button>

            {(title.trim() || seoDescription.trim()) && (
              <button
                type="button"
                onClick={() => void handleAdaptForStore()}
                disabled={adapting || analyzing}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
              >
                {adapting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                <span>
                  {adapting
                    ? 'Adapting Content...'
                    : `Adapt Copy for ${selectedStore ? selectedStore.displayName : 'Universal'} (${effectiveLanguage})`}
                </span>
              </button>
            )}

            {error && (
              <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}
          </div>
        </section>

        {/* RIGHT COLUMN: Full Editor & Professional Listing Preview */}
        <section className="xl:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          {/* Right Header + Tabs */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                2. Edit Listing & Preview
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Language: <strong className="text-slate-700">{effectiveLanguage}</strong> · Title{' '}
                <span
                  className={
                    previewTitle.length > titleMaxLength
                      ? 'text-red-600 font-semibold'
                      : 'text-slate-700 font-medium'
                  }
                >
                  {previewTitle.length}/{titleMaxLength}
                </span>{' '}
                chars
              </p>
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
              <button
                type="button"
                onClick={() => setRightTab('editor')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                  rightTab === 'editor'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FileEdit className="w-3.5 h-3.5" />
                <span>Edit Fields</span>
              </button>
              <button
                type="button"
                onClick={() => setRightTab('preview')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                  rightTab === 'preview'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Listing Preview</span>
              </button>
            </div>
          </div>

          <form onSubmit={(e) => void handleSaveSubmit(e)} noValidate className="space-y-5">
            {rightTab === 'editor' ? (
              <>
                {/* Missing Info Research & SEO Suggestion Panel */}
                {missingQuestions.length > 0 ? (
                  <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                      <div className="flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                        <div>
                          <h3 className="text-xs font-semibold text-amber-900">
                            Missing or Unverified Information ({missingQuestions.length})
                          </h3>
                          <p className="text-xs text-amber-800 mt-0.5">
                            AI searches the web first and only asks unresolved details below. Search
                            online again or enter your answer (English or Roman Urdu) and AI will
                            rewrite it into SEO-friendly listing copy.
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRefineOrResearch('research')}
                        disabled={refining !== null || analyzing || saving}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-950 bg-white border border-amber-300 hover:bg-amber-100/70 disabled:opacity-60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {refining === 'research' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Search className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {refining === 'research' ? 'Searching Web...' : 'Search Web First'}
                        </span>
                      </button>
                    </div>

                    <div className="space-y-2.5">
                      {missingQuestions.map((q, idx) => (
                        <div
                          key={`${q.field}-${idx}`}
                          className="bg-white border border-amber-200/80 rounded-lg p-3"
                        >
                          <div className="text-xs font-medium text-slate-900">{q.question}</div>
                          {q.reason && (
                            <div className="text-xs text-slate-500 mt-0.5">{q.reason}</div>
                          )}
                          <input
                            type="text"
                            value={missingAnswers[q.field] || ''}
                            onChange={(e) =>
                              setMissingAnswers((prev) => ({
                                ...prev,
                                [q.field]: e.target.value,
                              }))
                            }
                            placeholder={`Your ${q.field} (English or Roman Urdu — AI makes it SEO-friendly)`}
                            className="mt-2 w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-md"
                          />
                        </div>
                      ))}
                    </div>

                    <div className="bg-white border border-amber-200/80 rounded-lg p-3 space-y-2">
                      <label className="block text-xs font-medium text-slate-800">
                        Extra Suggestion / Note for AI (Optional)
                      </label>
                      <textarea
                        rows={2}
                        value={additionalSuggestion}
                        onChange={(e) => setAdditionalSuggestion(e.target.value)}
                        placeholder="e.g., waterproof hai, 12 month warranty, box mein USB-C cable shamil hai..."
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-md"
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => void handleRefineOrResearch('refine')}
                          disabled={refining !== null || analyzing || saving || !hasPendingSuggestions}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
                        >
                          {refining === 'refine' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {refining === 'refine'
                              ? 'Making SEO-Friendly...'
                              : 'Apply & Make SEO-Friendly'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : hasDraftContent ? (
                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold text-slate-900">
                          Add Suggestion &amp; Optimize for SEO
                        </h3>
                        <p className="text-xs text-slate-500">
                          Give any extra detail (English or Roman Urdu) — AI will search the web if
                          needed and turn it into SEO-friendly copy.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRefineOrResearch('research')}
                        disabled={refining !== null || analyzing || saving}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
                      >
                        {refining === 'research' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Search className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {refining === 'research' ? 'Searching Web...' : 'Search Web & Enrich'}
                        </span>
                      </button>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={additionalSuggestion}
                        onChange={(e) => setAdditionalSuggestion(e.target.value)}
                        placeholder="e.g., pure leather, weight 500g, 1 year warranty, fast charging..."
                        className="flex-1 px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md"
                      />
                      <button
                        type="button"
                        onClick={() => void handleRefineOrResearch('refine')}
                        disabled={
                          refining !== null ||
                          analyzing ||
                          saving ||
                          !additionalSuggestion.trim()
                        }
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg whitespace-nowrap cursor-pointer"
                      >
                        {refining === 'refine' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {refining === 'refine' ? 'Optimizing...' : 'Apply & Make SEO-Friendly'}
                        </span>
                      </button>
                    </div>
                  </div>
                ) : null}

                {refineError && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{refineError}</span>
                  </div>
                )}

                {(refineSummary || resolvedFromWeb.length > 0 || refinedPreview.length > 0) && (
                  <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-900 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2">
                        <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                        <span className="font-medium">
                          {refineSummary || 'Updated listing with SEO-friendly details.'}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setRefineSummary('');
                          setRefinedPreview([]);
                          setResolvedFromWeb([]);
                        }}
                        className="text-emerald-700 hover:underline shrink-0 cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                    {resolvedFromWeb.length > 0 && (
                      <ul className="pl-6 list-disc space-y-0.5 text-emerald-800">
                        {resolvedFromWeb.map((item, i) => (
                          <li key={`${item.field}-${i}`}>
                            <strong>{item.field}:</strong> {item.value}{' '}
                            {item.sourceNote && (
                              <span className="text-emerald-700">({item.sourceNote})</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {refinedPreview.length > 0 && (
                      <ul className="pl-6 list-disc space-y-0.5 text-emerald-800">
                        {refinedPreview.map((item, i) => (
                          <li key={`${item.field}-${i}`}>
                            <strong>{item.field}:</strong>{' '}
                            {item.originalAnswer && (
                              <span className="line-through text-emerald-700/80 mr-1">
                                {item.originalAnswer}
                              </span>
                            )}
                            <span>{item.seoValue}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Universal Title, Urdu Name & Optional Catalog Category */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Product Name / Universal SEO Title <span className="text-red-600">*</span>
                    </label>
                    <input
                      ref={titleInputRef}
                      type="text"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="Enter or generate SEO product title..."
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Urdu Product Name (Optional)
                    </label>
                    <input
                      type="text"
                      dir="rtl"
                      value={urduName}
                      onChange={(e) => setUrduName(e.target.value)}
                      placeholder="اردو میں پروڈکٹ کا نام"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Catalog Category (Optional)
                    </label>
                    <input
                      type="text"
                      value={suggestedCategory}
                      onChange={(e) => setSuggestedCategory(e.target.value)}
                      placeholder="Leave blank — set in Listing Workflow"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                    <p className="mt-1 text-[11px] text-slate-500">
                      Leave blank — AI selects the exact Daraz category from Daraz&apos;s dropdown inside Listing Workflow.
                    </p>
                  </div>
                </div>

                {/* Professional Product Description */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Professional Product Description
                  </label>
                  <textarea
                    rows={5}
                    value={seoDescription}
                    onChange={(e) => setSeoDescription(e.target.value)}
                    placeholder="Factual, marketplace-ready product description..."
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>

                {/* Key Selling Points & Highlights */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Key Selling Points / Bullet Points (one per line)
                    </label>
                    <textarea
                      rows={4}
                      value={keyFeaturesText}
                      onChange={(e) => setKeyFeaturesText(e.target.value)}
                      placeholder="One verified feature or benefit per line..."
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Quick Highlights (one per line)
                    </label>
                    <textarea
                      rows={4}
                      value={highlightsText}
                      onChange={(e) => setHighlightsText(e.target.value)}
                      placeholder="Short summary highlights..."
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>

                {/* Search Keywords & Visible Image Characteristics */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Search Keywords & Tags (comma-separated)
                    </label>
                    <textarea
                      rows={3}
                      value={keywordsText}
                      onChange={(e) => setKeywordsText(e.target.value)}
                      placeholder="wireless headphones, bluetooth audio, ..."
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Visible Image Characteristics (one per line)
                    </label>
                    <textarea
                      rows={3}
                      value={visibleCharacteristicsText}
                      onChange={(e) => setVisibleCharacteristicsText(e.target.value)}
                      placeholder="Matte black finish, USB-C charging port..."
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>

                {/* Web Research Sources (Google Search Grounding Citations) */}
                {safeWebSources.length > 0 && (
                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                        <Globe className="w-3.5 h-3.5 text-blue-600" />
                        <span>Web Research Sources ({safeWebSources.length})</span>
                      </span>
                      {modelUsed && (
                        <span className="font-mono text-[11px] text-slate-500">{modelUsed}</span>
                      )}
                    </div>
                    <ul className="space-y-1 text-xs">
                      {safeWebSources.map((src) => (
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

                {/* Editable Product Specifications */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-700">
                      Product Specifications ({specs.length})
                    </span>
                    <button
                      type="button"
                      onClick={addSpecRow}
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Specification</span>
                    </button>
                  </div>

                  {specs.length === 0 ? (
                    <p className="text-xs text-slate-500 py-3 px-3 border border-dashed border-slate-200 rounded-lg">
                      No specifications added yet. Run AI analysis or click Add Specification to enter
                      verified specs.
                    </p>
                  ) : (
                    <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                      {specs.map((spec, idx) => (
                        <div
                          key={idx}
                          className="p-2.5 grid grid-cols-12 gap-2 items-center text-xs"
                        >
                          <input
                            type="text"
                            value={spec.key}
                            onChange={(e) =>
                              setSpecs((prev) =>
                                prev.map((row, i) =>
                                  i === idx ? { ...row, key: e.target.value } : row
                                )
                              )
                            }
                            placeholder="Spec Name (e.g., Color)"
                            className="col-span-4 px-2 py-1 border border-slate-200 rounded"
                          />
                          <input
                            type="text"
                            value={spec.value}
                            onChange={(e) =>
                              setSpecs((prev) =>
                                prev.map((row, i) =>
                                  i === idx ? { ...row, value: e.target.value } : row
                                )
                              )
                            }
                            placeholder="Verified Value"
                            className="col-span-5 px-2 py-1 border border-slate-200 rounded"
                          />
                          <span className="col-span-2 text-slate-400 truncate text-right">
                            {spec.source === 'web_search'
                              ? 'Web Search'
                              : spec.source === 'visual'
                                ? 'Observed'
                                : 'User'}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setSpecs((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="col-span-1 text-slate-400 hover:text-red-600 flex justify-end cursor-pointer"
                            title="Remove specification"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Optional Product Variations */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-700">
                      Product Variations (Optional · {variants.length})
                    </span>
                    <button
                      type="button"
                      onClick={addVariantRow}
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Variation</span>
                    </button>
                  </div>

                  {variants.length === 0 ? (
                    <p className="text-xs text-slate-500 py-3 px-3 border border-dashed border-slate-200 rounded-lg">
                      Single-SKU product (no variations). Click Add Variation for sizes, colors, or
                      pack options.
                    </p>
                  ) : (
                    <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                      {variants.map((v, idx) => (
                        <div key={v.id} className="p-2.5 grid grid-cols-12 gap-2 items-center text-xs">
                          <input
                            type="text"
                            value={v.title}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, i) =>
                                  i === idx ? { ...row, title: e.target.value } : row
                                )
                              )
                            }
                            placeholder="Title (e.g., Black / Large)"
                            className="col-span-4 px-2 py-1 border border-slate-200 rounded"
                          />
                          <input
                            type="text"
                            value={v.sku}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, i) =>
                                  i === idx ? { ...row, sku: e.target.value } : row
                                )
                              )
                            }
                            placeholder="Variant SKU"
                            className="col-span-3 px-2 py-1 font-mono border border-slate-200 rounded"
                          />
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={v.price}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? { ...row, price: Math.max(0, Number(e.target.value) || 0) }
                                    : row
                                )
                              )
                            }
                            placeholder="Price"
                            className="col-span-2 px-2 py-1 font-mono border border-slate-200 rounded"
                          />
                          <input
                            type="number"
                            min="0"
                            value={v.stockQuantity}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? {
                                        ...row,
                                        stockQuantity: Math.max(
                                          0,
                                          Math.floor(Number(e.target.value) || 0)
                                        ),
                                      }
                                    : row
                                )
                              )
                            }
                            placeholder="Qty"
                            className="col-span-2 px-2 py-1 font-mono border border-slate-200 rounded"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setVariants((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="col-span-1 text-slate-400 hover:text-red-600 flex justify-end cursor-pointer"
                            title="Remove variation"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Marketplace-Adapted Overrides (kept cleanly separate from universal schema) */}
                {marketplaceAdaptation && (
                  <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold text-slate-900">
                          Marketplace-Adapted Copy ·{' '}
                          {marketplaceAdaptation.storeName ||
                            marketplaceLabel(marketplaceAdaptation.marketplaceType)}
                        </h3>
                        <p className="text-xs text-slate-500 mt-0.5">
                          {marketplaceAdaptation.formattingNotes}
                        </p>
                      </div>
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        {marketplaceAdaptation.adaptedTitle.length}/{titleMaxLength} chars
                      </span>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Adapted Listing Title
                      </label>
                      <input
                        type="text"
                        value={marketplaceAdaptation.adaptedTitle}
                        onChange={(e) =>
                          setMarketplaceAdaptation((prev) =>
                            prev ? { ...prev, adaptedTitle: e.target.value } : prev
                          )
                        }
                        className="w-full px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Adapted Storefront Description
                      </label>
                      <textarea
                        rows={4}
                        value={marketplaceAdaptation.adaptedDescription}
                        onChange={(e) =>
                          setMarketplaceAdaptation((prev) =>
                            prev ? { ...prev, adaptedDescription: e.target.value } : prev
                          )
                        }
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Adapted Bullets (one per line)
                        </label>
                        <textarea
                          rows={3}
                          value={adaptedBulletsText}
                          onChange={(e) => setAdaptedBulletsText(e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Adapted Tags (comma-separated)
                        </label>
                        <textarea
                          rows={3}
                          value={adaptedTagsText}
                          onChange={(e) => setAdaptedTagsText(e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </>
            ) : (
              /* PROFESSIONAL LISTING PREVIEW TAB */
              <div className="space-y-5">
                {selectedStore?.mode === 'demo' && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-center justify-between gap-2">
                    <span>
                      Previewing for <strong>{selectedStore.displayName}</strong> in{' '}
                      <strong>Demo Mode</strong>. Saving stores this product in your catalog without
                      publishing to any live marketplace.
                    </span>
                    <StatusText tone="demo" label="DEMO MODE" />
                  </div>
                )}

                <div className="border border-slate-200 rounded-xl overflow-hidden bg-slate-50/40">
                  <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                    <span>
                      Channel Preview:{' '}
                      <strong className="text-slate-900">
                        {selectedStore
                          ? `${selectedStore.displayName} (${marketplaceLabel(selectedStore.marketplaceType)})`
                          : 'Universal Multi-Marketplace Catalog'}
                      </strong>
                    </span>
                    <span className="font-mono tabular-nums">
                      {effectiveLanguage} · {suggestedCategory || 'Category set in Listing Workflow'}
                    </span>
                  </div>

                  <div className="p-5 grid grid-cols-1 md:grid-cols-12 gap-6 bg-white">
                    {/* Preview Gallery */}
                    <div className="md:col-span-5 space-y-2.5">
                      <div className="aspect-square rounded-lg border border-slate-200 bg-slate-50 overflow-hidden flex items-center justify-center">
                        {imageUrls[previewImageIdx] ? (
                          <SecureMediaImage
                            src={imageUrls[previewImageIdx]}
                            alt={imageAltTexts[previewImageIdx] || previewTitle}
                            className="w-full h-full object-contain"
                          />
                        ) : (
                          <div className="text-center p-4">
                            <Package className="w-8 h-8 text-slate-300 mx-auto" />
                            <div className="mt-1.5 text-xs text-slate-400">No product image</div>
                          </div>
                        )}
                      </div>

                      {imageUrls.length > 0 && (
                        <>
                          <div className="flex items-center gap-2 overflow-x-auto pb-1">
                            {imageUrls.map((url, idx) => (
                              <button
                                key={url}
                                type="button"
                                onClick={() => setPreviewImageIdx(idx)}
                                className={`w-12 h-12 rounded-md border overflow-hidden shrink-0 cursor-pointer ${
                                  previewImageIdx === idx
                                    ? 'border-blue-600 ring-1 ring-blue-600'
                                    : 'border-slate-200'
                                }`}
                              >
                                <SecureMediaImage
                                  src={url}
                                  alt={imageAltTexts[idx] || `Thumbnail ${idx + 1}`}
                                  className="w-full h-full object-cover"
                                />
                              </button>
                            ))}
                          </div>
                          {imageAltTexts[previewImageIdx] && (
                            <p className="text-xs text-slate-500">
                              <span className="font-medium text-slate-700">Alt text:</span>{' '}
                              {imageAltTexts[previewImageIdx]}
                            </p>
                          )}
                        </>
                      )}
                    </div>

                    {/* Preview Details */}
                    <div className="md:col-span-7 space-y-4">
                      <div>
                        <div className="text-xs text-slate-500">
                          {brandHint.trim() || 'Unbranded'}
                          {condition ? ` · ${condition}` : ''}
                          {sku.trim() ? ` · SKU ${sku.trim()}` : ''}
                        </div>
                        <h3 className="mt-1 font-display text-lg font-bold text-slate-900 leading-snug">
                          {previewTitle}
                        </h3>
                      </div>

                      <div className="flex flex-wrap items-baseline gap-4 pb-3 border-b border-slate-100">
                        <div className="font-display text-xl font-bold text-slate-900 font-mono tabular-nums">
                          {currency} {numericPrice.toLocaleString()}
                        </div>
                        <div className="text-xs text-slate-600 font-mono tabular-nums">
                          Stock: {stockQuantity !== '' ? stockQuantity : '0'}
                        </div>
                        {hasProfitMetrics && marginPct !== null && (
                          <div className="text-xs text-emerald-700 font-mono tabular-nums">
                            Est. Margin: {marginPct}% ({currency}{' '}
                            {(numericPrice - numericCost).toLocaleString()})
                          </div>
                        )}
                      </div>

                      {variants.length > 0 && (
                        <div>
                          <div className="text-xs font-medium text-slate-700 mb-1.5">
                            Available Variations ({variants.length})
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {variants.map((v) => (
                              <span
                                key={v.id}
                                className="px-2.5 py-1 text-xs border border-slate-200 rounded-md bg-slate-50 text-slate-700 font-mono tabular-nums"
                              >
                                {v.title} · {currency} {v.price.toLocaleString()}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {previewBullets.length > 0 && (
                        <div>
                          <div className="text-xs font-semibold text-slate-800 mb-1.5">
                            Key Selling Points
                          </div>
                          <ul className="list-disc pl-5 space-y-1 text-xs text-slate-700">
                            {previewBullets.map((b, i) => (
                              <li key={i}>{b}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Full Description & Specs Preview */}
                  <div className="p-5 border-t border-slate-200 bg-white space-y-4">
                    <div>
                      <div className="text-xs font-semibold text-slate-800 mb-1.5">
                        Product Description
                      </div>
                      <div className="text-xs text-slate-700 whitespace-pre-line leading-relaxed">
                        {previewDescription}
                      </div>
                    </div>

                    {specs.filter((s) => s.key.trim() && s.value.trim()).length > 0 && (
                      <div>
                        <div className="text-xs font-semibold text-slate-800 mb-1.5">
                          Specifications
                        </div>
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                          {specs
                            .filter((s) => s.key.trim() && s.value.trim())
                            .map((s, idx) => (
                              <div
                                key={idx}
                                className="px-3 py-2 flex items-center justify-between text-xs"
                              >
                                <span className="font-medium text-slate-600">{s.key}</span>
                                <span className="text-slate-900">{s.value}</span>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    {previewTags.length > 0 && (
                      <div>
                        <div className="text-xs font-semibold text-slate-800 mb-1.5">
                          Search Keywords & Tags ({previewTags.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {previewTags.map((tag, i) => (
                            <span
                              key={i}
                              className="px-2 py-0.5 text-xs border border-slate-200 rounded bg-slate-50 text-slate-700"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Confirmation, Catalog Status & Save Bar */}
            <div className="pt-4 border-t border-slate-200 space-y-3">
              <label
                className={`flex items-start gap-2.5 p-3 border rounded-lg cursor-pointer transition-colors ${
                  confirmedAccurate
                    ? 'bg-emerald-50/60 border-emerald-200'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <input
                  type="checkbox"
                  checked={confirmedAccurate}
                  onChange={(e) => setConfirmedAccurate(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <span className="text-xs text-slate-700 leading-relaxed">
                  Mark specifications, materials, image alt text, and claims above as verified.
                  Saving writes only to your private catalog and never auto-publishes to any
                  marketplace.
                </span>
              </label>

              {error && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {savedNotice && savedNotice.productId && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{savedNotice.message}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenListingWorkflow(savedNotice.productId)}
                    className="inline-flex items-center gap-1 font-semibold underline cursor-pointer"
                  >
                    <span>Open in Listing Workflow</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {hasPendingSuggestions ? (
                <p className="text-xs text-amber-800">
                  Tip: You have un-applied suggestion text above — click &ldquo;Apply &amp; Make
                  SEO-Friendly&rdquo; to weave it into your SEO listing, or save as-is.
                </p>
              ) : !confirmedAccurate ? (
                <p className="text-xs text-slate-500">
                  You can save directly without ticking the box above and finish verifying fields in
                  Listing Workflow before publishing.
                </p>
              ) : null}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs">
                  <label className="font-medium text-slate-700">Save Status:</label>
                  <select
                    value={catalogStatus}
                    onChange={(e) => setCatalogStatus(e.target.value as ProductStatus)}
                    className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="ready">Ready to List</option>
                    <option value="draft">Draft</option>
                  </select>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2.5">
                  <button
                    type="submit"
                    disabled={saving || refining !== null}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>
                      {saving
                        ? 'Saving...'
                        : activeProductId
                          ? 'Update Saved Product'
                          : 'Save to Catalog'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleSaveAndOpenWorkflow()}
                    disabled={saving || refining !== null}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors cursor-pointer"
                  >
                    <span>{saving ? 'Saving...' : 'Save & Open in Listing Workflow'}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}

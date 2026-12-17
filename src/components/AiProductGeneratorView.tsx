import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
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
  Sparkles,
  Store,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import {
  createProductDocument,
  logActivity,
  updateProductDocument,
} from '../services/firestoreService';
import type {
  AdapterContentProfile,
  AiGeneratedProductAnalysis,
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

const MAX_UPLOAD_IMAGE_BYTES = 8 * 1024 * 1024;
const TARGET_COMPRESSED_BYTES = Math.floor(7.5 * 1024 * 1024);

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
            `"${file.name}" is still too large after compression. Please upload an image under 8 MB.`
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

  if (detectedMime && file.size <= MAX_UPLOAD_IMAGE_BYTES) {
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
  const [uploading, setUploading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Core Catalog / Pricing / Inventory Fields
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState('');
  const [cost, setCost] = useState('');
  const [currency, setCurrency] = useState('PKR');
  const [stockQuantity, setStockQuantity] = useState('');
  const [weight, setWeight] = useState('');
  const [length, setLength] = useState('');
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  const [catalogStatus, setCatalogStatus] = useState<ProductStatus>('ready');

  // Editable Generated / Catalog Fields
  const [title, setTitle] = useState('');
  const [seoDescription, setSeoDescription] = useState('');
  const [suggestedCategory, setSuggestedCategory] = useState('');
  const [keyFeaturesText, setKeyFeaturesText] = useState('');
  const [highlightsText, setHighlightsText] = useState('');
  const [keywordsText, setKeywordsText] = useState('');
  const [visibleCharacteristicsText, setVisibleCharacteristicsText] = useState('');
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

    const meta = product.aiMetadata;
    const attrs = product.attributes || {};

    setProductTitleHint(product.name || '');
    setTitle(product.name || '');
    setSeoDescription(product.description || '');
    setRawSupplierInfo(meta?.rawSupplierInfo || '');
    setBrandHint(product.brand || '');
    setSku(product.sku || '');
    setPrice(product.price ? String(product.price) : '');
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
    setSuggestedCategory(product.category || meta?.suggestedCategory || '');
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

    const reservedAttrKeys = new Set(['Cost', 'Condition']);
    const loadedSpecs = Object.entries(attrs)
      .filter(([k]) => !reservedAttrKeys.has(k))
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
    const found = products.find((p) => p.id === editingProductId);
    if (found) {
      loadProductIntoEditor(found);
    }
  }, [editingProductId]);

  const handleResetToNewDraft = () => {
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
    setPreviewImageIdx(0);
    setSku('');
    setPrice('');
    setCost('');
    setStockQuantity('');
    setWeight('');
    setLength('');
    setWidth('');
    setHeight('');
    setCatalogStatus('ready');
    setTitle('');
    setSeoDescription('');
    setSuggestedCategory('');
    setKeyFeaturesText('');
    setHighlightsText('');
    setKeywordsText('');
    setVisibleCharacteristicsText('');
    setSpecs([]);
    setVariants([]);
    setMissingQuestions([]);
    setMissingAnswers({});
    setMarketplaceAdaptation(null);
    setAdaptedBulletsText('');
    setAdaptedTagsText('');
    setConfirmedAccurate(false);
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
      setSeoDescription(result.seoDescription);
      setSuggestedCategory(result.suggestedCategory);
      setKeyFeaturesText(result.keyFeatures.join('\n'));
      setHighlightsText(result.highlights.join('\n'));
      setKeywordsText(result.searchKeywords.join(', '));
      setVisibleCharacteristicsText((result.visibleCharacteristics || []).join('\n'));
      setSpecs(result.specifications);
      setMissingQuestions(result.missingInfoQuestions);
      setMissingAnswers({});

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
      setSavedNotice({
        message:
          source === 'auto'
            ? 'Image uploaded and analyzed successfully. Review the generated title, description, and specs below, then save to catalog.'
            : `AI Analysis Complete. Generated title, description, visible characteristics, and alt text from ${urlsToAnalyze.length > 0 ? `${urlsToAnalyze.length} image(s)` : 'product details'}. Review and confirm below.`,
        productId: '',
      });

      await logActivity(user.uid, {
        action:
          source === 'auto'
            ? 'Generated AI Product Listing via Auto-Upload'
            : 'Generated AI Product Listing',
        entityType: 'ai',
        entityName: result.title,
        status: 'info',
        details: `Language: ${effectiveLanguage}. Store: ${selectedStore ? selectedStore.displayName : 'Universal'}. Analyzed ${urlsToAnalyze.length} image(s); flagged ${result.missingInfoQuestions.length} confirmation item(s).`,
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : source === 'auto'
            ? 'AI image analysis failed.'
            : 'Gemini AI product analysis failed.';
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
            firstFailure =
              fileErr instanceof Error ? fileErr.message : `Failed to upload "${file.name}".`;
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

  const handleRemoveImage = (index: number) => {
    setImageUrls((prev) => prev.filter((_, i) => i !== index));
    setImageAltTexts((prev) => prev.filter((_, i) => i !== index));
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
      setError(err instanceof Error ? err.message : 'Failed to adapt listing for selected store.');
    } finally {
      setAdapting(false);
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
    if (!user || saving) return null;

    const finalTitle = (title.trim() || productTitleHint.trim()).slice(0, 200);
    if (!finalTitle) {
      setError('Enter a product title before saving to your catalog.');
      return null;
    }

    if (!confirmedAccurate) {
      setError(
        'Please confirm that specifications, materials, and missing-information fields are accurate before saving.'
      );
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
      for (const q of missingQuestions) {
        const ans = missingAnswers[q.field]?.trim();
        if (ans) {
          attributes[q.field] = ans;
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

      const productPayload: Omit<UniversalProduct, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'> = {
        name: finalTitle,
        description: seoDescription.trim() || rawSupplierInfo.trim(),
        images: imageUrls.slice(0, 10),
        brand: brandHint.trim() || String(attributes.Brand || attributes.brand || ''),
        sku: finalSku.slice(0, 80),
        price: Math.max(0, Number(price) || 0),
        currency,
        stockQuantity: Math.max(0, Math.floor(Number(stockQuantity) || 0)),
        weight: Math.max(0, Number(weight) || 0),
        dimensions: {
          length: Math.max(0, Number(length) || 0),
          width: Math.max(0, Number(width) || 0),
          height: Math.max(0, Number(height) || 0),
          unit: 'cm' as const,
        },
        category: suggestedCategory.trim() || 'General Merchandise',
        attributes,
        variants: variants.slice(0, 30),
        aiMetadata: {
          keyFeatures,
          searchKeywords,
          highlights,
          suggestedCategory: suggestedCategory.trim() || 'General Merchandise',
          missingInfoQuestions: missingQuestions.map((q) => ({
            field: q.field || '',
            question: q.question || '',
            reason: q.reason || '',
            confirmedAnswer: missingAnswers[q.field] || '',
          })),
          missingInfoConfirmed: true,
          generatedAt: new Date().toISOString(),
          language: effectiveLanguage,
          rawSupplierInfo: rawSupplierInfo.trim(),
          visibleCharacteristics,
          imageAltTexts: imageUrls.map((url, idx) => ({
            imageRef: url,
            altText: (imageAltTexts[idx] || '').trim(),
          })),
          ...(selectedStore?.id ? { targetStoreId: selectedStore.id } : {}),
          ...(adaptedPayload ? { marketplaceAdaptation: adaptedPayload } : {}),
        },
        status: catalogStatus,
      };

      let savedId = activeProductId;
      if (savedId) {
        await updateProductDocument(savedId, productPayload);
        await logActivity(user.uid, {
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
      } else {
        savedId = await createProductDocument(user.uid, productPayload);
        setActiveProductId(savedId);
        onSelectEditingProduct?.(savedId);
        await logActivity(user.uid, {
          action: 'Saved AI Product to Universal Catalog',
          entityType: 'product',
          entityName: productPayload.name,
          status: 'success',
          details: `SKU ${productPayload.sku} saved (${effectiveLanguage}) with user-confirmed specifications.`,
        });
        setSavedNotice({
          message: 'Product saved to Universal Catalog and ready for marketplace listing.',
          productId: savedId,
        });
      }

      return savedId;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save product.');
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

          {/* Optional Brand, Condition, SKU, Pricing, Inventory */}
          <div className="pt-3 border-t border-slate-100 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Brand (Optional)
                </label>
                <input
                  type="text"
                  value={brandHint}
                  onChange={(e) => setBrandHint(e.target.value)}
                  placeholder="Leave blank if unbranded"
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
                  SKU (Optional)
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
                  Quantity (Optional)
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
                  Price (Optional)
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
                  Weight kg (Optional)
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={weight}
                  onChange={(e) => setWeight(e.target.value)}
                  placeholder="0.0"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Package Dimensions L × W × H cm (Optional)
              </label>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={length}
                  onChange={(e) => setLength(e.target.value)}
                  placeholder="Length"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={width}
                  onChange={(e) => setWidth(e.target.value)}
                  placeholder="Width"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  value={height}
                  onChange={(e) => setHeight(e.target.value)}
                  placeholder="Height"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                />
              </div>
            </div>
          </div>

          {/* Image Upload + Alt Text */}
          <div className="pt-3 border-t border-slate-100 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-700">
                Product Images ({imageUrls.length} / 6)
              </span>
              <span className="text-xs text-slate-400">JPEG, PNG, WebP</span>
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
                  Up to 8 MB each (larger images auto-compressed)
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

          <form onSubmit={(e) => void handleSaveSubmit(e)} className="space-y-5">
            {rightTab === 'editor' ? (
              <>
                {/* Missing Info Confirmation Panel */}
                {missingQuestions.length > 0 && (
                  <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg space-y-3">
                    <div className="flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                      <div>
                        <h3 className="text-xs font-semibold text-amber-900">
                          Missing or Unverified Information ({missingQuestions.length})
                        </h3>
                        <p className="text-xs text-amber-800 mt-0.5">
                          AI did not assume or invent unverified specs. Confirm any known details
                          below or leave blank if not applicable:
                        </p>
                      </div>
                    </div>
                    <div className="space-y-2.5">
                      {missingQuestions.map((q) => (
                        <div
                          key={q.field}
                          className="bg-white border border-amber-200/80 rounded-lg p-3"
                        >
                          <div className="text-xs font-medium text-slate-900">{q.question}</div>
                          <div className="text-xs text-slate-500 mt-0.5">{q.reason}</div>
                          <input
                            type="text"
                            value={missingAnswers[q.field] || ''}
                            onChange={(e) =>
                              setMissingAnswers((prev) => ({
                                ...prev,
                                [q.field]: e.target.value,
                              }))
                            }
                            placeholder={`Confirmed ${q.field} (leave blank if unknown)`}
                            className="mt-2 w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-md"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Universal Title & Category */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Universal SEO Product Title <span className="text-red-600">*</span>
                    </label>
                    <input
                      type="text"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="Enter or generate SEO product title..."
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Suggested Category
                    </label>
                    <input
                      type="text"
                      value={suggestedCategory}
                      onChange={(e) => setSuggestedCategory(e.target.value)}
                      placeholder="e.g., Electronics > Audio"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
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
                            {spec.source === 'visual' ? 'Observed' : 'User'}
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
                      {effectiveLanguage} · {suggestedCategory || 'Uncategorized'}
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
              <label className="flex items-start gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmedAccurate}
                  onChange={(e) => setConfirmedAccurate(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <span className="text-xs text-slate-700 leading-relaxed">
                  I confirm all product specifications, materials, image alt text, and claims above
                  are accurate. Saving writes only to my catalog and does not auto-publish to any
                  marketplace.
                </span>
              </label>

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
                    disabled={saving || !confirmedAccurate}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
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
                    disabled={saving || !confirmedAccurate}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
                  >
                    <span>Save & Open in Listing Workflow</span>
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

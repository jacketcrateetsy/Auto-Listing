import type { MarketplaceAttribute, ProductDimensions, UniversalProduct } from '../types/domain';

export const DANGEROUS_GOODS_FLAGS = ['Battery', 'Flammable', 'Liquid'] as const;
export type DangerousGoodsFlag = (typeof DANGEROUS_GOODS_FLAGS)[number];

export const DANGEROUS_GOODS_LABELS: Record<DangerousGoodsFlag, string> = {
  Battery: 'Contains battery',
  Flammable: 'Contains flammables',
  Liquid: 'Contains liquid',
};

/**
 * Keys stored inside `product.attributes` by the app / Daraz listing form that must
 * NOT be dumped directly as raw Daraz XML tags inside `<Attributes>`.
 */
export const INTERNAL_PRODUCT_ATTRIBUTE_KEYS = new Set([
  'Cost',
  'Condition',
  'urduName',
  'buyerPromotionImage',
  'videoUrl',
  'specialPrice',
  'productVolume',
  'dangerousGoods',
]);

export interface DarazListingFieldValues {
  title: string;
  urduName: string;
  brand: string;
  price: number;
  specialPrice: number;
  stock: number;
  sellerSku: string;
  productVolume: string;
  description: string;
  highlights: string[];
  packageWeight: number;
  packageLength: number;
  packageWidth: number;
  packageHeight: number;
  dimensionUnit: ProductDimensions['unit'];
  dangerousGoods: string;
  buyerPromotionImage: string;
  videoUrl: string;
  images: string[];
}

export function normalizeDangerousGoods(raw: unknown): string {
  if (typeof raw !== 'string') return 'None';
  const trimmed = raw.trim();
  if (!trimmed || /^none$/i.test(trimmed)) return 'None';
  const lower = trimmed.toLowerCase();
  const picked: DangerousGoodsFlag[] = [];
  if (lower.includes('battery') || lower.includes('batteries')) picked.push('Battery');
  if (lower.includes('flammable')) picked.push('Flammable');
  if (lower.includes('liquid')) picked.push('Liquid');
  if (picked.length === 0) return 'None';
  return picked.join(',');
}

export function parseDangerousGoodsFlags(raw: unknown): DangerousGoodsFlag[] {
  const normalized = normalizeDangerousGoods(raw);
  if (normalized === 'None') return [];
  return normalized
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is DangerousGoodsFlag =>
      (DANGEROUS_GOODS_FLAGS as readonly string[]).includes(s)
    );
}

export function formatDangerousGoodsDisplay(raw: unknown): string {
  const flags = parseDangerousGoodsFlags(raw);
  if (flags.length === 0) return 'None';
  return flags.map((f) => DANGEROUS_GOODS_LABELS[f]).join(', ');
}

export function computePackageVolumeLabel(length: number, width: number, height: number): string {
  if (!Number.isFinite(length) || !Number.isFinite(width) || !Number.isFinite(height)) return '';
  if (length <= 0 || width <= 0 || height <= 0) return '';
  const cm3 = Math.round(length * width * height * 100) / 100;
  return `${cm3} cm³`;
}

export function toCm(value: unknown, unit: ProductDimensions['unit'] | undefined): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (unit === 'in') return Math.round(num * 2.54 * 100) / 100;
  if (unit === 'mm') return Math.round((num / 10) * 100) / 100;
  return Math.round(num * 100) / 100;
}

export function extractDarazProductFields(product: UniversalProduct): DarazListingFieldValues {
  const attrs = product.attributes || {};
  const meta = product.aiMetadata;
  const rawSpecial =
    attrs.specialPrice !== undefined && attrs.specialPrice !== ''
      ? Number(attrs.specialPrice)
      : Number(meta?.specialPrice || 0);
  const unit = product.dimensions?.unit || 'cm';

  const firstNonEmpty = (...values: unknown[]): string => {
    for (const v of values) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  const images = Array.isArray(product.images)
    ? product.images.map((u) => (typeof u === 'string' ? u.trim() : '')).filter(Boolean)
    : [];

  return {
    title: product.name || '',
    urduName: firstNonEmpty(attrs.urduName, meta?.urduName),
    brand: (product.brand || '').trim(),
    price: Number(product.price) || 0,
    specialPrice: Number.isFinite(rawSpecial) && rawSpecial > 0 ? rawSpecial : 0,
    stock: Math.max(0, Math.floor(Number(product.stockQuantity) || 0)),
    sellerSku: (product.sku || '').trim(),
    productVolume: firstNonEmpty(attrs.productVolume, meta?.productVolume),
    description: (product.description || '').trim(),
    highlights: Array.isArray(meta?.highlights) ? meta.highlights.filter(Boolean) : [],
    packageWeight: Math.max(0, Number(product.weight) || 0),
    packageLength: Math.max(0, toCm(product.dimensions?.length, unit)),
    packageWidth: Math.max(0, toCm(product.dimensions?.width, unit)),
    packageHeight: Math.max(0, toCm(product.dimensions?.height, unit)),
    dimensionUnit: 'cm',
    dangerousGoods: normalizeDangerousGoods(
      firstNonEmpty(attrs.dangerousGoods, meta?.dangerousGoods) || 'None'
    ),
    buyerPromotionImage: firstNonEmpty(
      attrs.buyerPromotionImage,
      meta?.buyerPromotionImage,
      images[0]
    ),
    videoUrl: firstNonEmpty(attrs.videoUrl, meta?.videoUrl),
    images,
  };
}

export function isDarazSupportedImageRef(ref: string): boolean {
  const trimmed = (ref || '').trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/media/')) {
    return trimmed.endsWith('.jpg') || trimmed.endsWith('.jpeg') || trimmed.endsWith('.png');
  }
  return trimmed.startsWith('https://');
}

const SAFE_UPLOADED_VIDEO_REF_RE =
  /^\/api\/media\/[a-zA-Z0-9_-]{1,128}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\.(?:mp4|webm|mov|m4v)$/i;

export function isValidProductVideoRef(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/api/media/')) {
    return !trimmed.includes('..') && SAFE_UPLOADED_VIDEO_REF_RE.test(trimmed);
  }
  return /^https?:\/\//i.test(trimmed);
}

export interface DarazValidationInput {
  title: string;
  mappedCategoryId: string;
  brand: string;
  requireExplicitBrand?: boolean;
  price: number;
  specialPrice?: number;
  stock: number;
  sellerSku: string;
  variantSkus?: string[];
  description: string;
  images: string[];
  packageWeight: number;
  packageLength: number;
  packageWidth: number;
  packageHeight: number;
  dimensionUnit?: ProductDimensions['unit'];
  dangerousGoods?: string;
  requireDangerousGoods?: boolean;
  videoUrl?: string;
  attributes?: MarketplaceAttribute[];
  mappedAttributes?: Record<string, string | number | boolean>;
  enforceImageFormat?: boolean;
}

/**
 * Validates all required Daraz listing fields so neither the UI Publish button
 * nor the live Daraz adapter submits an incomplete payload.
 */
export function validateDarazListingFields(input: DarazValidationInput): string[] {
  const errors: string[] = [];

  if (!input.title || !input.title.trim()) {
    errors.push('Product Name is required.');
  }
  if (!input.mappedCategoryId || !input.mappedCategoryId.trim()) {
    errors.push('Category is required (select from the Daraz category dropdown).');
  }
  if (input.requireExplicitBrand !== false && (!input.brand || !input.brand.trim())) {
    errors.push('Brand is required (enter a brand name or "No Brand").');
  }
  if (!Number.isFinite(input.price) || input.price <= 0) {
    errors.push('Price must be greater than 0.');
  }
  if (
    input.specialPrice !== undefined &&
    input.specialPrice !== 0 &&
    (!Number.isFinite(input.specialPrice) || input.specialPrice < 0 || input.specialPrice >= input.price)
  ) {
    errors.push('Special Price must be greater than 0 and lower than the regular Price.');
  }
  if (!Number.isFinite(input.stock) || input.stock < 0 || !Number.isInteger(input.stock)) {
    errors.push('Stock must be a whole number (0 or higher).');
  }

  const variants = Array.isArray(input.variantSkus) ? input.variantSkus : [];
  if (variants.length > 0) {
    if (variants.some((s) => !s || !s.trim())) {
      errors.push('Seller SKU is required for every product variation.');
    }
  } else if (!input.sellerSku || !input.sellerSku.trim()) {
    errors.push('Seller SKU is required.');
  }

  if (!input.description || !input.description.trim()) {
    errors.push('Product Description is required.');
  }

  const validImages = Array.isArray(input.images)
    ? input.images.map((i) => (typeof i === 'string' ? i.trim() : '')).filter(Boolean)
    : [];
  if (validImages.length === 0) {
    errors.push('At least 1 Product Image is required.');
  } else if (input.enforceImageFormat) {
    const unsupported = validImages.filter((ref) => !isDarazSupportedImageRef(ref));
    if (unsupported.length > 0) {
      errors.push('Daraz live publish requires JPEG or PNG images (re-upload WebP/GIF photos to convert automatically).');
    }
  }

  if (!Number.isFinite(input.packageWeight) || input.packageWeight <= 0) {
    errors.push('Package Weight (kg) is required and must be greater than 0.');
  }

  const unit = input.dimensionUnit || 'cm';
  const lengthCm = toCm(input.packageLength, unit);
  const widthCm = toCm(input.packageWidth, unit);
  const heightCm = toCm(input.packageHeight, unit);
  if (lengthCm <= 0) {
    errors.push('Package Length (cm) is required and must be greater than 0.');
  }
  if (widthCm <= 0) {
    errors.push('Package Width (cm) is required and must be greater than 0.');
  }
  if (heightCm <= 0) {
    errors.push('Package Height (cm) is required and must be greater than 0.');
  }

  if (input.requireDangerousGoods && (!input.dangerousGoods || !input.dangerousGoods.trim())) {
    errors.push('Dangerous Goods selection is required (choose None or applicable hazard).');
  }

  if (input.videoUrl && input.videoUrl.trim() && !isValidProductVideoRef(input.videoUrl)) {
    errors.push('Product video must be an uploaded MP4, WebM, or MOV file (or leave blank).');
  }

  if (Array.isArray(input.attributes) && input.mappedAttributes) {
    for (const attr of input.attributes) {
      if (!attr.required) continue;
      // Handled directly by dedicated form fields above
      const lowerName = attr.name.trim().toLowerCase();
      if (['name', 'description', 'short_description', 'brand', 'sellersku', 'price', 'quantity', 'special_price'].includes(lowerName)) continue;
      if (/^package_(weight|length|width|height)$/.test(lowerName)) continue;
      const val = input.mappedAttributes[attr.name];
      if (val === undefined || val === null || String(val).trim() === '') {
        errors.push(`Required Daraz attribute missing: ${attr.label}`);
      }
    }
  }

  return errors;
}

/**
 * Formats an array of short highlights into clean bullet HTML suitable for Daraz `short_description`.
 */
export function buildHighlightsHtml(highlights: string[]): string {
  const clean = highlights
    .map((h) => h.replace(/^[•\-*]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 10);
  if (clean.length === 0) return '';
  return `<ul>${clean.map((item) => `<li>${item}</li>`).join('')}</ul>`;
}

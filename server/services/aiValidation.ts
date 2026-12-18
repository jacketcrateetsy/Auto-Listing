import { parseMediaRef, parseOwnedMediaRef } from './mediaStorage.ts';

export const MAX_ANALYZE_IMAGES = 6;
export const MAX_BULK_ENRICH_ITEMS = 20;
export const BULK_ITEM_TIMEOUT_MS = 20_000;
export const BULK_TOTAL_BUDGET_MS = 120_000;

export interface ValidationFailure {
  ok: false;
  status: number;
  error: string;
}

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number
): ValidationResult<string | undefined> {
  const val = obj[key];
  if (val === undefined || val === null) {
    return { ok: true, value: undefined };
  }
  if (typeof val !== 'string') {
    return { ok: false, status: 400, error: `Field "${key}" must be a string.` };
  }
  if (val.length > maxLen) {
    return { ok: false, status: 400, error: `Field "${key}" exceeds maximum length of ${maxLen} characters.` };
  }
  return { ok: true, value: val };
}

function readOptionalFiniteNumber(
  obj: Record<string, unknown>,
  key: string,
  min = 0
): ValidationResult<number | undefined> {
  const val = obj[key];
  if (val === undefined || val === null) {
    return { ok: true, value: undefined };
  }
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return { ok: false, status: 400, error: `Field "${key}" must be a finite number.` };
  }
  if (val < min) {
    return { ok: false, status: 400, error: `Field "${key}" must be at least ${min}.` };
  }
  return { ok: true, value: val };
}

function readOptionalStringArray(
  obj: Record<string, unknown>,
  key: string,
  maxItems: number,
  maxItemLen: number
): ValidationResult<string[]> {
  const val = obj[key];
  if (val === undefined || val === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(val)) {
    return { ok: false, status: 400, error: `Field "${key}" must be an array.` };
  }
  if (val.length > maxItems) {
    return { ok: false, status: 400, error: `Field "${key}" allows at most ${maxItems} items.` };
  }
  const out: string[] = [];
  for (let i = 0; i < val.length; i++) {
    if (typeof val[i] !== 'string') {
      return { ok: false, status: 400, error: `Field "${key}[${i}]" must be a string.` };
    }
    if ((val[i] as string).length > maxItemLen) {
      return {
        ok: false,
        status: 400,
        error: `Field "${key}[${i}]" exceeds maximum length of ${maxItemLen} characters.`,
      };
    }
    out.push(val[i] as string);
  }
  return { ok: true, value: out };
}

function readScalarRecord(
  value: unknown,
  label: string,
  maxKeys: number,
  maxValueLen: number
): ValidationResult<Record<string, string | number | boolean>> {
  if (value === undefined || value === null) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(value)) {
    return { ok: false, status: 400, error: `Field "${label}" must be an object.` };
  }
  const entries = Object.entries(value);
  if (entries.length > maxKeys) {
    return { ok: false, status: 400, error: `Field "${label}" allows at most ${maxKeys} entries.` };
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of entries) {
    if (k.length === 0 || k.length > 80) {
      return { ok: false, status: 400, error: `Attribute key in "${label}" must be 1 to 80 characters.` };
    }
    if (typeof v === 'string') {
      if (v.length > maxValueLen) {
        return {
          ok: false,
          status: 400,
          error: `Attribute "${k}" in "${label}" exceeds maximum length of ${maxValueLen} characters.`,
        };
      }
      out[k] = v;
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        return { ok: false, status: 400, error: `Attribute "${k}" in "${label}" must be a finite number.` };
      }
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else {
      return {
        ok: false,
        status: 400,
        error: `Attribute "${k}" in "${label}" must be a string, number, or boolean.`,
      };
    }
  }
  return { ok: true, value: out };
}

export interface ValidatedAnalyzeProductBody {
  imageRefs: string[];
  productTitleHint?: string;
  rawSupplierInfo?: string;
  userNotes?: string;
  brandHint?: string;
  condition?: string;
  sku?: string;
  price?: number;
  cost?: number;
  stockQuantity?: number;
  currency?: string;
  language?: string;
  storeId?: string;
  targetMarketplaceHint?: string;
}

export function validateAnalyzeProductBody(
  body: unknown,
  uid: string
): ValidationResult<ValidatedAnalyzeProductBody> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  let imageRefs: string[] = [];
  if (body.imageRefs !== undefined) {
    if (!Array.isArray(body.imageRefs)) {
      return { ok: false, status: 400, error: 'Field "imageRefs" must be an array.' };
    }
    if (body.imageRefs.length > MAX_ANALYZE_IMAGES) {
      return {
        ok: false,
        status: 400,
        error: `At most ${MAX_ANALYZE_IMAGES} images can be analyzed per request.`,
      };
    }
    for (let i = 0; i < body.imageRefs.length; i++) {
      const ref = body.imageRefs[i];
      if (typeof ref !== 'string' || !ref.trim()) {
        return { ok: false, status: 400, error: `imageRefs[${i}] must be a non-empty string.` };
      }
      const trimmed = ref.trim();
      if (trimmed.startsWith('/api/media/')) {
        const parsed = parseMediaRef(trimmed);
        if (!parsed) {
          return { ok: false, status: 400, error: `imageRefs[${i}] is not a valid media reference.` };
        }
        if (!parseOwnedMediaRef(trimmed, uid)) {
          return {
            ok: false,
            status: 403,
            error: "Forbidden: Cannot access another user's uploaded image.",
          };
        }
      } else if (!trimmed.startsWith('data:image/')) {
        return {
          ok: false,
          status: 400,
          error: `imageRefs[${i}] must be an uploaded media reference or base64 image data URL.`,
        };
      } else if (trimmed.length > 12 * 1024 * 1024) {
        return { ok: false, status: 400, error: `imageRefs[${i}] exceeds maximum allowed image size.` };
      }
      imageRefs.push(trimmed);
    }
  }

  const productTitleHint = readOptionalString(body, 'productTitleHint', 300);
  if (!productTitleHint.ok) return productTitleHint;
  const rawSupplierInfo = readOptionalString(body, 'rawSupplierInfo', 8000);
  if (!rawSupplierInfo.ok) return rawSupplierInfo;
  const userNotes = readOptionalString(body, 'userNotes', 4000);
  if (!userNotes.ok) return userNotes;
  const brandHint = readOptionalString(body, 'brandHint', 120);
  if (!brandHint.ok) return brandHint;
  const condition = readOptionalString(body, 'condition', 60);
  if (!condition.ok) return condition;
  const sku = readOptionalString(body, 'sku', 80);
  if (!sku.ok) return sku;
  const currency = readOptionalString(body, 'currency', 10);
  if (!currency.ok) return currency;
  const language = readOptionalString(body, 'language', 60);
  if (!language.ok) return language;
  const storeId = readOptionalString(body, 'storeId', 128);
  if (!storeId.ok) return storeId;
  const targetMarketplaceHint = readOptionalString(body, 'targetMarketplaceHint', 120);
  if (!targetMarketplaceHint.ok) return targetMarketplaceHint;

  const price = readOptionalFiniteNumber(body, 'price', 0);
  if (!price.ok) return price;
  const cost = readOptionalFiniteNumber(body, 'cost', 0);
  if (!cost.ok) return cost;
  const stockQuantity = readOptionalFiniteNumber(body, 'stockQuantity', 0);
  if (!stockQuantity.ok) return stockQuantity;

  const hasText = Boolean(
    productTitleHint.value?.trim() || rawSupplierInfo.value?.trim() || userNotes.value?.trim()
  );
  if (imageRefs.length === 0 && !hasText) {
    return {
      ok: false,
      status: 400,
      error: 'Provide at least one product image, a basic product title, or raw supplier description for AI analysis.',
    };
  }

  return {
    ok: true,
    value: {
      imageRefs,
      productTitleHint: productTitleHint.value,
      rawSupplierInfo: rawSupplierInfo.value,
      userNotes: userNotes.value,
      brandHint: brandHint.value,
      condition: condition.value,
      sku: sku.value,
      price: price.value,
      cost: cost.value,
      stockQuantity: stockQuantity.value,
      currency: currency.value,
      language: language.value,
      storeId: storeId.value,
      targetMarketplaceHint: targetMarketplaceHint.value,
    },
  };
}

export interface ValidatedAdaptListingBody {
  storeId?: string;
  language?: string;
  draft: {
    title: string;
    seoDescription: string;
    keyFeatures: string[];
    highlights: string[];
    searchKeywords: string[];
    specifications: Array<{ key: string; value: string }>;
    brand?: string;
    condition?: string;
  };
}

export function validateAdaptListingBody(body: unknown): ValidationResult<ValidatedAdaptListingBody> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  const storeId = readOptionalString(body, 'storeId', 128);
  if (!storeId.ok) return storeId;
  const language = readOptionalString(body, 'language', 60);
  if (!language.ok) return language;

  if (!isPlainObject(body.draft)) {
    return { ok: false, status: 400, error: 'Field "draft" must be an object.' };
  }
  const title = readOptionalString(body.draft, 'title', 300);
  if (!title.ok) return title;
  const seoDescription = readOptionalString(body.draft, 'seoDescription', 10_000);
  if (!seoDescription.ok) return seoDescription;
  const brand = readOptionalString(body.draft, 'brand', 120);
  if (!brand.ok) return brand;
  const condition = readOptionalString(body.draft, 'condition', 60);
  if (!condition.ok) return condition;

  if (!title.value?.trim() && !seoDescription.value?.trim()) {
    return { ok: false, status: 400, error: 'Provide a product title or description to adapt for a marketplace.' };
  }

  const keyFeatures = readOptionalStringArray(body.draft, 'keyFeatures', 20, 500);
  if (!keyFeatures.ok) return keyFeatures;
  const highlights = readOptionalStringArray(body.draft, 'highlights', 20, 500);
  if (!highlights.ok) return highlights;
  const searchKeywords = readOptionalStringArray(body.draft, 'searchKeywords', 30, 100);
  if (!searchKeywords.ok) return searchKeywords;

  const specifications: Array<{ key: string; value: string }> = [];
  if (body.draft.specifications !== undefined) {
    if (!Array.isArray(body.draft.specifications)) {
      return { ok: false, status: 400, error: 'Field "draft.specifications" must be an array.' };
    }
    if (body.draft.specifications.length > 50) {
      return { ok: false, status: 400, error: 'Field "draft.specifications" allows at most 50 entries.' };
    }
    for (let i = 0; i < body.draft.specifications.length; i++) {
      const spec = body.draft.specifications[i];
      if (!isPlainObject(spec) || typeof spec.key !== 'string' || typeof spec.value !== 'string') {
        return { ok: false, status: 400, error: `draft.specifications[${i}] must have string key and value.` };
      }
      if (spec.key.length > 100 || spec.value.length > 500) {
        return { ok: false, status: 400, error: `draft.specifications[${i}] exceeds allowed length.` };
      }
      specifications.push({ key: spec.key, value: spec.value });
    }
  }

  return {
    ok: true,
    value: {
      storeId: storeId.value,
      language: language.value,
      draft: {
        title: title.value?.trim() || 'Untitled Product',
        seoDescription: seoDescription.value?.trim() || '',
        keyFeatures: keyFeatures.value,
        highlights: highlights.value,
        searchKeywords: searchKeywords.value,
        specifications,
        brand: brand.value,
        condition: condition.value,
      },
    },
  };
}

export interface BulkEnrichItemInput {
  sku: string;
  name: string;
  brand?: string;
  category?: string;
  description?: string;
  attributes?: Record<string, string | number | boolean>;
}

export function validateBulkEnrichBody(body: unknown): ValidationResult<{ items: BulkEnrichItemInput[] }> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return { ok: false, status: 400, error: 'Provide at least one product row to enrich.' };
  }
  if (body.items.length > MAX_BULK_ENRICH_ITEMS) {
    return {
      ok: false,
      status: 400,
      error: `Bulk enrichment accepts at most ${MAX_BULK_ENRICH_ITEMS} items per request (received ${body.items.length}). Split into smaller batches.`,
    };
  }

  const items: BulkEnrichItemInput[] = [];
  for (let i = 0; i < body.items.length; i++) {
    const raw = body.items[i];
    if (!isPlainObject(raw)) {
      return { ok: false, status: 400, error: `items[${i}] must be an object.` };
    }
    const sku = readOptionalString(raw, 'sku', 80);
    if (!sku.ok) return { ok: false, status: 400, error: `items[${i}].${sku.error}` };
    if (!sku.value || !sku.value.trim()) {
      return { ok: false, status: 400, error: `items[${i}].sku must be a non-empty string.` };
    }
    const name = readOptionalString(raw, 'name', 200);
    if (!name.ok) return { ok: false, status: 400, error: `items[${i}].${name.error}` };
    if (!name.value || !name.value.trim()) {
      return { ok: false, status: 400, error: `items[${i}].name must be a non-empty string.` };
    }
    const brand = readOptionalString(raw, 'brand', 120);
    if (!brand.ok) return { ok: false, status: 400, error: `items[${i}].${brand.error}` };
    const category = readOptionalString(raw, 'category', 200);
    if (!category.ok) return { ok: false, status: 400, error: `items[${i}].${category.error}` };
    const description = readOptionalString(raw, 'description', 5000);
    if (!description.ok) return { ok: false, status: 400, error: `items[${i}].${description.error}` };
    const attributes = readScalarRecord(raw.attributes, `items[${i}].attributes`, 30, 500);
    if (!attributes.ok) return attributes;

    items.push({
      sku: sku.value.trim(),
      name: name.value.trim(),
      brand: brand.value?.trim() || undefined,
      category: category.value?.trim() || undefined,
      description: description.value?.trim() || undefined,
      attributes: Object.keys(attributes.value).length > 0 ? attributes.value : undefined,
    });
  }

  return { ok: true, value: { items } };
}

export function validateCredentialUpdateBody(body: unknown): ValidationResult<{
  appSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  webhookSecret?: string;
  customHeaderName?: string;
  customHeaderValue?: string;
  mergeExisting: boolean;
}> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  const fields = [
    'appSecret',
    'accessToken',
    'refreshToken',
    'webhookSecret',
    'customHeaderName',
    'customHeaderValue',
  ] as const;
  const out: Record<string, string | undefined> = {};
  for (const field of fields) {
    const val = body[field];
    if (val === undefined) continue;
    if (typeof val !== 'string') {
      return { ok: false, status: 400, error: `Field "${field}" must be a string.` };
    }
    if (val.length > 4096) {
      return { ok: false, status: 400, error: `Field "${field}" exceeds maximum allowed length.` };
    }
    out[field] = val;
  }
  if (body.mergeExisting !== undefined && typeof body.mergeExisting !== 'boolean') {
    return { ok: false, status: 400, error: 'Field "mergeExisting" must be a boolean.' };
  }
  return {
    ok: true,
    value: {
      appSecret: out.appSecret,
      accessToken: out.accessToken,
      refreshToken: out.refreshToken,
      webhookSecret: out.webhookSecret,
      customHeaderName: out.customHeaderName,
      customHeaderValue: out.customHeaderValue,
      mergeExisting: body.mergeExisting !== false,
    },
  };
}

export function validatePublishFields(body: unknown): ValidationResult<{
  mappedCategoryId: string;
  mappedCategoryName?: string;
  mappedAttributes: Record<string, string | number | boolean>;
  listingTitle?: string;
  listingPrice?: number;
  listingStock?: number;
  externalListingId?: string;
}> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  const mappedCategoryId = readOptionalString(body, 'mappedCategoryId', 120);
  if (!mappedCategoryId.ok) return mappedCategoryId;
  const mappedCategoryName = readOptionalString(body, 'mappedCategoryName', 300);
  if (!mappedCategoryName.ok) return mappedCategoryName;
  const listingTitle = readOptionalString(body, 'listingTitle', 250);
  if (!listingTitle.ok) return listingTitle;
  const externalListingId = readOptionalString(body, 'externalListingId', 200);
  if (!externalListingId.ok) return externalListingId;
  const listingPrice = readOptionalFiniteNumber(body, 'listingPrice', 0);
  if (!listingPrice.ok) return listingPrice;
  const listingStock = readOptionalFiniteNumber(body, 'listingStock', 0);
  if (!listingStock.ok) return listingStock;
  if (listingStock.value !== undefined && !Number.isInteger(listingStock.value)) {
    return { ok: false, status: 400, error: 'Field "listingStock" must be an integer.' };
  }
  const mappedAttributes = readScalarRecord(body.mappedAttributes, 'mappedAttributes', 100, 1000);
  if (!mappedAttributes.ok) return mappedAttributes;

  return {
    ok: true,
    value: {
      mappedCategoryId: mappedCategoryId.value?.trim() || '',
      mappedCategoryName: mappedCategoryName.value?.trim() || undefined,
      mappedAttributes: mappedAttributes.value,
      listingTitle: listingTitle.value?.trim() || undefined,
      listingPrice: listingPrice.value,
      listingStock: listingStock.value,
      externalListingId: externalListingId.value?.trim() || undefined,
    },
  };
}

function validateOwnedImageRefs(
  rawRefs: unknown,
  uid: string,
  maxItems: number
): ValidationResult<string[]> {
  if (rawRefs === undefined || rawRefs === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(rawRefs)) {
    return { ok: false, status: 400, error: 'Field "imageRefs" must be an array.' };
  }
  const refs: string[] = [];
  for (let i = 0; i < Math.min(rawRefs.length, maxItems); i++) {
    const ref = rawRefs[i];
    if (typeof ref !== 'string' || !ref.trim()) continue;
    const trimmed = ref.trim();
    if (trimmed.startsWith('/api/media/')) {
      if (!parseMediaRef(trimmed)) {
        return { ok: false, status: 400, error: `imageRefs[${i}] is not a valid media reference.` };
      }
      if (!parseOwnedMediaRef(trimmed, uid)) {
        return {
          ok: false,
          status: 403,
          error: "Forbidden: Cannot access another user's uploaded image.",
        };
      }
      refs.push(trimmed);
    } else if (trimmed.startsWith('data:image/') && trimmed.length <= 12 * 1024 * 1024) {
      refs.push(trimmed);
    }
  }
  return { ok: true, value: refs };
}

export interface ValidatedSelectCategoryBody {
  storeId?: string;
  productTitle: string;
  description?: string;
  brand?: string;
  imageRefs: string[];
  candidates: Array<{ id: string; name: string; path: string; leaf: boolean }>;
}

export function validateSelectCategoryBody(
  body: unknown,
  uid: string
): ValidationResult<ValidatedSelectCategoryBody> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  const storeId = readOptionalString(body, 'storeId', 128);
  if (!storeId.ok) return storeId;
  const productTitle = readOptionalString(body, 'productTitle', 300);
  if (!productTitle.ok) return productTitle;
  if (!productTitle.value?.trim()) {
    return { ok: false, status: 400, error: 'productTitle is required to pick a category.' };
  }
  const description = readOptionalString(body, 'description', 4000);
  if (!description.ok) return description;
  const brand = readOptionalString(body, 'brand', 120);
  if (!brand.ok) return brand;

  const imageRefs = validateOwnedImageRefs(body.imageRefs, uid, 1);
  if (!imageRefs.ok) return imageRefs;

  if (!Array.isArray(body.candidates) || body.candidates.length === 0) {
    return { ok: false, status: 400, error: 'Provide at least one candidate category.' };
  }
  if (body.candidates.length > 150) {
    return { ok: false, status: 400, error: 'At most 150 candidate categories are allowed.' };
  }
  const candidates: Array<{ id: string; name: string; path: string; leaf: boolean }> = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < body.candidates.length; i++) {
    const raw = body.candidates[i];
    if (!isPlainObject(raw)) continue;
    const id =
      typeof raw.id === 'string'
        ? raw.id.trim().slice(0, 120)
        : typeof raw.id === 'number' && Number.isFinite(raw.id)
          ? String(raw.id).trim().slice(0, 120)
          : '';
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : '';
    const catPath = typeof raw.path === 'string' ? raw.path.trim().slice(0, 400) : name;
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);
    candidates.push({ id, name, path: catPath, leaf: raw.leaf !== false });
  }
  if (candidates.length === 0) {
    return { ok: false, status: 400, error: 'No valid candidate categories were supplied.' };
  }

  return {
    ok: true,
    value: {
      storeId: storeId.value,
      productTitle: productTitle.value.trim(),
      description: description.value?.trim() || undefined,
      brand: brand.value?.trim() || undefined,
      imageRefs: imageRefs.value,
      candidates,
    },
  };
}

export interface ValidatedFillListingFieldsBody {
  storeId?: string;
  categoryName: string;
  imageRefs: string[];
  product: {
    name: string;
    description: string;
    brand: string;
    sku: string;
    price: number;
    currency: string;
    stockQuantity: number;
    weight: number;
    dimensions: { length: number; width: number; height: number; unit: 'cm' | 'in' | 'mm' };
    attributes: Record<string, string | number | boolean>;
    aiMetadata?: {
      highlights?: string[];
      keyFeatures?: string[];
      visibleCharacteristics?: string[];
      searchKeywords?: string[];
      rawSupplierInfo?: string;
    };
  };
  attributes: Array<{
    name: string;
    label: string;
    required: boolean;
    inputType: 'text' | 'number' | 'select' | 'boolean';
    options?: string[];
  }>;
  existingValues: Record<string, string | number | boolean>;
}

export function validateFillListingFieldsBody(
  body: unknown,
  uid: string
): ValidationResult<ValidatedFillListingFieldsBody> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  const storeId = readOptionalString(body, 'storeId', 128);
  if (!storeId.ok) return storeId;
  const categoryName = readOptionalString(body, 'categoryName', 300);
  if (!categoryName.ok) return categoryName;
  if (!categoryName.value?.trim()) {
    return { ok: false, status: 400, error: 'categoryName is required before filling attributes.' };
  }
  if (!isPlainObject(body.product)) {
    return { ok: false, status: 400, error: 'Field "product" must be an object.' };
  }
  const name = readOptionalString(body.product, 'name', 300);
  if (!name.ok || !name.value?.trim()) {
    return { ok: false, status: 400, error: 'product.name is required.' };
  }
  const description = readOptionalString(body.product, 'description', 10_000);
  if (!description.ok) return description;
  const brand = readOptionalString(body.product, 'brand', 120);
  if (!brand.ok) return brand;
  const sku = readOptionalString(body.product, 'sku', 80);
  if (!sku.ok) return sku;
  const currency = readOptionalString(body.product, 'currency', 10);
  if (!currency.ok) return currency;
  const price = readOptionalFiniteNumber(body.product, 'price', 0);
  if (!price.ok) return price;
  const stockQuantity = readOptionalFiniteNumber(body.product, 'stockQuantity', 0);
  if (!stockQuantity.ok) return stockQuantity;
  const weight = readOptionalFiniteNumber(body.product, 'weight', 0);
  if (!weight.ok) return weight;

  const prodAttrs = readScalarRecord(body.product.attributes, 'product.attributes', 80, 1000);
  if (!prodAttrs.ok) return prodAttrs;
  const existingValues = readScalarRecord(body.existingValues, 'existingValues', 120, 1000);
  if (!existingValues.ok) return existingValues;

  let aiMetadata: ValidatedFillListingFieldsBody['product']['aiMetadata'];
  if (body.product.aiMetadata !== undefined && body.product.aiMetadata !== null) {
    if (!isPlainObject(body.product.aiMetadata)) {
      return { ok: false, status: 400, error: 'Field "product.aiMetadata" must be an object.' };
    }
    const rawMeta = body.product.aiMetadata;
    const highlights = readOptionalStringArray(rawMeta, 'highlights', 20, 400);
    if (!highlights.ok) return highlights;
    const keyFeatures = readOptionalStringArray(rawMeta, 'keyFeatures', 20, 400);
    if (!keyFeatures.ok) return keyFeatures;
    const visibleCharacteristics = readOptionalStringArray(rawMeta, 'visibleCharacteristics', 20, 300);
    if (!visibleCharacteristics.ok) return visibleCharacteristics;
    const searchKeywords = readOptionalStringArray(rawMeta, 'searchKeywords', 30, 120);
    if (!searchKeywords.ok) return searchKeywords;
    const rawSupplierInfo = readOptionalString(rawMeta, 'rawSupplierInfo', 4000);
    if (!rawSupplierInfo.ok) return rawSupplierInfo;
    aiMetadata = {
      ...(highlights.value.length > 0 ? { highlights: highlights.value } : {}),
      ...(keyFeatures.value.length > 0 ? { keyFeatures: keyFeatures.value } : {}),
      ...(visibleCharacteristics.value.length > 0 ? { visibleCharacteristics: visibleCharacteristics.value } : {}),
      ...(searchKeywords.value.length > 0 ? { searchKeywords: searchKeywords.value } : {}),
      ...(rawSupplierInfo.value?.trim() ? { rawSupplierInfo: rawSupplierInfo.value.trim() } : {}),
    };
  }

  const rawDims = isPlainObject(body.product.dimensions) ? body.product.dimensions : {};
  const dimUnit = rawDims.unit === 'in' || rawDims.unit === 'mm' ? rawDims.unit : 'cm';

  const imageRefs = validateOwnedImageRefs(body.imageRefs ?? body.product.images, uid, 4);
  if (!imageRefs.ok) return imageRefs;

  const attributes: ValidatedFillListingFieldsBody['attributes'] = [];
  if (Array.isArray(body.attributes)) {
    for (const raw of body.attributes.slice(0, 100)) {
      if (!isPlainObject(raw)) continue;
      const attrName = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
      if (!attrName) continue;
      const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 150) : attrName;
      const inputType =
        raw.inputType === 'number' || raw.inputType === 'select' || raw.inputType === 'boolean'
          ? raw.inputType
          : 'text';
      const options = Array.isArray(raw.options)
        ? raw.options
            .filter((o): o is string => typeof o === 'string' && o.trim() !== '')
            .map((o) => o.trim().slice(0, 200))
            .slice(0, 500)
        : undefined;
      attributes.push({
        name: attrName,
        label,
        required: Boolean(raw.required),
        inputType,
        ...(options && options.length > 0 ? { options } : {}),
      });
    }
  }

  return {
    ok: true,
    value: {
      storeId: storeId.value,
      categoryName: categoryName.value.trim(),
      imageRefs: imageRefs.value,
      product: {
        name: name.value.trim(),
        description: description.value || '',
        brand: brand.value || '',
        sku: sku.value || '',
        price: price.value ?? 0,
        currency: currency.value || 'PKR',
        stockQuantity: stockQuantity.value ?? 0,
        weight: weight.value ?? 0,
        dimensions: {
          length: Math.max(0, Number(rawDims.length) || 0),
          width: Math.max(0, Number(rawDims.width) || 0),
          height: Math.max(0, Number(rawDims.height) || 0),
          unit: dimUnit,
        },
        attributes: prodAttrs.value,
        ...(aiMetadata ? { aiMetadata } : {}),
      },
      attributes,
      existingValues: existingValues.value,
    },
  };
}

export interface ValidatedRefineSuggestionsBody {
  storeId?: string;
  language?: string;
  mode: 'refine' | 'research';
  imageRefs: string[];
  draft: {
    title: string;
    urduName?: string;
    brand?: string;
    sku?: string;
    condition?: string;
    seoDescription?: string;
    keyFeatures: string[];
    highlights: string[];
    searchKeywords: string[];
    packageWeight?: number;
    packageLength?: number;
    packageWidth?: number;
    packageHeight?: number;
    productVolume?: string;
    dangerousGoods?: string;
    specifications: Array<{ key: string; value: string; source?: string }>;
  };
  missingQuestions: Array<{ field: string; question: string; reason: string }>;
  userAnswers: Record<string, string>;
  additionalSuggestion?: string;
}

export function validateRefineSuggestionsBody(
  body: unknown,
  uid: string
): ValidationResult<ValidatedRefineSuggestionsBody> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const storeId = readOptionalString(body, 'storeId', 128);
  if (!storeId.ok) return storeId;
  const language = readOptionalString(body, 'language', 60);
  if (!language.ok) return language;
  const rawMode = body.mode;
  const mode: 'refine' | 'research' =
    rawMode === undefined || rawMode === null || rawMode === 'refine'
      ? 'refine'
      : rawMode === 'research'
        ? 'research'
        : ('invalid' as 'refine');
  if (mode !== 'refine' && mode !== 'research') {
    return { ok: false, status: 400, error: 'Field "mode" must be either "refine" or "research".' };
  }

  const imageRefs = validateOwnedImageRefs(body.imageRefs, uid, 2);
  if (!imageRefs.ok) return imageRefs;

  const rawDraft = isPlainObject(body.draft) ? body.draft : null;
  if (!rawDraft) {
    return { ok: false, status: 400, error: 'Field "draft" must be an object.' };
  }

  const title = readOptionalString(rawDraft, 'title', 300);
  if (!title.ok) return title;
  const urduName = readOptionalString(rawDraft, 'urduName', 300);
  if (!urduName.ok) return urduName;
  const brand = readOptionalString(rawDraft, 'brand', 120);
  if (!brand.ok) return brand;
  const sku = readOptionalString(rawDraft, 'sku', 80);
  if (!sku.ok) return sku;
  const condition = readOptionalString(rawDraft, 'condition', 60);
  if (!condition.ok) return condition;
  const seoDescription = readOptionalString(rawDraft, 'seoDescription', 10_000);
  if (!seoDescription.ok) return seoDescription;
  const productVolume = readOptionalString(rawDraft, 'productVolume', 120);
  if (!productVolume.ok) return productVolume;
  const dangerousGoods = readOptionalString(rawDraft, 'dangerousGoods', 120);
  if (!dangerousGoods.ok) return dangerousGoods;

  const packageWeight = readOptionalFiniteNumber(rawDraft, 'packageWeight', 0);
  if (!packageWeight.ok) return packageWeight;
  const packageLength = readOptionalFiniteNumber(rawDraft, 'packageLength', 0);
  if (!packageLength.ok) return packageLength;
  const packageWidth = readOptionalFiniteNumber(rawDraft, 'packageWidth', 0);
  if (!packageWidth.ok) return packageWidth;
  const packageHeight = readOptionalFiniteNumber(rawDraft, 'packageHeight', 0);
  if (!packageHeight.ok) return packageHeight;

  const keyFeatures = readOptionalStringArray(rawDraft, 'keyFeatures', 20, 500);
  if (!keyFeatures.ok) return keyFeatures;
  const highlights = readOptionalStringArray(rawDraft, 'highlights', 20, 500);
  if (!highlights.ok) return highlights;
  const searchKeywords = readOptionalStringArray(rawDraft, 'searchKeywords', 30, 100);
  if (!searchKeywords.ok) return searchKeywords;

  const specifications: Array<{ key: string; value: string; source?: string }> = [];
  if (rawDraft.specifications !== undefined) {
    if (!Array.isArray(rawDraft.specifications)) {
      return { ok: false, status: 400, error: 'Field "draft.specifications" must be an array.' };
    }
    if (rawDraft.specifications.length > 50) {
      return { ok: false, status: 400, error: 'Field "draft.specifications" allows at most 50 entries.' };
    }
    for (let i = 0; i < rawDraft.specifications.length; i++) {
      const spec = rawDraft.specifications[i];
      if (!isPlainObject(spec) || typeof spec.key !== 'string' || typeof spec.value !== 'string') {
        return { ok: false, status: 400, error: `draft.specifications[${i}] must have string key and value.` };
      }
      if (spec.key.length > 100 || spec.value.length > 500) {
        return { ok: false, status: 400, error: `draft.specifications[${i}] exceeds allowed length.` };
      }
      const k = spec.key.trim();
      const v = spec.value.trim();
      if (!k || !v) continue;
      specifications.push({
        key: k,
        value: v,
        source: typeof spec.source === 'string' ? spec.source.slice(0, 30) : undefined,
      });
    }
  }

  if (!title.value?.trim() && !seoDescription.value?.trim() && imageRefs.value.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Provide a product title, description, or image before researching or refining suggestions.',
    };
  }

  const missingQuestions: Array<{ field: string; question: string; reason: string }> = [];
  if (body.missingQuestions !== undefined) {
    if (!Array.isArray(body.missingQuestions)) {
      return { ok: false, status: 400, error: 'Field "missingQuestions" must be an array.' };
    }
    for (const rawQ of body.missingQuestions.slice(0, 15)) {
      if (!isPlainObject(rawQ)) continue;
      const field = typeof rawQ.field === 'string' ? rawQ.field.trim().slice(0, 100) : '';
      const question = typeof rawQ.question === 'string' ? rawQ.question.trim().slice(0, 300) : '';
      const reason = typeof rawQ.reason === 'string' ? rawQ.reason.trim().slice(0, 300) : '';
      if (!field || !question) continue;
      missingQuestions.push({ field, question, reason });
    }
  }

  const rawAnswers = body.userAnswers;
  const userAnswers: Record<string, string> = {};
  if (rawAnswers !== undefined && rawAnswers !== null) {
    if (!isPlainObject(rawAnswers)) {
      return { ok: false, status: 400, error: 'Field "userAnswers" must be an object.' };
    }
    const entries = Object.entries(rawAnswers);
    if (entries.length > 20) {
      return { ok: false, status: 400, error: 'Field "userAnswers" allows at most 20 entries.' };
    }
    for (const [k, v] of entries) {
      const cleanKey = k.trim().slice(0, 100);
      if (!cleanKey) continue;
      if (typeof v !== 'string') {
        return { ok: false, status: 400, error: `userAnswers["${cleanKey}"] must be a string.` };
      }
      if (v.length > 1000) {
        return { ok: false, status: 400, error: `userAnswers["${cleanKey}"] exceeds maximum length of 1000 characters.` };
      }
      const trimmedVal = v.trim();
      if (trimmedVal) {
        userAnswers[cleanKey] = trimmedVal;
      }
    }
  }

  const additionalSuggestion = readOptionalString(body, 'additionalSuggestion', 2000);
  if (!additionalSuggestion.ok) return additionalSuggestion;
  const cleanSuggestion = additionalSuggestion.value?.trim() || '';

  if (mode === 'refine' && Object.keys(userAnswers).length === 0 && !cleanSuggestion) {
    return {
      ok: false,
      status: 400,
      error: 'Enter at least one answer or suggestion to refine into SEO-friendly copy.',
    };
  }

  return {
    ok: true,
    value: {
      storeId: storeId.value,
      language: language.value,
      mode,
      imageRefs: imageRefs.value,
      draft: {
        title: title.value?.trim() || '',
        urduName: urduName.value?.trim() || undefined,
        brand: brand.value?.trim() || undefined,
        sku: sku.value?.trim() || undefined,
        condition: condition.value?.trim() || undefined,
        seoDescription: seoDescription.value?.trim() || '',
        keyFeatures: keyFeatures.value,
        highlights: highlights.value,
        searchKeywords: searchKeywords.value,
        packageWeight: packageWeight.value,
        packageLength: packageLength.value,
        packageWidth: packageWidth.value,
        packageHeight: packageHeight.value,
        productVolume: productVolume.value?.trim() || undefined,
        dangerousGoods: dangerousGoods.value?.trim() || undefined,
        specifications,
      },
      missingQuestions,
      userAnswers,
      additionalSuggestion: cleanSuggestion || undefined,
    },
  };
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

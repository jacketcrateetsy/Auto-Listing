import crypto from 'crypto';
import {
  INTERNAL_PRODUCT_ATTRIBUTE_KEYS,
  buildHighlightsHtml,
  validateDarazListingFields,
} from '../../src/lib/darazFields.ts';
import type { MarketplaceAttribute, MarketplaceCategory } from '../../src/types/domain.ts';
import { readOwnedMediaRef } from '../services/mediaStorage.ts';
import { assertSafeExternalUrl, validateExternalApiUrl } from './ssrfGuard.ts';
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

/**
 * Verified against the Alibaba/Lazada/Daraz Open Platform IOP/LazOP SDK (`LazopClient`):
 * - `sign_method` is `"sha256"` (HMAC-SHA256 keyed with App Secret).
 *   Note: Some older `open.daraz.com` snippets reference `hmac` (legacy TOP HMAC-MD5);
 *   verify in Daraz API Explorer once your approved App Key is issued.
 * - Canonical string: `apiPath + sortedKeys.map(k => k + params[k]).join('')`
 *   using ALL non-`sign`, non-binary/file parameters (system + business), sorted by ASCII code point.
 * - Digest encoding: uppercase hexadecimal HMAC-SHA256.
 * - POST requests send all signed non-file parameters as `application/x-www-form-urlencoded`
 *   (or `multipart/form-data` text fields alongside binary file parts) so secrets/tokens
 *   and large XML payloads are not placed in URL query strings.
 */
export const DARAZ_SIGN_METHOD = 'sha256' as const;
export const DARAZ_MAX_IMAGE_UPLOAD_BYTES = 3 * 1024 * 1024; // 3 MB Daraz/IOP upload limit

const DARAZ_ALLOWED_UPLOAD_MIMES = new Set(['image/jpeg', 'image/png']);
const DARAZ_CDN_HOST_SUFFIXES = [
  '.slatic.net',
  '.alicdn.com',
  '.daraz.pk',
  '.daraz.com',
  '.daraz.com.bd',
  '.daraz.lk',
  '.daraz.com.np',
];

export const DARAZ_AUTHORIZE_HOSTS = new Set([
  'api.daraz.pk',
  'api.daraz.com.bd',
  'api.daraz.lk',
  'api.daraz.com.np',
  'api.shop.com.mm',
]);

const RESERVED_PRODUCT_ATTRIBUTE_KEYS = new Set([
  'name',
  'short_description',
  'description',
  'brand',
  'SellerSku',
  'price',
  'quantity',
  'special_price',
  'special_from_date',
  'special_to_date',
  'package_weight',
  'package_length',
  'package_width',
  'package_height',
  ...INTERNAL_PRODUCT_ATTRIBUTE_KEYS,
]);

const DARAZ_CATEGORY_CACHE_TTL_MS = 10 * 60 * 1000;
const DARAZ_CATEGORY_CACHE_MAX_ENTRIES = 20;
const DARAZ_CATEGORY_FETCH_TIMEOUT_MS = 35_000;
const darazCategoryTreeCache = new Map<
  string,
  { expiresAt: number; categories: MarketplaceCategory[] }
>();
const darazCategoryTreeInFlight = new Map<string, Promise<MarketplaceCategory[]>>();

export function clearDarazCategoryCacheForTesting(): void {
  darazCategoryTreeCache.clear();
  darazCategoryTreeInFlight.clear();
}

const CATEGORY_SEARCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'new', 'best', 'pro', 'max', 'plus', 'set',
  'pcs', 'pack', 'original', 'high', 'quality', 'mini', 'super', 'ultra',
  'style', 'type', 'size', 'color', 'colour', 'from', 'your', 'off', 'sale',
  'free', 'price', 'pkr', 'cm', 'mm', 'kg', 'ml', 'gm', 'men', 'women', 'kids',
  'boys', 'girls', 'latest', 'trending', 'imported', 'heavy', 'duty', 'premium',
  'portable', 'multipurpose', 'universal', 'compatible', 'inch', 'pieces',
]);

function stemSimpleToken(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && (token.endsWith('ches') || token.endsWith('shes') || token.endsWith('xes'))) {
    return token.slice(0, -2);
  }
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1);
  }
  return token;
}

/**
 * Token-scored search over flattened Daraz categories so full multi-word product titles
 * return the most relevant leaf categories instead of 0 substring matches.
 */
export function searchDarazCategories(
  pool: MarketplaceCategory[],
  rawQuery: string,
  maxResults = 100
): MarketplaceCategory[] {
  const q = (rawQuery || '').trim().toLowerCase();
  if (!q) return pool.slice(0, maxResults);

  const rawTokens = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const meaningfulTokens = rawTokens.filter((t) => !CATEGORY_SEARCH_STOPWORDS.has(t));
  const tokens = (meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens).slice(0, 12);
  const stemmedTokens = Array.from(new Set(tokens.map(stemSimpleToken)));

  if (tokens.length === 0) return pool.slice(0, maxResults);

  const scored: Array<{ cat: MarketplaceCategory; score: number }> = [];
  for (const cat of pool) {
    const nameLower = cat.name.toLowerCase();
    const pathLower = (cat.path || cat.name).toLowerCase();
    const nameWords = new Set(nameLower.split(/[^a-z0-9]+/).filter(Boolean).map(stemSimpleToken));
    const pathWords = new Set(pathLower.split(/[^a-z0-9]+/).filter(Boolean).map(stemSimpleToken));

    let score = 0;
    if (cat.id.toLowerCase() === q) score += 200;
    if (nameLower === q) score += 160;
    else if (nameLower.includes(q)) score += 100;
    else if (pathLower.includes(q)) score += 65;

    for (const stem of stemmedTokens) {
      if (nameWords.has(stem)) {
        score += 24;
      } else if (nameLower.includes(stem)) {
        score += 14;
      } else if (pathWords.has(stem)) {
        score += 11;
      } else if (pathLower.includes(stem)) {
        score += 5;
      }
    }

    if (score > 0) {
      if (cat.leaf) score += 8;
      scored.push({ cat, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const pathDiff = (a.cat.path || a.cat.name).length - (b.cat.path || b.cat.name).length;
    if (pathDiff !== 0) return pathDiff;
    return a.cat.name.localeCompare(b.cat.name);
  });

  return scored.slice(0, maxResults).map((item) => item.cat);
}

const DARAZ_DEMO_CATEGORIES: MarketplaceCategory[] = [
  { id: '10100401', name: 'Wireless Earbuds & Audio', path: 'TV, Audio / Video, Gaming & Wearables > Audio > Wireless Earbuds', leaf: true },
  { id: '10100852', name: 'Smartwatches & Fitness Trackers', path: 'Electronics Accessories > Wearable Technology > Smartwatches', leaf: true },
  { id: '10200315', name: 'Men Casual Sneakers', path: 'Fashion > Men > Shoes > Sneakers', leaf: true },
  { id: '10300190', name: 'Kitchen Appliances & Kettles', path: 'Home & Living > Kitchen & Dining > Small Kitchen Appliances', leaf: true },
  { id: '10400210', name: 'Skincare Serums & Moisturizers', path: 'Health & Beauty > Skin Care > Face Serum', leaf: true },
  { id: '10500440', name: 'Phone Cases & Chargers', path: 'Mobiles & Tablets > Mobile Accessories > Power Banks & Chargers', leaf: true },
];

const DARAZ_CATEGORY_ATTRIBUTES: Record<string, MarketplaceAttribute[]> = {
  '10100401': [
    { name: 'brand', label: 'Brand', required: true, inputType: 'text', description: 'Official Daraz registered brand or No Brand' },
    { name: 'bluetooth_version', label: 'Bluetooth Version', required: false, inputType: 'select', options: ['5.0', '5.1', '5.2', '5.3', '5.4'] },
    { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'Seller Warranty', 'No Warranty'] },
    { name: 'color_family', label: 'Color Family', required: true, inputType: 'select', options: ['Black', 'White', 'Blue', 'Silver', 'Other'] },
  ],
  '10100852': [
    { name: 'brand', label: 'Brand', required: true, inputType: 'text' },
    { name: 'strap_material', label: 'Strap Material', required: true, inputType: 'select', options: ['Silicone', 'Stainless Steel', 'Leather', 'Nylon'] },
    { name: 'water_resistance', label: 'Waterproof Rating', required: false, inputType: 'text' },
    { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'Seller Warranty', 'No Warranty'] },
  ],
  default: [
    { name: 'brand', label: 'Brand', required: true, inputType: 'text' },
    { name: 'color_family', label: 'Color Family', required: true, inputType: 'select', options: ['Black', 'White', 'Blue', 'Red', 'Multicolor'] },
    { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'Seller Warranty', 'No Warranty'] },
    { name: 'package_contents', label: 'What is in the box', required: true, inputType: 'text' },
  ],
};

interface DarazCategoryNode {
  category_id?: number | string;
  categoryId?: number | string;
  id?: number | string;
  name?: string;
  category_name?: string;
  categoryName?: string;
  enName?: string;
  leaf?: boolean | number | string;
  children?: DarazCategoryNode[];
  subCategories?: DarazCategoryNode[];
  sub_categories?: DarazCategoryNode[];
  child_list?: DarazCategoryNode[];
}

interface DarazApiEnvelope<T = unknown> {
  code?: string | number;
  type?: string;
  message?: string;
  request_id?: string;
  data?: T;
  detail?: Array<{ field?: string; message?: string }>;
}

export interface DarazTokenExchangeResult {
  ok: boolean;
  accessToken?: string;
  refreshToken?: string;
  expiresInSeconds?: number;
  refreshExpiresInSeconds?: number;
  account?: string;
  country?: string;
  errorCode?: string;
  message: string;
}

/**
 * Strips XML 1.0 illegal control characters and escapes the five XML entities.
 */
export function escapeXml(value: unknown): string {
  const str = String(value ?? '').replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g,
    ''
  );
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Validates that a mapped Daraz attribute key is a safe XML element name.
 * Rejects keys starting with "xml" (case-insensitive) or containing whitespace/markup.
 */
export function isValidXmlTagName(tag: string): boolean {
  if (!tag || typeof tag !== 'string') return false;
  if (/^xml/i.test(tag)) return false;
  return /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(tag);
}

function xmlElement(tag: string, value: unknown): string {
  if (!isValidXmlTagName(tag)) {
    throw new Error(`Invalid Daraz XML attribute name: "${tag}".`);
  }
  return `<${tag}>${escapeXml(value)}</${tag}>`;
}

function asciiCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function buildDarazSignatureBase(
  apiPath: string,
  params: Record<string, string | undefined>
): string {
  const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const sortedKeys = Object.keys(params)
    .filter((key) => key !== 'sign' && params[key] !== undefined)
    .sort(asciiCompare);
  const concatenated = sortedKeys.map((key) => `${key}${params[key] as string}`).join('');
  return `${normalizedPath}${concatenated}`;
}

export function signDarazRequest(
  appSecret: string,
  apiPath: string,
  params: Record<string, string | undefined>
): string {
  if (!appSecret) {
    throw new Error('Daraz App Secret is required to sign API requests.');
  }
  const baseString = buildDarazSignatureBase(apiPath, params);
  return crypto
    .createHmac('sha256', Buffer.from(appSecret, 'utf8'))
    .update(Buffer.from(baseString, 'utf8'))
    .digest('hex')
    .toUpperCase();
}

export function isDarazSuccessCode(code: unknown): boolean {
  return code === '0' || code === 0;
}

export function isDarazHostedImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return DARAZ_CDN_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

export function deriveDarazAuthorizeUrl(apiBaseUrl: string): string {
  const parsed = validateExternalApiUrl(apiBaseUrl);
  const host = parsed.hostname.toLowerCase();
  if (parsed.port !== '' || !DARAZ_AUTHORIZE_HOSTS.has(host)) {
    throw new Error(
      `Unsupported Daraz API host "${host}". Use an official regional Daraz API gateway (api.daraz.pk, api.daraz.com.bd, api.daraz.lk, api.daraz.com.np, or api.shop.com.mm).`
    );
  }
  return `https://${host}/oauth/authorize`;
}

export function buildDarazAuthorizeUrl(params: {
  apiBaseUrl: string;
  appKey: string;
  redirectUri: string;
  state: string;
  forceAuth?: boolean;
}): string {
  const appKey = (params.appKey || '').trim();
  const redirectUri = (params.redirectUri || '').trim();
  const state = (params.state || '').trim();
  if (!appKey) {
    throw new Error('Daraz App Key is required to build the authorization URL.');
  }
  if (!state) {
    throw new Error('OAuth state parameter is required to build the authorization URL.');
  }
  let parsedRedirect: URL;
  try {
    parsedRedirect = new URL(redirectUri);
  } catch {
    throw new Error('Invalid OAuth redirect URI.');
  }
  const isLocalHttp =
    parsedRedirect.protocol === 'http:' &&
    (parsedRedirect.hostname === 'localhost' || parsedRedirect.hostname === '127.0.0.1');
  if (parsedRedirect.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('OAuth redirect URI must use https:// (or http://localhost for local development).');
  }

  const authorizeUrl = new URL(deriveDarazAuthorizeUrl(params.apiBaseUrl));
  authorizeUrl.searchParams.set('response_type', 'code');
  if (params.forceAuth !== false) {
    authorizeUrl.searchParams.set('force_auth', 'true');
  }
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('client_id', appKey);
  authorizeUrl.searchParams.set('state', state);
  return authorizeUrl.toString();
}

function redactSecretValues(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function unwrapDarazCategoryNodes(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  const listKeys = [
    'categories',
    'category_list',
    'children',
    'subCategories',
    'sub_categories',
    'categoryTree',
    'data',
    'list',
    'items',
  ];
  for (const key of listKeys) {
    if (Array.isArray(obj[key])) {
      return obj[key] as unknown[];
    }
  }
  if (obj.category_id !== undefined || obj.categoryId !== undefined || obj.id !== undefined) {
    return [obj];
  }
  return [];
}

function parseOptionalBooleanFlag(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (val === 1 || val === '1') return true;
  if (val === 0 || val === '0') return false;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return null;
}

function describeCategoryDataShape(data: unknown): string {
  if (data === null) return 'null';
  if (data === undefined) return 'missing';
  if (Array.isArray(data)) return `empty array (${data.length})`;
  if (typeof data === 'object') {
    const keys = Object.keys(data as Record<string, unknown>).slice(0, 8);
    return keys.length > 0 ? `object with keys [${keys.join(', ')}]` : 'empty object';
  }
  return typeof data;
}

function isDarazAccessTokenError(body: DarazApiEnvelope): boolean {
  const code = String(body.code ?? '').trim();
  const msg = String(body.message ?? '');
  if (code === '900') return true;
  return /illegalaccesstoken|invalidaccesstoken|invalidtoken|tokenexpired|access[_ ]?token.*(invalid|expired)/i.test(
    `${code} ${msg}`
  );
}

function isTimeoutOrAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return /aborted due to timeout|timed out/i.test(err.message || '');
}

export function flattenDarazCategoryTree(
  nodes: unknown,
  parentPath = '',
  maxResults = 200
): MarketplaceCategory[] {
  const rootList = unwrapDarazCategoryNodes(nodes);
  if (rootList.length === 0) return [];
  const results: MarketplaceCategory[] = [];
  const seenIds = new Set<string>();

  const visit = (list: unknown[], prefix: string) => {
    for (const raw of list) {
      if (results.length >= maxResults) return;
      if (!raw || typeof raw !== 'object') continue;
      const node = raw as DarazCategoryNode;
      const rawId = node.category_id ?? node.categoryId ?? node.id;
      const id = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
      const rawName = node.name ?? node.category_name ?? node.categoryName ?? node.enName;
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      const currentPath = name ? (prefix ? `${prefix} > ${name}` : name) : prefix;
      const children = Array.isArray(node.children)
        ? node.children
        : Array.isArray(node.subCategories)
          ? node.subCategories
          : Array.isArray(node.sub_categories)
            ? node.sub_categories
            : Array.isArray(node.child_list)
              ? node.child_list
              : [];
      const parsedLeaf = parseOptionalBooleanFlag(node.leaf);
      const isLeaf = parsedLeaf !== null ? parsedLeaf : children.length === 0;

      if (id && name && !seenIds.has(id)) {
        seenIds.add(id);
        results.push({ id, name, path: currentPath, leaf: isLeaf });
      }
      if (children.length > 0) {
        visit(children, currentPath);
      }
    }
  };

  visit(rootList, parentPath);
  return results;
}

function convertDimensionToCm(value: unknown, unit: 'cm' | 'in' | 'mm' | undefined): number | null {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (unit === 'in') return Math.round(num * 2.54 * 100) / 100;
  if (unit === 'mm') return Math.round((num / 10) * 100) / 100;
  return Math.round(num * 100) / 100;
}

function buildImagesXml(urls: string[]): string {
  const validUrls = urls
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => u.startsWith('https://'));
  if (validUrls.length === 0) return '';
  return `<Images>${validUrls.map((u) => xmlElement('Image', u)).join('')}</Images>`;
}

function buildAttributesXml(payload: AdapterListingPayload, isUpdate: boolean): string {
  const parts: string[] = [];
  const title = payload.listingTitle.trim();
  if (title) {
    parts.push(xmlElement('name', title));
  }
  const description = (payload.product.description || '').trim();
  const highlights = Array.isArray(payload.product.aiMetadata?.highlights)
    ? payload.product.aiMetadata.highlights.map((h) => String(h).replace(/[<>]/g, '').trim()).filter(Boolean)
    : [];
  const highlightsHtml = buildHighlightsHtml(highlights);
  if (highlightsHtml) {
    parts.push(xmlElement('short_description', highlightsHtml));
  } else if (description) {
    parts.push(xmlElement('short_description', description.slice(0, 500)));
  }
  if (description) {
    parts.push(xmlElement('description', description));
  }
  const rawBrand =
    (typeof payload.mappedAttributes.brand === 'string' && payload.mappedAttributes.brand.trim()) ||
    (payload.product.brand || '').trim();
  if (rawBrand) {
    parts.push(xmlElement('brand', rawBrand));
  } else if (!isUpdate) {
    parts.push(xmlElement('brand', 'No Brand'));
  }

  const extraKeys = Object.keys(payload.mappedAttributes || {}).sort(asciiCompare);
  for (const key of extraKeys) {
    if (RESERVED_PRODUCT_ATTRIBUTE_KEYS.has(key)) continue;
    const rawVal = payload.mappedAttributes[key];
    if (rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal).trim();
    if (strVal === '') continue;
    if (/^video(_?url)?$/i.test(key) && strVal.startsWith('/api/media/')) continue;
    if (!isValidXmlTagName(key)) {
      throw new Error(`Invalid Daraz attribute key "${key}". Attribute names must be valid XML identifiers.`);
    }
    parts.push(xmlElement(key, strVal));
  }

  return `<Attributes>${parts.join('')}</Attributes>`;
}

function buildSkusXml(payload: AdapterListingPayload): string {
  const dimUnit = payload.product.dimensions?.unit;
  const lengthCm = convertDimensionToCm(payload.product.dimensions?.length, dimUnit);
  const widthCm = convertDimensionToCm(payload.product.dimensions?.width, dimUnit);
  const heightCm = convertDimensionToCm(payload.product.dimensions?.height, dimUnit);
  const weightKg = Number(payload.product.weight);
  const hasWeight = Number.isFinite(weightKg) && weightKg > 0;

  const variants = Array.isArray(payload.product.variants) ? payload.product.variants : [];
  const skuEntries =
    variants.length > 0
      ? variants.map((v) => ({
          sellerSku: (v.sku || '').trim(),
          price: Number.isFinite(Number(v.price)) ? Number(v.price) : payload.listingPrice,
          quantity: Math.max(0, Math.floor(Number(v.stockQuantity) || 0)),
          options: v.options && typeof v.options === 'object' ? v.options : {},
        }))
      : [
          {
            sellerSku: (payload.product.sku || '').trim(),
            price: payload.listingPrice,
            quantity: Math.max(0, Math.floor(Number(payload.listingStock) || 0)),
            options: {} as Record<string, string>,
          },
        ];

  const skuBlocks = skuEntries.map((entry) => {
    if (!entry.sellerSku) {
      throw new Error('Daraz requires a non-empty SellerSku for every SKU.');
    }
    const fields: string[] = [
      xmlElement('SellerSku', entry.sellerSku),
      xmlElement('quantity', entry.quantity),
      xmlElement('price', entry.price),
    ];

    const rawSpecial =
      payload.mappedAttributes?.special_price ??
      payload.product.attributes?.specialPrice ??
      payload.product.aiMetadata?.specialPrice;
    const specialPrice = Number(rawSpecial);
    if (Number.isFinite(specialPrice) && specialPrice > 0 && specialPrice < entry.price) {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const fmtDate = (d: Date, end: boolean) =>
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${end ? '23:59:59' : '00:00:00'}`;
      const nextYear = new Date(now.getTime());
      nextYear.setFullYear(nextYear.getFullYear() + 1);
      const fromDate =
        typeof payload.mappedAttributes?.special_from_date === 'string' &&
        payload.mappedAttributes.special_from_date.trim()
          ? payload.mappedAttributes.special_from_date.trim()
          : fmtDate(now, false);
      const toDate =
        typeof payload.mappedAttributes?.special_to_date === 'string' &&
        payload.mappedAttributes.special_to_date.trim()
          ? payload.mappedAttributes.special_to_date.trim()
          : fmtDate(nextYear, true);
      fields.push(xmlElement('special_price', Math.round(specialPrice * 100) / 100));
      fields.push(xmlElement('special_from_date', fromDate));
      fields.push(xmlElement('special_to_date', toDate));
    }

    if (hasWeight) fields.push(xmlElement('package_weight', Math.round(weightKg * 1000) / 1000));
    if (lengthCm !== null) fields.push(xmlElement('package_length', lengthCm));
    if (widthCm !== null) fields.push(xmlElement('package_width', widthCm));
    if (heightCm !== null) fields.push(xmlElement('package_height', heightCm));

    // Only emit variant option tags that match valid XML identifiers (e.g. color_family, size)
    for (const optKey of Object.keys(entry.options).sort(asciiCompare)) {
      const optVal = String(entry.options[optKey] ?? '').trim();
      if (!optVal || !isValidXmlTagName(optKey)) continue;
      fields.push(xmlElement(optKey, optVal));
    }

    const imagesXml = buildImagesXml(payload.uploadedImageUrls);
    if (imagesXml) {
      fields.push(imagesXml);
    }

    return `<Sku>${fields.join('')}</Sku>`;
  });

  return `<Skus>${skuBlocks.join('')}</Skus>`;
}

export function buildDarazCreateProductXml(payload: AdapterListingPayload): string {
  const categoryId = (payload.mappedCategoryId || '').trim();
  if (!categoryId) {
    throw new Error('Daraz /product/create requires a mapped PrimaryCategory ID.');
  }
  const productImagesXml = buildImagesXml(payload.uploadedImageUrls);
  const attributesXml = buildAttributesXml(payload, false);
  const skusXml = buildSkusXml(payload);
  return `<?xml version="1.0" encoding="UTF-8"?><Request><Product>${xmlElement('PrimaryCategory', categoryId)}${productImagesXml}${attributesXml}${skusXml}</Product></Request>`;
}

/**
 * Builds an XML payload for Daraz `/product/update`.
 * Preserves the existing `ItemId` and includes `Attributes` and `Skus`.
 * Note: Daraz does not allow changing `PrimaryCategory` via `/product/update` on some categories,
 * and batch/price-only updates may require `/product/price_quantity/update` when updating live SKUs
 * with existing `SkuId` mappings.
 */
export function buildDarazUpdateProductXml(
  externalListingId: string,
  payload: AdapterListingPayload
): string {
  const itemId = (externalListingId || '').trim();
  if (!itemId) {
    throw new Error('Daraz /product/update requires an existing external ItemId.');
  }
  const productImagesXml = buildImagesXml(payload.uploadedImageUrls);
  const attributesXml = buildAttributesXml(payload, true);
  const skusXml = buildSkusXml(payload);
  return `<?xml version="1.0" encoding="UTF-8"?><Request><Product>${xmlElement('ItemId', itemId)}${productImagesXml}${attributesXml}${skusXml}</Product></Request>`;
}

export function buildDarazMigrateImageXml(imageUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Request><Image>${xmlElement('Url', imageUrl.trim())}</Image></Request>`;
}

function formatDarazError(body: DarazApiEnvelope, fallback: string): string {
  const codePart = body.code !== undefined && body.code !== null && String(body.code) !== ''
    ? ` (${String(body.code)})`
    : ' (missing response code)';
  const detailPart = Array.isArray(body.detail) && body.detail.length > 0
    ? ` — ${body.detail
        .slice(0, 3)
        .map((d) => [d.field, d.message].filter(Boolean).join(': '))
        .filter(Boolean)
        .join('; ')}`
    : '';
  const baseMsg = typeof body.message === 'string' && body.message.trim()
    ? body.message.trim()
    : fallback;
  return `${baseMsg}${codePart}${detailPart}`;
}

function deriveDarazProductUrl(baseUrl: URL, itemId: string): string {
  const host = baseUrl.hostname.toLowerCase();
  const safeId = encodeURIComponent(itemId);
  if (host.endsWith('daraz.com.bd')) return `https://www.daraz.com.bd/products/-i${safeId}.html`;
  if (host.endsWith('daraz.lk')) return `https://www.daraz.lk/products/-i${safeId}.html`;
  if (host.endsWith('daraz.com.np')) return `https://www.daraz.com.np/products/-i${safeId}.html`;
  if (host.endsWith('shop.com.mm')) return `https://www.shop.com.mm/products/-i${safeId}.html`;
  return `https://www.daraz.pk/products/-i${safeId}.html`;
}

async function parseJsonEnvelope<T>(res: Response): Promise<DarazApiEnvelope<T> | null> {
  try {
    const parsed = (await res.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as DarazApiEnvelope<T>;
  } catch {
    return null;
  }
}

export class DarazAdapter implements MarketplaceAdapter {
  readonly capabilities: AdapterCapabilities = {
    marketplaceType: 'daraz',
    label: 'Daraz Pakistan',
    defaultApiBaseUrl: 'https://api.daraz.pk/rest',
    supportsOAuth: true,
    supportsTokenRefresh: true,
    requiresCategoryAttributes: true,
    requiresImageUpload: true,
    authSummary: 'Daraz Open Platform App Key + App Secret HMAC-SHA256 Signing & OAuth Access Token',
    demoModeNotice:
      'Daraz API approval pending? Use Demo Mode for clearly-labeled simulated responses. Switch to Live Mode when official Daraz Open Platform credentials are ready.',
    contentProfile: {
      titleMaxLength: 255,
      maxBulletPoints: 5,
      maxTags: 10,
      descriptionFormat: 'plain_and_bullets',
      styleGuidelines:
        'Lead title with Brand + Model/Product Type + Key Visible Attribute + Pack Size/Color. Use concise scannable bullet points and factual what-is-in-the-box details.',
      complianceNotes:
        'Avoid unverified brand/warranty claims, promotional price callouts ("Best Price", "Free Shipping") in titles, or unverified medical/regulatory certifications.',
    },
  };

  authenticate(
    ctx: AdapterContext,
    endpointPath = '/seller/get',
    businessParams: Record<string, string> = {},
    options: { includeAccessToken?: boolean; timestamp?: string } = {}
  ): AdapterAuthResult {
    const timestamp = options.timestamp || Date.now().toString();
    const appKey = (ctx.store.appKey || '').trim() || (ctx.store.mode === 'demo' ? 'DEMO_APP_KEY' : '');
    const appSecret = (ctx.secrets.appSecret || '').trim();
    const accessToken = (ctx.secrets.accessToken || '').trim();
    const includeAccessToken = options.includeAccessToken !== false;

    const systemParams: Record<string, string> = {
      app_key: appKey,
      timestamp,
      sign_method: DARAZ_SIGN_METHOD,
      ...(includeAccessToken && accessToken ? { access_token: accessToken } : {}),
    };

    const allSignableParams: Record<string, string> = {
      ...systemParams,
      ...businessParams,
    };
    delete allSignableParams.sign;

    if (!appSecret) {
      if (ctx.store.mode === 'demo') {
        return {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
          queryParams: { ...allSignableParams, sign: 'UNSIGNED_DEMO' },
          authScheme: 'Daraz Open Platform HMAC-SHA256 (Demo Unsigned)',
        };
      }
      throw new Error('Live Daraz requests require an App Secret for HMAC-SHA256 signing.');
    }

    const sign = signDarazRequest(appSecret, endpointPath, allSignableParams);
    return {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      queryParams: { ...allSignableParams, sign },
      authScheme: 'Daraz Open Platform HMAC-SHA256',
    };
  }

  private async getBaseUrl(ctx: AdapterContext): Promise<URL> {
    const raw = (ctx.store.apiBaseUrl || '').trim() || this.capabilities.defaultApiBaseUrl;
    const parsed = await assertSafeExternalUrl(raw);
    if (DARAZ_AUTHORIZE_HOSTS.has(parsed.hostname.toLowerCase()) && (parsed.pathname === '' || parsed.pathname === '/')) {
      parsed.pathname = '/rest';
    }
    return parsed;
  }

  private async postForm(
    baseUrl: URL,
    endpointPath: string,
    signedParams: Record<string, string>,
    timeoutMs: number
  ): Promise<Response> {
    const formBody = new URLSearchParams();
    for (const key of Object.keys(signedParams).sort(asciiCompare)) {
      formBody.append(key, signedParams[key]);
    }
    return fetch(`${baseUrl.toString().replace(/\/$/, '')}${endpointPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: formBody.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async testConnection(ctx: AdapterContext): Promise<AdapterTestResult> {
    const started = Date.now();
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo',
        message: 'DEMO MODE SIMULATION: Daraz Pakistan adapter verified locally. No live Daraz API call was made.',
        latencyMs: Date.now() - started + 18,
        capabilities: this.capabilities,
      };
    }

    const missingFields: string[] = [];
    if (!ctx.store.appKey?.trim()) missingFields.push('App Key');
    if (!ctx.secrets.appSecret?.trim()) missingFields.push('App Secret');
    if (!ctx.secrets.accessToken?.trim()) missingFields.push('Access Token');
    if (missingFields.length > 0) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: `Live Daraz mode requires App Key, App Secret, and Access Token. Missing: ${missingFields.join(', ')}.`,
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }

    try {
      const baseUrl = await this.getBaseUrl(ctx);
      const auth = this.authenticate(ctx, '/seller/get');
      const query = new URLSearchParams(auth.queryParams).toString();
      const targetUrl = `${baseUrl.toString().replace(/\/$/, '')}/seller/get?${query}`;
      const res = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - started;
      const data = await parseJsonEnvelope<{ name?: string; short_code?: string }>(res);

      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'error',
          message: data
            ? `Daraz API returned HTTP ${res.status}: ${formatDarazError(data, 'Request rejected.')}`
            : `Daraz API returned HTTP ${res.status}. Verify App Key, Secret, and Access Token.`,
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      if (!data || !isDarazSuccessCode(data.code)) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'error',
          message: data
            ? `Daraz API rejected request: ${formatDarazError(data, 'Check credentials.')}`
            : 'Daraz API returned an unreadable or unverified response.',
          latencyMs,
          capabilities: this.capabilities,
        };
      }
      const sellerLabel = data.data?.name ? ` (${data.data.name})` : '';
      return {
        ok: true,
        isDemoMock: false,
        status: 'connected',
        message: `Connected to Daraz Open Platform API${sellerLabel}.`,
        latencyMs,
        capabilities: this.capabilities,
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to reach Daraz API.',
        latencyMs: Date.now() - started,
        capabilities: this.capabilities,
      };
    }
  }

  async exchangeAuthorizationCode(ctx: AdapterContext, code: string): Promise<DarazTokenExchangeResult> {
    if (ctx.store.mode !== 'live') {
      return {
        ok: false,
        errorCode: 'DemoModeNotSupported',
        message: 'Daraz OAuth token exchange is only available in Live Mode.',
      };
    }

    const cleanCode = typeof code === 'string' ? code.trim() : '';
    if (!cleanCode || cleanCode.length > 512) {
      return {
        ok: false,
        errorCode: 'InvalidCode',
        message: 'A valid Daraz authorization code is required.',
      };
    }

    const appKey = (ctx.store.appKey || '').trim();
    const appSecret = (ctx.secrets.appSecret || '').trim();
    if (!appKey || !appSecret) {
      return {
        ok: false,
        errorCode: 'MissingCredentials',
        message: 'Live Daraz OAuth token exchange requires App Key and App Secret.',
      };
    }

    const sensitive = [appSecret, cleanCode, ctx.secrets.accessToken, ctx.secrets.refreshToken];

    try {
      const rawBaseUrl = ctx.store.apiBaseUrl || this.capabilities.defaultApiBaseUrl;
      // Ensure the authorization code is only ever sent to an official regional Daraz API host.
      deriveDarazAuthorizeUrl(rawBaseUrl);
      const baseUrl = await this.getBaseUrl(ctx);
      const auth = this.authenticate(
        ctx,
        '/auth/token/create',
        { code: cleanCode },
        { includeAccessToken: false }
      );
      const res = await this.postForm(baseUrl, '/auth/token/create', auth.queryParams || {}, 10000);
      const data = (await parseJsonEnvelope(res)) as (DarazApiEnvelope & {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
        refresh_expires_in?: unknown;
        account?: unknown;
        country?: unknown;
      }) | null;

      const errorCode =
        data?.code !== undefined && data.code !== null && String(data.code).trim() !== ''
          ? String(data.code).trim()
          : undefined;

      if (!res.ok) {
        return {
          ok: false,
          errorCode: errorCode || `HTTP_${res.status}`,
          message: redactSecretValues(
            data
              ? `Daraz token exchange failed (HTTP ${res.status}): ${formatDarazError(data, 'Rejected.')}`
              : `Daraz token exchange failed with HTTP ${res.status}.`,
            sensitive
          ),
        };
      }

      if (!data || !isDarazSuccessCode(data.code)) {
        return {
          ok: false,
          errorCode: errorCode || 'MissingSuccessCode',
          message: redactSecretValues(
            data
              ? formatDarazError(data, 'Daraz token exchange returned an error or missing status code.')
              : 'Daraz token exchange returned an invalid response.',
            sensitive
          ),
        };
      }

      const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
      if (!accessToken) {
        return {
          ok: false,
          errorCode: 'MissingAccessToken',
          message: 'Daraz did not return a valid access_token.',
        };
      }

      const refreshToken =
        typeof data.refresh_token === 'string' && data.refresh_token.trim()
          ? data.refresh_token.trim()
          : undefined;
      const parsedExpires = Number(data.expires_in);
      const parsedRefreshExpires = Number(data.refresh_expires_in);

      return {
        ok: true,
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        ...(Number.isFinite(parsedExpires) && parsedExpires > 0 ? { expiresInSeconds: parsedExpires } : {}),
        ...(Number.isFinite(parsedRefreshExpires) && parsedRefreshExpires > 0
          ? { refreshExpiresInSeconds: parsedRefreshExpires }
          : {}),
        ...(typeof data.account === 'string' && data.account.trim() ? { account: data.account.trim() } : {}),
        ...(typeof data.country === 'string' && data.country.trim() ? { country: data.country.trim() } : {}),
        message: 'Daraz OAuth tokens exchanged successfully.',
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Daraz token exchange failed.';
      return {
        ok: false,
        errorCode: 'ExchangeException',
        message: redactSecretValues(rawMsg, sensitive),
      };
    }
  }

  async refreshToken(ctx: AdapterContext): Promise<AdapterTokenRefreshResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        newAccessToken: `demo_daraz_at_${crypto.randomBytes(8).toString('hex')}`,
        newRefreshToken: ctx.secrets.refreshToken || `demo_daraz_rt_${crypto.randomBytes(8).toString('hex')}`,
        expiresInSeconds: 604800,
        message: 'DEMO MODE SIMULATION: Generated simulated Daraz OAuth token rotation.',
      };
    }

    if (!ctx.secrets.refreshToken || !ctx.store.appKey || !ctx.secrets.appSecret) {
      return {
        ok: false,
        isDemoMock: false,
        message: 'Live Daraz token refresh requires App Key, App Secret, and Refresh Token.',
      };
    }

    try {
      const baseUrl = await this.getBaseUrl(ctx);
      const auth = this.authenticate(
        ctx,
        '/auth/token/refresh',
        { refresh_token: ctx.secrets.refreshToken },
        { includeAccessToken: false }
      );
      const res = await this.postForm(baseUrl, '/auth/token/refresh', auth.queryParams || {}, 8000);
      const data = await parseJsonEnvelope(res) as (DarazApiEnvelope & {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      }) | null;

      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          message: data
            ? `Daraz token refresh failed (HTTP ${res.status}): ${formatDarazError(data, 'Rejected.')}`
            : `Daraz token refresh failed with HTTP ${res.status}.`,
        };
      }
      if (!data || !isDarazSuccessCode(data.code)) {
        return {
          ok: false,
          isDemoMock: false,
          message: data
            ? formatDarazError(data, 'Daraz token refresh returned an error or missing status code.')
            : 'Daraz token refresh returned an invalid response.',
        };
      }
      if (!data.access_token || typeof data.access_token !== 'string') {
        return {
          ok: false,
          isDemoMock: false,
          message: 'Daraz did not return a new access_token.',
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        newAccessToken: data.access_token,
        newRefreshToken:
          typeof data.refresh_token === 'string' && data.refresh_token
            ? data.refresh_token
            : ctx.secrets.refreshToken,
        expiresInSeconds: typeof data.expires_in === 'number' ? data.expires_in : undefined,
        message: 'Daraz OAuth access token refreshed and encrypted in backend vault.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        message: err instanceof Error ? err.message : 'Daraz token refresh failed.',
      };
    }
  }

  private async requestLiveCategoryTree(
    baseUrl: URL,
    ctx: AdapterContext,
    options: { includeAccessToken: boolean; languageCode?: string }
  ): Promise<
    | { ok: true; flattened: MarketplaceCategory[]; rawData: unknown }
    | { ok: false; body: DarazApiEnvelope<unknown>; errorMessage: string }
  > {
    const businessParams: Record<string, string> = options.languageCode
      ? { language_code: options.languageCode }
      : {};
    const auth = this.authenticate(ctx, '/category/tree/get', businessParams, {
      includeAccessToken: options.includeAccessToken,
    });
    const params = new URLSearchParams(auth.queryParams);
    let res: Response;
    try {
      res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/category/tree/get?${params.toString()}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(DARAZ_CATEGORY_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      if (isTimeoutOrAbortError(err)) {
        throw new Error(
          `Daraz live category API timed out after ${Math.round(DARAZ_CATEGORY_FETCH_TIMEOUT_MS / 1000)}s while loading the category tree. Please try again.`
        );
      }
      throw err;
    }

    const contentType = res.headers?.get?.('content-type') || '';
    const body = await parseJsonEnvelope<unknown>(res);
    if (!res.ok) {
      throw new Error(
        body
          ? `Daraz live category API returned HTTP ${res.status}: ${formatDarazError(body, 'Request failed.')}`
          : `Daraz live category API returned HTTP ${res.status}${contentType ? ` (${contentType.split(';')[0].trim()})` : ''}.`
      );
    }
    if (!body) {
      throw new Error(
        `Daraz category API returned an invalid or empty response (HTTP ${res.status}${contentType ? `, ${contentType.split(';')[0].trim()}` : ''}).`
      );
    }
    if (!isDarazSuccessCode(body.code)) {
      return {
        ok: false,
        body,
        errorMessage: `Daraz category API rejected request: ${formatDarazError(body, 'Unexpected response.')}`,
      };
    }

    const flattened = flattenDarazCategoryTree(body.data, '', 50000);
    return { ok: true, flattened, rawData: body.data };
  }

  private async loadLiveCategoryPool(baseUrl: URL, ctx: AdapterContext): Promise<MarketplaceCategory[]> {
    const hasAccessToken = Boolean((ctx.secrets.accessToken || '').trim());
    let usedAccessToken = hasAccessToken;
    let attempt = await this.requestLiveCategoryTree(baseUrl, ctx, {
      includeAccessToken: hasAccessToken,
    });

    if (!attempt.ok && hasAccessToken && isDarazAccessTokenError(attempt.body)) {
      try {
        const tokenlessAttempt = await this.requestLiveCategoryTree(baseUrl, ctx, {
          includeAccessToken: false,
        });
        if (tokenlessAttempt.ok) {
          attempt = tokenlessAttempt;
          usedAccessToken = false;
        }
      } catch {
        // Keep and surface the original Daraz token error below.
      }
    }

    if (!attempt.ok) {
      if (isDarazAccessTokenError(attempt.body)) {
        throw new Error(
          `${attempt.errorMessage} Refresh or re-authorize your Daraz OAuth token in Store Connections.`
        );
      }
      throw new Error(attempt.errorMessage);
    }

    let flattened = attempt.flattened;
    let rawData = attempt.rawData;
    if (flattened.length === 0) {
      try {
        const localized = await this.requestLiveCategoryTree(baseUrl, ctx, {
          includeAccessToken: usedAccessToken,
          languageCode: 'en_US',
        });
        if (localized.ok && localized.flattened.length > 0) {
          flattened = localized.flattened;
          rawData = localized.rawData;
        }
      } catch {
        // Fall through to the diagnostic error from the primary response.
      }
    }

    if (flattened.length === 0) {
      throw new Error(
        `Daraz /category/tree/get returned 0 categories (data was ${describeCategoryDataShape(rawData)}). Verify your Daraz API Base URL (https://api.daraz.pk/rest) and app permissions.`
      );
    }

    const leafOnly = flattened.filter((c) => c.leaf);
    return leafOnly.length > 0 ? leafOnly : flattened;
  }

  async fetchCategories(
    ctx: AdapterContext,
    query?: string
  ): Promise<{ isDemoMock: boolean; categories: MarketplaceCategory[] }> {
    const q = (query || '').trim().toLowerCase();
    if (ctx.store.mode === 'live') {
      const appKey = (ctx.store.appKey || '').trim();
      const appSecret = (ctx.secrets.appSecret || '').trim();
      if (!appKey || !appSecret) {
        throw new Error('Live Daraz mode requires App Key and App Secret to fetch live categories.');
      }
      const baseUrl = await this.getBaseUrl(ctx);
      const cacheKey = `${baseUrl.hostname.toLowerCase()}|${baseUrl.pathname.replace(/\/$/, '')}|${appKey}`;
      const cached = darazCategoryTreeCache.get(cacheKey);
      let pool: MarketplaceCategory[];

      if (cached && cached.expiresAt > Date.now() && cached.categories.length > 0) {
        pool = cached.categories;
      } else {
        let inFlight = darazCategoryTreeInFlight.get(cacheKey);
        if (!inFlight) {
          inFlight = this.loadLiveCategoryPool(baseUrl, ctx).finally(() => {
            darazCategoryTreeInFlight.delete(cacheKey);
          });
          darazCategoryTreeInFlight.set(cacheKey, inFlight);
        }
        pool = await inFlight;

        if (pool.length > 0) {
          if (darazCategoryTreeCache.size >= DARAZ_CATEGORY_CACHE_MAX_ENTRIES) {
            const oldestKey = darazCategoryTreeCache.keys().next().value;
            if (oldestKey) darazCategoryTreeCache.delete(oldestKey);
          }
          darazCategoryTreeCache.set(cacheKey, {
            expiresAt: Date.now() + DARAZ_CATEGORY_CACHE_TTL_MS,
            categories: pool,
          });
        }
      }

      const matched = searchDarazCategories(pool, q, 150);
      return { isDemoMock: false, categories: matched };
    }

    const filtered = searchDarazCategories(DARAZ_DEMO_CATEGORIES, q, 100);
    return {
      isDemoMock: true,
      categories: filtered.length > 0 ? filtered : DARAZ_DEMO_CATEGORIES,
    };
  }

  private async requestLiveAttributes(
    baseUrl: URL,
    ctx: AdapterContext,
    cleanCategoryId: string,
    options: { includeAccessToken: boolean; languageCode?: string }
  ): Promise<
    | {
        ok: true;
        items: Array<{
          name?: string;
          label?: string;
          enLabel?: string;
          is_mandatory?: number | string | boolean;
          input_type?: string;
          options?: Array<{ name?: string; enName?: string; label?: string; value?: string } | string>;
        }>;
      }
    | { ok: false; body: DarazApiEnvelope<unknown>; errorMessage: string }
  > {
    const businessParams: Record<string, string> = {
      primary_category_id: cleanCategoryId,
      ...(options.languageCode ? { language_code: options.languageCode } : {}),
    };
    const auth = this.authenticate(ctx, '/category/attributes/get', businessParams, {
      includeAccessToken: options.includeAccessToken,
    });
    const params = new URLSearchParams(auth.queryParams);
    const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/category/attributes/get?${params.toString()}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const body = await parseJsonEnvelope<
      Array<{
        name?: string;
        label?: string;
        enLabel?: string;
        is_mandatory?: number | string | boolean;
        input_type?: string;
        options?: Array<{ name?: string; enName?: string; label?: string; value?: string } | string>;
      }>
    >(res);
    if (!res.ok) {
      throw new Error(
        body
          ? `Daraz live attributes API returned HTTP ${res.status}: ${formatDarazError(body, 'Request failed.')}`
          : `Daraz live attributes API returned HTTP ${res.status}.`
      );
    }
    if (!body) {
      throw new Error('Daraz attributes API returned an invalid response.');
    }
    if (!isDarazSuccessCode(body.code)) {
      return {
        ok: false,
        body,
        errorMessage: `Daraz attributes API rejected request: ${formatDarazError(body, 'Unexpected response.')}`,
      };
    }
    return {
      ok: true,
      items: Array.isArray(body.data) ? body.data : [],
    };
  }

  async fetchAttributes(
    ctx: AdapterContext,
    categoryId: string
  ): Promise<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }> {
    if (ctx.store.mode === 'live') {
      if (!ctx.store.appKey || !ctx.secrets.appSecret) {
        throw new Error('Live Daraz mode requires App Key and App Secret to fetch category attributes.');
      }
      const cleanCategoryId = categoryId.trim();
      if (!cleanCategoryId) {
        throw new Error('categoryId is required to fetch Daraz category attributes.');
      }
      const baseUrl = await this.getBaseUrl(ctx);
      const hasAccessToken = Boolean((ctx.secrets.accessToken || '').trim());
      let usedAccessToken = hasAccessToken;
      let attempt = await this.requestLiveAttributes(baseUrl, ctx, cleanCategoryId, {
        includeAccessToken: hasAccessToken,
      });

      if (!attempt.ok && hasAccessToken && isDarazAccessTokenError(attempt.body)) {
        try {
          const tokenless = await this.requestLiveAttributes(baseUrl, ctx, cleanCategoryId, {
            includeAccessToken: false,
          });
          if (tokenless.ok) {
            attempt = tokenless;
            usedAccessToken = false;
          }
        } catch {
          // Keep original Daraz token error below.
        }
      }

      if (!attempt.ok) {
        throw new Error(attempt.errorMessage);
      }

      let rawItems = attempt.items;
      if (rawItems.length === 0) {
        try {
          const localized = await this.requestLiveAttributes(baseUrl, ctx, cleanCategoryId, {
            includeAccessToken: usedAccessToken,
            languageCode: 'en_US',
          });
          if (localized.ok && localized.items.length > 0) {
            rawItems = localized.items;
          }
        } catch {
          // Keep empty result from primary response.
        }
      }

      const isMandatoryFlag = (val: unknown): boolean => val === 1 || val === '1' || val === true;
      const mappedAttrs: MarketplaceAttribute[] = rawItems
        .filter((a) => {
          if (typeof a?.name !== 'string' || a.name.trim() === '') return false;
          const it = (a.input_type || '').trim().toLowerCase();
          if (it === 'img' || it === 'image') return false;
          return true;
        })
        .sort((a, b) => Number(isMandatoryFlag(b?.is_mandatory)) - Number(isMandatoryFlag(a?.is_mandatory)))
        .slice(0, 120)
        .map((a) => {
          const seenOpts = new Set<string>();
          const opts: string[] = [];
          if (Array.isArray(a.options)) {
            for (const o of a.options) {
              const rawOpt =
                typeof o === 'string'
                  ? o
                  : typeof o?.name === 'string' && o.name.trim()
                    ? o.name
                    : typeof o?.enName === 'string' && o.enName.trim()
                      ? o.enName
                      : typeof o?.label === 'string' && o.label.trim()
                        ? o.label
                        : typeof o?.value === 'string'
                          ? o.value
                          : '';
              const cleanOpt = rawOpt.trim();
              if (!cleanOpt || seenOpts.has(cleanOpt)) continue;
              seenOpts.add(cleanOpt);
              opts.push(cleanOpt);
            }
          }
          const inputTypeLower = (a.input_type || '').trim().toLowerCase();
          return {
            name: a.name!.trim(),
            label: (a.label || a.enLabel || a.name!).trim(),
            required: isMandatoryFlag(a.is_mandatory),
            inputType:
              opts.length > 0
                ? 'select'
                : inputTypeLower === 'numeric' || inputTypeLower === 'number'
                  ? 'number'
                  : inputTypeLower === 'bool' || inputTypeLower === 'boolean'
                    ? 'boolean'
                    : 'text',
            options: opts.length > 0 ? opts : undefined,
          };
        });
      return {
        isDemoMock: false,
        attributes: mappedAttrs,
      };
    }

    return {
      isDemoMock: true,
      attributes: DARAZ_CATEGORY_ATTRIBUTES[categoryId] ?? DARAZ_CATEGORY_ATTRIBUTES.default,
    };
  }

  private async uploadSingleLocalImage(
    ctx: AdapterContext,
    baseUrl: URL,
    imageRef: string
  ): Promise<string> {
    const stored = await readOwnedMediaRef(imageRef, ctx.store.ownerId);
    if (!DARAZ_ALLOWED_UPLOAD_MIMES.has(stored.mimeType)) {
      throw new Error(
        `Daraz /image/upload only supports JPEG and PNG images (got ${stored.mimeType}).`
      );
    }
    if (stored.sizeBytes === 0 || stored.sizeBytes > DARAZ_MAX_IMAGE_UPLOAD_BYTES) {
      throw new Error(
        `Daraz /image/upload requires images between 1 byte and ${Math.floor(DARAZ_MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024))} MB.`
      );
    }

    // Binary file parameter `image` is excluded from signature per Daraz/IOP specification.
    const auth = this.authenticate(ctx, '/image/upload');
    const signedParams = auth.queryParams || {};
    const form = new FormData();
    for (const key of Object.keys(signedParams).sort(asciiCompare)) {
      form.append(key, signedParams[key]);
    }
    const blob = new Blob([new Uint8Array(stored.buffer)], { type: stored.mimeType });
    form.append('image', blob, stored.filename);

    const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/image/upload`, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });

    const body = await parseJsonEnvelope<{ image?: { hash_code?: string; url?: string } }>(res);
    if (!res.ok) {
      throw new Error(
        body
          ? `Daraz /image/upload failed (HTTP ${res.status}): ${formatDarazError(body, 'Upload rejected.')}`
          : `Daraz /image/upload failed with HTTP ${res.status}.`
      );
    }
    if (!body || !isDarazSuccessCode(body.code)) {
      throw new Error(
        body
          ? `Daraz /image/upload rejected: ${formatDarazError(body, 'Upload was not accepted.')}`
          : 'Daraz /image/upload returned an invalid or empty response.'
      );
    }
    const uploadedUrl = body.data?.image?.url?.trim() || '';
    if (!uploadedUrl.startsWith('https://')) {
      throw new Error('Daraz /image/upload succeeded without returning a valid HTTPS image URL.');
    }
    return uploadedUrl;
  }

  private async migrateExternalImage(
    ctx: AdapterContext,
    baseUrl: URL,
    externalUrl: string
  ): Promise<string> {
    await assertSafeExternalUrl(externalUrl);
    const payloadXml = buildDarazMigrateImageXml(externalUrl);
    const auth = this.authenticate(ctx, '/image/migrate', { payload: payloadXml });
    const res = await this.postForm(baseUrl, '/image/migrate', auth.queryParams || {}, 20000);
    const body = await parseJsonEnvelope<{ image?: { hash_code?: string; url?: string } }>(res);

    if (!res.ok) {
      throw new Error(
        body
          ? `Daraz /image/migrate failed (HTTP ${res.status}): ${formatDarazError(body, 'Migration rejected.')}`
          : `Daraz /image/migrate failed with HTTP ${res.status}.`
      );
    }
    if (!body || !isDarazSuccessCode(body.code)) {
      throw new Error(
        body
          ? `Daraz /image/migrate rejected: ${formatDarazError(body, 'Migration was not accepted.')}`
          : 'Daraz /image/migrate returned an invalid or empty response.'
      );
    }
    const migratedUrl = body.data?.image?.url?.trim() || '';
    if (!migratedUrl.startsWith('https://')) {
      throw new Error('Daraz /image/migrate succeeded without returning a valid HTTPS image URL.');
    }
    return migratedUrl;
  }

  async uploadImages(ctx: AdapterContext, imageRefs: string[]): Promise<AdapterImageUploadResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        uploadedUrls: imageRefs.map((_, idx) => `https://demo-cdn.daraz.pk/mock-upload/${Date.now()}_${idx + 1}.jpg`),
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret || !ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        uploadedUrls: [],
        error: 'Live Daraz image upload requires App Key, App Secret, and Access Token.',
      };
    }

    if (!Array.isArray(imageRefs) || imageRefs.length === 0) {
      return {
        ok: true,
        isDemoMock: false,
        uploadedUrls: [],
        warnings: ['No product images provided for Daraz upload.'],
      };
    }

    try {
      const baseUrl = await this.getBaseUrl(ctx);
      const uploadedUrls: string[] = [];
      const warnings: string[] = [];

      for (const rawRef of imageRefs) {
        const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
        if (!ref) continue;

        if (ref.startsWith('/api/media/')) {
          const cdnUrl = await this.uploadSingleLocalImage(ctx, baseUrl, ref);
          uploadedUrls.push(cdnUrl);
        } else if (ref.startsWith('https://')) {
          if (isDarazHostedImageUrl(ref)) {
            uploadedUrls.push(ref);
          } else {
            const migratedUrl = await this.migrateExternalImage(ctx, baseUrl, ref);
            uploadedUrls.push(migratedUrl);
            warnings.push('Migrated external HTTPS image URL to Daraz CDN via /image/migrate.');
          }
        } else {
          return {
            ok: false,
            isDemoMock: false,
            uploadedUrls: [],
            error: 'Unsupported image reference for live Daraz publish. Upload the image first or provide an HTTPS URL.',
          };
        }
      }

      return {
        ok: true,
        isDemoMock: false,
        uploadedUrls,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        uploadedUrls: [],
        error: err instanceof Error ? err.message : 'Daraz image upload failed.',
      };
    }
  }

  async createProduct(ctx: AdapterContext, payload: AdapterListingPayload): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      if (!payload.mappedCategoryId) {
        return {
          ok: false,
          isDemoMock: true,
          status: 'failed',
          message: 'DEMO VALIDATION ERROR: Daraz requires a mapped leaf category before creating a listing.',
        };
      }
      const mockId = `DRZ-DEMO-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId: mockId,
        externalListingUrl: `#demo-daraz-listing/${mockId}`,
        message: 'DEMO MODE SIMULATION: Simulated Daraz /product/create payload validated. Not published to live Daraz.',
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret || !ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Live Daraz publishing requires App Key, App Secret, and Access Token.',
      };
    }

    if (payload.uploadedImageUrls.some((u) => !u.startsWith('https://'))) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Blocked live Daraz publish: non-HTTPS or local image path detected. Images must be uploaded to Daraz CDN first.',
      };
    }

    const rawSpecial =
      payload.mappedAttributes?.special_price ??
      payload.product.attributes?.specialPrice ??
      payload.product.aiMetadata?.specialPrice;
    const preflightErrors = validateDarazListingFields({
      title: payload.listingTitle,
      mappedCategoryId: payload.mappedCategoryId,
      brand: payload.product.brand || '',
      requireExplicitBrand: false,
      price: payload.listingPrice,
      specialPrice: rawSpecial !== undefined && rawSpecial !== '' ? Number(rawSpecial) : undefined,
      stock: payload.listingStock,
      sellerSku: payload.product.sku || '',
      variantSkus: Array.isArray(payload.product.variants)
        ? payload.product.variants.map((v) => v.sku)
        : [],
      description: payload.product.description || '',
      images: payload.uploadedImageUrls,
      packageWeight: Number(payload.product.weight) || 0,
      packageLength: Number(payload.product.dimensions?.length) || 0,
      packageWidth: Number(payload.product.dimensions?.width) || 0,
      packageHeight: Number(payload.product.dimensions?.height) || 0,
      dimensionUnit: payload.product.dimensions?.unit || 'cm',
      requireDangerousGoods: false,
      enforceImageFormat: false,
    });
    if (preflightErrors.length > 0) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: `Blocked live Daraz publish — missing required fields: ${preflightErrors.join(' ')}`,
      };
    }

    try {
      const baseUrl = await this.getBaseUrl(ctx);
      const xmlPayload = buildDarazCreateProductXml(payload);
      const auth = this.authenticate(ctx, '/product/create', { payload: xmlPayload });
      const res = await this.postForm(baseUrl, '/product/create', auth.queryParams || {}, 15000);
      const body = await parseJsonEnvelope<{
        item_id?: string | number;
        sku_list?: Array<{ shop_sku?: string; seller_sku?: string; sku_id?: number | string }>;
      }>(res);

      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: body
            ? formatDarazError(body, `Daraz product creation failed (HTTP ${res.status}).`)
            : `Daraz product creation failed (HTTP ${res.status}).`,
        };
      }

      if (!body || !isDarazSuccessCode(body.code)) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message: body
            ? `Unverified Daraz create response: ${formatDarazError(body, 'Missing explicit code "0".')}`
            : 'Unverified Daraz create response: empty or non-JSON body.',
        };
      }

      const rawItemId = body.data?.item_id;
      const itemId =
        rawItemId !== undefined && rawItemId !== null && String(rawItemId).trim() !== ''
          ? String(rawItemId).trim()
          : '';
      if (!itemId) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          message:
            'Unverified Daraz response: API returned code "0" without an item_id. Check Daraz Seller Center before retrying to avoid duplicates.',
          rawSummary: {
            unverified: true,
            code: String(body.code),
            requestId: body.request_id || '',
          },
        };
      }

      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: itemId,
        externalListingUrl: deriveDarazProductUrl(baseUrl, itemId),
        message: `Published to Daraz Open Platform (Item ID: ${itemId}).`,
        rawSummary: {
          requestId: body.request_id || '',
          skuList: Array.isArray(body.data?.sku_list) ? body.data.sku_list : [],
        },
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: err instanceof Error ? err.message : 'Daraz publish request failed.',
      };
    }
  }

  async updateProduct(
    ctx: AdapterContext,
    externalListingId: string,
    payload: AdapterListingPayload
  ): Promise<AdapterPublishResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        status: 'demo_published',
        externalListingId,
        externalListingUrl: `#demo-daraz-listing/${externalListingId}`,
        message: 'DEMO MODE SIMULATION: Simulated Daraz /product/update executed locally.',
      };
    }

    const itemId = (externalListingId || '').trim();
    if (!itemId) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Cannot update Daraz listing: missing existing external Item ID. Refusing to create a duplicate.',
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret || !ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Live Daraz product update requires App Key, App Secret, and Access Token.',
      };
    }

    if (payload.uploadedImageUrls.some((u) => !u.startsWith('https://'))) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        message: 'Blocked live Daraz update: non-HTTPS or local image path detected.',
      };
    }

    try {
      const baseUrl = await this.getBaseUrl(ctx);
      const xmlPayload = buildDarazUpdateProductXml(itemId, payload);
      const auth = this.authenticate(ctx, '/product/update', { payload: xmlPayload });
      const res = await this.postForm(baseUrl, '/product/update', auth.queryParams || {}, 15000);
      const body = await parseJsonEnvelope<Record<string, unknown>>(res);

      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          externalListingId: itemId,
          message: body
            ? formatDarazError(body, `Daraz product update failed (HTTP ${res.status}).`)
            : `Daraz product update failed (HTTP ${res.status}).`,
        };
      }

      if (!body || !isDarazSuccessCode(body.code)) {
        return {
          ok: false,
          isDemoMock: false,
          status: 'failed',
          externalListingId: itemId,
          message: body
            ? `Unverified Daraz update response: ${formatDarazError(body, 'Missing explicit code "0".')}`
            : 'Unverified Daraz update response: empty or non-JSON body.',
        };
      }

      return {
        ok: true,
        isDemoMock: false,
        status: 'published',
        externalListingId: itemId,
        externalListingUrl: deriveDarazProductUrl(baseUrl, itemId),
        message: `Updated existing Daraz listing (Item ID: ${itemId}) via /product/update.`,
        rawSummary: {
          requestId: body.request_id || '',
          updated: true,
        },
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        status: 'failed',
        externalListingId: itemId,
        message: err instanceof Error ? err.message : 'Daraz update request failed.',
      };
    }
  }

  async fetchListingStatus(
    ctx: AdapterContext,
    externalListingId: string
  ): Promise<AdapterListingStatusResult> {
    if (ctx.store.mode === 'demo') {
      return {
        ok: true,
        isDemoMock: true,
        externalListingId,
        marketplaceStatus: 'Demo Simulation (Not Live)',
        message: 'DEMO MODE SIMULATION: Status verified locally.',
      };
    }

    if (!ctx.store.appKey || !ctx.secrets.appSecret || !ctx.secrets.accessToken) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: 'Live Daraz status check requires App Key, App Secret, and Access Token.',
      };
    }

    const itemId = (externalListingId || '').trim();
    if (!itemId) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId,
        marketplaceStatus: 'Unverified',
        message: 'Missing external Item ID for Daraz status check.',
      };
    }

    try {
      const baseUrl = await this.getBaseUrl(ctx);
      const auth = this.authenticate(ctx, '/product/item/get', { item_id: itemId });
      const params = new URLSearchParams(auth.queryParams);
      const res = await fetch(`${baseUrl.toString().replace(/\/$/, '')}/product/item/get?${params.toString()}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      const data = await parseJsonEnvelope<{ status?: string }>(res);
      if (!res.ok) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId: itemId,
          marketplaceStatus: 'Unverified',
          message: data
            ? `Daraz status check returned HTTP ${res.status}: ${formatDarazError(data, 'Rejected.')}`
            : `Daraz status check returned HTTP ${res.status}.`,
        };
      }
      if (!data || !isDarazSuccessCode(data.code)) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId: itemId,
          marketplaceStatus: 'Unverified',
          message: data
            ? formatDarazError(data, 'Daraz API returned an error or missing response code.')
            : 'Daraz status check returned an invalid response.',
        };
      }
      const statusText = typeof data.data?.status === 'string' ? data.data.status.trim() : '';
      if (!statusText) {
        return {
          ok: false,
          isDemoMock: false,
          externalListingId: itemId,
          marketplaceStatus: 'Unverified',
          message: 'Daraz API returned code "0" without a listing status field.',
        };
      }
      return {
        ok: true,
        isDemoMock: false,
        externalListingId: itemId,
        marketplaceStatus: statusText,
        message: 'Fetched live listing status from Daraz Open Platform.',
      };
    } catch (err) {
      return {
        ok: false,
        isDemoMock: false,
        externalListingId: itemId,
        marketplaceStatus: 'Unverified',
        message: err instanceof Error ? err.message : 'Failed to fetch live Daraz listing status.',
      };
    }
  }
}

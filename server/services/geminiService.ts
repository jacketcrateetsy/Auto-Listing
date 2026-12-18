import { GoogleGenAI } from '@google/genai';
import {
  DANGEROUS_GOODS_FLAGS,
  normalizeDangerousGoods,
} from '../../src/lib/darazFields.ts';
import type {
  AdapterContentProfile,
  AiFillListingFieldsResult,
  AiGeneratedProductAnalysis,
  AiRefineSuggestionsResult,
  AiSelectCategoryResult,
  AiWebSource,
  MarketplaceAttribute,
  MarketplaceCategory,
  MarketplaceContentAdaptation,
  MarketplaceType,
  UniversalProduct,
} from '../../src/types/domain.ts';
import { BULK_ITEM_TIMEOUT_MS, withTimeout } from './aiValidation.ts';
import { readMediaReferenceForAi } from './mediaStorage.ts';

export const GEMINI_PRIMARY_MODEL = 'gemini-4-hydrogen' as const;
export const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite' as const;
export const GEMINI_MODEL_ORDER = [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL] as const;

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 90_000;
const MIN_RATE_LIMIT_COOLDOWN_MS = 30_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 300_000;
const TRANSIENT_COOLDOWN_MS = 30_000;

const modelCooldownUntilMs = new Map<string, number>();

export function resetGeminiModelCooldownsForTesting(): void {
  modelCooldownUntilMs.clear();
}

export function getGeminiModelCooldownRemainingMs(model: string, now = Date.now()): number {
  const until = modelCooldownUntilMs.get(model) ?? 0;
  return until > now ? until - now : 0;
}

export function parseGeminiRetryDelayMs(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const retryInMatch = msg.match(/please retry in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i);
  if (retryInMatch) {
    const ms = Math.ceil(Number(retryInMatch[1]) * 1000);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, ms));
    }
  }
  const delayMatch = msg.match(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i);
  if (delayMatch) {
    const ms = Math.ceil(Number(delayMatch[1]) * 1000);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, ms));
    }
  }
  return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

export function markGeminiModelCooldown(
  model: string,
  kind: 'rate_limit' | 'transient',
  err?: unknown,
  now = Date.now()
): number {
  const durationMs =
    kind === 'rate_limit' ? parseGeminiRetryDelayMs(err) : TRANSIENT_COOLDOWN_MS;
  modelCooldownUntilMs.set(model, now + durationMs);
  return durationMs;
}

/**
 * Orders models so `gemini-4-hydrogen` is always attempted first once any cooldown
 * window expires, while automatically routing straight to `gemini-3.5-flash-lite`
 * whenever `gemini-4-hydrogen` is temporarily rate-limited or unavailable.
 */
export function getGeminiModelOrder(now = Date.now()): string[] {
  const ready: string[] = [];
  const cooling: Array<{ model: string; until: number }> = [];

  for (const model of GEMINI_MODEL_ORDER) {
    const until = modelCooldownUntilMs.get(model) ?? 0;
    if (until <= now) {
      if (until > 0) {
        modelCooldownUntilMs.delete(model);
      }
      ready.push(model);
    } else {
      cooling.push({ model, until });
    }
  }

  cooling.sort((a, b) => a.until - b.until);
  return [...ready, ...cooling.map((entry) => entry.model)];
}

export function safeParseGeminiJson<T>(rawText: string | undefined): T {
  const trimmed = (rawText ?? '').trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!unfenced) {
    throw new Error('AI model returned an empty response (invalid JSON). Please retry.');
  }
  try {
    const parsed = JSON.parse(unfenced) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object.');
    }
    return parsed as T;
  } catch {
    throw new Error('AI model returned an invalid JSON response. Please retry.');
  }
}

function extractFirstJsonObject(rawText: string): string | null {
  const start = rawText.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return rawText.slice(start, i + 1);
      }
    }
  }
  return null;
}

function parseLooseGeminiJson<T>(rawText: string | undefined): T {
  try {
    return safeParseGeminiJson<T>(rawText);
  } catch {
    const extracted = extractFirstJsonObject(rawText ?? '');
    if (extracted) {
      return safeParseGeminiJson<T>(extracted);
    }
    throw new Error('AI model returned an invalid JSON response. Please retry.');
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Configure it on the backend to run live AI analysis.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function extractErrorStatus(err: unknown): number {
  if (typeof err !== 'object' || err === null) return 0;
  if ('status' in err && typeof (err as { status: unknown }).status === 'number') {
    return (err as { status: number }).status;
  }
  if ('code' in err && typeof (err as { code: unknown }).code === 'number') {
    return (err as { code: number }).code;
  }
  return 0;
}

function classifyGeminiError(err: unknown): 'rate_limit' | 'transient' | 'bad_request' | 'other' {
  const status = extractErrorStatus(err);
  const lower = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();

  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate-limit') ||
    lower.includes('too many requests')
  ) {
    return 'rate_limit';
  }
  if (
    status === 503 ||
    status === 504 ||
    status === 502 ||
    status === 408 ||
    lower.includes('timed out') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('deadline')
  ) {
    return 'transient';
  }
  if (status === 400 || lower.includes('invalid_argument')) {
    return 'bad_request';
  }
  return 'other';
}

function extractInteractionWebSources(interaction: unknown): AiWebSource[] {
  const sources: AiWebSource[] = [];
  const seen = new Set<string>();
  const addSource = (rawUrl: unknown, rawTitle?: unknown) => {
    if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) return;
    const cleanUrl = rawUrl.trim();
    if (seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    sources.push({
      url: cleanUrl,
      ...(typeof rawTitle === 'string' && rawTitle.trim() ? { title: rawTitle.trim() } : {}),
    });
  };

  const steps =
    interaction && typeof interaction === 'object' && 'steps' in interaction
      ? (interaction as { steps?: unknown }).steps
      : undefined;
  if (!Array.isArray(steps)) return sources;

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as { type?: unknown; content?: unknown; result?: unknown; results?: unknown };
    if (s.type === 'model_output' && Array.isArray(s.content)) {
      for (const block of s.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as { type?: unknown; annotations?: unknown };
        if (b.type !== 'text' || !Array.isArray(b.annotations)) continue;
        for (const ann of b.annotations) {
          if (!ann || typeof ann !== 'object') continue;
          const a = ann as { type?: unknown; url?: unknown; title?: unknown };
          if (a.type === 'url_citation') {
            addSource(a.url, a.title);
          }
        }
      }
    } else if (s.type === 'google_search_result') {
      const candidates = [
        ...(Array.isArray(s.content) ? s.content : []),
        ...(Array.isArray(s.result) ? s.result : s.result && typeof s.result === 'object' ? [s.result] : []),
        ...(Array.isArray(s.results) ? s.results : []),
      ];
      for (const item of candidates) {
        if (!item || typeof item !== 'object') continue;
        const r = item as { url?: unknown; uri?: unknown; title?: unknown };
        addSource(r.url ?? r.uri, r.title);
      }
    }
  }
  return sources.slice(0, 12);
}

type InteractionInputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mime_type: string; data: string };

interface JsonInteractionOptions {
  input: string | InteractionInputPart[];
  systemInstruction: string;
  schema: Record<string, unknown>;
  useGoogleSearch?: boolean;
  timeoutMs?: number;
  thinkingLevel?: 'low' | 'medium';
}

async function runSingleInteraction(
  ai: GoogleGenAI,
  model: string,
  opts: JsonInteractionOptions,
  mode: { includeSearch: boolean; includeSchema: boolean }
): Promise<{ text: string; webSources: AiWebSource[] }> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  let inputPayload: string | InteractionInputPart[] = opts.input;

  if (!mode.includeSchema) {
    const schemaHint =
      '\n\nIMPORTANT: Return ONLY a single valid JSON object (no markdown fences, no commentary) strictly matching this JSON schema:\n' +
      JSON.stringify(opts.schema);
    if (typeof opts.input === 'string') {
      inputPayload = `${opts.input}${schemaHint}`;
    } else {
      inputPayload = [...opts.input, { type: 'text', text: schemaHint }];
    }
  }

  const request: Record<string, unknown> = {
    model,
    input: inputPayload,
    system_instruction: opts.systemInstruction,
    store: false,
  };

  if (model === GEMINI_PRIMARY_MODEL) {
    request.generation_config = { thinking_level: opts.thinkingLevel ?? 'low' };
  }

  if (mode.includeSearch) {
    request.tools = [{ type: 'google_search' }];
  }

  if (mode.includeSchema) {
    request.response_format = {
      type: 'text',
      mime_type: 'application/json',
      schema: opts.schema,
    };
  }

  const interaction = await withTimeout(
    ai.interactions.create(request as unknown as Parameters<typeof ai.interactions.create>[0]),
    timeoutMs,
    `Gemini ${model} request`
  );

  const text = extractInteractionText(interaction);
  const webSources = extractInteractionWebSources(interaction);
  return { text, webSources };
}

export function extractInteractionText(interaction: unknown): string {
  if (!interaction || typeof interaction !== 'object') return '';
  const direct =
    'output_text' in interaction ? (interaction as { output_text?: unknown }).output_text : undefined;
  if (typeof direct === 'string' && direct.trim()) {
    return direct;
  }
  const steps = 'steps' in interaction ? (interaction as { steps?: unknown }).steps : undefined;
  if (!Array.isArray(steps)) return '';
  const chunks: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as { type?: unknown; content?: unknown };
    if (s.type !== 'model_output' || !Array.isArray(s.content)) continue;
    for (const block of s.content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        chunks.push(b.text);
      }
    }
  }
  return chunks.join('\n').trim();
}

export async function executeWithGeminiFallback<T>(
  runner: (model: string) => Promise<T>,
  nowFn: () => number = () => Date.now()
): Promise<{ result: T; modelUsed: string }> {
  const models = getGeminiModelOrder(nowFn());
  let lastError: unknown;

  for (const model of models) {
    try {
      const result = await runner(model);
      modelCooldownUntilMs.delete(model);
      return { result, modelUsed: model };
    } catch (err: unknown) {
      lastError = err;
      const kind = classifyGeminiError(err);
      const errMsg = err instanceof Error ? err.message : String(err);

      if (kind === 'rate_limit') {
        const cooldownMs = markGeminiModelCooldown(model, 'rate_limit', err, nowFn());
        console.warn(
          `Gemini model ${model} hit quota/rate limit; switching to fallback for ${Math.round(cooldownMs / 1000)}s.`
        );
        continue;
      }
      if (kind === 'transient') {
        const cooldownMs = markGeminiModelCooldown(model, 'transient', err, nowFn());
        console.warn(
          `Gemini model ${model} transiently failed (${errMsg.slice(0, 180)}); cooling down ${Math.round(cooldownMs / 1000)}s and trying fallback.`
        );
        continue;
      }

      console.warn(`Gemini model ${model} failed: ${errMsg.slice(0, 220)}`);
      continue;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function runJsonInteractionWithFallback(
  ai: GoogleGenAI,
  opts: JsonInteractionOptions
): Promise<{ text: string; modelUsed: string; webSources: AiWebSource[] }> {
  const { result, modelUsed } = await executeWithGeminiFallback(async (model) => {
    const wantsSearch = Boolean(opts.useGoogleSearch);
    const modes = wantsSearch
      ? [
          { includeSearch: true, includeSchema: true },
          { includeSearch: true, includeSchema: false },
          { includeSearch: false, includeSchema: true },
          { includeSearch: false, includeSchema: false },
        ]
      : [
          { includeSearch: false, includeSchema: true },
          { includeSearch: false, includeSchema: false },
        ];

    let lastErr: unknown;
    for (let i = 0; i < modes.length; i++) {
      try {
        const out = await runSingleInteraction(ai, model, opts, modes[i]);
        // Ensure the response contains a parseable non-empty JSON object before accepting it.
        parseLooseGeminiJson(out.text);
        return out;
      } catch (err) {
        lastErr = err;
        const kind = classifyGeminiError(err);
        const msg = err instanceof Error ? err.message : '';
        const isParseOrEmpty = msg.includes('invalid JSON') || msg.includes('empty response');
        // Immediately bubble up quota/rate-limit and transient failures so the fallback model runs.
        if (kind !== 'bad_request' && !isParseOrEmpty) {
          throw err;
        }
        if (i === modes.length - 1) {
          throw err;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('AI request failed.');
  });

  return { ...result, modelUsed };
}

async function loadImageInputParts(
  imageRefs: string[],
  uid: string,
  maxImages: number
): Promise<Array<{ type: 'image'; mime_type: string; data: string }>> {
  const parts: Array<{ type: 'image'; mime_type: string; data: string }> = [];
  for (const ref of imageRefs.slice(0, maxImages)) {
    const loaded = await readMediaReferenceForAi(ref, uid);
    if (loaded) {
      parts.push({
        type: 'image',
        mime_type: loaded.mimeType,
        data: loaded.data,
      });
    }
  }
  return parts;
}

function toPositiveNumber(value: unknown, decimals = 3): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(num * factor) / factor;
}

function toCleanStringArray(value: unknown, maxItems = 15): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, maxItems);
}

const UNIVERSAL_CONTENT_PROFILE: AdapterContentProfile = {
  titleMaxLength: 200,
  maxBulletPoints: 6,
  maxTags: 12,
  descriptionFormat: 'plain_and_bullets',
  styleGuidelines:
    'Write a clean, marketplace-neutral product title, clear description, and scannable selling points suitable for multi-channel syndication.',
  complianceNotes:
    'State accurate facts from images, user input, and verified web search results. Do not invent certifications.',
};

const SYSTEM_INSTRUCTION = `You are a thorough, accurate multi-marketplace e-commerce catalog analyst and senior SEO copywriter (with deep expertise in Daraz Pakistan).
RULES:
1. Inspect every uploaded product image carefully (brand markings, model numbers, color, finish, ports/buttons, visible packaging text, quantity, shape, and likely materials).
2. MANDATORY WEB SEARCH FIRST: When Google Search is available, ALWAYS search the web BEFORE asking the user for any missing info. Look up the identified product's official specifications, authentic materials, features, color options, box contents, brand, package weight (in kg), package dimensions (length/width/height in cm), volume/capacity (if applicable), dangerous goods status (battery, flammable material, or liquid), and high-intent buyer search terms. Mark web-verified specs with source "web_search".
3. WRITE HIGH-CONVERTING SEO-FRIENDLY COPY: Generate a natural, keyword-rich, clickable SEO title (front-loading brand, product type, model, and key selling trait), natural Urdu script name in urduName, structured and persuasive SEO product description (overview hook, key benefits, verified specs, and box contents — no spammy keyword stuffing), crisp benefit-led highlights & key features, high-intent searchKeywords, and descriptive SEO-friendly imageAltTexts.
4. Fill EVERY requested listing field completely so the seller does not have to leave Daraz required fields blank. If exact retail box weight/dimensions are not listed online, provide a realistic shipping-parcel estimate for that exact product type and add one concise item in missingInfoQuestions asking the seller to confirm exact packed weight/dimensions on a scale before dispatch.
5. STRICT LAST-RESORT QUESTIONS: ONLY put genuinely unresolved items in missingInfoQuestions AFTER inspecting images AND searching Google Search (e.g., seller's selling price, exact stock count, warranty period, or a truly ambiguous model/variant). Never ask for standard specs already visible in the photo or found online. Keep missingInfoQuestions to at most 6 short questions.
6. NEVER fabricate certifications (FDA, CE, ISO, RoHS, PTA approved, Halal) unless visibly printed or verified.
7. Respect the requested output language for customer-facing copy while ALWAYS providing a natural Urdu translation in urduName (Urdu script) and keeping JSON keys in English.
8. Do NOT invent or assign a catalog category during image analysis — return an empty string "" for suggestedCategory because categories are chosen from the live marketplace dropdown in the Listing Workflow.`;

export interface TargetMarketplacePromptContext {
  marketplaceType: MarketplaceType | 'universal';
  label: string;
  storeName?: string;
  storeId?: string;
  contentProfile?: AdapterContentProfile;
}

export async function analyzeProductImagesWithGemini(params: {
  uid: string;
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
  targetMarketplace?: TargetMarketplacePromptContext;
  targetMarketplaceHint?: string;
}): Promise<AiGeneratedProductAnalysis> {
  const ai = getGeminiClient();
  const outputLanguage = (params.language || 'English').trim() || 'English';
  const imageParts = await loadImageInputParts(params.imageRefs, params.uid, 6);

  const hasTextContext = Boolean(
    params.productTitleHint?.trim() ||
      params.rawSupplierInfo?.trim() ||
      params.userNotes?.trim()
  );

  if (imageParts.length === 0 && !hasTextContext) {
    throw new Error(
      'Provide at least one product image, a basic product title, or raw supplier description for AI analysis.'
    );
  }

  const profile = params.targetMarketplace?.contentProfile || UNIVERSAL_CONTENT_PROFILE;
  const marketplaceLabel =
    params.targetMarketplace?.label ||
    params.targetMarketplaceHint?.trim() ||
    'Universal Multi-Channel Catalog';

  const promptText = [
    'STEP 1 (SEARCH WEB FIRST): Identify the exact product, brand, model number, and visible details from the image(s) and text hints. Immediately run Google Search to retrieve verified official specs, materials, features, box contents, typical packed parcel weight (kg), package dimensions (cm), volume (if applicable), dangerous goods classification, and popular buyer search keywords BEFORE leaving any item for the user.',
    'STEP 2 (SEO-FRIENDLY OUTPUT): Produce natural, high-ranking, buyer-friendly SEO copy using the verified facts and search keywords — never keyword-stuff.',
    'STEP 3 (ASK USER ONLY IF STILL UNKNOWN): Only add a question to missingInfoQuestions if the fact could NOT be found from the images, hints, or Google Search.',
    `Output Language for customer-facing text: ${outputLanguage}`,
    `Uploaded Image Count: ${imageParts.length}`,
    params.productTitleHint ? `Basic Product Title / Name: ${params.productTitleHint}` : '',
    params.brandHint ? `Brand Hint: ${params.brandHint}` : '',
    params.condition ? `Product Condition: ${params.condition}` : '',
    params.sku ? `SKU: ${params.sku}` : '',
    typeof params.price === 'number' && params.price > 0
      ? `Listing Price: ${params.currency || 'PKR'} ${params.price}`.trim()
      : '',
    typeof params.stockQuantity === 'number' ? `Available Quantity: ${params.stockQuantity}` : '',
    params.rawSupplierInfo ? `Raw Supplier Description / Info:\n${params.rawSupplierInfo}` : '',
    params.userNotes ? `Confirmed User Notes & Packaging Facts:\n${params.userNotes}` : '',
    '',
    `Target Store / Marketplace Context: ${marketplaceLabel}${params.targetMarketplace?.storeName ? ` (Store: ${params.targetMarketplace.storeName})` : ''}`,
    `Marketplace Title Max Length: ${profile.titleMaxLength} characters`,
    `Marketplace Max Bullet Points: ${profile.maxBulletPoints}`,
    `Marketplace Max Tags: ${profile.maxTags}`,
    `Marketplace Description Format: ${profile.descriptionFormat}`,
    `Marketplace Style Guidelines: ${profile.styleGuidelines}`,
    '',
    'Required Daraz listing fields to populate:',
    '- title: Clear SEO Product Name.',
    '- urduName: Accurate Urdu Product Name in Urdu script.',
    '- brand: Identified brand name, or "No Brand" if unbranded/generic.',
    '- suggestedSku: Short uppercase alphanumeric Seller SKU (e.g. BRD-ITEM-001) if none was supplied.',
    '- seoDescription: Detailed, factual Product Description.',
    '- highlights: 3 to 6 concise bullet highlights.',
    '- packageWeight: Packed parcel weight in kilograms (e.g. 0.45).',
    '- packageLength, packageWidth, packageHeight: Packed parcel dimensions in centimeters (e.g. 20, 14, 8).',
    '- productVolume: Liquid/container volume if visible or relevant (e.g. "500 ml"), otherwise "".',
    `- dangerousGoods: "None" or comma-separated subset of ${DANGEROUS_GOODS_FLAGS.join(', ')} (e.g. "Battery" for earbuds/power banks/watches, "Flammable,Liquid" for perfumes/aerosols).`,
    '- suggestedCategory: MUST be "" (empty string). Do not assign a category during image analysis.',
    imageParts.length > 0
      ? `- imageAltTexts: Return exactly ${imageParts.length} accurate, descriptive alt text entries in order, one for each uploaded image.`
      : '- imageAltTexts: Return [] since no images were uploaded.',
    '- missingInfoQuestions: Include ONLY questions for facts that could not be verified from the images or Google Search (and briefly flag if packageWeight/dimensions are estimates).',
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string', description: `Concise SEO product title in ${outputLanguage}.` },
      urduName: { type: 'string', description: 'Natural Urdu product name in Urdu script.' },
      brand: { type: 'string', description: 'Brand name, or "No Brand" if generic/unbranded.' },
      suggestedSku: { type: 'string', description: 'Short uppercase alphanumeric seller SKU.' },
      seoDescription: { type: 'string', description: `Detailed factual product description in ${outputLanguage}.` },
      keyFeatures: { type: 'array', items: { type: 'string' } },
      searchKeywords: { type: 'array', items: { type: 'string' } },
      suggestedCategory: { type: 'string', description: 'Leave empty string "".' },
      highlights: { type: 'array', items: { type: 'string' } },
      packageWeight: { type: 'number', description: 'Packed parcel weight in kg (e.g. 0.5).' },
      packageLength: { type: 'number', description: 'Packed parcel length in cm.' },
      packageWidth: { type: 'number', description: 'Packed parcel width in cm.' },
      packageHeight: { type: 'number', description: 'Packed parcel height in cm.' },
      productVolume: { type: 'string', description: 'Optional volume such as "250 ml" or "".' },
      dangerousGoods: {
        type: 'string',
        description: '"None" or comma-separated values from: Battery, Flammable, Liquid.',
      },
      specifications: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            value: { type: 'string' },
            source: { type: 'string', description: 'visual, web_search, or user_provided' },
          },
          required: ['key', 'value', 'source'],
        },
      },
      visibleCharacteristics: { type: 'array', items: { type: 'string' } },
      imageAltTexts: { type: 'array', items: { type: 'string' } },
      marketplaceAdaptation: {
        type: 'object',
        properties: {
          adaptedTitle: { type: 'string' },
          adaptedDescription: { type: 'string' },
          adaptedBullets: { type: 'array', items: { type: 'string' } },
          adaptedTags: { type: 'array', items: { type: 'string' } },
          formattingNotes: { type: 'string' },
        },
        required: [
          'adaptedTitle',
          'adaptedDescription',
          'adaptedBullets',
          'adaptedTags',
          'formattingNotes',
        ],
      },
      missingInfoQuestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            question: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['field', 'question', 'reason'],
        },
      },
    },
    required: [
      'title',
      'urduName',
      'brand',
      'seoDescription',
      'keyFeatures',
      'searchKeywords',
      'suggestedCategory',
      'highlights',
      'packageWeight',
      'packageLength',
      'packageWidth',
      'packageHeight',
      'dangerousGoods',
      'specifications',
      'visibleCharacteristics',
      'imageAltTexts',
      'marketplaceAdaptation',
      'missingInfoQuestions',
    ],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed, webSources } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: true,
    timeoutMs: 65_000,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<
    Partial<AiGeneratedProductAnalysis> & {
      marketplaceAdaptation?: {
        adaptedTitle?: string;
        adaptedDescription?: string;
        adaptedBullets?: string[];
        adaptedTags?: string[];
        formattingNotes?: string;
      };
    }
  >(text);

  const cleanTitle =
    (typeof parsed.title === 'string' && parsed.title.trim()) ||
    params.productTitleHint?.trim() ||
    'Untitled Product Draft';
  const cleanDescription = typeof parsed.seoDescription === 'string' ? parsed.seoDescription.trim() : '';
  const cleanFeatures = toCleanStringArray(parsed.keyFeatures, 12);
  const cleanKeywords = toCleanStringArray(parsed.searchKeywords, 20);
  const cleanHighlights = toCleanStringArray(parsed.highlights, 10);

  const adaptedRaw = parsed.marketplaceAdaptation;
  const marketplaceAdaptation: MarketplaceContentAdaptation = {
    storeId: params.targetMarketplace?.storeId || '',
    storeName: params.targetMarketplace?.storeName || '',
    marketplaceType: params.targetMarketplace?.marketplaceType || 'universal',
    language: outputLanguage,
    adaptedTitle: (adaptedRaw?.adaptedTitle || cleanTitle).trim(),
    adaptedDescription: (adaptedRaw?.adaptedDescription || cleanDescription).trim(),
    adaptedBullets:
      Array.isArray(adaptedRaw?.adaptedBullets) && adaptedRaw.adaptedBullets.length > 0
        ? toCleanStringArray(adaptedRaw.adaptedBullets, profile.maxBulletPoints)
        : cleanFeatures.slice(0, profile.maxBulletPoints),
    adaptedTags:
      Array.isArray(adaptedRaw?.adaptedTags) && adaptedRaw.adaptedTags.length > 0
        ? toCleanStringArray(adaptedRaw.adaptedTags, profile.maxTags)
        : cleanKeywords.slice(0, profile.maxTags),
    formattingNotes:
      (typeof adaptedRaw?.formattingNotes === 'string' && adaptedRaw.formattingNotes.trim()) ||
      `Adapted for ${marketplaceLabel} (${profile.descriptionFormat}).`,
  };

  const specs = Array.isArray(parsed.specifications)
    ? parsed.specifications
        .filter((s) => s && typeof s.key === 'string' && typeof s.value === 'string' && s.key.trim() && s.value.trim())
        .slice(0, 40)
        .map((s) => ({
          key: s.key.trim(),
          value: s.value.trim(),
          source:
            s.source === 'web_search' || s.source === 'user_provided' || s.source === 'visual'
              ? s.source
              : ('visual' as const),
        }))
    : [];

  const questions = Array.isArray(parsed.missingInfoQuestions)
    ? parsed.missingInfoQuestions
        .filter((q) => q && typeof q.field === 'string' && typeof q.question === 'string' && q.field.trim())
        .slice(0, 6)
        .map((q) => ({
          field: q.field.trim(),
          question: q.question.trim(),
          reason: typeof q.reason === 'string' ? q.reason.trim() : '',
        }))
    : [];

  const rawAltTexts = toCleanStringArray(parsed.imageAltTexts, imageParts.length);
  const paddedAltTexts =
    imageParts.length > 0
      ? imageParts.map((_, idx) => rawAltTexts[idx] || `${cleanTitle} - product photo ${idx + 1}`)
      : [];

  const cleanSku =
    typeof parsed.suggestedSku === 'string'
      ? parsed.suggestedSku
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9_-]/g, '')
          .slice(0, 40)
      : '';

  return {
    title: cleanTitle,
    urduName: typeof parsed.urduName === 'string' ? parsed.urduName.trim() : '',
    brand:
      params.brandHint?.trim() ||
      (typeof parsed.brand === 'string' && parsed.brand.trim() ? parsed.brand.trim() : 'No Brand'),
    suggestedSku: params.sku?.trim() || cleanSku,
    seoDescription: cleanDescription,
    keyFeatures: cleanFeatures,
    searchKeywords: cleanKeywords,
    // Intentionally empty: user asked AI NOT to add a category to catalog during image analysis.
    suggestedCategory: '',
    specifications: specs,
    highlights: cleanHighlights,
    visibleCharacteristics: toCleanStringArray(parsed.visibleCharacteristics, 15),
    imageAltTexts: paddedAltTexts,
    packageWeight: toPositiveNumber(parsed.packageWeight, 3),
    packageLength: toPositiveNumber(parsed.packageLength, 1),
    packageWidth: toPositiveNumber(parsed.packageWidth, 1),
    packageHeight: toPositiveNumber(parsed.packageHeight, 1),
    productVolume: typeof parsed.productVolume === 'string' ? parsed.productVolume.trim().slice(0, 80) : '',
    dangerousGoods: normalizeDangerousGoods(parsed.dangerousGoods),
    language: outputLanguage,
    marketplaceAdaptation,
    webSources,
    modelUsed,
    missingInfoQuestions: questions,
  };
}

function normalizeCategoryToken(value: string): string {
  return value.replace(/^["'`\s]+|["'`\s]+$/g, '').trim();
}

export function resolveSelectedCategoryCandidate(
  candidates: MarketplaceCategory[],
  rawCategoryId: unknown
): MarketplaceCategory | null {
  if (candidates.length === 0) return null;
  const raw =
    typeof rawCategoryId === 'string' || typeof rawCategoryId === 'number'
      ? normalizeCategoryToken(String(rawCategoryId))
      : '';
  if (!raw) return null;

  const pipeIdx = raw.indexOf('|');
  const rawIdPart = pipeIdx >= 0 ? normalizeCategoryToken(raw.slice(0, pipeIdx)) : raw;
  const chosenId = rawIdPart.replace(/^id\s*[:#-]\s*/i, '').trim();
  const chosenLabel = pipeIdx >= 0 ? normalizeCategoryToken(raw.slice(pipeIdx + 1)) : raw;
  const idLower = chosenId.toLowerCase();
  const labelLower = chosenLabel.toLowerCase();

  if (chosenId) {
    const byId = candidates.find((c) => String(c.id).trim() === chosenId);
    if (byId) return byId;
    const byIdCi = candidates.find((c) => String(c.id).trim().toLowerCase() === idLower);
    if (byIdCi) return byIdCi;
  }

  const labelNeedles = Array.from(new Set([labelLower, idLower].filter(Boolean)));
  for (const needle of labelNeedles) {
    const exactNameOrPath = candidates.find(
      (c) =>
        c.name.trim().toLowerCase() === needle ||
        (c.path || '').trim().toLowerCase() === needle
    );
    if (exactNameOrPath) return exactNameOrPath;
  }

  if (labelLower.length >= 4) {
    const suffixMatches = candidates
      .filter((c) => {
        const p = (c.path || c.name).trim().toLowerCase();
        return p.endsWith(`> ${labelLower}`) || p.endsWith(labelLower);
      })
      .sort((a, b) => Number(b.leaf !== false) - Number(a.leaf !== false));
    if (suffixMatches.length > 0) return suffixMatches[0];
  }

  return null;
}

export async function selectBestMarketplaceCategoryWithGemini(params: {
  uid: string;
  productTitle: string;
  description?: string;
  brand?: string;
  imageRefs?: string[];
  candidates: MarketplaceCategory[];
  marketplaceLabel: string;
}): Promise<AiSelectCategoryResult> {
  if (params.candidates.length === 0) {
    throw new Error('No marketplace categories were provided to choose from.');
  }

  const normalizedCandidates = params.candidates
    .map((c) => ({
      ...c,
      id: String(c.id ?? '').trim(),
      name: (c.name || '').trim(),
      path: (c.path || c.name || '').trim(),
      leaf: c.leaf !== false,
    }))
    .filter((c) => c.id && c.name);

  if (normalizedCandidates.length === 0) {
    throw new Error('No valid marketplace categories were provided to choose from.');
  }

  const leafCandidates = normalizedCandidates.filter((c) => c.leaf);
  const selectable = (leafCandidates.length > 0 ? leafCandidates : normalizedCandidates).slice(0, 150);

  if (selectable.length === 1) {
    return {
      categoryId: selectable[0].id,
      categoryName: selectable[0].name,
      reason: 'Only one matching category was returned by the marketplace.',
    };
  }

  const ai = getGeminiClient();
  const imageParts = await loadImageInputParts(params.imageRefs || [], params.uid, 1);
  const candidateLines = selectable
    .map((c) => `${c.id} | ${c.path || c.name}`)
    .join('\n');

  const promptText = [
    `Select the SINGLE most accurate, specific ${params.marketplaceLabel} leaf category for this product from the exact list below.`,
    'You MUST return ONLY the exact numeric/string category ID (before the "|" symbol) in categoryId. Never invent a new ID.',
    '',
    `Product Title: ${params.productTitle}`,
    params.brand ? `Brand: ${params.brand}` : '',
    params.description ? `Description: ${params.description.slice(0, 800)}` : '',
    '',
    'Available Marketplace Categories (ID | Full Path):',
    candidateLines,
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      categoryId: { type: 'string', description: 'Exact category ID from the provided list (without the path).' },
      reason: { type: 'string', description: 'One concise sentence explaining why this category fits best.' },
    },
    required: ['categoryId', 'reason'],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction:
      'You are an e-commerce taxonomy classifier. Pick the single most relevant category ID verbatim from the supplied list.',
    schema,
    useGoogleSearch: false,
    timeoutMs: 35_000,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<{ categoryId?: string | number; reason?: string }>(text);
  const exact =
    resolveSelectedCategoryCandidate(selectable, parsed.categoryId) ||
    resolveSelectedCategoryCandidate(normalizedCandidates, parsed.categoryId);

  if (!exact) {
    throw new Error('AI returned a category that is not in the marketplace dropdown. Please select one manually or retry.');
  }

  return {
    categoryId: exact.id,
    categoryName: exact.name,
    reason:
      (typeof parsed.reason === 'string' && parsed.reason.trim()) ||
      `Matched "${params.productTitle}" to "${exact.path || exact.name}".`,
    modelUsed,
  };
}

function selectPromptOptions(options: string[], hintText: string, maxOpts = 80): string[] {
  if (options.length <= maxOpts) return options;
  const tokens = hintText
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const matched: string[] = [];
  const rest: string[] = [];
  for (const opt of options) {
    const low = opt.toLowerCase();
    if (tokens.some((t) => low.includes(t)) || /^(other|none|no brand|no warranty|multicolor|not specified)$/i.test(low)) {
      matched.push(opt);
    } else {
      rest.push(opt);
    }
  }
  return [...matched.slice(0, maxOpts), ...rest.slice(0, Math.max(0, maxOpts - matched.length))];
}

const CORE_LISTING_ATTR_KEYS_LOWER = new Set([
  'name',
  'description',
  'short_description',
  'brand',
  'sellersku',
  'price',
  'quantity',
  'special_price',
  'package_weight',
  'package_length',
  'package_width',
  'package_height',
]);

function normalizeAttrKeySlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function matchSingleOptionValue(clean: string, options: string[]): string {
  if (!clean) return '';
  const exact = options.find((o) => o === clean);
  if (exact) return exact;
  const low = clean.toLowerCase();
  const ci = options.find((o) => o.toLowerCase() === low);
  if (ci) return ci;
  const slug = normalizeAttrKeySlug(clean);
  if (slug.length >= 2) {
    const bySlug = options.find((o) => normalizeAttrKeySlug(o) === slug);
    if (bySlug) return bySlug;
  }
  if (low.length >= 2) {
    const partial = options.find((o) => {
      const oLow = o.trim().toLowerCase();
      return oLow.length >= 2 && (oLow.includes(low) || low.includes(oLow));
    });
    if (partial) return partial;
  }
  return '';
}

function matchAllowedOption(rawValue: string, options: string[], isRequired: boolean): string {
  const clean = rawValue.trim();
  if (clean) {
    const direct = matchSingleOptionValue(clean, options);
    if (direct) return direct;
    const segments = clean.split(/[,;/|]+/).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const segMatch = matchSingleOptionValue(seg, options);
      if (segMatch) return segMatch;
    }
  }
  if (isRequired) {
    const safeDefault = options.find((o) =>
      /^(no brand|no warranty|none|other|not specified|multicolor)$/i.test(o.trim())
    );
    return safeDefault || '';
  }
  return '';
}

export function mapAiAttributeValuesToSpecs(
  attributes: MarketplaceAttribute[],
  rawEntries: unknown
): Record<string, string | number | boolean> {
  const byExactName = new Map<string, MarketplaceAttribute>();
  const byLowerName = new Map<string, MarketplaceAttribute>();
  const byLowerLabel = new Map<string, MarketplaceAttribute>();
  const bySlug = new Map<string, MarketplaceAttribute>();

  for (const attr of attributes) {
    const trimmedName = (attr.name || '').trim();
    if (!trimmedName) continue;
    byExactName.set(trimmedName, attr);
    const lowName = trimmedName.toLowerCase();
    if (!byLowerName.has(lowName)) byLowerName.set(lowName, attr);
    const lowLabel = (attr.label || '').trim().toLowerCase();
    if (lowLabel && !byLowerLabel.has(lowLabel)) byLowerLabel.set(lowLabel, attr);
    const nameSlug = normalizeAttrKeySlug(trimmedName);
    if (nameSlug && !bySlug.has(nameSlug)) bySlug.set(nameSlug, attr);
    const labelSlug = normalizeAttrKeySlug(attr.label || '');
    if (labelSlug && !bySlug.has(labelSlug)) bySlug.set(labelSlug, attr);
  }

  const mappedAttributes: Record<string, string | number | boolean> = {};
  if (!Array.isArray(rawEntries)) return mappedAttributes;

  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as { name?: unknown; value?: unknown };
    if (typeof rec.name !== 'string') continue;
    const keyTrim = rec.name.trim();
    if (!keyTrim) continue;
    const keyLower = keyTrim.toLowerCase();
    const spec =
      byExactName.get(keyTrim) ||
      byLowerName.get(keyLower) ||
      byLowerLabel.get(keyLower) ||
      bySlug.get(normalizeAttrKeySlug(keyTrim));
    if (!spec) continue;

    const rawValues = Array.isArray(rec.value)
      ? rec.value.map((v) => (v === undefined || v === null ? '' : String(v).trim())).filter(Boolean)
      : rec.value === undefined || rec.value === null
        ? []
        : [String(rec.value).trim()].filter(Boolean);
    const rawStr = rawValues.join(', ');

    if (spec.inputType === 'boolean') {
      if (/^(true|yes|1)$/i.test(rawStr)) mappedAttributes[spec.name] = true;
      else if (/^(false|no|0)$/i.test(rawStr)) mappedAttributes[spec.name] = false;
    } else if (spec.inputType === 'number') {
      const normalized = rawStr.replace(/,/g, '');
      const directNum = Number(normalized);
      if (normalized && Number.isFinite(directNum)) {
        mappedAttributes[spec.name] = directNum;
      } else {
        const match = normalized.match(/-?\d+(?:\.\d+)?/);
        const extracted = match ? Number(match[0]) : NaN;
        if (Number.isFinite(extracted)) {
          mappedAttributes[spec.name] = extracted;
        }
      }
    } else if (spec.inputType === 'select' && Array.isArray(spec.options) && spec.options.length > 0) {
      let matched = matchAllowedOption(rawStr, spec.options, false);
      if (!matched && rawValues.length > 1) {
        for (const candidateVal of rawValues) {
          matched = matchAllowedOption(candidateVal, spec.options, false);
          if (matched) break;
        }
      }
      if (!matched && spec.required) {
        matched = matchAllowedOption(rawStr, spec.options, true);
      }
      if (matched) {
        mappedAttributes[spec.name] = matched;
      }
    } else if (rawStr) {
      mappedAttributes[spec.name] = rawStr.slice(0, 500);
    }
  }

  return mappedAttributes;
}

export async function fillMarketplaceListingFieldsWithGemini(params: {
  uid: string;
  product: Pick<
    UniversalProduct,
    'name' | 'description' | 'brand' | 'sku' | 'price' | 'currency' | 'stockQuantity' | 'weight' | 'dimensions' | 'attributes' | 'aiMetadata'
  >;
  imageRefs?: string[];
  categoryName: string;
  attributes: MarketplaceAttribute[];
  marketplaceLabel: string;
  existingValues?: Record<string, string | number | boolean>;
}): Promise<AiFillListingFieldsResult> {
  const ai = getGeminiClient();
  const imageParts = await loadImageInputParts(params.imageRefs || [], params.uid, 2);

  const hintText = [
    params.product.name,
    params.product.brand,
    params.product.description,
    JSON.stringify(params.product.attributes || {}),
    JSON.stringify(params.existingValues || {}),
  ]
    .filter(Boolean)
    .join(' ');

  const prioritizedAttrs = params.attributes
    .filter((attr) => !CORE_LISTING_ATTR_KEYS_LOWER.has(attr.name.trim().toLowerCase()))
    .sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)));

  const targetAttrs = prioritizedAttrs.slice(0, 80).map((attr) => ({
    name: attr.name,
    label: attr.label,
    required: attr.required,
    inputType: attr.inputType,
    options: attr.options ? selectPromptOptions(attr.options, hintText, 80) : undefined,
  }));

  const promptText = [
    `Fill all ${params.marketplaceLabel} listing fields and category attributes for the product below.`,
    'Use Google Search to look up any missing factual details (weight, package dimensions, materials, specs, battery/flammable/liquid status, brand) before falling back to safe defaults.',
    `Selected Category: ${params.categoryName}`,
    '',
    `Product Name: ${params.product.name}`,
    params.product.brand ? `Brand: ${params.product.brand}` : '',
    params.product.sku ? `SKU: ${params.product.sku}` : '',
    params.product.price ? `Price: ${params.product.currency || 'PKR'} ${params.product.price}` : '',
    params.product.weight ? `Current Weight (kg): ${params.product.weight}` : '',
    params.product.dimensions
      ? `Current Dimensions: ${params.product.dimensions.length}x${params.product.dimensions.width}x${params.product.dimensions.height} ${params.product.dimensions.unit}`
      : '',
    params.product.description ? `Description:\n${params.product.description.slice(0, 2000)}` : '',
    params.product.aiMetadata?.highlights?.length
      ? `Highlights: ${JSON.stringify(params.product.aiMetadata.highlights)}`
      : '',
    params.product.attributes && Object.keys(params.product.attributes).length > 0
      ? `Existing Product Attributes: ${JSON.stringify(params.product.attributes).slice(0, 1500)}`
      : '',
    params.existingValues && Object.keys(params.existingValues).length > 0
      ? `Current Form Values: ${JSON.stringify(params.existingValues).slice(0, 1500)}`
      : '',
    '',
    'Marketplace Category Attributes to fill (for each entry in attributeValues, set "name" to the EXACT attribute "name" key below — NOT "label". When "options" are provided, return an EXACT option string. Fill EVERY required=true attribute AND every relevant optional attribute you can determine from the title, description, images, or web search):',
    JSON.stringify(targetAttrs),
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      attributeValues: {
        type: 'array',
        description: 'One entry per filled marketplace attribute.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            value: { type: 'string' },
          },
          required: ['name', 'value'],
        },
      },
      listingFields: {
        type: 'object',
        properties: {
          listingTitle: { type: 'string' },
          urduName: { type: 'string', description: 'Product name in Urdu script.' },
          brand: { type: 'string', description: 'Brand name or "No Brand".' },
          description: { type: 'string' },
          highlights: { type: 'array', items: { type: 'string' } },
          packageWeight: { type: 'number', description: 'Packed parcel weight in kg (> 0).' },
          packageLength: { type: 'number', description: 'Packed parcel length in cm (> 0).' },
          packageWidth: { type: 'number', description: 'Packed parcel width in cm (> 0).' },
          packageHeight: { type: 'number', description: 'Packed parcel height in cm (> 0).' },
          productVolume: { type: 'string', description: 'Optional volume (e.g. "500 ml") or "".' },
          dangerousGoods: {
            type: 'string',
            description: '"None" or comma-separated subset of: Battery, Flammable, Liquid.',
          },
          sellerSku: { type: 'string' },
        },
        required: [
          'listingTitle',
          'urduName',
          'brand',
          'description',
          'highlights',
          'packageWeight',
          'packageLength',
          'packageWidth',
          'packageHeight',
          'dangerousGoods',
        ],
      },
    },
    required: ['attributeValues', 'listingFields'],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed, webSources } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction:
      'You are an expert Daraz & multi-marketplace listing specialist. Fill all required category attributes using exact allowed dropdown options and accurate product data from images and Google Search.',
    schema,
    useGoogleSearch: true,
    timeoutMs: 60_000,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<{
    attributeValues?: Array<{ name?: string; value?: unknown }>;
    listingFields?: Record<string, unknown>;
  }>(text);

  const mappedAttributes = mapAiAttributeValuesToSpecs(params.attributes, parsed.attributeValues);

  const lf = parsed.listingFields && typeof parsed.listingFields === 'object' ? parsed.listingFields : {};

  return {
    mappedAttributes,
    listingFields: {
      listingTitle: typeof lf.listingTitle === 'string' ? lf.listingTitle.trim() : undefined,
      urduName: typeof lf.urduName === 'string' ? lf.urduName.trim() : undefined,
      brand: typeof lf.brand === 'string' ? lf.brand.trim() : undefined,
      description: typeof lf.description === 'string' ? lf.description.trim() : undefined,
      highlights: toCleanStringArray(lf.highlights, 10),
      packageWeight: toPositiveNumber(lf.packageWeight, 3) || undefined,
      packageLength: toPositiveNumber(lf.packageLength, 1) || undefined,
      packageWidth: toPositiveNumber(lf.packageWidth, 1) || undefined,
      packageHeight: toPositiveNumber(lf.packageHeight, 1) || undefined,
      productVolume: typeof lf.productVolume === 'string' ? lf.productVolume.trim().slice(0, 80) : undefined,
      dangerousGoods:
        typeof lf.dangerousGoods === 'string' ? normalizeDangerousGoods(lf.dangerousGoods) : 'None',
      sellerSku: typeof lf.sellerSku === 'string' ? lf.sellerSku.trim().slice(0, 60) : undefined,
    },
    webSources,
    modelUsed,
  };
}

export async function refineUserSuggestionsWithGemini(params: {
  uid: string;
  mode: 'refine' | 'research';
  language?: string;
  imageRefs?: string[];
  targetMarketplace?: TargetMarketplacePromptContext;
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
}): Promise<AiRefineSuggestionsResult> {
  const ai = getGeminiClient();
  const outputLanguage = (params.language || 'English').trim() || 'English';
  const imageParts = await loadImageInputParts(params.imageRefs || [], params.uid, 2);
  const profile = params.targetMarketplace?.contentProfile || UNIVERSAL_CONTENT_PROFILE;
  const marketplaceLabel = params.targetMarketplace?.label || 'Universal Multi-Channel Catalog';

  const answeredEntries = Object.entries(params.userAnswers)
    .map(([field, ans]) => [field.trim(), ans.trim()] as const)
    .filter(([field, ans]) => field.length > 0 && ans.length > 0);
  const cleanSuggestion = (params.additionalSuggestion || '').trim();

  const promptLines =
    params.mode === 'research'
      ? [
          'MODE: WEB RESEARCH FOR MISSING DETAILS.',
          'Use Google Search to actively look up the product below and answer as many of the remaining missingQuestions as possible using verified online sources.',
          'For every question you find a verified answer for, record it in resolvedFromWeb, update the relevant structured field (brand, packageWeight in kg, packageLength/Width/Height in cm, productVolume, dangerousGoods, condition) and specifications (with source "web_search"), and REMOVE that question from remainingQuestions.',
          'Then refresh the listing copy (title, urduName, seoDescription, keyFeatures, highlights, searchKeywords, imageAltTexts, marketplaceAdaptation) so it naturally integrates the newly verified details in polished, high-converting SEO-friendly language.',
          'Keep ONLY truly unresolved questions (still unknown after web search) inside remainingQuestions (max 6).',
        ]
      : [
          'MODE: REFINE USER SUGGESTIONS INTO SEO-FRIENDLY LISTING COPY.',
          'The seller provided answers/suggestions (possibly in casual English, Urdu, or Roman Urdu).',
          '1. If the seller gave a new brand, model number, or clue — or if any other missingQuestions are still unanswered — use Google Search first to verify and enrich those product details.',
          '2. Rewrite EVERY user answer and the additionalSuggestion into clean, accurate, professional, SEO-friendly phrasing in the requested output language (without inventing false claims or certifications). Record each rewrite in refinedAnswers with field, originalAnswer, and seoValue.',
          '3. Update any matching structured fields accurately when confirmed by the user (e.g. "500 gram" -> packageWeight: 0.5, brand name -> brand, "12x8x4 cm" -> packageLength/Width/Height, "250 ml" -> productVolume, battery/flammable/liquid mentions -> dangerousGoods, condition -> condition).',
          '4. Weave the polished user facts smoothly into title, urduName (natural Urdu script), seoDescription, keyFeatures, highlights, searchKeywords, imageAltTexts, specifications (mark user-provided facts as source "user_provided", web-found as "web_search", keep existing verified specs), and marketplaceAdaptation.',
          '5. Record any previously unanswered question you solved via Google Search in resolvedFromWeb.',
          '6. Keep ONLY questions that remain BOTH unanswered by the user AND unfound via Google Search inside remainingQuestions (max 6). Do NOT invent new catalog categories.',
        ];

  const promptText = [
    ...promptLines,
    '',
    `Output Language: ${outputLanguage}`,
    `Target Marketplace: ${marketplaceLabel}${params.targetMarketplace?.storeName ? ` (Store: ${params.targetMarketplace.storeName})` : ''}`,
    `Title Max Length: ${profile.titleMaxLength} | Max Bullets: ${profile.maxBulletPoints} | Max Tags: ${profile.maxTags}`,
    `Uploaded Image Count Attached: ${imageParts.length}`,
    '',
    'Current Listing Draft:',
    `Title: ${params.draft.title || '(empty)'}`,
    params.draft.urduName ? `Urdu Name: ${params.draft.urduName}` : '',
    params.draft.brand ? `Brand: ${params.draft.brand}` : '',
    params.draft.sku ? `SKU: ${params.draft.sku}` : '',
    params.draft.condition ? `Condition: ${params.draft.condition}` : '',
    params.draft.packageWeight ? `Package Weight (kg): ${params.draft.packageWeight}` : '',
    params.draft.packageLength || params.draft.packageWidth || params.draft.packageHeight
      ? `Package Dimensions (cm): ${params.draft.packageLength || 0} x ${params.draft.packageWidth || 0} x ${params.draft.packageHeight || 0}`
      : '',
    params.draft.productVolume ? `Product Volume: ${params.draft.productVolume}` : '',
    params.draft.dangerousGoods ? `Dangerous Goods: ${params.draft.dangerousGoods}` : '',
    `Description:\n${params.draft.seoDescription || '(empty)'}`,
    params.draft.keyFeatures.length ? `Key Features: ${JSON.stringify(params.draft.keyFeatures)}` : '',
    params.draft.highlights.length ? `Highlights: ${JSON.stringify(params.draft.highlights)}` : '',
    params.draft.searchKeywords.length ? `Search Keywords: ${JSON.stringify(params.draft.searchKeywords)}` : '',
    params.draft.specifications.length
      ? `Current Specifications: ${JSON.stringify(params.draft.specifications)}`
      : '',
    '',
    params.missingQuestions.length > 0
      ? `Current Missing Info Questions:\n${JSON.stringify(params.missingQuestions)}`
      : 'Current Missing Info Questions: []',
    answeredEntries.length > 0
      ? `Seller Answers to Questions:\n${JSON.stringify(Object.fromEntries(answeredEntries))}`
      : 'Seller Answers to Questions: {}',
    cleanSuggestion ? `Seller Additional Suggestion / Note:\n${cleanSuggestion}` : '',
    imageParts.length > 0
      ? `Return ${imageParts.length} concise SEO-friendly imageAltTexts matching the attached images.`
      : 'Return [] for imageAltTexts.',
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      urduName: { type: 'string' },
      brand: { type: 'string' },
      condition: { type: 'string' },
      seoDescription: { type: 'string' },
      keyFeatures: { type: 'array', items: { type: 'string' } },
      highlights: { type: 'array', items: { type: 'string' } },
      searchKeywords: { type: 'array', items: { type: 'string' } },
      imageAltTexts: { type: 'array', items: { type: 'string' } },
      packageWeight: { type: 'number' },
      packageLength: { type: 'number' },
      packageWidth: { type: 'number' },
      packageHeight: { type: 'number' },
      productVolume: { type: 'string' },
      dangerousGoods: { type: 'string' },
      specifications: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            value: { type: 'string' },
            source: { type: 'string', description: 'visual, web_search, or user_provided' },
          },
          required: ['key', 'value', 'source'],
        },
      },
      refinedAnswers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            originalAnswer: { type: 'string' },
            seoValue: { type: 'string' },
          },
          required: ['field', 'originalAnswer', 'seoValue'],
        },
      },
      resolvedFromWeb: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            value: { type: 'string' },
            sourceNote: { type: 'string' },
          },
          required: ['field', 'value', 'sourceNote'],
        },
      },
      remainingQuestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            question: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['field', 'question', 'reason'],
        },
      },
      marketplaceAdaptation: {
        type: 'object',
        properties: {
          adaptedTitle: { type: 'string' },
          adaptedDescription: { type: 'string' },
          adaptedBullets: { type: 'array', items: { type: 'string' } },
          adaptedTags: { type: 'array', items: { type: 'string' } },
          formattingNotes: { type: 'string' },
        },
        required: [
          'adaptedTitle',
          'adaptedDescription',
          'adaptedBullets',
          'adaptedTags',
          'formattingNotes',
        ],
      },
      summary: { type: 'string', description: 'One concise sentence summarizing what was found online or refined.' },
    },
    required: [
      'title',
      'urduName',
      'seoDescription',
      'keyFeatures',
      'highlights',
      'searchKeywords',
      'specifications',
      'refinedAnswers',
      'resolvedFromWeb',
      'remainingQuestions',
      'summary',
    ],
  };

  const input: InteractionInputPart[] = [...imageParts, { type: 'text', text: promptText }];
  const { text, modelUsed, webSources } = await runJsonInteractionWithFallback(ai, {
    input,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: true,
    timeoutMs: 65_000,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<
    Partial<AiRefineSuggestionsResult> & {
      marketplaceAdaptation?: {
        adaptedTitle?: string;
        adaptedDescription?: string;
        adaptedBullets?: string[];
        adaptedTags?: string[];
        formattingNotes?: string;
      };
    }
  >(text);

  const cleanTitle =
    (typeof parsed.title === 'string' && parsed.title.trim()) ||
    params.draft.title ||
    'Untitled Product Draft';
  const cleanUrdu =
    (typeof parsed.urduName === 'string' && parsed.urduName.trim()) || params.draft.urduName || '';
  const cleanDescription =
    (typeof parsed.seoDescription === 'string' && parsed.seoDescription.trim()) ||
    params.draft.seoDescription ||
    '';
  const cleanFeatures = toCleanStringArray(parsed.keyFeatures, 12);
  const cleanHighlights = toCleanStringArray(parsed.highlights, 10);
  const cleanKeywords = toCleanStringArray(parsed.searchKeywords, 20);

  const refinedAnswers = Array.isArray(parsed.refinedAnswers)
    ? parsed.refinedAnswers
        .filter(
          (r) =>
            r &&
            typeof r.field === 'string' &&
            typeof r.seoValue === 'string' &&
            r.field.trim() &&
            r.seoValue.trim()
        )
        .slice(0, 20)
        .map((r) => ({
          field: r.field.trim(),
          originalAnswer:
            typeof r.originalAnswer === 'string' && r.originalAnswer.trim()
              ? r.originalAnswer.trim()
              : params.userAnswers[r.field.trim()] || cleanSuggestion,
          seoValue: r.seoValue.trim(),
        }))
    : [];

  const resolvedFromWeb = Array.isArray(parsed.resolvedFromWeb)
    ? parsed.resolvedFromWeb
        .filter(
          (r) =>
            r &&
            typeof r.field === 'string' &&
            typeof r.value === 'string' &&
            r.field.trim() &&
            r.value.trim()
        )
        .slice(0, 15)
        .map((r) => ({
          field: r.field.trim(),
          value: r.value.trim(),
          sourceNote: typeof r.sourceNote === 'string' ? r.sourceNote.trim() : 'Verified via web search',
        }))
    : [];

  const clearedFields = new Set<string>([
    ...answeredEntries.map(([f]) => f.toLowerCase()),
    ...resolvedFromWeb.map((r) => r.field.toLowerCase()),
  ]);

  const rawRemaining = Array.isArray(parsed.remainingQuestions)
    ? parsed.remainingQuestions
    : params.missingQuestions;
  const remainingQuestions = rawRemaining
    .filter(
      (q) =>
        q &&
        typeof q.field === 'string' &&
        typeof q.question === 'string' &&
        q.field.trim() &&
        q.question.trim() &&
        !clearedFields.has(q.field.trim().toLowerCase())
    )
    .slice(0, 6)
    .map((q) => ({
      field: q.field.trim(),
      question: q.question.trim(),
      reason: typeof q.reason === 'string' ? q.reason.trim() : '',
    }));

  const specs = Array.isArray(parsed.specifications)
    ? parsed.specifications
        .filter((s) => s && typeof s.key === 'string' && typeof s.value === 'string' && s.key.trim() && s.value.trim())
        .slice(0, 40)
        .map((s) => ({
          key: s.key.trim(),
          value: s.value.trim(),
          source:
            s.source === 'web_search' || s.source === 'user_provided' || s.source === 'visual'
              ? s.source
              : ('user_provided' as const),
        }))
    : params.draft.specifications.map((s) => ({
        key: s.key,
        value: s.value,
        source:
          s.source === 'web_search' || s.source === 'visual' ? (s.source as 'web_search' | 'visual') : ('user_provided' as const),
      }));

  const adaptedRaw = parsed.marketplaceAdaptation;
  const marketplaceAdaptation: MarketplaceContentAdaptation | undefined = adaptedRaw
    ? {
        storeId: params.targetMarketplace?.storeId || '',
        storeName: params.targetMarketplace?.storeName || '',
        marketplaceType: params.targetMarketplace?.marketplaceType || 'universal',
        language: outputLanguage,
        adaptedTitle: (adaptedRaw.adaptedTitle || cleanTitle).trim(),
        adaptedDescription: (adaptedRaw.adaptedDescription || cleanDescription).trim(),
        adaptedBullets:
          Array.isArray(adaptedRaw.adaptedBullets) && adaptedRaw.adaptedBullets.length > 0
            ? toCleanStringArray(adaptedRaw.adaptedBullets, profile.maxBulletPoints)
            : cleanFeatures.slice(0, profile.maxBulletPoints),
        adaptedTags:
          Array.isArray(adaptedRaw.adaptedTags) && adaptedRaw.adaptedTags.length > 0
            ? toCleanStringArray(adaptedRaw.adaptedTags, profile.maxTags)
            : cleanKeywords.slice(0, profile.maxTags),
        formattingNotes:
          (typeof adaptedRaw.formattingNotes === 'string' && adaptedRaw.formattingNotes.trim()) ||
          `Updated for ${marketplaceLabel}.`,
      }
    : undefined;

  const altTexts =
    imageParts.length > 0 ? toCleanStringArray(parsed.imageAltTexts, imageParts.length) : undefined;

  const summary =
    (typeof parsed.summary === 'string' && parsed.summary.trim()) ||
    (params.mode === 'research'
      ? resolvedFromWeb.length > 0
        ? `Found ${resolvedFromWeb.length} detail(s) online and updated your SEO listing copy.`
        : 'Completed web search; remaining items still need your confirmation below.'
      : `Refined ${Math.max(refinedAnswers.length, answeredEntries.length + (cleanSuggestion ? 1 : 0))} suggestion(s) into SEO-friendly listing copy.`);

  return {
    title: cleanTitle,
    urduName: cleanUrdu,
    brand: typeof parsed.brand === 'string' && parsed.brand.trim() ? parsed.brand.trim() : undefined,
    condition:
      typeof parsed.condition === 'string' && parsed.condition.trim() ? parsed.condition.trim() : undefined,
    seoDescription: cleanDescription,
    keyFeatures: cleanFeatures.length > 0 ? cleanFeatures : params.draft.keyFeatures,
    highlights: cleanHighlights.length > 0 ? cleanHighlights : params.draft.highlights,
    searchKeywords: cleanKeywords.length > 0 ? cleanKeywords : params.draft.searchKeywords,
    ...(altTexts && altTexts.length > 0 ? { imageAltTexts: altTexts } : {}),
    packageWeight: toPositiveNumber(parsed.packageWeight, 3) || undefined,
    packageLength: toPositiveNumber(parsed.packageLength, 1) || undefined,
    packageWidth: toPositiveNumber(parsed.packageWidth, 1) || undefined,
    packageHeight: toPositiveNumber(parsed.packageHeight, 1) || undefined,
    productVolume:
      typeof parsed.productVolume === 'string' && parsed.productVolume.trim()
        ? parsed.productVolume.trim().slice(0, 80)
        : undefined,
    dangerousGoods:
      typeof parsed.dangerousGoods === 'string' && parsed.dangerousGoods.trim()
        ? normalizeDangerousGoods(parsed.dangerousGoods)
        : undefined,
    specifications: specs,
    refinedAnswers,
    resolvedFromWeb,
    remainingQuestions,
    ...(marketplaceAdaptation ? { marketplaceAdaptation } : {}),
    webSources,
    modelUsed,
    summary,
  };
}

export async function adaptListingForMarketplaceWithGemini(params: {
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
  language?: string;
  targetMarketplace: TargetMarketplacePromptContext;
}): Promise<MarketplaceContentAdaptation> {
  const ai = getGeminiClient();
  const outputLanguage = (params.language || 'English').trim() || 'English';
  const profile = params.targetMarketplace.contentProfile || UNIVERSAL_CONTENT_PROFILE;

  const prompt = [
    'Adapt the following verified universal product draft for the target marketplace without inventing any new claims, certifications, or specifications.',
    `Output Language: ${outputLanguage}`,
    `Target Marketplace: ${params.targetMarketplace.label}${params.targetMarketplace.storeName ? ` (Store: ${params.targetMarketplace.storeName})` : ''}`,
    `Title Max Length: ${profile.titleMaxLength}`,
    `Max Bullet Points: ${profile.maxBulletPoints}`,
    `Max Tags: ${profile.maxTags}`,
    `Description Format: ${profile.descriptionFormat}`,
    `Style Guidelines: ${profile.styleGuidelines}`,
    `Compliance Notes: ${profile.complianceNotes}`,
    '',
    `Universal Title: ${params.draft.title}`,
    params.draft.brand ? `Brand: ${params.draft.brand}` : '',
    params.draft.condition ? `Condition: ${params.draft.condition}` : '',
    `Universal Description:\n${params.draft.seoDescription}`,
    `Key Selling Points: ${JSON.stringify(params.draft.keyFeatures)}`,
    `Highlights: ${JSON.stringify(params.draft.highlights)}`,
    `Search Keywords: ${JSON.stringify(params.draft.searchKeywords)}`,
    `Verified Specs: ${JSON.stringify(params.draft.specifications)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      adaptedTitle: { type: 'string' },
      adaptedDescription: { type: 'string' },
      adaptedBullets: { type: 'array', items: { type: 'string' } },
      adaptedTags: { type: 'array', items: { type: 'string' } },
      formattingNotes: { type: 'string' },
    },
    required: [
      'adaptedTitle',
      'adaptedDescription',
      'adaptedBullets',
      'adaptedTags',
      'formattingNotes',
    ],
  };

  const { text } = await runJsonInteractionWithFallback(ai, {
    input: prompt,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: false,
    timeoutMs: 45_000,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<{
    adaptedTitle?: string;
    adaptedDescription?: string;
    adaptedBullets?: string[];
    adaptedTags?: string[];
    formattingNotes?: string;
  }>(text);

  return {
    storeId: params.targetMarketplace.storeId || '',
    storeName: params.targetMarketplace.storeName || '',
    marketplaceType: params.targetMarketplace.marketplaceType,
    language: outputLanguage,
    adaptedTitle: parsed.adaptedTitle || params.draft.title,
    adaptedDescription: parsed.adaptedDescription || params.draft.seoDescription,
    adaptedBullets: Array.isArray(parsed.adaptedBullets)
      ? toCleanStringArray(parsed.adaptedBullets, profile.maxBulletPoints)
      : params.draft.keyFeatures.slice(0, profile.maxBulletPoints),
    adaptedTags: Array.isArray(parsed.adaptedTags)
      ? toCleanStringArray(parsed.adaptedTags, profile.maxTags)
      : params.draft.searchKeywords.slice(0, profile.maxTags),
    formattingNotes:
      parsed.formattingNotes ||
      `Adapted for ${params.targetMarketplace.label} (${profile.descriptionFormat}).`,
  };
}

export async function enrichBulkProductTextWithGemini(params: {
  name: string;
  brand?: string;
  category?: string;
  description?: string;
  attributes?: Record<string, string | number | boolean>;
}): Promise<{
  title: string;
  seoDescription: string;
  keyFeatures: string[];
  searchKeywords: string[];
  suggestedCategory: string;
  highlights: string[];
}> {
  const ai = getGeminiClient();

  const prompt = [
    'Generate accurate SEO title, factual description, key features, search keywords, and highlights from this imported catalog row.',
    'Keep suggestedCategory equal to the Current Category if given, otherwise empty string "".',
    'Do NOT invent certifications or claims beyond the fields provided.',
    `Product Name: ${params.name}`,
    params.brand ? `Brand: ${params.brand}` : '',
    params.category ? `Current Category: ${params.category}` : '',
    params.description ? `Raw Description: ${params.description}` : '',
    params.attributes && Object.keys(params.attributes).length > 0
      ? `Confirmed Attributes: ${JSON.stringify(params.attributes)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      seoDescription: { type: 'string' },
      keyFeatures: { type: 'array', items: { type: 'string' } },
      searchKeywords: { type: 'array', items: { type: 'string' } },
      suggestedCategory: { type: 'string' },
      highlights: { type: 'array', items: { type: 'string' } },
    },
    required: [
      'title',
      'seoDescription',
      'keyFeatures',
      'searchKeywords',
      'suggestedCategory',
      'highlights',
    ],
  };

  const { text } = await runJsonInteractionWithFallback(ai, {
    input: prompt,
    systemInstruction: SYSTEM_INSTRUCTION,
    schema,
    useGoogleSearch: false,
    timeoutMs: BULK_ITEM_TIMEOUT_MS,
    thinkingLevel: 'low',
  });

  const parsed = parseLooseGeminiJson<{
    title?: string;
    seoDescription?: string;
    keyFeatures?: string[];
    searchKeywords?: string[];
    suggestedCategory?: string;
    highlights?: string[];
  }>(text);

  return {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : params.name,
    seoDescription: typeof parsed.seoDescription === 'string' ? parsed.seoDescription.trim() : '',
    keyFeatures: toCleanStringArray(parsed.keyFeatures, 10),
    searchKeywords: toCleanStringArray(parsed.searchKeywords, 15),
    suggestedCategory: params.category?.trim() || '',
    highlights: toCleanStringArray(parsed.highlights, 8),
  };
}

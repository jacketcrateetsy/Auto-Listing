import { GoogleGenAI, Type, type GenerateContentResponse } from '@google/genai';
import type {
  AdapterContentProfile,
  AiGeneratedProductAnalysis,
  MarketplaceContentAdaptation,
  MarketplaceType,
} from '../../src/types/domain.ts';
import { readMediaReferenceForAi } from './mediaStorage.ts';
import { BULK_ITEM_TIMEOUT_MS, withTimeout } from './aiValidation.ts';

export function safeParseGeminiJson<T>(rawText: string | undefined): T {
  const trimmed = (rawText ?? '').trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(unfenced || '{}') as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object.');
    }
    return parsed as T;
  } catch {
    throw new Error('AI model returned an invalid JSON response. Please retry.');
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Add it to your environment secrets to run live AI analysis.'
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

async function generateContentWithFallback(
  ai: GoogleGenAI,
  requestFactory: (model: string) => Parameters<typeof ai.models.generateContent>[0],
  options: { maxAttempts?: number; timeoutMs?: number } = {}
): Promise<GenerateContentResponse> {
  const models = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
  const maxAttempts = options.maxAttempts ?? 1;
  const timeoutMs = options.timeoutMs ?? 45_000;
  let lastError: unknown;

  for (const model of models) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const params = requestFactory(model);
        return await withTimeout(
          ai.models.generateContent(params),
          timeoutMs,
          `Gemini ${model} request`
        );
      } catch (err: unknown) {
        lastError = err;
        const errMsg = err instanceof Error ? err.message : String(err);
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? (err as { status: number }).status
            : 0;
        const isRateLimitOrTimeout =
          status === 429 ||
          status === 503 ||
          status === 504 ||
          errMsg.toLowerCase().includes('timed out') ||
          errMsg.toLowerCase().includes('quota') ||
          errMsg.toLowerCase().includes('exhausted') ||
          errMsg.toLowerCase().includes('unavailable');

        console.warn(
          `Gemini API generateContent failed with model ${model} (attempt ${attempt}/${maxAttempts}, status ${status}): ${errMsg}`
        );

        if (isRateLimitOrTimeout) {
          break;
        } else if ((status === 503 || status === 429) && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        } else {
          break;
        }
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

const UNIVERSAL_CONTENT_PROFILE: AdapterContentProfile = {
  titleMaxLength: 200,
  maxBulletPoints: 6,
  maxTags: 12,
  descriptionFormat: 'plain_and_bullets',
  styleGuidelines:
    'Write a clean, marketplace-neutral product title, clear description, and scannable selling points suitable for multi-channel syndication.',
  complianceNotes:
    'State only verified facts and visible characteristics. Do not make unverified warranty, certification, or material claims.',
};

const SYSTEM_INSTRUCTION = `You are a factual, strict multi-marketplace e-commerce catalog analyst and SEO copywriter.
CRITICAL ACCURACY RULES:
1. Analyze ONLY what is visibly present in the provided product images and explicitly stated in the user's product title, supplier info, attributes, and notes.
2. NEVER invent, guess, or fabricate technical specifications, certifications (such as FDA, CE, ISO, RoHS, PTA approved, Halal), exact materials, dimensions, weights, battery capacities, wattage, or warranty claims unless clearly visible on packaging/labels in the images or explicitly provided in user inputs.
3. For any important marketplace attribute (e.g. exact dimensions, net weight, material composition, voltage/power rating, warranty duration, origin country, box contents) that cannot be verified from the images or user notes, DO NOT include it in specifications and instead add a clear, actionable confirmation question in missingInfoQuestions.
4. For image analysis, describe ONLY visible characteristics (color, shape, finish, visible ports/buttons, text legible on labels/packaging) and write accurate, descriptive accessibility alt text for each uploaded image without claiming hidden or unverified specs.
5. Respect the requested output language for customer-facing copy while keeping JSON keys in English.
6. When a target marketplace profile is supplied, adapt marketplaceAdaptation strictly according to that marketplace's formatting guidelines and length limits.`;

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

  const imageParts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
  for (const ref of params.imageRefs.slice(0, 6)) {
    const loaded = await readMediaReferenceForAi(ref, params.uid);
    if (loaded) {
      imageParts.push({
        inlineData: {
          mimeType: loaded.mimeType,
          data: loaded.data,
        },
      });
    }
  }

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
    'Analyze the uploaded product images and supplied product details to produce an accurate universal listing draft and a marketplace-adapted preview.',
    `Output Language for all generated customer-facing text: ${outputLanguage}`,
    `Uploaded Image Count: ${imageParts.length}`,
    params.productTitleHint ? `Basic Product Title / Name: ${params.productTitleHint}` : '',
    params.brandHint ? `Confirmed Brand Name: ${params.brandHint}` : '',
    params.condition ? `Product Condition: ${params.condition}` : '',
    params.sku ? `SKU: ${params.sku}` : '',
    typeof params.price === 'number' && params.price > 0
      ? `Listing Price: ${params.currency || ''} ${params.price}`.trim()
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
    `Marketplace Compliance Notes: ${profile.complianceNotes}`,
    '',
    imageParts.length > 0
      ? `Return exactly ${imageParts.length} imageAltTexts entries, one per uploaded image in order, describing only what is visibly shown.`
      : 'No images were uploaded, so return empty arrays for visibleCharacteristics and imageAltTexts.',
    'Remember: NEVER fabricate unverified specs, materials, certifications, dimensions, or claims. Flag missing important details in missingInfoQuestions.',
  ]
    .filter(Boolean)
    .join('\n');

  const parts = [...imageParts, { text: promptText }];

  const response = await generateContentWithFallback(ai, (model) => ({
    model,
    contents: { parts },
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: {
            type: Type.STRING,
            description: `Concise, SEO-friendly universal product title in ${outputLanguage} based strictly on verified details.`,
          },
          seoDescription: {
            type: Type.STRING,
            description: `Well-structured, factual e-commerce product description in ${outputLanguage}.`,
          },
          keyFeatures: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: `4 to 7 key selling points / bullet points in ${outputLanguage} derived from verified evidence.`,
          },
          searchKeywords: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: `8 to 12 relevant marketplace search keywords and tags in ${outputLanguage}.`,
          },
          suggestedCategory: {
            type: Type.STRING,
            description: 'Recommended universal e-commerce category path.',
          },
          specifications: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                key: { type: Type.STRING },
                value: { type: Type.STRING },
                source: {
                  type: Type.STRING,
                  description: 'Either visual or user_provided',
                },
              },
              required: ['key', 'value', 'source'],
            },
            description: 'Only specifications directly observed in images or explicitly stated by the user.',
          },
          highlights: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: `3 to 5 short highlight bullets in ${outputLanguage} suitable for product summary sections.`,
          },
          visibleCharacteristics: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Factual visual observations identified directly from uploaded images (colors, finish, visible ports/controls, packaging label text). Empty if no images.',
          },
          imageAltTexts: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: `Accessible, factual alt text suggestions in ${outputLanguage} matching each uploaded image in order without inventing hidden specs.`,
          },
          marketplaceAdaptation: {
            type: Type.OBJECT,
            properties: {
              adaptedTitle: {
                type: Type.STRING,
                description: `Store/marketplace-adapted listing title in ${outputLanguage} respecting the max length and marketplace style.`,
              },
              adaptedDescription: {
                type: Type.STRING,
                description: `Store/marketplace-adapted description in ${outputLanguage} respecting description format guidelines.`,
              },
              adaptedBullets: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: `Up to ${profile.maxBulletPoints} marketplace-adapted selling bullet points.`,
              },
              adaptedTags: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: `Up to ${profile.maxTags} marketplace search tags.`,
              },
              formattingNotes: {
                type: Type.STRING,
                description: 'Brief note explaining how the listing was tailored for the selected marketplace rules.',
              },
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
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                field: { type: Type.STRING },
                question: { type: Type.STRING },
                reason: { type: Type.STRING },
              },
              required: ['field', 'question', 'reason'],
            },
            description: 'Questions asking the user to confirm missing or unverified specs instead of making assumptions.',
          },
        },
        required: [
          'title',
          'seoDescription',
          'keyFeatures',
          'searchKeywords',
          'suggestedCategory',
          'specifications',
          'highlights',
          'visibleCharacteristics',
          'imageAltTexts',
          'marketplaceAdaptation',
          'missingInfoQuestions',
        ],
      },
    },
  }));

  const parsed = safeParseGeminiJson<
    AiGeneratedProductAnalysis & {
      marketplaceAdaptation?: {
        adaptedTitle?: string;
        adaptedDescription?: string;
        adaptedBullets?: string[];
        adaptedTags?: string[];
        formattingNotes?: string;
      };
    }
  >(response.text);

  const adaptedRaw = parsed.marketplaceAdaptation;
  const marketplaceAdaptation: MarketplaceContentAdaptation = {
    storeId: params.targetMarketplace?.storeId,
    storeName: params.targetMarketplace?.storeName,
    marketplaceType: params.targetMarketplace?.marketplaceType || 'universal',
    language: outputLanguage,
    adaptedTitle: adaptedRaw?.adaptedTitle || parsed.title || params.productTitleHint || 'Untitled Product Draft',
    adaptedDescription: adaptedRaw?.adaptedDescription || parsed.seoDescription || '',
    adaptedBullets: Array.isArray(adaptedRaw?.adaptedBullets)
      ? adaptedRaw.adaptedBullets
      : Array.isArray(parsed.keyFeatures)
        ? parsed.keyFeatures.slice(0, profile.maxBulletPoints)
        : [],
    adaptedTags: Array.isArray(adaptedRaw?.adaptedTags)
      ? adaptedRaw.adaptedTags
      : Array.isArray(parsed.searchKeywords)
        ? parsed.searchKeywords.slice(0, profile.maxTags)
        : [],
    formattingNotes:
      adaptedRaw?.formattingNotes ||
      `Adapted for ${marketplaceLabel} (${profile.descriptionFormat}).`,
  };

  return {
    title: parsed.title || params.productTitleHint || 'Untitled Product Draft',
    seoDescription: parsed.seoDescription || '',
    keyFeatures: Array.isArray(parsed.keyFeatures) ? parsed.keyFeatures : [],
    searchKeywords: Array.isArray(parsed.searchKeywords) ? parsed.searchKeywords : [],
    suggestedCategory: parsed.suggestedCategory || 'General Merchandise',
    specifications: Array.isArray(parsed.specifications) ? parsed.specifications : [],
    highlights: Array.isArray(parsed.highlights) ? parsed.highlights : [],
    visibleCharacteristics: Array.isArray(parsed.visibleCharacteristics)
      ? parsed.visibleCharacteristics
      : [],
    imageAltTexts:
      imageParts.length > 0 && Array.isArray(parsed.imageAltTexts)
        ? parsed.imageAltTexts.slice(0, imageParts.length)
        : [],
    language: outputLanguage,
    marketplaceAdaptation,
    missingInfoQuestions: Array.isArray(parsed.missingInfoQuestions) ? parsed.missingInfoQuestions : [],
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

  const response = await generateContentWithFallback(ai, (model) => ({
    model,
    contents: prompt,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          adaptedTitle: { type: Type.STRING },
          adaptedDescription: { type: Type.STRING },
          adaptedBullets: { type: Type.ARRAY, items: { type: Type.STRING } },
          adaptedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
          formattingNotes: { type: Type.STRING },
        },
        required: [
          'adaptedTitle',
          'adaptedDescription',
          'adaptedBullets',
          'adaptedTags',
          'formattingNotes',
        ],
      },
    },
  }));

  const parsed = safeParseGeminiJson<{
    adaptedTitle?: string;
    adaptedDescription?: string;
    adaptedBullets?: string[];
    adaptedTags?: string[];
    formattingNotes?: string;
  }>(response.text);

  return {
    storeId: params.targetMarketplace.storeId,
    storeName: params.targetMarketplace.storeName,
    marketplaceType: params.targetMarketplace.marketplaceType,
    language: outputLanguage,
    adaptedTitle: parsed.adaptedTitle || params.draft.title,
    adaptedDescription: parsed.adaptedDescription || params.draft.seoDescription,
    adaptedBullets: Array.isArray(parsed.adaptedBullets)
      ? parsed.adaptedBullets.slice(0, profile.maxBulletPoints)
      : params.draft.keyFeatures.slice(0, profile.maxBulletPoints),
    adaptedTags: Array.isArray(parsed.adaptedTags)
      ? parsed.adaptedTags.slice(0, profile.maxTags)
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
    'Generate accurate SEO title, factual description, key features, search keywords, suggested category, and highlights from this imported catalog row.',
    'Do NOT invent specifications, materials, certifications, or claims beyond the fields provided.',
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

  const response = await generateContentWithFallback(ai, (model) => ({
    model,
    contents: prompt,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          seoDescription: { type: Type.STRING },
          keyFeatures: { type: Type.ARRAY, items: { type: Type.STRING } },
          searchKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
          suggestedCategory: { type: Type.STRING },
          highlights: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: [
          'title',
          'seoDescription',
          'keyFeatures',
          'searchKeywords',
          'suggestedCategory',
          'highlights',
        ],
      },
    },
  }),
    { maxAttempts: 1, timeoutMs: BULK_ITEM_TIMEOUT_MS }
  );

  const parsed = safeParseGeminiJson<{
    title?: string;
    seoDescription?: string;
    keyFeatures?: string[];
    searchKeywords?: string[];
    suggestedCategory?: string;
    highlights?: string[];
  }>(response.text);
  return {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : params.name,
    seoDescription: typeof parsed.seoDescription === 'string' ? parsed.seoDescription : '',
    keyFeatures: Array.isArray(parsed.keyFeatures) ? parsed.keyFeatures : [],
    searchKeywords: Array.isArray(parsed.searchKeywords) ? parsed.searchKeywords : [],
    suggestedCategory:
      typeof parsed.suggestedCategory === 'string' ? parsed.suggestedCategory : params.category || '',
    highlights: Array.isArray(parsed.highlights) ? parsed.highlights : [],
  };
}

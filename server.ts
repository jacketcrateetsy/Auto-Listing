import './server/config/loadEnv.ts';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { MarketplaceType, UniversalProduct } from './src/types/domain.ts';
import { requireAuth, type AuthenticatedRequest } from './server/auth/verifyFirebaseToken.ts';
import { getMarketplaceAdapter, listAdapterCapabilities } from './server/adapters/registry.ts';
import {
  DarazAdapter,
  buildDarazAuthorizeUrl,
  deriveDarazAuthorizeUrl,
  type DarazTokenExchangeResult,
} from './server/adapters/DarazAdapter.ts';
import type { AdapterContext, StoreConnectionConfig } from './server/adapters/types.ts';
import { isOriginAllowed, parseAllowedOrigins, resolveServerPort } from './server/config/serverConfig.ts';
import { createUserRateLimiter } from './server/middleware/rateLimit.ts';
import {
  BULK_TOTAL_BUDGET_MS,
  validateAdaptListingBody,
  validateAnalyzeProductBody,
  validateBulkEnrichBody,
  validateCredentialUpdateBody,
  validateFillListingFieldsBody,
  validatePublishFields,
  validateRefineSuggestionsBody,
  validateSelectCategoryBody,
} from './server/services/aiValidation.ts';
import {
  deleteStoreCredentials,
  getDecryptedStoreCredentials,
  getStoreCredentialStatus,
  getVaultHealth,
  saveStoreCredentials,
  validateMasterKeyConfig,
} from './server/services/credentialVault.ts';
import {
  DARAZ_OAUTH_CALLBACK_PATH,
  DARAZ_OAUTH_COOKIE_NAME,
  DARAZ_OAUTH_STATE_TTL_MS,
  DarazOAuthStateStore,
  classifyDarazOAuthError,
  getDarazStateCookieOptions,
  getDefaultDarazOAuthStateStore,
  parseCookieHeader,
  renderDarazOAuthCallbackHtml,
  resolveDarazOAuthCallbackUrl,
  shouldUseSecureCrossSiteCookie,
} from './server/services/darazOAuth.ts';
import { getOwnedStoreConfig, verifyOwnedProduct } from './server/services/firestoreResourceService.ts';
import {
  adaptListingForMarketplaceWithGemini,
  analyzeProductImagesWithGemini,
  enrichBulkProductTextWithGemini,
  fillMarketplaceListingFieldsWithGemini,
  refineUserSuggestionsWithGemini,
  selectBestMarketplaceCategoryWithGemini,
  type TargetMarketplacePromptContext,
} from './server/services/geminiService.ts';
import {
  MAX_VIDEO_BYTES,
  filterOwnedMediaRefs,
  getMediaStorageHealth,
  parseOwnedMediaRef,
  readMediaFileForUser,
  saveUploadedBase64Image,
  saveUploadedVideoBuffer,
} from './server/services/mediaStorage.ts';
import { generateUserGuidePdfBuffer } from './server/services/pdfGuideService.ts';

function isMarketplaceType(val: unknown): val is MarketplaceType {
  return val === 'daraz' || val === 'shopify' || val === 'woocommerce' || val === 'custom';
}

function mapErrorStatus(message: string, fallback = 500): number {
  if (message.startsWith('Forbidden:')) return 403;
  if (message.includes('not found')) return 404;
  if (message.startsWith('Unable to decrypt ')) return 409;
  if (message.startsWith('Invalid ') || message.startsWith('Provide at least') || message.startsWith('Unsupported ')) {
    return 400;
  }
  if (/resource_exhausted|quota|rate[- ]limit|too many requests|"code"\s*:\s*429|\(429\)/i.test(message)) {
    return 429;
  }
  if (/timed out|timeout|aborted due to timeout|deadline|"code"\s*:\s*503|service unavailable|overloaded/i.test(message)) {
    return 503;
  }
  return fallback;
}

export interface ApiAppDependencies {
  allowedOrigins?: Set<string>;
  requireAuthMiddleware?: RequestHandler;
  getAdapter?: typeof getMarketplaceAdapter;
  getOwnedStore?: typeof getOwnedStoreConfig;
  verifyProduct?: typeof verifyOwnedProduct;
  getDecryptedCredentials?: typeof getDecryptedStoreCredentials;
  getCredentialStatus?: typeof getStoreCredentialStatus;
  saveCredentials?: typeof saveStoreCredentials;
  deleteCredentials?: typeof deleteStoreCredentials;
  analyzeProduct?: typeof analyzeProductImagesWithGemini;
  adaptListing?: typeof adaptListingForMarketplaceWithGemini;
  enrichBulkItem?: typeof enrichBulkProductTextWithGemini;
  selectCategory?: typeof selectBestMarketplaceCategoryWithGemini;
  fillListingFields?: typeof fillMarketplaceListingFieldsWithGemini;
  refineSuggestions?: typeof refineUserSuggestionsWithGemini;
  bulkTotalBudgetMs?: number;
  darazCallbackUrl?: string;
  darazOAuthStore?: DarazOAuthStateStore;
  exchangeDarazCode?: (ctx: AdapterContext, code: string) => Promise<DarazTokenExchangeResult>;
  rateLimits?: {
    mediaUpload?: RequestHandler;
    analyze?: RequestHandler;
    adapt?: RequestHandler;
    bulkEnrich?: RequestHandler;
    oauthStart?: RequestHandler;
    oauthCallback?: RequestHandler;
  };
}

export function createApiApp(deps: ApiAppDependencies = {}) {
  const allowedOrigins = deps.allowedOrigins ?? parseAllowedOrigins(process.env);
  const authMiddleware = deps.requireAuthMiddleware ?? (requireAuth as unknown as RequestHandler);
  const getAdapter = deps.getAdapter ?? getMarketplaceAdapter;
  const getOwnedStore = deps.getOwnedStore ?? getOwnedStoreConfig;
  const verifyProduct = deps.verifyProduct ?? verifyOwnedProduct;
  const getDecryptedCredentials = deps.getDecryptedCredentials ?? getDecryptedStoreCredentials;
  const getCredentialStatus = deps.getCredentialStatus ?? getStoreCredentialStatus;
  const saveCredentials = deps.saveCredentials ?? saveStoreCredentials;
  const deleteCredentials = deps.deleteCredentials ?? deleteStoreCredentials;
  const analyzeProduct = deps.analyzeProduct ?? analyzeProductImagesWithGemini;
  const adaptListing = deps.adaptListing ?? adaptListingForMarketplaceWithGemini;
  const enrichBulkItem = deps.enrichBulkItem ?? enrichBulkProductTextWithGemini;
  const selectCategory = deps.selectCategory ?? selectBestMarketplaceCategoryWithGemini;
  const fillListingFields = deps.fillListingFields ?? fillMarketplaceListingFieldsWithGemini;
  const refineSuggestions = deps.refineSuggestions ?? refineUserSuggestionsWithGemini;
  const bulkTotalBudgetMs = deps.bulkTotalBudgetMs ?? BULK_TOTAL_BUDGET_MS;
  const darazOAuthStore = deps.darazOAuthStore ?? getDefaultDarazOAuthStateStore();
  const exchangeDarazCode =
    deps.exchangeDarazCode ??
    ((ctx: AdapterContext, code: string) => new DarazAdapter().exchangeAuthorizationCode(ctx, code));

  const mediaUploadLimiter =
    deps.rateLimits?.mediaUpload ??
    createUserRateLimiter({ windowMs: 60_000, maxRequests: 40, keyPrefix: 'media-upload' });
  const analyzeLimiter =
    deps.rateLimits?.analyze ??
    createUserRateLimiter({ windowMs: 60_000, maxRequests: 15, keyPrefix: 'ai-analyze' });
  const adaptLimiter =
    deps.rateLimits?.adapt ??
    createUserRateLimiter({ windowMs: 60_000, maxRequests: 20, keyPrefix: 'ai-adapt' });
  const bulkEnrichLimiter =
    deps.rateLimits?.bulkEnrich ??
    createUserRateLimiter({ windowMs: 60_000, maxRequests: 10, keyPrefix: 'ai-bulk' });
  const oauthStartLimiter =
    deps.rateLimits?.oauthStart ??
    createUserRateLimiter({ windowMs: 60_000, maxRequests: 20, keyPrefix: 'daraz-oauth-start' });
  const oauthCallbackLimiter =
    deps.rateLimits?.oauthCallback ??
    createUserRateLimiter({ windowMs: 60_000, maxRequests: 30, keyPrefix: 'daraz-oauth-callback' });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '15mb' }));

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (!err) {
      next();
      return;
    }
    const errObj = err as { type?: string; status?: number };
    if (errObj.type === 'entity.too.large' || errObj.status === 413) {
      res.status(413).json({ error: 'Request payload is too large (maximum 15 MB).' });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Malformed JSON request body.' });
      return;
    }
    res.status(400).json({ error: 'Invalid request body.' });
  });

  // Exact-origin CORS & security headers on /api (never wildcard "*")
  app.use('/api', (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const host = req.get('host') || '';
    const selfOrigin = host ? `${req.protocol}://${host}` : '';
    const isSameOrigin = Boolean(origin && selfOrigin && origin === selfOrigin);
    const permitted = !origin || isSameOrigin || isOriginAllowed(origin, allowedOrigins);

    if (origin && permitted && !isSameOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      if (origin && !permitted) {
        res.status(403).json({ error: 'CORS origin not allowed.' });
        return;
      }
      res.status(204).end();
      return;
    }

    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'Multi-Store AI Listing Agent API' });
  });

  // User Guide & OAuth PDF Manual (Public)
  app.get('/api/docs/user-guide.pdf', async (_req, res) => {
    try {
      const pdfBuffer = await generateUserGuidePdfBuffer();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="Multi-Store-AI-Agent-User-Guide-OAuth.pdf"');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(pdfBuffer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to generate PDF guide.' });
    }
  });

  // Non-secret vault & storage backend status (authenticated)
  app.get('/api/vault/health', authMiddleware, (_req: AuthenticatedRequest, res) => {
    res.json({
      ...getVaultHealth(),
      mediaStorage: getMediaStorageHealth(),
    });
  });

  // Adapter metadata capabilities (non-secret public schema)
  app.get('/api/adapters/definitions', (_req, res) => {
    res.json({ adapters: listAdapterCapabilities() });
  });

  // Media upload & serving (prevents oversized base64 blobs in Firestore)
  app.post('/api/media/upload', authMiddleware, mediaUploadLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const body = req.body as { dataUrl?: unknown };
      if (!body || typeof body.dataUrl !== 'string' || !body.dataUrl.trim()) {
        res.status(400).json({ error: 'Missing image dataUrl.' });
        return;
      }
      const saved = await saveUploadedBase64Image(uid, body.dataUrl);
      res.json(saved);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Image upload failed.' });
    }
  });

  const rawVideoParser = express.raw({
    type: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v'],
    limit: MAX_VIDEO_BYTES,
  });

  app.post(
    '/api/media/upload-video',
    authMiddleware,
    mediaUploadLimiter,
    rawVideoParser,
    (err: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (!err) {
        next();
        return;
      }
      const errObj = err as { type?: string; status?: number };
      if (errObj.type === 'entity.too.large' || errObj.status === 413) {
        res.status(413).json({
          error: `Uploaded video is too large (maximum ${Math.floor(MAX_VIDEO_BYTES / (1024 * 1024))} MB).`,
        });
        return;
      }
      res.status(400).json({ error: 'Invalid video upload payload.' });
    },
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const uid = req.user!.uid;
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({
            error: `Unsupported or empty video file. Upload an MP4, WebM, or MOV video up to ${Math.floor(MAX_VIDEO_BYTES / (1024 * 1024))} MB.`,
          });
          return;
        }
        const declaredMime = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
        const saved = await saveUploadedVideoBuffer(uid, req.body, declaredMime);
        res.json(saved);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Video upload failed.';
        res.status(mapErrorStatus(message, 400)).json({ error: message });
      }
    }
  );

  app.get('/api/media/:uid/:filename', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = String(req.params.uid);
      const filename = String(req.params.filename);
      if (req.user!.uid !== uid) {
        res.status(403).json({ error: 'Forbidden: You do not have permission to access this media.' });
        return;
      }
      const media = await readMediaFileForUser(uid, filename);
      res.setHeader('Content-Type', media.mimeType);
      res.setHeader('Content-Length', String(media.sizeBytes));
      res.setHeader('Content-Disposition', `inline; filename="${media.filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(media.buffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message.startsWith('Invalid ')) {
        res.status(400).json({ error: 'Invalid media identifier.' });
        return;
      }
      res.status(404).json({ error: 'Media not found.' });
    }
  });

  // Backend-only Encrypted Credential Vault Endpoints
  app.get('/api/stores/:storeId/credentials/status', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const status = await getCredentialStatus(auth, storeId);
      res.json(status);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to inspect credential status.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.put('/api/stores/:storeId/credentials', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const validated = validateCredentialUpdateBody(req.body);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }
      const summary = await saveCredentials(
        auth,
        storeId,
        {
          appSecret: validated.value.appSecret,
          accessToken: validated.value.accessToken,
          refreshToken: validated.value.refreshToken,
          webhookSecret: validated.value.webhookSecret,
          customHeaderName: validated.value.customHeaderName,
          customHeaderValue: validated.value.customHeaderValue,
        },
        validated.value.mergeExisting
      );
      res.json(summary);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to encrypt and save credentials.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/stores/:storeId/credentials/refresh', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const authoritativeStore = await getOwnedStore(auth, storeId);
      const secrets = await getDecryptedCredentials(auth, storeId);
      const adapter = getAdapter(authoritativeStore.marketplaceType);
      const result = await adapter.refreshToken({
        store: authoritativeStore,
        secrets,
      });

      if (!result.ok) {
        res.status(400).json(result);
        return;
      }

      const status = await saveCredentials(
        auth,
        storeId,
        {
          accessToken: result.newAccessToken,
          refreshToken: result.newRefreshToken,
        },
        true
      );

      res.json({
        ok: true,
        isDemoMock: result.isDemoMock,
        message: result.message,
        expiresInSeconds: result.expiresInSeconds,
        credentialStatus: status,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Token refresh failed.';
      res.status(mapErrorStatus(message, 400)).json({ error: message });
    }
  });

  app.delete('/api/stores/:storeId/credentials', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const result = await deleteCredentials(auth, storeId);
      res.json({ ok: true, ...result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete store credentials.';
      console.error(`Credential deletion failed for store: ${message}`);
      res.status(mapErrorStatus(message, 500)).json({ ok: false, error: message });
    }
  });

  // Daraz Open Platform OAuth 2.0 Authorization Flow
  const getConfiguredDarazCallbackUrl = (): string => {
    if (deps.darazCallbackUrl !== undefined) {
      return resolveDarazOAuthCallbackUrl({
        DARAZ_OAUTH_CALLBACK_URL: deps.darazCallbackUrl,
        NODE_ENV: process.env.NODE_ENV,
      });
    }
    return resolveDarazOAuthCallbackUrl(process.env);
  };

  app.get('/api/daraz/oauth/config', authMiddleware, (_req: AuthenticatedRequest, res) => {
    try {
      const callbackUrl = getConfiguredDarazCallbackUrl();
      res.json({ callbackUrl });
    } catch (err) {
      const detail = err instanceof Error ? err.message : '';
      res.status(500).json({
        error: detail || 'Daraz OAuth callback URL is not configured on the backend.',
      });
    }
  });

  app.get('/api/daraz/oauth/url', authMiddleware, oauthStartLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = typeof req.query.storeId === 'string' ? req.query.storeId.trim() : '';
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(storeId)) {
        res.status(400).json({ error: 'Valid storeId query parameter is required.' });
        return;
      }

      let callbackUrl: string;
      try {
        callbackUrl = getConfiguredDarazCallbackUrl();
      } catch (err) {
        const detail = err instanceof Error ? err.message : '';
        res.status(500).json({
          error: detail || 'Daraz OAuth callback URL is not configured on the backend.',
        });
        return;
      }
      const callbackOrigin = new URL(callbackUrl).origin;

      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      const host = req.get('host') || '';
      const selfOrigin = host ? `${req.protocol}://${host}` : '';
      if (
        origin &&
        origin !== selfOrigin &&
        origin !== callbackOrigin &&
        !isOriginAllowed(origin, allowedOrigins)
      ) {
        res.status(403).json({ error: 'CORS origin not allowed.' });
        return;
      }

      const authoritativeStore = await getOwnedStore(auth, storeId);
      if (authoritativeStore.marketplaceType !== 'daraz') {
        res.status(400).json({ error: 'Daraz OAuth authorization is only supported for Daraz stores.' });
        return;
      }
      if (authoritativeStore.mode !== 'live') {
        res.status(400).json({ error: 'Switch this Daraz store to Live Mode before starting OAuth authorization.' });
        return;
      }
      const appKey = (authoritativeStore.appKey || '').trim();
      if (!appKey) {
        res.status(400).json({ error: 'Save your Daraz App Key first before authorizing with Daraz.' });
        return;
      }

      const apiBaseUrl = (authoritativeStore.apiBaseUrl || 'https://api.daraz.pk/rest').trim();
      try {
        deriveDarazAuthorizeUrl(apiBaseUrl);
      } catch (urlErr) {
        res.status(400).json({
          error: urlErr instanceof Error ? urlErr.message : 'Invalid Daraz API Base URL.',
        });
        return;
      }

      const secrets = await getDecryptedCredentials(auth, storeId);
      if (!secrets.appSecret || !secrets.appSecret.trim()) {
        res.status(400).json({
          error: 'Save your Daraz App Secret in Store Connections before authorizing with Daraz.',
        });
        return;
      }

      const openerOrigin = origin || callbackOrigin;
      const { state, nonce } = darazOAuthStore.create({
        ownerId: auth.ownerId,
        storeId,
        idToken: auth.idToken,
        openerOrigin,
        callbackUrl,
        apiBaseUrl,
      });

      const url = buildDarazAuthorizeUrl({
        apiBaseUrl,
        appKey,
        redirectUri: callbackUrl,
        state,
        forceAuth: true,
      });

      const useSecureCookie = shouldUseSecureCrossSiteCookie(req);
      res.cookie(DARAZ_OAUTH_COOKIE_NAME, nonce, getDarazStateCookieOptions(useSecureCookie, true));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.json({
        url,
        callbackUrl,
        expiresInSeconds: Math.floor(DARAZ_OAUTH_STATE_TTL_MS / 1000),
        serverTimestampMs: Date.now(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to initialize Daraz OAuth.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.get('/api/daraz/oauth/status', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = typeof req.query.storeId === 'string' ? req.query.storeId.trim() : '';
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(storeId)) {
        res.status(400).json({ error: 'Valid storeId query parameter is required.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');

      const outcome = darazOAuthStore.consumeOutcome(auth.ownerId, storeId);
      if (outcome?.status === 'success' && outcome.credentialStatus) {
        res.json({
          status: 'success',
          completedAt: outcome.completedAt,
          credentialStatus: outcome.credentialStatus,
        });
        return;
      }
      if (outcome?.status === 'error') {
        res.json({
          status: 'error',
          completedAt: outcome.completedAt,
          error: outcome.error || 'Daraz OAuth authorization failed. Please try again.',
        });
        return;
      }

      const credentialStatus = await getCredentialStatus(auth, storeId);
      res.json({
        status: 'pending',
        credentialStatus,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to inspect Daraz OAuth status.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.get(
    [DARAZ_OAUTH_CALLBACK_PATH, `${DARAZ_OAUTH_CALLBACK_PATH}/`],
    oauthCallbackLimiter,
    async (req: Request, res: Response) => {
      const useSecureCookie = shouldUseSecureCrossSiteCookie(req);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      res.clearCookie(DARAZ_OAUTH_COOKIE_NAME, getDarazStateCookieOptions(useSecureCookie, false));

      const sendCallbackHtml = (
        statusCode: number,
        params: Parameters<typeof renderDarazOAuthCallbackHtml>[0]
      ) => {
        const rendered = renderDarazOAuthCallbackHtml(params);
        res.setHeader('Content-Security-Policy', rendered.cspHeader);
        res.status(statusCode).type('text/html; charset=utf-8').send(rendered.html);
      };

      const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
      const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
      const providerError = typeof req.query.error === 'string' ? req.query.error.trim().slice(0, 128) : '';
      const providerErrorDesc =
        typeof req.query.error_description === 'string'
          ? req.query.error_description.trim().slice(0, 256)
          : '';
      const cookies = parseCookieHeader(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined);
      const cookieNonce = cookies[DARAZ_OAUTH_COOKIE_NAME] || '';

      const pending = darazOAuthStore.consume(state, cookieNonce);
      if (!pending) {
        sendCallbackHtml(400, {
          success: false,
          error:
            state && !cookieNonce
              ? 'Missing OAuth security cookie. Your browser may be blocking third-party cookies (common in embedded previews or Incognito). Open the app directly in a standard browser tab and click "Authorize with Daraz" again.'
              : 'Invalid, expired, or already-used OAuth state. Please start the Daraz connection again from Store Connections.',
        });
        return;
      }

      const finishPendingError = (statusCode: number, error: string) => {
        darazOAuthStore.recordOutcome(pending.ownerId, {
          status: 'error',
          storeId: pending.storeId,
          error,
        });
        sendCallbackHtml(statusCode, {
          success: false,
          storeId: pending.storeId,
          targetOrigin: pending.openerOrigin,
          error,
        });
      };

      if (providerError) {
        console.error('Daraz OAuth callback returned provider error:', providerError.replace(/[^a-zA-Z0-9_.-]/g, '_'));
        finishPendingError(400, classifyDarazOAuthError(providerError, providerErrorDesc));
        return;
      }

      if (!code || code.length > 512) {
        finishPendingError(
          400,
          'Daraz did not return a valid authorization code. Please click "Authorize with Daraz" and try again.'
        );
        return;
      }

      try {
        const auth = { ownerId: pending.ownerId, idToken: pending.idToken };
        const authoritativeStore = await getOwnedStore(auth, pending.storeId);
        const currentApiBaseUrl = (authoritativeStore.apiBaseUrl || 'https://api.daraz.pk/rest').trim();

        if (
          authoritativeStore.marketplaceType !== 'daraz' ||
          authoritativeStore.mode !== 'live' ||
          !(authoritativeStore.appKey || '').trim() ||
          currentApiBaseUrl !== pending.apiBaseUrl
        ) {
          finishPendingError(
            400,
            'This Daraz store configuration changed or is no longer eligible for OAuth. Please restart authorization from Store Connections.'
          );
          return;
        }

        const secrets = await getDecryptedCredentials(auth, pending.storeId);
        if (!secrets.appSecret || !secrets.appSecret.trim()) {
          finishPendingError(
            400,
            'Daraz App Secret is missing from the credential vault. Save it in Store Connections and try again.'
          );
          return;
        }

        const exchange = await exchangeDarazCode({ store: authoritativeStore, secrets }, code);
        if (!exchange.ok || !exchange.accessToken) {
          const safeCode = (exchange.errorCode || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64);
          console.error(`Daraz OAuth token exchange failed (code=${safeCode})`);
          finishPendingError(400, classifyDarazOAuthError(exchange.errorCode, exchange.message));
          return;
        }

        const credentialStatus = await saveCredentials(
          auth,
          pending.storeId,
          {
            accessToken: exchange.accessToken,
            refreshToken: exchange.refreshToken,
          },
          true
        );

        darazOAuthStore.recordOutcome(pending.ownerId, {
          status: 'success',
          storeId: pending.storeId,
          credentialStatus,
        });
        sendCallbackHtml(200, {
          success: true,
          storeId: pending.storeId,
          credentialStatus,
          targetOrigin: pending.openerOrigin,
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : '';
        const isNotFound = rawMsg.toLowerCase().includes('not found');
        const isAuthExpired =
          rawMsg.includes('HTTP 401') ||
          rawMsg.startsWith('Forbidden:') ||
          /unauthenticated|expired|invalid.*token/i.test(rawMsg);
        console.error(
          `Daraz OAuth callback failed (reason=${isAuthExpired ? 'session_or_permission' : isNotFound ? 'store_not_found' : 'storage_or_internal'})`
        );
        // Never return 502/503/504 from the callback so upstream proxies do not intercept the response.
        finishPendingError(
          isNotFound ? 404 : 500,
          isAuthExpired
            ? 'Your sign-in session expired while authorizing with Daraz. Return to the app and click "Authorize with Daraz" again.'
            : isNotFound
              ? 'The target Daraz store could not be found. Return to Store Connections and try again.'
              : 'Failed to save Daraz authorization tokens securely. Please try again.'
        );
      }
    }
  );

  // Modular Marketplace Adapter Endpoints (Always resolve authoritative store config from Firestore)
  app.post('/api/adapters/:marketplaceType/test-connection', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store } = (req.body || {}) as { store?: StoreConnectionConfig };
      if (!store?.storeId || typeof store.storeId !== 'string') {
        res.status(400).json({ error: 'store.storeId is required.' });
        return;
      }
      const authoritativeStore = await getOwnedStore(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedCredentials(auth, store.storeId);
      const adapter = getAdapter(marketplaceType);
      const result = await adapter.testConnection({
        store: authoritativeStore,
        secrets,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection test failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/categories', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store, query } = (req.body || {}) as { store?: StoreConnectionConfig; query?: unknown };
      if (!store?.storeId || typeof store.storeId !== 'string') {
        res.status(400).json({ error: 'store.storeId is required.' });
        return;
      }
      if (query !== undefined && (typeof query !== 'string' || query.length > 200)) {
        res.status(400).json({ error: 'query must be a string up to 200 characters.' });
        return;
      }
      let storeMode = 'unknown';
      const authoritativeStore = await getOwnedStore(auth, store.storeId);
      storeMode = authoritativeStore.mode;
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedCredentials(auth, store.storeId);
      const adapter = getAdapter(marketplaceType);
      const result = await adapter.fetchCategories({ store: authoritativeStore, secrets }, query);
      if (result.categories.length === 0 && !(query || '').trim()) {
        console.warn(`[categories] ${marketplaceType} (${storeMode}) returned 0 categories for empty query.`);
      }
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch categories.';
      const queryLen = typeof req.body?.query === 'string' ? req.body.query.length : 0;
      console.warn(`[categories] ${String(req.params.marketplaceType || 'unknown')} (queryLen=${queryLen}) failed: ${message}`);
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/attributes', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store, categoryId } = (req.body || {}) as { store?: StoreConnectionConfig; categoryId?: unknown };
      if (!store?.storeId || typeof store.storeId !== 'string' || typeof categoryId !== 'string' || !categoryId.trim()) {
        res.status(400).json({ error: 'store.storeId and categoryId are required.' });
        return;
      }
      if (categoryId.length > 120) {
        res.status(400).json({ error: 'categoryId exceeds maximum length of 120 characters.' });
        return;
      }
      const authoritativeStore = await getOwnedStore(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedCredentials(auth, store.storeId);
      const adapter = getAdapter(marketplaceType);
      const result = await adapter.fetchAttributes({ store: authoritativeStore, secrets }, categoryId.trim());
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch attributes.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/publish', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const rawBody = (req.body || {}) as {
        store?: StoreConnectionConfig;
        product?: UniversalProduct;
        userConfirmed?: unknown;
      };

      if (rawBody.userConfirmed !== true) {
        res.status(400).json({ error: 'Explicit user confirmation is required before publishing.' });
        return;
      }
      if (!rawBody.store?.storeId || typeof rawBody.store.storeId !== 'string' || !rawBody.product?.id || typeof rawBody.product.id !== 'string') {
        res.status(400).json({ error: 'Valid store and product are required.' });
        return;
      }

      const validatedFields = validatePublishFields(rawBody);
      if (!validatedFields.ok) {
        res.status(validatedFields.status).json({ error: validatedFields.error });
        return;
      }

      const rawImages = Array.isArray(rawBody.product.images) ? rawBody.product.images : [];
      if (rawImages.length > 20) {
        res.status(400).json({ error: 'At most 20 product images are allowed per listing.' });
        return;
      }
      for (const ref of rawImages) {
        if (typeof ref === 'string' && ref.trim().startsWith('/api/media/')) {
          if (!parseOwnedMediaRef(ref.trim(), auth.ownerId)) {
            res.status(403).json({ error: "Forbidden: Cannot publish another user's uploaded image." });
            return;
          }
        }
      }
      const extraMediaRefs: unknown[] = [
        rawBody.product.attributes?.videoUrl,
        rawBody.product.attributes?.buyerPromotionImage,
        rawBody.product.aiMetadata?.videoUrl,
        rawBody.product.aiMetadata?.buyerPromotionImage,
        ...Object.values(validatedFields.value.mappedAttributes || {}),
      ];
      for (const ref of extraMediaRefs) {
        if (typeof ref === 'string' && ref.trim().startsWith('/api/media/')) {
          if (!parseOwnedMediaRef(ref.trim(), auth.ownerId)) {
            res.status(403).json({ error: "Forbidden: Cannot publish another user's uploaded media." });
            return;
          }
        }
      }

      const authoritativeStore = await getOwnedStore(auth, rawBody.store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      await verifyProduct(auth, rawBody.product.id);

      const safeImages = filterOwnedMediaRefs(rawImages, auth.ownerId);
      const rawPromoRef =
        (typeof rawBody.product.attributes?.buyerPromotionImage === 'string' &&
          rawBody.product.attributes.buyerPromotionImage.trim()) ||
        (typeof rawBody.product.aiMetadata?.buyerPromotionImage === 'string' &&
          rawBody.product.aiMetadata.buyerPromotionImage.trim()) ||
        '';
      const safePromoRef = rawPromoRef
        ? filterOwnedMediaRefs([rawPromoRef], auth.ownerId)[0] || ''
        : '';
      const imagesToUpload =
        marketplaceType === 'daraz' && safePromoRef
          ? [safePromoRef, ...safeImages.filter((u) => u !== safePromoRef)].slice(0, 20)
          : safeImages;
      const safeProduct: UniversalProduct = {
        ...rawBody.product,
        ownerId: auth.ownerId,
        images: safeImages,
      };

      const secrets = await getDecryptedCredentials(auth, rawBody.store.storeId);
      const adapter = getAdapter(marketplaceType);
      const ctx = { store: authoritativeStore, secrets };

      const imgUpload = await adapter.uploadImages(ctx, imagesToUpload);
      if (!imgUpload.ok) {
        res.status(400).json({
          ok: false,
          isDemoMock: authoritativeStore.mode === 'demo',
          status: 'failed',
          message: imgUpload.error || 'Image upload failed. Live publishing has been blocked.',
        });
        return;
      }

      const payload = {
        product: safeProduct,
        mappedCategoryId: validatedFields.value.mappedCategoryId,
        mappedCategoryName: validatedFields.value.mappedCategoryName || safeProduct.category || '',
        mappedAttributes: validatedFields.value.mappedAttributes,
        listingTitle: validatedFields.value.listingTitle || safeProduct.name,
        listingPrice:
          validatedFields.value.listingPrice !== undefined
            ? validatedFields.value.listingPrice
            : safeProduct.price,
        listingStock:
          validatedFields.value.listingStock !== undefined
            ? validatedFields.value.listingStock
            : safeProduct.stockQuantity,
        uploadedImageUrls: imgUpload.uploadedUrls,
      };

      const publishResult = validatedFields.value.externalListingId
        ? await adapter.updateProduct(ctx, validatedFields.value.externalListingId, payload)
        : await adapter.createProduct(ctx, payload);

      res.json(publishResult);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Publishing failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/status', authMiddleware, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store, externalListingId } = (req.body || {}) as {
        store?: StoreConnectionConfig;
        externalListingId?: unknown;
      };
      if (
        !store?.storeId ||
        typeof store.storeId !== 'string' ||
        typeof externalListingId !== 'string' ||
        !externalListingId.trim()
      ) {
        res.status(400).json({ error: 'store.storeId and externalListingId are required.' });
        return;
      }
      if (externalListingId.length > 200) {
        res.status(400).json({ error: 'externalListingId exceeds maximum length of 200 characters.' });
        return;
      }
      const authoritativeStore = await getOwnedStore(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedCredentials(auth, store.storeId);
      const adapter = getAdapter(marketplaceType);
      const result = await adapter.fetchListingStatus(
        { store: authoritativeStore, secrets },
        externalListingId.trim()
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Status check failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  // Server-side Gemini AI Product Analysis, Marketplace Adaptation & Bulk Enrichment
  async function resolveTargetMarketplaceContext(
    uid: string,
    idToken: string,
    storeId?: string
  ): Promise<TargetMarketplacePromptContext | undefined> {
    if (!storeId || typeof storeId !== 'string' || !storeId.trim()) {
      return undefined;
    }
    const authoritativeStore = await getOwnedStore({ ownerId: uid, idToken }, storeId.trim());
    const adapter = getAdapter(authoritativeStore.marketplaceType);
    return {
      marketplaceType: authoritativeStore.marketplaceType,
      label: adapter.capabilities.label,
      storeName: authoritativeStore.displayName,
      storeId: authoritativeStore.storeId,
      contentProfile: adapter.capabilities.contentProfile,
    };
  }

  app.post('/api/ai/analyze-product', authMiddleware, analyzeLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const validated = validateAnalyzeProductBody(req.body, uid);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }

      const targetMarketplace = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        validated.value.storeId
      );

      const result = await analyzeProduct({
        uid,
        ...validated.value,
        targetMarketplace,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI analysis failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/ai/adapt-listing', authMiddleware, adaptLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const validated = validateAdaptListingBody(req.body);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }

      const resolved = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        validated.value.storeId
      );

      const targetMarketplace: TargetMarketplacePromptContext = resolved || {
        marketplaceType: 'universal',
        label: 'Universal Multi-Channel Catalog',
      };

      const marketplaceAdaptation = await adaptListing({
        draft: validated.value.draft,
        language: validated.value.language,
        targetMarketplace,
      });

      res.json({ marketplaceAdaptation });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Marketplace adaptation failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/ai/select-category', authMiddleware, adaptLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const validated = validateSelectCategoryBody(req.body, uid);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }

      const resolved = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        validated.value.storeId
      );

      const result = await selectCategory({
        uid,
        productTitle: validated.value.productTitle,
        description: validated.value.description,
        brand: validated.value.brand,
        imageRefs: validated.value.imageRefs,
        candidates: validated.value.candidates,
        marketplaceLabel: resolved?.label || 'Daraz Pakistan',
      });

      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI category selection failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/ai/fill-listing-fields', authMiddleware, analyzeLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const validated = validateFillListingFieldsBody(req.body, uid);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }

      const resolved = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        validated.value.storeId
      );

      const result = await fillListingFields({
        uid,
        product: validated.value.product,
        imageRefs: validated.value.imageRefs,
        categoryName: validated.value.categoryName,
        attributes: validated.value.attributes,
        marketplaceLabel: resolved?.label || 'Daraz Pakistan',
        existingValues: validated.value.existingValues,
      });

      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI listing field fill failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/ai/refine-suggestions', authMiddleware, analyzeLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const validated = validateRefineSuggestionsBody(req.body, uid);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }

      const targetMarketplace = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        validated.value.storeId
      );

      const result = await refineSuggestions({
        uid,
        mode: validated.value.mode,
        language: validated.value.language,
        imageRefs: validated.value.imageRefs,
        targetMarketplace,
        draft: validated.value.draft,
        missingQuestions: validated.value.missingQuestions,
        userAnswers: validated.value.userAnswers,
        additionalSuggestion: validated.value.additionalSuggestion,
      });

      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI suggestion refinement failed.';
      res.status(mapErrorStatus(message, 500)).json({ error: message });
    }
  });

  app.post('/api/ai/bulk-enrich', authMiddleware, bulkEnrichLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const validated = validateBulkEnrichBody(req.body);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }

      const startedAt = Date.now();
      const results: Array<
        | ({
            ok: true;
            sku: string;
          } & Awaited<ReturnType<typeof enrichBulkProductTextWithGemini>>)
        | {
            ok: false;
            sku: string;
            error: string;
          }
      > = [];
      let succeeded = 0;
      let failed = 0;

      for (const item of validated.value.items) {
        if (Date.now() - startedAt >= bulkTotalBudgetMs) {
          results.push({
            ok: false,
            sku: item.sku,
            error: 'Skipped because the batch time budget was exceeded. Retry remaining rows in a smaller batch.',
          });
          failed += 1;
          continue;
        }
        try {
          const enriched = await enrichBulkItem(item);
          results.push({ ok: true, sku: item.sku, ...enriched });
          succeeded += 1;
        } catch (itemErr) {
          const errorMessage = itemErr instanceof Error ? itemErr.message : 'Row enrichment failed.';
          results.push({ ok: false, sku: item.sku, error: errorMessage });
          failed += 1;
        }
      }

      res.json({
        results,
        summary: {
          total: validated.value.items.length,
          succeeded,
          failed,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Bulk AI enrichment failed.';
      res.status(500).json({ error: message });
    }
  });

  return app;
}

export async function startServer() {
  const port = resolveServerPort(process.env);
  const allowedOrigins = parseAllowedOrigins(process.env);

  const keyCheck = validateMasterKeyConfig();
  if (!keyCheck.valid) {
    throw new Error(`Credential vault initialization failed: ${keyCheck.message}`);
  }
  const vaultHealth = getVaultHealth();
  console.log(
    `Credential Vault ready (backend=${vaultHealth.storageBackend}, keySource=${vaultHealth.masterKeySource}, format=${vaultHealth.keyFormat}, gcpSecretManager=${vaultHealth.gcpSecretManagerEnabled})`
  );

  const mediaHealth = getMediaStorageHealth();
  console.log(
    `Media Storage ready (backend=${mediaHealth.backend}, persistent=${mediaHealth.persistent})`
  );
  if (mediaHealth.warning) {
    console.warn(`Media Storage warning: ${mediaHealth.warning}`);
  }

  const app = createApiApp({ allowedOrigins });

  // Vite / Static Asset Serving
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  return app.listen(port, '0.0.0.0', () => {
    console.log(`Multi-Store AI Listing Agent server running on http://0.0.0.0:${port}`);
  });
}

function isDirectEntry(): boolean {
  try {
    const entryArg = process.argv[1];
    if (!entryArg) return false;
    const current = fs.realpathSync(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync(path.resolve(entryArg));
    return current === entry;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err instanceof Error ? err.message : 'Unknown error');
    process.exit(1);
  });
}

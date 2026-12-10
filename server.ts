import './server/config/loadEnv.ts';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import type { MarketplaceType, UniversalProduct } from './src/types/domain.ts';
import { requireAuth, type AuthenticatedRequest } from './server/auth/verifyFirebaseToken.ts';
import { getMarketplaceAdapter, listAdapterCapabilities } from './server/adapters/registry.ts';
import type { StoreConnectionConfig } from './server/adapters/types.ts';
import {
  deleteStoreCredentials,
  getDecryptedStoreCredentials,
  getStoreCredentialStatus,
  getVaultHealth,
  saveStoreCredentials,
  validateMasterKeyConfig,
} from './server/services/credentialVault.ts';
import { getOwnedStoreConfig, verifyOwnedProduct } from './server/services/firestoreResourceService.ts';
import {
  adaptListingForMarketplaceWithGemini,
  analyzeProductImagesWithGemini,
  enrichBulkProductTextWithGemini,
  type TargetMarketplacePromptContext,
} from './server/services/geminiService.ts';
import { filterOwnedMediaRefs, resolveMediaFilePath, saveUploadedBase64Image } from './server/services/mediaStorage.ts';
import { generateUserGuidePdfBuffer } from './server/services/pdfGuideService.ts';

const PORT = 3000;

function isMarketplaceType(val: unknown): val is MarketplaceType {
  return val === 'daraz' || val === 'shopify' || val === 'woocommerce' || val === 'custom';
}

async function startServer() {
  const keyCheck = validateMasterKeyConfig();
  if (!keyCheck.valid) {
    throw new Error(`Credential vault initialization failed: ${keyCheck.message}`);
  }
  const vaultHealth = getVaultHealth();
  console.log(
    `Credential Vault ready (backend=${vaultHealth.storageBackend}, keySource=${vaultHealth.masterKeySource}, format=${vaultHealth.keyFormat}, gcpSecretManager=${vaultHealth.gcpSecretManagerEnabled})`
  );

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '15mb' }));
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'Multi-Store AI Listing Agent API' });
  });

  // User Guide & OAuth PDF Manual (Public / Open in new tab)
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
  app.get('/api/vault/health', requireAuth, (_req: AuthenticatedRequest, res) => {
    res.json(getVaultHealth());
  });

  // Adapter metadata capabilities (non-secret public schema)
  app.get('/api/adapters/definitions', (_req, res) => {
    res.json({ adapters: listAdapterCapabilities() });
  });

  // Media upload & serving (prevents oversized base64 blobs in Firestore)
  app.post('/api/media/upload', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const { dataUrl } = req.body as { dataUrl?: string };
      if (!dataUrl || typeof dataUrl !== 'string') {
        res.status(400).json({ error: 'Missing image dataUrl.' });
        return;
      }
      const saved = saveUploadedBase64Image(uid, dataUrl);
      res.json(saved);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Image upload failed.' });
    }
  });

  app.get('/api/media/:uid/:filename', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const uid = String(req.params.uid);
      const filename = String(req.params.filename);
      if (req.user!.uid !== uid) {
        res.status(403).json({ error: 'Forbidden: You do not have permission to access this media.' });
        return;
      }
      const { filePath, mimeType } = resolveMediaFilePath(uid, filename);
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(filePath);
    } catch {
      res.status(404).json({ error: 'Media not found.' });
    }
  });

  // Backend-only Encrypted Credential Vault Endpoints (AES-256-GCM ciphertext stored in Firestore)
  app.get('/api/stores/:storeId/credentials/status', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const status = await getStoreCredentialStatus(auth, storeId);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to inspect credential status.' });
    }
  });

  app.put('/api/stores/:storeId/credentials', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const body = req.body as {
        appSecret?: string;
        accessToken?: string;
        refreshToken?: string;
        webhookSecret?: string;
        customHeaderName?: string;
        customHeaderValue?: string;
        mergeExisting?: boolean;
      };
      const summary = await saveStoreCredentials(
        auth,
        storeId,
        {
          appSecret: body.appSecret,
          accessToken: body.accessToken,
          refreshToken: body.refreshToken,
          webhookSecret: body.webhookSecret,
          customHeaderName: body.customHeaderName,
          customHeaderValue: body.customHeaderValue,
        },
        body.mergeExisting !== false
      );
      res.json(summary);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to encrypt and save credentials.' });
    }
  });

  app.post('/api/stores/:storeId/credentials/refresh', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      const authoritativeStore = await getOwnedStoreConfig(auth, storeId);
      const secrets = await getDecryptedStoreCredentials(auth, storeId);
      const adapter = getMarketplaceAdapter(authoritativeStore.marketplaceType);
      const result = await adapter.refreshToken({
        store: authoritativeStore,
        secrets,
      });

      if (!result.ok) {
        res.status(400).json(result);
        return;
      }

      const status = await saveStoreCredentials(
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
      const code = message.startsWith('Forbidden:') ? 403 : 400;
      res.status(code).json({ error: message });
    }
  });

  app.delete('/api/stores/:storeId/credentials', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const storeId = String(req.params.storeId);
      try {
        await deleteStoreCredentials(auth, storeId);
      } catch (err) {
        console.warn('Backend credential deletion non-fatal notice:', err);
      }
      res.json({ ok: true, storeId });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete store credentials.' });
    }
  });

  // Modular Marketplace Adapter Endpoints (Always resolve authoritative store config from Firestore)
  app.post('/api/adapters/:marketplaceType/test-connection', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store } = req.body as { store?: StoreConnectionConfig };
      if (!store?.storeId) {
        res.status(400).json({ error: 'store.storeId is required.' });
        return;
      }
      const authoritativeStore = await getOwnedStoreConfig(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedStoreCredentials(auth, store.storeId);
      const adapter = getMarketplaceAdapter(marketplaceType);
      const result = await adapter.testConnection({
        store: authoritativeStore,
        secrets,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection test failed.';
      res.status(message.startsWith('Forbidden:') ? 403 : 500).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/categories', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store, query } = req.body as { store?: StoreConnectionConfig; query?: string };
      if (!store?.storeId) {
        res.status(400).json({ error: 'store.storeId is required.' });
        return;
      }
      const authoritativeStore = await getOwnedStoreConfig(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedStoreCredentials(auth, store.storeId);
      const adapter = getMarketplaceAdapter(marketplaceType);
      const result = await adapter.fetchCategories(
        { store: authoritativeStore, secrets },
        query
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch categories.';
      res.status(message.startsWith('Forbidden:') ? 403 : 500).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/attributes', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store, categoryId } = req.body as { store?: StoreConnectionConfig; categoryId?: string };
      if (!store?.storeId || !categoryId) {
        res.status(400).json({ error: 'store.storeId and categoryId are required.' });
        return;
      }
      const authoritativeStore = await getOwnedStoreConfig(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedStoreCredentials(auth, store.storeId);
      const adapter = getMarketplaceAdapter(marketplaceType);
      const result = await adapter.fetchAttributes(
        { store: authoritativeStore, secrets },
        categoryId
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch attributes.';
      res.status(message.startsWith('Forbidden:') ? 403 : 500).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/publish', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const {
        store,
        product,
        mappedCategoryId,
        mappedCategoryName,
        mappedAttributes,
        listingTitle,
        listingPrice,
        listingStock,
        userConfirmed,
        externalListingId,
      } = req.body as {
        store?: StoreConnectionConfig;
        product?: UniversalProduct;
        mappedCategoryId?: string;
        mappedCategoryName?: string;
        mappedAttributes?: Record<string, string | number | boolean>;
        listingTitle?: string;
        listingPrice?: number;
        listingStock?: number;
        userConfirmed?: boolean;
        externalListingId?: string;
      };

      if (!userConfirmed) {
        res.status(400).json({ error: 'Explicit user confirmation is required before publishing.' });
        return;
      }
      if (!store?.storeId || !product?.id) {
        res.status(400).json({ error: 'Valid store and product are required.' });
        return;
      }

      const authoritativeStore = await getOwnedStoreConfig(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      await verifyOwnedProduct(auth, product.id);

      const safeImages = filterOwnedMediaRefs(Array.isArray(product.images) ? product.images : [], auth.ownerId);
      const safeProduct: UniversalProduct = {
        ...product,
        ownerId: auth.ownerId,
        images: safeImages,
      };

      const secrets = await getDecryptedStoreCredentials(auth, store.storeId);
      const adapter = getMarketplaceAdapter(marketplaceType);
      const ctx = { store: authoritativeStore, secrets };

      const imgUpload = await adapter.uploadImages(ctx, safeImages);
      const payload = {
        product: safeProduct,
        mappedCategoryId: mappedCategoryId || '',
        mappedCategoryName: mappedCategoryName || safeProduct.category || '',
        mappedAttributes: mappedAttributes || {},
        listingTitle: listingTitle || safeProduct.name,
        listingPrice: typeof listingPrice === 'number' ? listingPrice : safeProduct.price,
        listingStock: typeof listingStock === 'number' ? listingStock : safeProduct.stockQuantity,
        uploadedImageUrls: imgUpload.uploadedUrls,
      };

      const publishResult = externalListingId
        ? await adapter.updateProduct(ctx, externalListingId, payload)
        : await adapter.createProduct(ctx, payload);

      res.json(publishResult);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Publishing failed.';
      res.status(message.startsWith('Forbidden:') ? 403 : 500).json({ error: message });
    }
  });

  app.post('/api/adapters/:marketplaceType/status', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const auth = { ownerId: req.user!.uid, idToken: req.user!.idToken };
      const marketplaceType = req.params.marketplaceType;
      if (!isMarketplaceType(marketplaceType)) {
        res.status(400).json({ error: 'Unsupported marketplace type.' });
        return;
      }
      const { store, externalListingId } = req.body as {
        store?: StoreConnectionConfig;
        externalListingId?: string;
      };
      if (!store?.storeId || !externalListingId) {
        res.status(400).json({ error: 'store.storeId and externalListingId are required.' });
        return;
      }
      const authoritativeStore = await getOwnedStoreConfig(auth, store.storeId);
      if (authoritativeStore.marketplaceType !== marketplaceType) {
        res.status(400).json({ error: 'Store marketplace type mismatch.' });
        return;
      }
      const secrets = await getDecryptedStoreCredentials(auth, store.storeId);
      const adapter = getMarketplaceAdapter(marketplaceType);
      const result = await adapter.fetchListingStatus(
        { store: authoritativeStore, secrets },
        externalListingId
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Status check failed.';
      res.status(message.startsWith('Forbidden:') ? 403 : 500).json({ error: message });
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
    const authoritativeStore = await getOwnedStoreConfig({ ownerId: uid, idToken }, storeId.trim());
    const adapter = getMarketplaceAdapter(authoritativeStore.marketplaceType);
    return {
      marketplaceType: authoritativeStore.marketplaceType,
      label: adapter.capabilities.label,
      storeName: authoritativeStore.displayName,
      storeId: authoritativeStore.storeId,
      contentProfile: adapter.capabilities.contentProfile,
    };
  }

  app.post('/api/ai/analyze-product', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const body = req.body as {
        imageRefs?: string[];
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
      };

      const targetMarketplace = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        body.storeId
      );

      const result = await analyzeProductImagesWithGemini({
        uid,
        imageRefs: Array.isArray(body.imageRefs) ? body.imageRefs : [],
        productTitleHint: body.productTitleHint,
        rawSupplierInfo: body.rawSupplierInfo,
        userNotes: body.userNotes,
        brandHint: body.brandHint,
        condition: body.condition,
        sku: body.sku,
        price: typeof body.price === 'number' ? body.price : undefined,
        cost: typeof body.cost === 'number' ? body.cost : undefined,
        stockQuantity: typeof body.stockQuantity === 'number' ? body.stockQuantity : undefined,
        currency: body.currency,
        language: body.language,
        targetMarketplace,
        targetMarketplaceHint: body.targetMarketplaceHint,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI analysis failed.';
      const status = message.startsWith('Forbidden:')
        ? 403
        : message.startsWith('Provide at least')
          ? 400
          : 500;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/ai/adapt-listing', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.user!.uid;
      const body = req.body as {
        storeId?: string;
        language?: string;
        draft?: {
          title?: string;
          seoDescription?: string;
          keyFeatures?: string[];
          highlights?: string[];
          searchKeywords?: string[];
          specifications?: Array<{ key: string; value: string }>;
          brand?: string;
          condition?: string;
        };
      };

      if (!body.draft?.title?.trim() && !body.draft?.seoDescription?.trim()) {
        res.status(400).json({ error: 'Provide a product title or description to adapt for a marketplace.' });
        return;
      }

      const resolved = await resolveTargetMarketplaceContext(
        uid,
        req.user!.idToken,
        body.storeId
      );

      const targetMarketplace: TargetMarketplacePromptContext = resolved || {
        marketplaceType: 'universal',
        label: 'Universal Multi-Channel Catalog',
      };

      const marketplaceAdaptation = await adaptListingForMarketplaceWithGemini({
        draft: {
          title: body.draft.title?.trim() || 'Untitled Product',
          seoDescription: body.draft.seoDescription?.trim() || '',
          keyFeatures: Array.isArray(body.draft.keyFeatures) ? body.draft.keyFeatures : [],
          highlights: Array.isArray(body.draft.highlights) ? body.draft.highlights : [],
          searchKeywords: Array.isArray(body.draft.searchKeywords) ? body.draft.searchKeywords : [],
          specifications: Array.isArray(body.draft.specifications) ? body.draft.specifications : [],
          brand: body.draft.brand,
          condition: body.draft.condition,
        },
        language: body.language,
        targetMarketplace,
      });

      res.json({ marketplaceAdaptation });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Marketplace adaptation failed.';
      res.status(message.startsWith('Forbidden:') ? 403 : 500).json({ error: message });
    }
  });

  app.post('/api/ai/bulk-enrich', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { items } = req.body as {
        items?: Array<{
          sku: string;
          name: string;
          brand?: string;
          category?: string;
          description?: string;
          attributes?: Record<string, string | number | boolean>;
        }>;
      };
      if (!Array.isArray(items) || items.length === 0) {
        res.status(400).json({ error: 'Provide at least one product row to enrich.' });
        return;
      }
      const results = [];
      for (const item of items.slice(0, 25)) {
        const enriched = await enrichBulkProductTextWithGemini(item);
        results.push({ sku: item.sku, ...enriched });
      }
      res.json({ results });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Bulk AI enrichment failed.';
      res.status(500).json({ error: message });
    }
  });

  // Vite / Static Asset Serving
  if (process.env.NODE_ENV !== 'production') {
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Multi-Store AI Listing Agent server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

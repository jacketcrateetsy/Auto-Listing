import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Loader2,
  RefreshCw,
  RotateCcw,
  Send,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import {
  createListingDocument,
  logActivity,
  updateListingDocument,
} from '../services/firestoreService';
import type {
  MarketplaceAttribute,
  MarketplaceCategory,
  MarketplaceListing,
  StoreConnection,
  UniversalProduct,
} from '../types/domain';
import { marketplaceLabel, StatusText } from './StatusText';

interface ListingWorkflowViewProps {
  products: UniversalProduct[];
  stores: StoreConnection[];
  listings: MarketplaceListing[];
  initialProductId?: string | null;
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

  const [categories, setCategories] = useState<MarketplaceCategory[]>([]);
  const [attributes, setAttributes] = useState<MarketplaceAttribute[]>([]);
  const [mappedCategoryId, setMappedCategoryId] = useState('');
  const [mappedCategoryName, setMappedCategoryName] = useState('');
  const [mappedAttributes, setMappedAttributes] = useState<Record<string, string | number | boolean>>({});
  const [listingTitle, setListingTitle] = useState('');
  const [listingPrice, setListingPrice] = useState('0');
  const [listingStock, setListingStock] = useState('0');

  const [loadingSchema, setLoadingSchema] = useState(false);
  const [userConfirmed, setUserConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [checkingStatusId, setCheckingStatusId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'info'; message: string } | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'draft' | 'published' | 'demo_published' | 'failed'>('all');

  useEffect(() => {
    if (initialProductId) setSelectedProductId(initialProductId);
  }, [initialProductId]);

  const selectedProduct = products.find((p) => p.id === selectedProductId) || null;
  const selectedStore = stores.find((s) => s.id === selectedStoreId) || null;
  const existingListing =
    selectedProduct && selectedStore
      ? listings.find(
          (l) =>
            l.productId === selectedProduct.id &&
            l.storeId === selectedStore.id &&
            Boolean(l.externalListingId)
        ) || null
      : null;

  useEffect(() => {
    if (selectedProduct) {
      const adapted = selectedProduct.aiMetadata?.marketplaceAdaptation;
      const matchesStore =
        adapted &&
        selectedStore &&
        (adapted.storeId === selectedStore.id ||
          adapted.marketplaceType === selectedStore.marketplaceType);
      setListingTitle(matchesStore && adapted.adaptedTitle ? adapted.adaptedTitle : selectedProduct.name);
      setListingPrice(String(selectedProduct.price));
      setListingStock(String(selectedProduct.stockQuantity));
      setMappedAttributes({ ...(selectedProduct.attributes || {}), brand: selectedProduct.brand });
    }
  }, [selectedProductId, selectedStoreId]);

  useEffect(() => {
    if (!user || !selectedStore) {
      setCategories([]);
      setAttributes([]);
      return;
    }

    let cancelled = false;
    setLoadingSchema(true);
    setMappedCategoryId('');
    setMappedCategoryName('');
    setAttributes([]);

    apiRequest<{ isDemoMock: boolean; categories: MarketplaceCategory[] }>(
      `/api/adapters/${selectedStore.marketplaceType}/categories`,
      {
        method: 'POST',
        body: {
          store: {
            storeId: selectedStore.id,
            ownerId: user.uid,
            displayName: selectedStore.displayName,
            marketplaceType: selectedStore.marketplaceType,
            apiBaseUrl: selectedStore.apiBaseUrl,
            appKey: selectedStore.appKey,
            mode: selectedStore.mode,
          },
          query: selectedProduct?.category || '',
        },
      }
    )
      .then((res) => {
        if (cancelled) return;
        setCategories(res.categories);
        if (res.categories[0]) {
          setMappedCategoryId(res.categories[0].id);
          setMappedCategoryName(res.categories[0].name);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setFeedback({
            tone: 'error',
            message: err instanceof Error ? err.message : 'Failed to load marketplace categories.',
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSchema(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedStoreId, user?.uid]);

  useEffect(() => {
    if (!user || !selectedStore || !mappedCategoryId) return;
    let cancelled = false;
    apiRequest<{ isDemoMock: boolean; attributes: MarketplaceAttribute[] }>(
      `/api/adapters/${selectedStore.marketplaceType}/attributes`,
      {
        method: 'POST',
        body: {
          store: {
            storeId: selectedStore.id,
            ownerId: user.uid,
            displayName: selectedStore.displayName,
            marketplaceType: selectedStore.marketplaceType,
            apiBaseUrl: selectedStore.apiBaseUrl,
            appKey: selectedStore.appKey,
            mode: selectedStore.mode,
          },
          categoryId: mappedCategoryId,
        },
      }
    )
      .then((res) => {
        if (!cancelled) setAttributes(res.attributes);
      })
      .catch((err) => {
        if (!cancelled) {
          setAttributes([]);
          setFeedback({
            tone: 'error',
            message: err instanceof Error ? err.message : 'Failed to load category attributes.',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mappedCategoryId, selectedStoreId]);

  // Validation Checks
  const validationErrors: string[] = [];
  if (!selectedProduct) validationErrors.push('Select a universal product.');
  if (!selectedStore) validationErrors.push('Select a destination store.');
  if (selectedStore && selectedStore.status === 'disconnected') {
    validationErrors.push('Selected store is disconnected. Test or reconnect it in Store Connections.');
  }
  if (!listingTitle.trim()) validationErrors.push('Listing title cannot be empty.');
  if ((Number(listingPrice) || 0) <= 0) validationErrors.push('Listing price must be greater than 0.');
  if (!mappedCategoryId) validationErrors.push('Select a destination marketplace category.');
  for (const attr of attributes) {
    if (attr.required) {
      const val = mappedAttributes[attr.name];
      if (val === undefined || val === null || String(val).trim() === '') {
        validationErrors.push(`Required attribute missing: ${attr.label}`);
      }
    }
  }

  const handleSaveDraft = async () => {
    if (!user || !selectedProduct || !selectedStore) return;
    try {
      await createListingDocument(user.uid, {
        productId: selectedProduct.id,
        storeId: selectedStore.id,
        marketplaceType: selectedStore.marketplaceType,
        storeName: selectedStore.displayName,
        productName: selectedProduct.name,
        productSku: selectedProduct.sku,
        mappedCategoryId,
        mappedCategoryName,
        mappedAttributes,
        listingTitle: listingTitle.trim(),
        listingPrice: Number(listingPrice) || 0,
        listingStock: Math.max(0, Math.floor(Number(listingStock) || 0)),
        mode: selectedStore.mode,
        isDemoMock: selectedStore.mode === 'demo',
        status: 'draft',
        retryCount: 0,
        userConfirmed: false,
      });
      await logActivity(user.uid, {
        action: 'Saved Draft Listing',
        entityType: 'listing',
        entityName: `${listingTitle.trim()} -> ${selectedStore.displayName}`,
        status: 'info',
        details: 'Saved mapped listing draft prior to publishing.',
      });
      setFeedback({ tone: 'info', message: 'Listing saved as Draft.' });
    } catch (err) {
      setFeedback({ tone: 'error', message: err instanceof Error ? err.message : 'Failed to save draft.' });
    }
  };

  const handleSubmitListing = async () => {
    if (!user || !selectedProduct || !selectedStore || submitting) return;
    if (validationErrors.length > 0 || !userConfirmed) return;

    setSubmitting(true);
    setFeedback(null);

    let listingId: string | null = existingListing?.id || null;
    try {
      const numericPrice = Number(listingPrice) || 0;
      const numericStock = Math.max(0, Math.floor(Number(listingStock) || 0));

      if (existingListing) {
        listingId = existingListing.id;
        // Two separate updates match the two field-scoped branches in firestore.rules.
        await updateListingDocument(existingListing.id, {
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes,
          listingTitle: listingTitle.trim(),
          listingPrice: numericPrice,
          listingStock: numericStock,
          userConfirmed: true,
        });
        await updateListingDocument(existingListing.id, {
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
          productName: selectedProduct.name,
          productSku: selectedProduct.sku,
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes,
          listingTitle: listingTitle.trim(),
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
          store: {
            storeId: selectedStore.id,
            ownerId: user.uid,
            displayName: selectedStore.displayName,
            marketplaceType: selectedStore.marketplaceType,
            apiBaseUrl: selectedStore.apiBaseUrl,
            appKey: selectedStore.appKey,
            mode: selectedStore.mode,
          },
          product: selectedProduct,
          mappedCategoryId,
          mappedCategoryName,
          mappedAttributes,
          listingTitle: listingTitle.trim(),
          listingPrice: numericPrice,
          listingStock: numericStock,
          userConfirmed: true,
          externalListingId: existingListing?.externalListingId || undefined,
        },
      });

      const resolvedExternalId = res.externalListingId || existingListing?.externalListingId || '';
      await updateListingDocument(listingId, {
        status: res.ok ? res.status : 'failed',
        isDemoMock: res.isDemoMock,
        externalListingId: resolvedExternalId,
        externalListingUrl: res.externalListingUrl || existingListing?.externalListingUrl || '',
        errorMessage: res.ok ? '' : res.message,
        publishedAt: res.ok ? new Date().toISOString() : existingListing?.publishedAt || '',
      });

      await logActivity(user.uid, {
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
        entityName: `${listingTitle.trim()} -> ${selectedStore.displayName}`,
        status: res.ok ? (res.isDemoMock ? 'demo' : 'success') : 'error',
        details: res.message,
      });

      setFeedback({
        tone: res.ok ? 'success' : 'error',
        message: res.message,
      });
      setUserConfirmed(false);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Listing submission failed.';
      if (listingId) {
        await updateListingDocument(listingId, {
          status: 'failed',
          errorMessage,
          ...(existingListing?.externalListingId ? { externalListingId: existingListing.externalListingId } : {}),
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
          store: {
            storeId: store.id,
            ownerId: user.uid,
            displayName: store.displayName,
            marketplaceType: store.marketplaceType,
            apiBaseUrl: store.apiBaseUrl,
            appKey: store.appKey,
            mode: store.mode,
          },
          product,
          mappedCategoryId: listing.mappedCategoryId,
          mappedCategoryName: listing.mappedCategoryName,
          mappedAttributes: listing.mappedAttributes,
          listingTitle: listing.listingTitle,
          listingPrice: listing.listingPrice,
          listingStock: listing.listingStock,
          userConfirmed: true,
          externalListingId: listing.externalListingId || undefined,
        },
      });

      await updateListingDocument(listing.id, {
        status: res.ok ? res.status : 'failed',
        isDemoMock: res.isDemoMock,
        externalListingId: res.externalListingId || listing.externalListingId || '',
        externalListingUrl: res.externalListingUrl || listing.externalListingUrl || '',
        errorMessage: res.ok ? '' : res.message,
        retryCount: nextRetryCount,
        publishedAt: res.ok ? new Date().toISOString() : listing.publishedAt || '',
      });

      await logActivity(user.uid, {
        action: 'Retried Listing Submission',
        entityType: 'listing',
        entityName: listing.listingTitle,
        status: res.ok ? (res.isDemoMock ? 'demo' : 'success') : 'error',
        details: res.message,
      });

      setFeedback({ tone: res.ok ? 'success' : 'error', message: res.message });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Retry failed.';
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
          store: {
            storeId: store.id,
            ownerId: user.uid,
            displayName: store.displayName,
            marketplaceType: store.marketplaceType,
            apiBaseUrl: store.apiBaseUrl,
            appKey: store.appKey,
            mode: store.mode,
          },
          externalListingId: listing.externalListingId,
        },
      });
      setFeedback({
        tone: res.ok ? 'info' : 'error',
        message: `${listing.listingTitle} (${listing.externalListingId}): ${res.marketplaceStatus} — ${res.message}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to fetch listing status.',
      });
    } finally {
      setCheckingStatusId(null);
    }
  };

  const filteredListings = listings.filter((l) =>
    statusFilter === 'all' ? true : l.status === statusFilter
  );

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
          Listing Workflow
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Map universal products to marketplace-specific categories and attributes, validate required
          fields, preview output, and confirm before publishing.
        </p>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-lg border text-xs ${
            feedback.tone === 'error'
              ? 'bg-red-50 border-red-200 text-red-800'
              : feedback.tone === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-blue-50 border-blue-200 text-blue-800'
          }`}
        >
          {feedback.message}
        </div>
      )}

      {/* Mapping & Preview Builder */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Configure Target Store & Field Mapping
          </h2>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                1. Universal Product
              </label>
              <select
                value={selectedProductId}
                onChange={(e) => setSelectedProductId(e.target.value)}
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
                onChange={(e) => setSelectedStoreId(e.target.value)}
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

          {selectedStore && (
            <>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-700">
                    3. Destination Category ({marketplaceLabel(selectedStore.marketplaceType)})
                  </label>
                  {loadingSchema && <span className="text-xs text-slate-400">Loading categories...</span>}
                </div>
                <select
                  value={mappedCategoryId}
                  onChange={(e) => {
                    const cat = categories.find((c) => c.id === e.target.value);
                    setMappedCategoryId(e.target.value);
                    setMappedCategoryName(cat?.name || '');
                  }}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.path}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Marketplace Listing Title
                  </label>
                  <input
                    type="text"
                    value={listingTitle}
                    onChange={(e) => setListingTitle(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Price</label>
                    <input
                      type="number"
                      min="0"
                      value={listingPrice}
                      onChange={(e) => setListingPrice(e.target.value)}
                      className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Stock</label>
                    <input
                      type="number"
                      min="0"
                      value={listingStock}
                      onChange={(e) => setListingStock(e.target.value)}
                      className="w-full px-2.5 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>
              </div>

              {/* Marketplace Attributes */}
              <div>
                <div className="text-xs font-medium text-slate-700 mb-2">
                  4. Marketplace-Specific Attributes
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {attributes.map((attr) => (
                    <div key={attr.name}>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        {attr.label} {attr.required && <span className="text-red-600">*</span>}
                      </label>
                      {attr.inputType === 'select' && attr.options ? (
                        <select
                          value={String(mappedAttributes[attr.name] ?? '')}
                          onChange={(e) =>
                            setMappedAttributes((prev) => ({ ...prev, [attr.name]: e.target.value }))
                          }
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                        >
                          <option value="">Select...</option>
                          {attr.options.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      ) : attr.inputType === 'boolean' ? (
                        <select
                          value={String(mappedAttributes[attr.name] ?? 'true')}
                          onChange={(e) =>
                            setMappedAttributes((prev) => ({
                              ...prev,
                              [attr.name]: e.target.value === 'true',
                            }))
                          }
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                        >
                          <option value="true">Yes</option>
                          <option value="false">No</option>
                        </select>
                      ) : (
                        <input
                          type={attr.inputType === 'number' ? 'number' : 'text'}
                          value={String(mappedAttributes[attr.name] ?? '')}
                          onChange={(e) =>
                            setMappedAttributes((prev) => ({ ...prev, [attr.name]: e.target.value }))
                          }
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Right: Preview, Validation & User Confirmation Gate */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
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
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5 text-xs">
                <div className="font-semibold text-sm text-slate-900">{listingTitle || selectedProduct.name}</div>
                <div className="text-slate-600">
                  Store: <span className="font-medium text-slate-900">{selectedStore.displayName}</span> (
                  {marketplaceLabel(selectedStore.marketplaceType)})
                </div>
                <div className="text-slate-600">
                  Category: <span className="font-medium text-slate-900">{mappedCategoryName || 'Unmapped'}</span>
                </div>
                <div className="flex items-center gap-4 font-mono tabular-nums text-slate-800">
                  <span>SKU: {selectedProduct.sku}</span>
                  <span>
                    Price: {selectedProduct.currency} {Number(listingPrice).toLocaleString()}
                  </span>
                  <span>Stock: {listingStock}</span>
                </div>
                <div className="pt-2 border-t border-slate-200 text-slate-600 line-clamp-3">
                  {selectedProduct.description || 'No description provided.'}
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
              {validationErrors.length > 0 ? (
                <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-red-800">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>Validation Checks Failed ({validationErrors.length})</span>
                  </div>
                  <ul className="list-disc pl-5 text-xs text-red-700 space-y-0.5">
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

              {/* Explicit Confirmation Gate */}
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={userConfirmed}
                  onChange={(e) => setUserConfirmed(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <span className="text-xs text-slate-700 leading-relaxed">
                  I have reviewed the mapped category, required attributes, price, and inventory and
                  confirm {existingListing ? 'updating the existing listing on' : 'submission to'}{' '}
                  <strong>{selectedStore.displayName}</strong>.
                </span>
              </label>

              <div className="flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleSaveDraft()}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Save Draft
                </button>
                <button
                  type="button"
                  onClick={() => void handleSubmitListing()}
                  disabled={submitting || validationErrors.length > 0 || !userConfirmed}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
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
              Track live published listings, clearly labeled Demo Mode simulations, and safely retry
              failures.
            </p>
          </div>
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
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
                  <tr key={l.id} className="hover:bg-slate-50/70">
                    <td className="py-3 pr-4 max-w-[240px]">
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
                    <td className="py-3 pr-4 max-w-[260px]">
                      {l.errorMessage ? (
                        <span className="text-red-700 line-clamp-2">{l.errorMessage}</span>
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
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                          >
                            <RefreshCw className={`w-3 h-3 ${checkingStatusId === l.id ? 'animate-spin' : ''}`} />
                            <span>Status</span>
                          </button>
                        )}
                        {(l.status === 'failed' || l.status === 'draft') && (
                          <button
                            type="button"
                            onClick={() => void handleRetryListing(l)}
                            disabled={retryingId === l.id}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-600 border border-blue-200 bg-blue-50/50 rounded-md hover:bg-blue-50 cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{retryingId === l.id ? 'Retrying...' : 'Retry Safely'}</span>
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

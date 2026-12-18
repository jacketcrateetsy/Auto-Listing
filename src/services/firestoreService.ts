import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  ActivityLog,
  BulkListingJob,
  MarketplaceListing,
  StoreConnection,
  UniversalProduct,
} from '../types/domain';

export type OwnedCollectionName = 'stores' | 'products' | 'listings' | 'bulkJobs' | 'activities';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Removes `undefined` values from plain objects/arrays while leaving Firestore
 * sentinel values (like `serverTimestamp()`), Timestamps, and Dates untouched.
 */
function stripUndefinedDeep<T>(value: T): T {
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : 0) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

function safeNonNegative(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function safeNonNegativeInt(value: unknown): number {
  const num = Math.floor(Number(value));
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function sanitizeImageList(images: unknown): string[] {
  if (!Array.isArray(images)) return [];
  return images
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => u.length > 0 && u.length <= 500)
    .slice(0, 10);
}

export function subscribeOwnedCollection<T>(
  collectionName: OwnedCollectionName,
  uid: string,
  onData: (items: T[]) => void,
  maxItems = 100
): Unsubscribe {
  const q = query(
    collection(db, collectionName),
    where('ownerId', '==', uid),
    limit(maxItems)
  );

  const toMillis = (val: unknown): number => {
    if (!val) return 0;
    if (typeof val === 'object' && val !== null && 'toMillis' in val && typeof (val as { toMillis: () => number }).toMillis === 'function') {
      return (val as { toMillis: () => number }).toMillis();
    }
    return 0;
  };

  return onSnapshot(
    q,
    (snapshot) => {
      const rows = snapshot.docs
        .map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
        .sort((a, b) => toMillis((b as { createdAt?: unknown }).createdAt) - toMillis((a as { createdAt?: unknown }).createdAt)) as T[];
      onData(rows);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, collectionName);
    }
  );
}

export async function logActivity(
  uid: string,
  payload: Omit<ActivityLog, 'id' | 'ownerId' | 'createdAt'>
): Promise<void> {
  const safeAction = (payload.action || '').trim().slice(0, 120) || 'Workspace Action';
  const safeEntityName = (payload.entityName || '').trim().slice(0, 200) || 'Item';
  const safeDetails = String(payload.details ?? '').slice(0, 500);
  try {
    await addDoc(collection(db, 'activities'), {
      ownerId: uid,
      action: safeAction,
      entityType: payload.entityType,
      entityName: safeEntityName,
      status: payload.status,
      details: safeDetails,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'activities');
  }
}

export async function safeLogActivity(
  uid: string,
  payload: Omit<ActivityLog, 'id' | 'ownerId' | 'createdAt'>
): Promise<void> {
  try {
    await logActivity(uid, payload);
  } catch {
    // Already logged by handleFirestoreError; never mask a succeeded primary CRUD action.
  }
}

export async function createStoreDocument(
  storeId: string,
  uid: string,
  data: Omit<StoreConnection, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
): Promise<void> {
  const ref = doc(db, 'stores', storeId);
  try {
    await setDoc(ref, {
      ownerId: uid,
      displayName: data.displayName.slice(0, 120),
      marketplaceType: data.marketplaceType,
      apiBaseUrl: data.apiBaseUrl.slice(0, 500),
      appKey: (data.appKey || '').slice(0, 200),
      accountIdentifier: (data.accountIdentifier || '').slice(0, 200),
      mode: data.mode,
      status: data.status,
      oauthSupported: Boolean(data.oauthSupported),
      oauthConnected: Boolean(data.oauthConnected),
      hasAppSecret: Boolean(data.hasAppSecret),
      hasAccessToken: Boolean(data.hasAccessToken),
      hasRefreshToken: Boolean(data.hasRefreshToken),
      secretFingerprint: (data.secretFingerprint || '').slice(0, 32),
      lastTestedAt: (data.lastTestedAt || '').slice(0, 64),
      lastTestMessage: (data.lastTestMessage || '').slice(0, 300),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `stores/${storeId}`);
  }
}

export async function updateStoreDocument(
  storeId: string,
  updates: Partial<Omit<StoreConnection, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>
): Promise<void> {
  const ref = doc(db, 'stores', storeId);
  const sanitized: Record<string, unknown> = { ...updates };
  if (typeof updates.displayName === 'string') sanitized.displayName = updates.displayName.slice(0, 120);
  if (typeof updates.apiBaseUrl === 'string') sanitized.apiBaseUrl = updates.apiBaseUrl.slice(0, 500);
  if (typeof updates.appKey === 'string') sanitized.appKey = updates.appKey.slice(0, 200);
  if (typeof updates.accountIdentifier === 'string') sanitized.accountIdentifier = updates.accountIdentifier.slice(0, 200);
  if (typeof updates.secretFingerprint === 'string') sanitized.secretFingerprint = updates.secretFingerprint.slice(0, 32);
  if (typeof updates.lastTestedAt === 'string') sanitized.lastTestedAt = updates.lastTestedAt.slice(0, 64);
  if (typeof updates.lastTestMessage === 'string') sanitized.lastTestMessage = updates.lastTestMessage.slice(0, 300);
  try {
    await updateDoc(ref, {
      ...stripUndefinedDeep(sanitized),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `stores/${storeId}`);
  }
}

export async function deleteStoreDocument(storeId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'stores', storeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `stores/${storeId}`);
  }
}

export async function createProductDocument(
  uid: string,
  data: Omit<UniversalProduct, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>,
  explicitId?: string
): Promise<string> {
  const docId = explicitId || doc(collection(db, 'products')).id;
  const ref = doc(db, 'products', docId);
  const cleanName = (data.name || '').trim().slice(0, 200) || 'Untitled Product';
  const cleanSku = (data.sku || '').trim().slice(0, 80) || `SKU-${Date.now().toString(36).toUpperCase()}`;
  const cleanStatus: UniversalProduct['status'] =
    data.status === 'draft' || data.status === 'ready' || data.status === 'archived'
      ? data.status
      : 'draft';
  const cleanCurrency = (data.currency || '').trim().slice(0, 10) || 'PKR';
  try {
    await setDoc(ref, {
      ...stripUndefinedDeep({
        ownerId: uid,
        name: cleanName,
        description: (data.description || '').slice(0, 10000),
        images: sanitizeImageList(data.images),
        brand: (data.brand || '').slice(0, 120),
        sku: cleanSku,
        price: safeNonNegative(data.price),
        currency: cleanCurrency,
        stockQuantity: safeNonNegativeInt(data.stockQuantity),
        weight: safeNonNegative(data.weight),
        dimensions: data.dimensions || { length: 0, width: 0, height: 0, unit: 'cm' },
        category: (data.category || '').slice(0, 200),
        attributes: data.attributes || {},
        variants: Array.isArray(data.variants) ? data.variants.slice(0, 30) : [],
        ...(data.aiMetadata ? { aiMetadata: data.aiMetadata } : {}),
        status: cleanStatus,
      }),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return docId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `products/${docId}`);
  }
}

export async function updateProductDocument(
  productId: string,
  updates: Partial<Omit<UniversalProduct, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>
): Promise<void> {
  const ref = doc(db, 'products', productId);
  const sanitized: Record<string, unknown> = { ...updates };
  if (typeof updates.name === 'string') {
    sanitized.name = updates.name.trim().slice(0, 200) || 'Untitled Product';
  }
  if (typeof updates.description === 'string') sanitized.description = updates.description.slice(0, 10000);
  if (typeof updates.brand === 'string') sanitized.brand = updates.brand.slice(0, 120);
  if (typeof updates.sku === 'string') {
    sanitized.sku = updates.sku.trim().slice(0, 80) || `SKU-${Date.now().toString(36).toUpperCase()}`;
  }
  if (typeof updates.currency === 'string') {
    sanitized.currency = updates.currency.trim().slice(0, 10) || 'PKR';
  }
  if (typeof updates.category === 'string') sanitized.category = updates.category.slice(0, 200);
  if (Array.isArray(updates.images)) sanitized.images = sanitizeImageList(updates.images);
  if (Array.isArray(updates.variants)) sanitized.variants = updates.variants.slice(0, 30);
  if (updates.price !== undefined) sanitized.price = safeNonNegative(updates.price);
  if (updates.stockQuantity !== undefined) {
    sanitized.stockQuantity = safeNonNegativeInt(updates.stockQuantity);
  }
  if (updates.weight !== undefined) sanitized.weight = safeNonNegative(updates.weight);
  if (updates.status !== undefined) {
    sanitized.status =
      updates.status === 'draft' || updates.status === 'ready' || updates.status === 'archived'
        ? updates.status
        : 'draft';
  }

  try {
    await updateDoc(ref, {
      ...stripUndefinedDeep(sanitized),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `products/${productId}`);
  }
}

export async function deleteProductDocument(productId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'products', productId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `products/${productId}`);
  }
}

export async function createListingDocument(
  uid: string,
  data: Omit<MarketplaceListing, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
): Promise<string> {
  const docId = doc(collection(db, 'listings')).id;
  const ref = doc(db, 'listings', docId);
  try {
    await setDoc(ref, {
      ...stripUndefinedDeep({
        ownerId: uid,
        productId: data.productId,
        storeId: data.storeId,
        marketplaceType: data.marketplaceType,
        storeName: (data.storeName || 'Store').slice(0, 120),
        productName: (data.productName || 'Product').slice(0, 200),
        productSku: (data.productSku || 'SKU').slice(0, 80),
        mappedCategoryId: (data.mappedCategoryId || '').slice(0, 120),
        mappedCategoryName: (data.mappedCategoryName || '').slice(0, 200),
        mappedAttributes: data.mappedAttributes || {},
        listingTitle: (data.listingTitle || data.productName || 'Untitled Listing').slice(0, 250),
        listingPrice: safeNonNegative(data.listingPrice),
        listingStock: safeNonNegativeInt(data.listingStock),
        mode: data.mode,
        isDemoMock: Boolean(data.isDemoMock),
        status: data.status,
        ...(data.externalListingId ? { externalListingId: data.externalListingId.slice(0, 200) } : {}),
        ...(data.externalListingUrl ? { externalListingUrl: data.externalListingUrl.slice(0, 500) } : {}),
        ...(data.errorMessage ? { errorMessage: data.errorMessage.slice(0, 1000) } : {}),
        retryCount: safeNonNegativeInt(data.retryCount),
        ...(data.batchId ? { batchId: data.batchId.slice(0, 128) } : {}),
        userConfirmed: Boolean(data.userConfirmed),
        ...(data.publishedAt ? { publishedAt: data.publishedAt.slice(0, 64) } : {}),
      }),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return docId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `listings/${docId}`);
  }
}

export async function updateListingDocument(
  listingId: string,
  updates: Partial<Omit<MarketplaceListing, 'id' | 'ownerId' | 'productId' | 'storeId' | 'createdAt' | 'updatedAt'>>
): Promise<void> {
  const ref = doc(db, 'listings', listingId);
  const sanitized: Record<string, unknown> = { ...updates };
  if (typeof updates.mappedCategoryId === 'string') sanitized.mappedCategoryId = updates.mappedCategoryId.slice(0, 120);
  if (typeof updates.mappedCategoryName === 'string') sanitized.mappedCategoryName = updates.mappedCategoryName.slice(0, 200);
  if (typeof updates.listingTitle === 'string') sanitized.listingTitle = updates.listingTitle.slice(0, 250);
  if (typeof updates.externalListingId === 'string') sanitized.externalListingId = updates.externalListingId.slice(0, 200);
  if (typeof updates.externalListingUrl === 'string') sanitized.externalListingUrl = updates.externalListingUrl.slice(0, 500);
  if (typeof updates.errorMessage === 'string') sanitized.errorMessage = updates.errorMessage.slice(0, 1000);
  if (typeof updates.publishedAt === 'string') sanitized.publishedAt = updates.publishedAt.slice(0, 64);
  if (updates.listingPrice !== undefined) sanitized.listingPrice = Math.max(0, Number(updates.listingPrice) || 0);
  if (updates.listingStock !== undefined) {
    sanitized.listingStock = Math.max(0, Math.floor(Number(updates.listingStock) || 0));
  }
  if (updates.retryCount !== undefined) {
    sanitized.retryCount = Math.max(0, Math.floor(Number(updates.retryCount) || 0));
  }
  try {
    await updateDoc(ref, {
      ...stripUndefinedDeep(sanitized),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `listings/${listingId}`);
  }
}

export async function deleteListingDocument(listingId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'listings', listingId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `listings/${listingId}`);
  }
}

export async function createBulkJobDocument(
  uid: string,
  data: Omit<BulkListingJob, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
): Promise<string> {
  const docId = doc(collection(db, 'bulkJobs')).id;
  const ref = doc(db, 'bulkJobs', docId);
  try {
    await setDoc(ref, {
      ownerId: uid,
      name: data.name.slice(0, 150),
      totalItems: Math.max(0, Math.floor(data.totalItems)),
      completedItems: Math.max(0, Math.floor(data.completedItems)),
      failedItems: Math.max(0, Math.floor(data.failedItems)),
      status: data.status,
      targetStoreIds: data.targetStoreIds.slice(0, 20),
      mode: data.mode,
      failures: data.failures.slice(0, 50),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return docId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `bulkJobs/${docId}`);
  }
}

export async function updateBulkJobDocument(
  jobId: string,
  updates: Partial<Pick<BulkListingJob, 'completedItems' | 'failedItems' | 'status' | 'failures'>>
): Promise<void> {
  const ref = doc(db, 'bulkJobs', jobId);
  const sanitized: Record<string, unknown> = { ...updates };
  if (Array.isArray(updates.failures)) sanitized.failures = updates.failures.slice(0, 50);
  try {
    await updateDoc(ref, {
      ...stripUndefinedDeep(sanitized),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `bulkJobs/${jobId}`);
  }
}

export async function deleteBulkJobDocument(jobId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'bulkJobs', jobId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `bulkJobs/${jobId}`);
  }
}

export async function deleteActivityDocument(activityId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'activities', activityId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `activities/${activityId}`);
  }
}

/**
 * Deletes all documents owned by `uid` (optionally filtered client-side to avoid
 * requiring composite Firestore indexes) in 400-doc batches directly from Firestore.
 */
export async function clearOwnedCollection(
  collectionName: OwnedCollectionName,
  uid: string,
  predicate?: (data: Record<string, unknown>) => boolean
): Promise<number> {
  let totalDeleted = 0;
  let cursor: QueryDocumentSnapshot | null = null;
  const maxPages = 50;

  try {
    for (let page = 0; page < maxPages; page++) {
      const constraints: QueryConstraint[] = cursor
        ? [where('ownerId', '==', uid), startAfter(cursor), limit(400)]
        : [where('ownerId', '==', uid), limit(400)];
      const snapshot = await getDocs(query(collection(db, collectionName), ...constraints));
      if (snapshot.empty) break;

      const targets = predicate
        ? snapshot.docs.filter((d) => predicate(d.data() as Record<string, unknown>))
        : snapshot.docs;

      if (targets.length > 0) {
        const batch = writeBatch(db);
        for (const d of targets) {
          batch.delete(d.ref);
        }
        await batch.commit();
        totalDeleted += targets.length;
      }

      if (snapshot.size < 400) break;
      cursor = snapshot.docs[snapshot.docs.length - 1];
    }
    return totalDeleted;
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, collectionName);
  }
}

export async function clearActivityLogs(uid: string): Promise<number> {
  return clearOwnedCollection('activities', uid);
}

export async function deleteListingsForProduct(uid: string, productId: string): Promise<number> {
  return clearOwnedCollection('listings', uid, (data) => data.productId === productId);
}

export async function deleteListingsForStore(uid: string, storeId: string): Promise<number> {
  return clearOwnedCollection('listings', uid, (data) => data.storeId === storeId);
}

export function subscribeAppSettings(
  uid: string,
  onData: (settings: import('../types/domain').ApplicationSettings | null) => void
): Unsubscribe {
  const ref = doc(db, 'appSettings', uid);
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        onData(null);
      } else {
        onData(snap.data() as import('../types/domain').ApplicationSettings);
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, `appSettings/${uid}`);
    }
  );
}

export async function saveAppSettings(
  uid: string,
  data: {
    defaultCurrency: 'PKR' | 'USD' | 'EUR' | 'GBP';
    defaultIntegrationMode: 'demo' | 'live';
    requireAiConfirmation: boolean;
    requirePublishConfirmation: boolean;
  },
  isExisting: boolean
): Promise<void> {
  const ref = doc(db, 'appSettings', uid);
  try {
    if (isExisting) {
      await updateDoc(ref, {
        ...data,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        ...data,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isExisting ? OperationType.UPDATE : OperationType.CREATE, `appSettings/${uid}`);
  }
}


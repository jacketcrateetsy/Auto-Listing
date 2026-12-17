import type { ConnectionMode, MarketplaceType } from '../../src/types/domain.ts';
import type { StoreConnectionConfig } from '../adapters/types.ts';
import { getFirebaseServerConfig } from '../auth/verifyFirebaseToken.ts';
import type { AuthContextForVault } from './credentialVault.ts';

interface FirestoreFieldValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
}

function getFirestoreBaseUrl(): string {
  const { projectId, firestoreDatabaseId } = getFirebaseServerConfig();
  const dbName = firestoreDatabaseId || '(default)';
  return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbName}/documents`;
}

function assertValidResourceId(id: string, label: string): void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new Error(`Invalid ${label} identifier format.`);
  }
}

export async function getOwnedStoreConfig(
  auth: AuthContextForVault,
  storeId: string
): Promise<StoreConnectionConfig> {
  assertValidResourceId(auth.ownerId, 'ownerId');
  assertValidResourceId(storeId, 'storeId');

  const url = `${getFirestoreBaseUrl()}/stores/${encodeURIComponent(storeId)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.idToken}`,
    },
    signal: AbortSignal.timeout(8000),
  });

  if (res.status === 404) {
    throw new Error('Store connection not found.');
  }
  if (res.status === 403) {
    throw new Error('Forbidden: You do not have access to this store connection.');
  }
  if (!res.ok) {
    throw new Error(`Unable to verify store connection (HTTP ${res.status}).`);
  }

  const doc = (await res.json()) as { fields?: Record<string, FirestoreFieldValue> };
  const f = doc.fields || {};
  const ownerId = f.ownerId?.stringValue || '';
  if (ownerId !== auth.ownerId) {
    throw new Error('Forbidden: Store connection belongs to a different user.');
  }

  const marketplaceType = f.marketplaceType?.stringValue as MarketplaceType | undefined;
  if (
    marketplaceType !== 'daraz' &&
    marketplaceType !== 'shopify' &&
    marketplaceType !== 'woocommerce' &&
    marketplaceType !== 'custom'
  ) {
    throw new Error('Store connection has an invalid marketplace type.');
  }

  const rawMode = f.mode?.stringValue;
  const mode: ConnectionMode = rawMode === 'live' ? 'live' : 'demo';

  return {
    storeId,
    ownerId,
    displayName: f.displayName?.stringValue || 'Store',
    marketplaceType,
    apiBaseUrl: f.apiBaseUrl?.stringValue || '',
    appKey: f.appKey?.stringValue || undefined,
    accountIdentifier: f.accountIdentifier?.stringValue || undefined,
    mode,
  };
}

export async function verifyOwnedStoreIfExists(
  auth: AuthContextForVault,
  storeId: string
): Promise<void> {
  assertValidResourceId(auth.ownerId, 'ownerId');
  assertValidResourceId(storeId, 'storeId');

  const url = `${getFirestoreBaseUrl()}/stores/${encodeURIComponent(storeId)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.idToken}`,
    },
    signal: AbortSignal.timeout(8000),
  });

  if (res.status === 404) {
    return;
  }
  if (res.status === 403) {
    throw new Error('Forbidden: Store connection belongs to a different user.');
  }
  if (!res.ok) {
    throw new Error(`Unable to verify store ownership (HTTP ${res.status}).`);
  }

  const doc = (await res.json()) as { fields?: Record<string, FirestoreFieldValue> };
  if (doc.fields?.ownerId?.stringValue !== auth.ownerId) {
    throw new Error('Forbidden: Store connection belongs to a different user.');
  }
}

export async function verifyOwnedStoreExists(
  auth: AuthContextForVault,
  storeId: string
): Promise<void> {
  await getOwnedStoreConfig(auth, storeId);
}

export async function verifyOwnedProduct(
  auth: AuthContextForVault,
  productId: string
): Promise<void> {
  assertValidResourceId(auth.ownerId, 'ownerId');
  assertValidResourceId(productId, 'productId');

  const url = `${getFirestoreBaseUrl()}/products/${encodeURIComponent(productId)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.idToken}`,
    },
    signal: AbortSignal.timeout(8000),
  });

  if (res.status === 404) {
    throw new Error('Product record not found.');
  }
  if (res.status === 403) {
    throw new Error('Forbidden: You do not have access to this product.');
  }
  if (!res.ok) {
    throw new Error(`Unable to verify product ownership (HTTP ${res.status}).`);
  }

  const doc = (await res.json()) as { fields?: Record<string, FirestoreFieldValue> };
  if (doc.fields?.ownerId?.stringValue !== auth.ownerId) {
    throw new Error('Forbidden: Product belongs to a different user.');
  }
}

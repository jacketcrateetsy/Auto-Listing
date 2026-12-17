import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getFirebaseServerConfig } from '../auth/verifyFirebaseToken.ts';

export interface StoreSecretPayload {
  appSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  webhookSecret?: string;
  customHeaderName?: string;
  customHeaderValue?: string;
}

export interface CredentialStatusSummary {
  storeId: string;
  hasAppSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  secretFingerprint: string;
  storageBackend: 'firestore-aes-256-gcm' | 'gcp-secret-manager';
  updatedAt: string;
}

export interface CredentialDeleteResult {
  storeId: string;
  deleted: boolean;
  alreadyAbsent: boolean;
  verified: boolean;
  backend: 'firestore-aes-256-gcm' | 'gcp-secret-manager';
}

export interface EncryptedCredentialDocument {
  ownerId: string;
  storeId: string;
  algorithm: 'aes-256-gcm';
  keyVersion: number;
  iv: string;
  authTag: string;
  ciphertext: string;
  hasAppSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  secretFingerprint: string;
  createdAt?: string;
  updatedAt: string;
}

export interface VaultHealthSummary {
  algorithm: 'aes-256-gcm';
  storageBackend: 'firestore-aes-256-gcm' | 'gcp-secret-manager';
  gcpSecretManagerEnabled: boolean;
  gcpProjectIdConfigured: boolean;
  masterKeyConfigured: boolean;
  masterKeyValid: boolean;
  masterKeySource: 'env' | 'preview-fallback' | 'invalid';
  keyFormat: 'hex-256' | 'passphrase-scrypt' | 'dev-preview-fallback' | 'invalid';
  environment: string;
  validationMessage: string;
}

export interface AuthContextForVault {
  ownerId: string;
  idToken: string;
}

/**
 * Abstraction layer for backend-only encrypted credential storage.
 * Allows switching between Firestore AES-256-GCM ciphertext storage and
 * Google Cloud Secret Manager without rewriting application routes or adapters.
 */
export interface CredentialStorageProvider {
  readonly backendName: 'firestore-aes-256-gcm' | 'gcp-secret-manager';
  saveEncryptedRecord(
    auth: AuthContextForVault,
    record: EncryptedCredentialDocument,
    plaintextPayload: StoreSecretPayload
  ): Promise<void>;
  loadEncryptedRecord(
    auth: AuthContextForVault,
    storeId: string
  ): Promise<EncryptedCredentialDocument | null>;
  loadDecryptedViaProvider?(
    auth: AuthContextForVault,
    storeId: string
  ): Promise<StoreSecretPayload | null>;
  deleteRecord(auth: AuthContextForVault, storeId: string): Promise<void>;
}

const PREVIEW_KEY_DIR = path.resolve(process.cwd(), '.server-vault');
const PREVIEW_KEY_FILE = path.join(PREVIEW_KEY_DIR, '.master.key');

const WEAK_PLACEHOLDERS = new Set([
  'my_credential_vault_master_key',
  'changeme',
  'secret',
  'password',
  'test',
  '1234567890123456',
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
]);

function isLowEntropySecret(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (WEAK_PLACEHOLDERS.has(lower)) return true;
  if (/^(.)\1+$/.test(raw)) return true;
  if (
    lower.includes('changeme') ||
    lower.includes('placeholder') ||
    lower.includes('your_master_key') ||
    lower.includes('my_credential')
  ) {
    return true;
  }
  return new Set(raw).size < 8;
}

function isDevelopmentFallbackAllowed(): boolean {
  const env = (process.env.NODE_ENV || '').trim().toLowerCase();
  if (env === 'production' || env === 'staging') {
    return false;
  }
  if (process.env.npm_lifecycle_event === 'start') {
    return false;
  }
  if (env === 'development' || env === 'test') {
    return true;
  }
  return process.env.npm_lifecycle_event === 'dev';
}

export function validateMasterKeyConfig(): {
  valid: boolean;
  configuredInEnv: boolean;
  source: 'env' | 'preview-fallback' | 'invalid';
  keyFormat: 'hex-256' | 'passphrase-scrypt' | 'dev-preview-fallback' | 'invalid';
  message: string;
  keyBuffer?: Buffer;
} {
  const rawEnvKey = process.env.CREDENTIAL_VAULT_MASTER_KEY?.trim() || '';

  if (rawEnvKey) {
    if (isLowEntropySecret(rawEnvKey)) {
      return {
        valid: false,
        configuredInEnv: true,
        source: 'invalid',
        keyFormat: 'invalid',
        message: 'CREDENTIAL_VAULT_MASTER_KEY is set to a weak, repeated, or placeholder value.',
      };
    }

    if (/^[0-9a-fA-F]{64}$/.test(rawEnvKey)) {
      return {
        valid: true,
        configuredInEnv: true,
        source: 'env',
        keyFormat: 'hex-256',
        message: 'CREDENTIAL_VAULT_MASTER_KEY loaded from backend environment (256-bit hex key).',
        keyBuffer: Buffer.from(rawEnvKey, 'hex'),
      };
    }

    if (rawEnvKey.length < 16) {
      return {
        valid: false,
        configuredInEnv: true,
        source: 'invalid',
        keyFormat: 'invalid',
        message:
          'CREDENTIAL_VAULT_MASTER_KEY must be at least 16 characters (or a 64-character hex string).',
      };
    }

    return {
      valid: true,
      configuredInEnv: true,
      source: 'env',
      keyFormat: 'passphrase-scrypt',
      message: 'CREDENTIAL_VAULT_MASTER_KEY loaded from backend environment (scrypt-derived 256-bit key).',
      keyBuffer: crypto.scryptSync(rawEnvKey, 'multi-store-ai-listing-agent-vault-v1', 32),
    };
  }

  if (!isDevelopmentFallbackAllowed()) {
    return {
      valid: false,
      configuredInEnv: false,
      source: 'invalid',
      keyFormat: 'invalid',
      message:
        'CREDENTIAL_VAULT_MASTER_KEY is required in production. Configure it via backend environment variables (Cloud Run Variables & Secrets or gitignored .env).',
    };
  }

  if (!fs.existsSync(PREVIEW_KEY_DIR)) {
    fs.mkdirSync(PREVIEW_KEY_DIR, { recursive: true, mode: 0o700 });
  }
  let previewHex = '';
  if (fs.existsSync(PREVIEW_KEY_FILE)) {
    previewHex = fs.readFileSync(PREVIEW_KEY_FILE, 'utf8').trim();
  }
  if (!/^[0-9a-fA-F]{64}$/.test(previewHex)) {
    previewHex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(PREVIEW_KEY_FILE, previewHex, { mode: 0o600 });
  }

  return {
    valid: true,
    configuredInEnv: false,
    source: 'preview-fallback',
    keyFormat: 'dev-preview-fallback',
    message:
      'Development fallback key active (.server-vault/.master.key). Production fails closed unless CREDENTIAL_VAULT_MASTER_KEY is set in backend environment variables.',
    keyBuffer: Buffer.from(previewHex, 'hex'),
  };
}

function getValidatedMasterKey(): Buffer {
  const check = validateMasterKeyConfig();
  if (!check.valid || !check.keyBuffer) {
    throw new Error(check.message);
  }
  return check.keyBuffer;
}

function isGcpSecretManagerEnabled(): boolean {
  return String(process.env.GCP_SECRET_MANAGER_ENABLED || 'false').toLowerCase() === 'true';
}

export function getVaultHealth(): VaultHealthSummary {
  const gcpEnabled = isGcpSecretManagerEnabled();
  const gcpProjectConfigured = Boolean(process.env.GCP_PROJECT_ID?.trim());
  const keyCheck = validateMasterKeyConfig();
  const environment = process.env.NODE_ENV || 'unset';

  if (gcpEnabled && !gcpProjectConfigured) {
    return {
      algorithm: 'aes-256-gcm',
      storageBackend: 'gcp-secret-manager',
      gcpSecretManagerEnabled: true,
      gcpProjectIdConfigured: false,
      masterKeyConfigured: keyCheck.configuredInEnv,
      masterKeyValid: false,
      masterKeySource: keyCheck.source,
      keyFormat: keyCheck.keyFormat,
      environment,
      validationMessage: 'GCP_PROJECT_ID is required when GCP_SECRET_MANAGER_ENABLED=true.',
    };
  }

  return {
    algorithm: 'aes-256-gcm',
    storageBackend: gcpEnabled ? 'gcp-secret-manager' : 'firestore-aes-256-gcm',
    gcpSecretManagerEnabled: gcpEnabled,
    gcpProjectIdConfigured: gcpProjectConfigured,
    masterKeyConfigured: keyCheck.configuredInEnv,
    masterKeyValid: keyCheck.valid,
    masterKeySource: keyCheck.source,
    keyFormat: keyCheck.keyFormat,
    environment,
    validationMessage: keyCheck.message,
  };
}

function validateIds(ownerId: string, storeId: string): void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(ownerId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(storeId)) {
    throw new Error('Invalid ownerId or storeId format.');
  }
}

function computeFingerprint(payload: StoreSecretPayload): string {
  const candidate =
    payload.accessToken ||
    payload.appSecret ||
    payload.refreshToken ||
    payload.customHeaderValue ||
    '';
  if (!candidate) return '';
  if (candidate.length >= 12) {
    return `••••${candidate.slice(-4)}`;
  }
  return '••••configured';
}

export function encryptCredentialPayload(
  ownerId: string,
  storeId: string,
  payload: StoreSecretPayload
): { iv: string; authTag: string; ciphertext: string } {
  validateIds(ownerId, storeId);
  const key = getValidatedMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${ownerId}:${storeId}`, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

class CredentialDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialDecryptionError';
  }
}

export function decryptCredentialRecord(
  record: EncryptedCredentialDocument,
  ownerId: string,
  storeId: string
): StoreSecretPayload {
  validateIds(ownerId, storeId);
  if (record.ownerId !== ownerId || record.storeId !== storeId) {
    throw new Error('Forbidden: Store credential ownership verification failed.');
  }
  const key = getValidatedMasterKey();
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(record.iv, 'base64')
    );
    decipher.setAAD(Buffer.from(`${ownerId}:${storeId}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(record.authTag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8')) as StoreSecretPayload;
  } catch {
    throw new CredentialDecryptionError(
      'Unable to decrypt stored credentials because the server encryption key does not match the key used when they were saved. Open Edit Credentials, re-enter all required credentials together, and save again.'
    );
  }
}

/**
 * Stores ONLY AES-256-GCM encrypted ciphertext records in Cloud Firestore (`encryptedCredentials/{storeId}`)
 * using the verified caller's Firebase ID token so Firestore Security Rules enforce strict user isolation.
 */
class FirestoreEncryptedCredentialProvider implements CredentialStorageProvider {
  readonly backendName = 'firestore-aes-256-gcm' as const;

  private getDocPath(storeId: string): { baseUrl: string; docResourceName: string; commitUrl: string } {
    const { projectId, firestoreDatabaseId } = getFirebaseServerConfig();
    const dbName = firestoreDatabaseId || '(default)';
    const docResourceName = `projects/${projectId}/databases/${dbName}/documents/encryptedCredentials/${storeId}`;
    const baseUrl = `https://firestore.googleapis.com/v1/${docResourceName}`;
    const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbName}/documents:commit`;
    return { baseUrl, docResourceName, commitUrl };
  }

  async loadEncryptedRecord(
    auth: AuthContextForVault,
    storeId: string
  ): Promise<EncryptedCredentialDocument | null> {
    validateIds(auth.ownerId, storeId);
    const { baseUrl } = this.getDocPath(storeId);
    const res = await fetch(baseUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.idToken}`,
      },
    });

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      if (res.status === 403) {
        throw new Error('Forbidden: Encrypted credential access denied.');
      }
      throw new Error(`Failed to read encrypted credentials from Firestore (HTTP ${res.status}).`);
    }

    const doc = (await res.json()) as {
      fields?: Record<
        string,
        {
          stringValue?: string;
          booleanValue?: boolean;
          integerValue?: string;
          timestampValue?: string;
        }
      >;
    };
    const f = doc.fields || {};
    const ownerId = f.ownerId?.stringValue || '';
    if (ownerId !== auth.ownerId) {
      throw new Error('Forbidden: Encrypted credential document belongs to a different user.');
    }

    return {
      ownerId,
      storeId: f.storeId?.stringValue || storeId,
      algorithm: 'aes-256-gcm',
      keyVersion: Number(f.keyVersion?.integerValue || '1'),
      iv: f.iv?.stringValue || '',
      authTag: f.authTag?.stringValue || '',
      ciphertext: f.ciphertext?.stringValue || '',
      hasAppSecret: Boolean(f.hasAppSecret?.booleanValue),
      hasAccessToken: Boolean(f.hasAccessToken?.booleanValue),
      hasRefreshToken: Boolean(f.hasRefreshToken?.booleanValue),
      secretFingerprint: f.secretFingerprint?.stringValue || '',
      createdAt: f.createdAt?.timestampValue,
      updatedAt: f.updatedAt?.timestampValue || '',
    };
  }

  async saveEncryptedRecord(
    auth: AuthContextForVault,
    record: EncryptedCredentialDocument
  ): Promise<void> {
    validateIds(auth.ownerId, record.storeId);
    const { docResourceName, commitUrl } = this.getDocPath(record.storeId);
    const existing = await this.loadEncryptedRecord(auth, record.storeId);

    const fields: Record<string, unknown> = {
      ownerId: { stringValue: auth.ownerId },
      storeId: { stringValue: record.storeId },
      algorithm: { stringValue: 'aes-256-gcm' },
      keyVersion: { integerValue: String(record.keyVersion) },
      iv: { stringValue: record.iv },
      authTag: { stringValue: record.authTag },
      ciphertext: { stringValue: record.ciphertext },
      hasAppSecret: { booleanValue: record.hasAppSecret },
      hasAccessToken: { booleanValue: record.hasAccessToken },
      hasRefreshToken: { booleanValue: record.hasRefreshToken },
      secretFingerprint: { stringValue: record.secretFingerprint },
    };

    const updateTransforms: Array<{ fieldPath: string; setToServerValue: string }> = [];
    if (existing?.createdAt) {
      fields.createdAt = { timestampValue: existing.createdAt };
    } else {
      updateTransforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
    }
    updateTransforms.push({ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' });

    const res = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docResourceName,
              fields,
            },
            updateTransforms,
          },
        ],
      }),
    });

    if (!res.ok) {
      if (res.status === 403) {
        throw new Error('Forbidden: Cannot overwrite encrypted credentials belonging to another user.');
      }
      throw new Error(`Failed to persist encrypted credentials in Firestore (HTTP ${res.status}).`);
    }
  }

  async deleteRecord(auth: AuthContextForVault, storeId: string): Promise<void> {
    validateIds(auth.ownerId, storeId);
    const { baseUrl } = this.getDocPath(storeId);
    const res = await fetch(baseUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${auth.idToken}`,
      },
    });
    if (res.status === 404 || res.ok) {
      return;
    }
    if (res.status === 403) {
      throw new Error('Forbidden: Cannot delete encrypted credentials belonging to another user.');
    }
    throw new Error(`Failed to delete encrypted credentials (HTTP ${res.status}).`);
  }
}

/**
 * Optional Google Cloud Secret Manager Provider.
 * Only activated when GCP_SECRET_MANAGER_ENABLED=true and GCP_PROJECT_ID is configured.
 * Never requests GCP credentials when disabled.
 */
class GcpSecretManagerStorageProvider implements CredentialStorageProvider {
  readonly backendName = 'gcp-secret-manager' as const;
  private readonly firestoreIndex = new FirestoreEncryptedCredentialProvider();

  private getSecretId(ownerId: string, storeId: string): string {
    return `store_${ownerId.slice(0, 12)}_${storeId.slice(0, 24)}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  private async getGcpAccessToken(): Promise<string> {
    const projectId = process.env.GCP_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID must be configured when GCP_SECRET_MANAGER_ENABLED=true.');
    }
    const tokenRes = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3000) }
    );
    if (!tokenRes.ok) {
      throw new Error('Unable to acquire GCP metadata server access token for Secret Manager.');
    }
    const data = (await tokenRes.json()) as { access_token?: string };
    if (!data.access_token) {
      throw new Error('Empty GCP access token returned from metadata server.');
    }
    return data.access_token;
  }

  async saveEncryptedRecord(
    auth: AuthContextForVault,
    record: EncryptedCredentialDocument,
    plaintextPayload: StoreSecretPayload
  ): Promise<void> {
    const projectId = process.env.GCP_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID is required when GCP_SECRET_MANAGER_ENABLED=true.');
    }
    const token = await this.getGcpAccessToken();
    const secretId = this.getSecretId(auth.ownerId, record.storeId);
    const baseUrl = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets`;

    const createRes = await fetch(`${baseUrl}?secretId=${encodeURIComponent(secretId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ replication: { automatic: {} } }),
    });
    if (!createRes.ok && createRes.status !== 409) {
      throw new Error(`GCP Secret Manager create secret failed with HTTP ${createRes.status}.`);
    }

    const addVerRes = await fetch(`${baseUrl}/${encodeURIComponent(secretId)}:addVersion`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        payload: {
          data: Buffer.from(JSON.stringify(plaintextPayload), 'utf8').toString('base64'),
        },
      }),
    });

    if (!addVerRes.ok) {
      throw new Error(`GCP Secret Manager addVersion failed with HTTP ${addVerRes.status}.`);
    }

    // Store encrypted backup / index metadata in Firestore
    await this.firestoreIndex.saveEncryptedRecord(auth, record);
  }

  async loadEncryptedRecord(
    auth: AuthContextForVault,
    storeId: string
  ): Promise<EncryptedCredentialDocument | null> {
    return this.firestoreIndex.loadEncryptedRecord(auth, storeId);
  }

  async loadDecryptedViaProvider(
    auth: AuthContextForVault,
    storeId: string
  ): Promise<StoreSecretPayload | null> {
    const projectId = process.env.GCP_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID is required when GCP_SECRET_MANAGER_ENABLED=true.');
    }
    const token = await this.getGcpAccessToken();
    const secretId = this.getSecretId(auth.ownerId, storeId);
    const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(secretId)}/versions/latest:access`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { payload?: { data?: string } };
    if (!json.payload?.data) return null;
    const raw = Buffer.from(json.payload.data, 'base64').toString('utf8');
    return JSON.parse(raw) as StoreSecretPayload;
  }

  async deleteRecord(auth: AuthContextForVault, storeId: string): Promise<void> {
    const projectId = process.env.GCP_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID is required when GCP_SECRET_MANAGER_ENABLED=true.');
    }
    const token = await this.getGcpAccessToken();
    const secretId = this.getSecretId(auth.ownerId, storeId);
    const delRes = await fetch(
      `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(secretId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (!delRes.ok && delRes.status !== 404) {
      throw new Error(`GCP Secret Manager delete failed with HTTP ${delRes.status}.`);
    }
    await this.firestoreIndex.deleteRecord(auth, storeId);
  }
}

let credentialProviderOverride: CredentialStorageProvider | null = null;

export function setCredentialProviderForTesting(provider: CredentialStorageProvider | null): void {
  credentialProviderOverride = provider;
}

function getCredentialStorageProvider(): CredentialStorageProvider {
  if (credentialProviderOverride) {
    return credentialProviderOverride;
  }
  if (isGcpSecretManagerEnabled()) {
    return new GcpSecretManagerStorageProvider();
  }
  return new FirestoreEncryptedCredentialProvider();
}

export async function saveStoreCredentials(
  auth: AuthContextForVault,
  storeId: string,
  incoming: StoreSecretPayload,
  mergeExisting = true
): Promise<CredentialStatusSummary> {
  validateIds(auth.ownerId, storeId);
  if (!credentialProviderOverride) {
    const { verifyOwnedStoreExists } = await import('./firestoreResourceService.ts');
    await verifyOwnedStoreExists(auth, storeId);
  }
  const provider = getCredentialStorageProvider();
  let merged: StoreSecretPayload = {};

  if (mergeExisting) {
    const existingRecord = await provider.loadEncryptedRecord(auth, storeId);
    if (existingRecord) {
      try {
        if (provider.loadDecryptedViaProvider) {
          const fromProvider = await provider.loadDecryptedViaProvider(auth, storeId);
          merged = fromProvider ?? decryptCredentialRecord(existingRecord, auth.ownerId, storeId);
        } else {
          merged = decryptCredentialRecord(existingRecord, auth.ownerId, storeId);
        }
      } catch (err) {
        if (err instanceof CredentialDecryptionError) {
          const missingReplacement: string[] = [];
          if (existingRecord.hasAppSecret && !(incoming.appSecret && incoming.appSecret.trim())) {
            missingReplacement.push('App Secret');
          }
          if (existingRecord.hasAccessToken && !(incoming.accessToken && incoming.accessToken.trim())) {
            missingReplacement.push('Access Token');
          }
          if (missingReplacement.length > 0) {
            throw new Error(
              `Unable to decrypt previously saved credentials (the server encryption key may have changed). To avoid erasing saved secrets, please re-enter ${missingReplacement.join(' and ')} together and save again.`
            );
          }
          // Caller provided fresh values for all previously stored required secrets;
          // allow re-encrypting cleanly with the active master key.
          merged = {};
        } else {
          throw err;
        }
      }
    }
  }

  const nextPayload: StoreSecretPayload = {
    appSecret: incoming.appSecret !== undefined ? incoming.appSecret.trim() : merged.appSecret,
    accessToken: incoming.accessToken !== undefined ? incoming.accessToken.trim() : merged.accessToken,
    refreshToken: incoming.refreshToken !== undefined ? incoming.refreshToken.trim() : merged.refreshToken,
    webhookSecret: incoming.webhookSecret !== undefined ? incoming.webhookSecret.trim() : merged.webhookSecret,
    customHeaderName:
      incoming.customHeaderName !== undefined ? incoming.customHeaderName.trim() : merged.customHeaderName,
    customHeaderValue:
      incoming.customHeaderValue !== undefined ? incoming.customHeaderValue.trim() : merged.customHeaderValue,
  };

  (Object.keys(nextPayload) as Array<keyof StoreSecretPayload>).forEach((field) => {
    if (!nextPayload[field]) {
      delete nextPayload[field];
    }
  });

  const encrypted = encryptCredentialPayload(auth.ownerId, storeId, nextPayload);
  const now = new Date().toISOString();
  const hasAppSecret = Boolean(nextPayload.appSecret);
  const hasAccessToken = Boolean(nextPayload.accessToken);
  const hasRefreshToken = Boolean(nextPayload.refreshToken);
  const secretFingerprint = computeFingerprint(nextPayload);

  const record: EncryptedCredentialDocument = {
    ownerId: auth.ownerId,
    storeId,
    algorithm: 'aes-256-gcm',
    keyVersion: 1,
    iv: encrypted.iv,
    authTag: encrypted.authTag,
    ciphertext: encrypted.ciphertext,
    hasAppSecret,
    hasAccessToken,
    hasRefreshToken,
    secretFingerprint,
    updatedAt: now,
  };

  await provider.saveEncryptedRecord(auth, record, nextPayload);

  return {
    storeId,
    hasAppSecret,
    hasAccessToken,
    hasRefreshToken,
    secretFingerprint,
    storageBackend: provider.backendName,
    updatedAt: now,
  };
}

export async function getStoreCredentialStatus(
  auth: AuthContextForVault,
  storeId: string
): Promise<CredentialStatusSummary> {
  validateIds(auth.ownerId, storeId);
  const provider = getCredentialStorageProvider();
  const record = await provider.loadEncryptedRecord(auth, storeId);

  if (!record || record.ownerId !== auth.ownerId) {
    return {
      storeId,
      hasAppSecret: false,
      hasAccessToken: false,
      hasRefreshToken: false,
      secretFingerprint: '',
      storageBackend: provider.backendName,
      updatedAt: '',
    };
  }

  return {
    storeId,
    hasAppSecret: record.hasAppSecret,
    hasAccessToken: record.hasAccessToken,
    hasRefreshToken: record.hasRefreshToken,
    secretFingerprint: record.secretFingerprint,
    storageBackend: provider.backendName,
    updatedAt: record.updatedAt,
  };
}

export async function getDecryptedStoreCredentials(
  auth: AuthContextForVault,
  storeId: string
): Promise<StoreSecretPayload> {
  validateIds(auth.ownerId, storeId);
  const provider = getCredentialStorageProvider();

  if (provider.loadDecryptedViaProvider) {
    const fromProvider = await provider.loadDecryptedViaProvider(auth, storeId);
    if (fromProvider) return fromProvider;
  }

  const record = await provider.loadEncryptedRecord(auth, storeId);
  if (!record) {
    return {};
  }
  return decryptCredentialRecord(record, auth.ownerId, storeId);
}

export async function deleteStoreCredentials(
  auth: AuthContextForVault,
  storeId: string
): Promise<CredentialDeleteResult> {
  validateIds(auth.ownerId, storeId);
  const provider = getCredentialStorageProvider();
  const existing = await provider.loadEncryptedRecord(auth, storeId);

  if (!existing && provider.backendName === 'firestore-aes-256-gcm') {
    return {
      storeId,
      deleted: false,
      alreadyAbsent: true,
      verified: true,
      backend: provider.backendName,
    };
  }

  await provider.deleteRecord(auth, storeId);

  const remaining = await provider.loadEncryptedRecord(auth, storeId);
  if (remaining !== null) {
    throw new Error('Credential deletion verification failed: encrypted credential record still exists.');
  }

  return {
    storeId,
    deleted: Boolean(existing),
    alreadyAbsent: !existing,
    verified: true,
    backend: provider.backendName,
  };
}

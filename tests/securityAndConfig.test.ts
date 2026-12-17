import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FIRESTORE_EMULATOR_NOTE, dirtyDozenPayloads } from '../firestore.rules.test.ts';
import { isDecodedTokenVerified } from '../server/auth/verifyFirebaseToken.ts';
import {
  DEFAULT_SERVER_PORT,
  isOriginAllowed,
  parseAllowedOrigins,
  resolveServerPort,
} from '../server/config/serverConfig.ts';
import { SlidingWindowRateLimiter } from '../server/middleware/rateLimit.ts';
import {
  type CredentialStorageProvider,
  type EncryptedCredentialDocument,
  deleteStoreCredentials,
  saveStoreCredentials,
  setCredentialProviderForTesting,
} from '../server/services/credentialVault.ts';
import { safeParseGeminiJson } from '../server/services/geminiService.ts';
import {
  LocalMediaStorageProvider,
  type MediaStorageProvider,
  getMediaStorageHealth,
  readMediaReferenceForAi,
  readOwnedMediaRef,
  resolveMediaStorageConfig,
  saveUploadedBase64Image,
  setMediaStorageProviderForTesting,
} from '../server/services/mediaStorage.ts';
import { buildApiUrl, resolveApiBaseUrl } from '../src/lib/apiBaseUrl.ts';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeRecord(ownerId = 'user_a', storeId = 'store_1'): EncryptedCredentialDocument {
  return {
    ownerId,
    storeId,
    algorithm: 'aes-256-gcm',
    keyVersion: 1,
    iv: 'AAAAAAAAAAAAAAAA',
    authTag: 'BBBBBBBBBBBBBBBBBBBBBB==',
    ciphertext: 'CCCCCCCCCCCCCCCC',
    hasAppSecret: true,
    hasAccessToken: true,
    hasRefreshToken: false,
    secretFingerprint: '••••1234',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('Server port and CORS origin configuration', () => {
  it('resolves Cloud Run PORT, falls back to 3000, and rejects invalid ports', () => {
    assert.equal(resolveServerPort({}), DEFAULT_SERVER_PORT);
    assert.equal(resolveServerPort({ PORT: '8080' }), 8080);
    assert.equal(resolveServerPort({ PORT: '65535' }), 65535);
    assert.throws(() => resolveServerPort({ PORT: '0' }));
    assert.throws(() => resolveServerPort({ PORT: '-1' }));
    assert.throws(() => resolveServerPort({ PORT: '65536' }));
    assert.throws(() => resolveServerPort({ PORT: 'abc' }));
    assert.throws(() => resolveServerPort({ PORT: '80.5' }));
  });

  it('parses exact ALLOWED_ORIGINS + APP_URL and rejects wildcards and malformed origins', () => {
    const origins = parseAllowedOrigins({
      ALLOWED_ORIGINS: 'https://darazautolisting.vercel.app/, https://admin.example.com:8443',
      APP_URL: 'https://preview.example.com/some/path',
    });
    assert.equal(isOriginAllowed('https://darazautolisting.vercel.app', origins), true);
    assert.equal(isOriginAllowed('https://admin.example.com:8443', origins), true);
    assert.equal(isOriginAllowed('https://preview.example.com', origins), true);
    assert.equal(isOriginAllowed('https://evil.example.com', origins), false);
    assert.equal(isOriginAllowed(undefined, origins), true);
    assert.equal(isOriginAllowed('https://darazautolisting.vercel.app', new Set()), false);

    assert.throws(() => parseAllowedOrigins({ ALLOWED_ORIGINS: '*' }), /Wildcard/);
    assert.throws(() => parseAllowedOrigins({ ALLOWED_ORIGINS: 'https://app.example.com/path' }));
    assert.throws(() => parseAllowedOrigins({ ALLOWED_ORIGINS: 'https://app.example.com?x=1' }));
    assert.throws(() => parseAllowedOrigins({ ALLOWED_ORIGINS: 'not-a-url' }));
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('allows up to maxRequests, blocks the next with Retry-After, and resets after windowMs', () => {
    let now = 1_000_000;
    const limiter = new SlidingWindowRateLimiter({ windowMs: 10_000, maxRequests: 2, now: () => now });

    const r1 = limiter.check('k:user_a');
    assert.equal(r1.allowed, true);
    assert.equal(r1.remaining, 1);

    now += 1_000;
    const r2 = limiter.check('k:user_a');
    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 0);

    const r3 = limiter.check('k:user_a');
    assert.equal(r3.allowed, false);
    assert.ok(r3.retryAfterSeconds >= 1);

    // Independent key unaffected
    assert.equal(limiter.check('k:user_b').allowed, true);

    now += 10_000;
    assert.equal(limiter.check('k:user_a').allowed, true);
  });
});

describe('Firebase verification consistency and Firestore rules invariants', () => {
  it('requires email_verified === true and never bypasses for google.com provider', () => {
    assert.equal(
      isDecodedTokenVerified({
        uid: 'u1',
        email: 'u1@example.com',
        email_verified: false,
        ...({ firebase: { sign_in_provider: 'google.com' } } as object),
      }),
      false
    );
    assert.equal(isDecodedTokenVerified({ uid: 'u1', email: '', email_verified: true }), false);
    assert.equal(isDecodedTokenVerified({ uid: '', email: 'u1@example.com', email_verified: true }), false);
    assert.equal(isDecodedTokenVerified({ uid: 'u1', email: 'u1@example.com', email_verified: 'true' }), false);
    assert.equal(isDecodedTokenVerified({ uid: 'u1', email: 'u1@example.com', email_verified: true }), true);
  });

  it('enforces strict email_verified rules and encryptedCredentials ownership in firestore.rules', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.equal(rules.includes('google.com'), false);
    assert.equal(rules.includes('sign_in_provider'), false);
    assert.ok(rules.includes('request.auth.token.email_verified == true'));

    const allowLines = rules
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^allow\s+(get|list|delete)\s*:/.test(line));
    for (const line of allowLines) {
      assert.equal(line.includes('isSignedIn()'), false, `Unexpected isSignedIn() on rule: ${line}`);
    }

    const credSectionStart = rules.indexOf('match /encryptedCredentials/{storeId}');
    const credSectionEnd = rules.indexOf('match /products/{productId}');
    const credSection = rules.slice(credSectionStart, credSectionEnd);
    assert.ok(credSection.includes('allow list: if false;'));
    assert.ok(credSection.includes('resource == null'));
    assert.ok(credSection.includes('exists(/databases/$(database)/documents/stores/$(storeId))'));

    assert.ok(dirtyDozenPayloads.length >= 17);
    assert.ok(FIRESTORE_EMULATOR_NOTE.includes('Java'));
  });
});

describe('Media storage ownership, validation, and backend config', () => {
  let tempDir = '';

  before(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'media-storage-test-'));
    setMediaStorageProviderForTesting(new LocalMediaStorageProvider(tempDir));
  });

  after(async () => {
    setMediaStorageProviderForTesting(null);
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('saves valid PNG, isolates cross-user reads, rejects path traversal and spoofed magic bytes', async () => {
    const dataUrl = `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`;
    const saved = await saveUploadedBase64Image('user_a', dataUrl);
    assert.equal(saved.backend, 'local');
    assert.match(saved.url, /^\/api\/media\/user_a\//);

    const own = await readOwnedMediaRef(saved.url, 'user_a');
    assert.equal(own.sizeBytes, VALID_PNG_BYTES.length);
    const ownAi = await readMediaReferenceForAi(saved.url, 'user_a');
    assert.ok(ownAi && ownAi.mimeType === 'image/png');

    assert.equal(await readMediaReferenceForAi(saved.url, 'user_b'), null);
    await assert.rejects(() => readOwnedMediaRef(saved.url, 'user_b'), /Forbidden:/);
    await assert.rejects(() => readOwnedMediaRef('/api/media/user_a/..%2Fsecret.png', 'user_a'), /Invalid/);

    const spoofed = `data:image/png;base64,${Buffer.from('not-a-png-file-at-all').toString('base64')}`;
    await assert.rejects(() => saveUploadedBase64Image('user_a', spoofed), /magic|match/i);
  });

  it('requires bucket for gcs backend, reports Cloud Run warning on local, and delegates to GCS provider', async () => {
    setMediaStorageProviderForTesting(null);
    assert.throws(() => resolveMediaStorageConfig({ MEDIA_STORAGE_BACKEND: 'gcs' }), /GCS_MEDIA_BUCKET/);
    assert.deepEqual(
      resolveMediaStorageConfig({ MEDIA_STORAGE_BACKEND: 'gcs', GCS_MEDIA_BUCKET: 'my-bucket' }),
      { backend: 'gcs', bucketName: 'my-bucket' }
    );
    const health = getMediaStorageHealth({ K_SERVICE: 'auto-listing-api' });
    assert.equal(health.backend, 'local');
    assert.equal(health.persistent, false);
    assert.match(health.warning || '', /ephemeral/i);

    const store = new Map<string, Buffer>();
    const fakeGcs: MediaStorageProvider = {
      backend: 'gcs',
      async save(uid, filename, buffer) {
        store.set(`users/${uid}/${filename}`, buffer);
      },
      async read(uid, filename) {
        return store.get(`users/${uid}/${filename}`) ?? null;
      },
    };
    setMediaStorageProviderForTesting(fakeGcs);
    const saved = await saveUploadedBase64Image('user_g', `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`);
    assert.equal(saved.backend, 'gcs');
    assert.equal(store.size, 1);
    const key = Array.from(store.keys())[0];
    assert.ok(key.startsWith('users/user_g/'));
  });
});

describe('Credential vault delete verification and merge error propagation', () => {
  const previousKey = process.env.CREDENTIAL_VAULT_MASTER_KEY;
  const auth = { ownerId: 'user_a', idToken: 'tok_a' };

  before(() => {
    process.env.CREDENTIAL_VAULT_MASTER_KEY = crypto.randomBytes(32).toString('hex');
  });

  after(() => {
    setCredentialProviderForTesting(null);
    if (previousKey === undefined) {
      delete process.env.CREDENTIAL_VAULT_MASTER_KEY;
    } else {
      process.env.CREDENTIAL_VAULT_MASTER_KEY = previousKey;
    }
  });

  it('verifies deletion, stays idempotent when already absent, and fails on provider error or lingering doc', async () => {
    let record: EncryptedCredentialDocument | null = makeRecord();
    let deleteCalls = 0;
    const provider: CredentialStorageProvider = {
      backendName: 'firestore-aes-256-gcm',
      async saveEncryptedRecord() {},
      async loadEncryptedRecord() {
        return record;
      },
      async deleteRecord() {
        deleteCalls += 1;
        record = null;
      },
    };
    setCredentialProviderForTesting(provider);

    const deleted = await deleteStoreCredentials(auth, 'store_1');
    assert.deepEqual(deleted, {
      storeId: 'store_1',
      deleted: true,
      alreadyAbsent: false,
      verified: true,
      backend: 'firestore-aes-256-gcm',
    });
    assert.equal(deleteCalls, 1);

    const absent = await deleteStoreCredentials(auth, 'store_1');
    assert.equal(absent.deleted, false);
    assert.equal(absent.alreadyAbsent, true);
    assert.equal(absent.verified, true);
    assert.equal(deleteCalls, 1);

    // Provider delete error must propagate without leaking plaintext
    setCredentialProviderForTesting({
      backendName: 'firestore-aes-256-gcm',
      async saveEncryptedRecord() {},
      async loadEncryptedRecord() {
        return makeRecord();
      },
      async deleteRecord() {
        throw new Error('Failed to delete encrypted credentials (HTTP 500).');
      },
    });
    await assert.rejects(() => deleteStoreCredentials(auth, 'store_1'), /HTTP 500/);

    // Lingering record after delete must fail verification
    setCredentialProviderForTesting({
      backendName: 'firestore-aes-256-gcm',
      async saveEncryptedRecord() {},
      async loadEncryptedRecord() {
        return makeRecord();
      },
      async deleteRecord() {},
    });
    await assert.rejects(() => deleteStoreCredentials(auth, 'store_1'), /verification failed/i);
  });

  it('rethrows Forbidden errors when merging existing credentials', async () => {
    setCredentialProviderForTesting({
      backendName: 'firestore-aes-256-gcm',
      async saveEncryptedRecord() {},
      async loadEncryptedRecord() {
        throw new Error('Forbidden: Encrypted credential access denied.');
      },
      async deleteRecord() {},
    });
    await assert.rejects(
      () => saveStoreCredentials(auth, 'store_1', { appSecret: 'SECRET_DO_NOT_LEAK_123' }, true),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Forbidden:/);
        assert.equal(err.message.includes('SECRET_DO_NOT_LEAK_123'), false);
        return true;
      }
    );
  });
});

describe('Frontend API base URL resolution and Gemini JSON parsing', () => {
  it('validates VITE_API_BASE_URL strictly and builds URLs safely', () => {
    assert.equal(resolveApiBaseUrl(''), '');
    assert.equal(resolveApiBaseUrl(undefined), '');
    assert.equal(resolveApiBaseUrl('https://api.example.com/'), 'https://api.example.com');
    assert.equal(resolveApiBaseUrl('http://localhost:3000'), 'http://localhost:3000');
    assert.equal(resolveApiBaseUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
    assert.equal(buildApiUrl('/api/health', 'https://api.example.com/'), 'https://api.example.com/api/health');
    assert.equal(buildApiUrl('api/health', ''), '/api/health');

    assert.throws(() => resolveApiBaseUrl('http://evil.com'));
    assert.throws(() => resolveApiBaseUrl('https://api.example.com/v1'));
    assert.throws(() => resolveApiBaseUrl('https://api.example.com?a=1'));
    assert.throws(() => resolveApiBaseUrl('https://user:pass@api.example.com'));
  });

  it('parses plain and fenced Gemini JSON objects and rejects malformed JSON or arrays', () => {
    assert.deepEqual(safeParseGeminiJson<{ title: string }>('{"title":"Mug"}'), { title: 'Mug' });
    assert.deepEqual(safeParseGeminiJson<{ title: string }>('```json\n{"title":"Cup"}\n```'), { title: 'Cup' });
    assert.throws(() => safeParseGeminiJson('not json'));
    assert.throws(() => safeParseGeminiJson('[1, 2, 3]'));
  });
});

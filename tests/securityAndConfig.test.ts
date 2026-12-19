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
  encryptCredentialPayload,
  getDecryptedStoreCredentials,
  saveStoreCredentials,
  setCredentialProviderForTesting,
} from '../server/services/credentialVault.ts';
import {
  GEMINI_FALLBACK_MODEL,
  GEMINI_PRIMARY_MODEL,
  executeJsonModesWithFallback,
  executeWithGeminiFallback,
  extractInteractionText,
  extractListingFieldsFromAiResponse,
  getGeminiModelCooldownRemainingMs,
  getGeminiModelOrder,
  getLatestDailyResetMs,
  getNextDailyResetMs,
  isDailyQuotaError,
  isSearchGroundingCoolingDown,
  mapAiAttributeValuesToSpecs,
  markGeminiModelCooldown,
  parseCombinedDimensionsCm,
  parseDimensionCm,
  parseGeminiRetryDelayMs,
  parseWeightKg,
  resetGeminiModelCooldownsForTesting,
  resolveSelectedCategoryCandidate,
  safeParseGeminiJson,
} from '../server/services/geminiService.ts';
import { formatErrorMessage } from '../src/lib/formatError.ts';
import {
  LocalMediaStorageProvider,
  type MediaStorageProvider,
  getMediaStorageHealth,
  readMediaReferenceForAi,
  readOwnedMediaRef,
  resolveMediaStorageConfig,
  saveUploadedBase64Image,
  saveUploadedVideoBuffer,
  setMediaStorageProviderForTesting,
} from '../server/services/mediaStorage.ts';
import { buildDarazCreateProductXml } from '../server/adapters/DarazAdapter.ts';
import { buildApiUrl, resolveApiBaseUrl } from '../src/lib/apiBaseUrl.ts';
import { extractDarazProductFields, isValidProductVideoRef } from '../src/lib/darazFields.ts';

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

    // Valid MP4 (ftyp box) & WebM (EBML header) uploads, isolation, and AI-image block
    const validMp4 = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
      0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    const savedMp4 = await saveUploadedVideoBuffer('user_a', validMp4, 'video/mp4; codecs="avc1"');
    assert.equal(savedMp4.mimeType, 'video/mp4');
    assert.match(savedMp4.url, /^\/api\/media\/user_a\/vid_.*\.mp4$/);
    assert.equal((await readOwnedMediaRef(savedMp4.url, 'user_a')).mimeType, 'video/mp4');
    assert.equal(await readMediaReferenceForAi(savedMp4.url, 'user_a'), null);
    await assert.rejects(() => readOwnedMediaRef(savedMp4.url, 'user_b'), /Forbidden:/);

    const validWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
    const savedWebm = await saveUploadedVideoBuffer('user_a', validWebm, 'video/webm');
    assert.equal(savedWebm.mimeType, 'video/webm');
    assert.match(savedWebm.url, /\.webm$/);

    await assert.rejects(
      () => saveUploadedVideoBuffer('user_a', Buffer.from('not-a-real-mp4-video'), 'video/mp4'),
      /match/i
    );
    await assert.rejects(() => saveUploadedVideoBuffer('user_a', validMp4, 'video/avi'), /Unsupported/i);
    await assert.rejects(() => saveUploadedVideoBuffer('user_a', Buffer.alloc(0), 'video/mp4'), /Video size/i);

    assert.equal(isValidProductVideoRef(''), true);
    assert.equal(isValidProductVideoRef(savedMp4.url), true);
    assert.equal(isValidProductVideoRef('https://cdn.example.com/demo.mp4'), true);
    assert.equal(isValidProductVideoRef('javascript:alert(1)'), false);
    assert.equal(isValidProductVideoRef('data:video/mp4;base64,AAAA'), false);
    assert.equal(isValidProductVideoRef('/api/media/user_a/..%2Fvid.mp4'), false);
    assert.equal(isValidProductVideoRef('/api/media/user_a/pic.png'), false);

    // Private /api/media/ video path must not leak into Daraz XML
    const xml = buildDarazCreateProductXml({
      product: {
        id: 'p1',
        ownerId: 'user_a',
        name: 'Demo Item',
        description: 'Desc',
        images: ['https://sg-live.slatic.net/p/a.jpg'],
        brand: 'No Brand',
        sku: 'SKU-1',
        price: 500,
        currency: 'PKR',
        stockQuantity: 3,
        weight: 0.4,
        dimensions: { length: 15, width: 10, height: 5, unit: 'cm' },
        category: '',
        attributes: { videoUrl: savedMp4.url },
        variants: [],
        status: 'ready',
      },
      mappedCategoryId: '101',
      mappedCategoryName: 'Cat',
      mappedAttributes: { video: savedMp4.url, color_family: 'Black' },
      listingTitle: 'Demo Item',
      listingPrice: 500,
      listingStock: 3,
      uploadedImageUrls: ['https://sg-live.slatic.net/p/a.jpg'],
    });
    assert.equal(xml.includes('/api/media/'), false);
    assert.equal(xml.includes('<video>'), false);
    assert.equal(xml.includes('<color_family>Black</color_family>'), true);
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

  it('refuses to silently wipe undecryptable secrets on partial merge and recovers when all secrets are re-entered', async () => {
    const oldKey = crypto.randomBytes(32).toString('hex');
    const newKey = crypto.randomBytes(32).toString('hex');
    process.env.CREDENTIAL_VAULT_MASTER_KEY = oldKey;

    let stored: EncryptedCredentialDocument | null = null;
    let saveCalls = 0;
    const provider: CredentialStorageProvider = {
      backendName: 'firestore-aes-256-gcm',
      async saveEncryptedRecord(_auth, record) {
        saveCalls += 1;
        stored = { ...record };
      },
      async loadEncryptedRecord() {
        return stored ? { ...stored } : null;
      },
      async deleteRecord() {
        stored = null;
      },
    };
    setCredentialProviderForTesting(provider);

    const enc = encryptCredentialPayload(auth.ownerId, 'store_1', {
      appSecret: 'old_secret_value',
      accessToken: 'old_token_value',
    });
    stored = {
      ...makeRecord(auth.ownerId, 'store_1'),
      iv: enc.iv,
      authTag: enc.authTag,
      ciphertext: enc.ciphertext,
      hasAppSecret: true,
      hasAccessToken: true,
      hasRefreshToken: false,
    };

    // Rotate master key without re-encrypting stored record
    process.env.CREDENTIAL_VAULT_MASTER_KEY = newKey;

    await assert.rejects(
      () => getDecryptedStoreCredentials(auth, 'store_1'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Unable to decrypt stored credentials/);
        assert.equal(err.message.includes('old_secret_value'), false);
        return true;
      }
    );

    // Partial update (only Access Token) must fail instead of wiping App Secret
    await assert.rejects(
      () => saveStoreCredentials(auth, 'store_1', { accessToken: 'NEW_TOKEN_SECRET_XYZ' }, true),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Unable to decrypt previously saved credentials/);
        assert.match(err.message, /App Secret/);
        assert.equal(err.message.includes('NEW_TOKEN_SECRET_XYZ'), false);
        return true;
      }
    );
    assert.equal(saveCalls, 0);

    // Full re-entry of all previously saved required secrets succeeds under the new key
    const replaced = await saveStoreCredentials(
      auth,
      'store_1',
      { appSecret: 'fresh_secret_123', accessToken: 'fresh_token_456' },
      true
    );
    assert.equal(saveCalls, 1);
    assert.equal(replaced.hasAppSecret, true);
    assert.equal(replaced.hasAccessToken, true);

    const decrypted = await getDecryptedStoreCredentials(auth, 'store_1');
    assert.deepEqual(decrypted, {
      appSecret: 'fresh_secret_123',
      accessToken: 'fresh_token_456',
    });

    // Subsequent partial update merges normally when the master key matches
    await saveStoreCredentials(auth, 'store_1', { accessToken: 'rotated_token_789' }, true);
    const mergedAfter = await getDecryptedStoreCredentials(auth, 'store_1');
    assert.deepEqual(mergedAfter, {
      appSecret: 'fresh_secret_123',
      accessToken: 'rotated_token_789',
    });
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

  it('parses plain and fenced Gemini JSON objects and rejects empty, malformed JSON, or arrays', () => {
    assert.deepEqual(safeParseGeminiJson<{ title: string }>('{"title":"Mug"}'), { title: 'Mug' });
    assert.deepEqual(safeParseGeminiJson<{ title: string }>('```json\n{"title":"Cup"}\n```'), { title: 'Cup' });
    assert.throws(() => safeParseGeminiJson(''));
    assert.throws(() => safeParseGeminiJson('   '));
    assert.throws(() => safeParseGeminiJson('not json'));
    assert.throws(() => safeParseGeminiJson('[1, 2, 3]'));
  });

  it('extracts interaction text from output_text or model_output steps and resolves categories and attributes flexibly', () => {
    assert.equal(extractInteractionText({ output_text: '{"ok":true}' }), '{"ok":true}');
    assert.equal(
      extractInteractionText({
        output_text: '',
        steps: [
          { type: 'thought', summary: [{ type: 'text', text: 'ignore' }] },
          { type: 'model_output', content: [{ type: 'text', text: '{"categoryId":"101"}' }] },
        ],
      }),
      '{"categoryId":"101"}'
    );

    const candidates = [
      { id: '101', name: 'Wireless Earbuds', path: 'Audio > Headphones > Wireless Earbuds', leaf: true },
      { id: '102', name: 'Speakers', path: 'Audio > Speakers', leaf: true },
    ];
    assert.equal(resolveSelectedCategoryCandidate(candidates, 101)?.id, '101');
    assert.equal(resolveSelectedCategoryCandidate(candidates, '101 | Audio > Headphones > Wireless Earbuds')?.id, '101');
    assert.equal(resolveSelectedCategoryCandidate(candidates, 'ID: 102')?.id, '102');
    assert.equal(resolveSelectedCategoryCandidate(candidates, 'Headphones > Wireless Earbuds')?.id, '101');
    assert.equal(resolveSelectedCategoryCandidate(candidates, '999999'), null);

    const mapped = mapAiAttributeValuesToSpecs(
      [
        { name: 'color_family', label: 'Color Family', required: true, inputType: 'select', options: ['Black', 'White'] },
        { name: 'warranty_type', label: 'Warranty Type', required: true, inputType: 'select', options: ['Brand Warranty', 'No Warranty'] },
        { name: 'battery_mah', label: 'Battery Capacity', required: false, inputType: 'number' },
        { name: 'waterproof', label: 'Waterproof', required: false, inputType: 'boolean' },
        { name: 'fit_note', label: 'Fit Note', required: false, inputType: 'select', options: ['No Warranty', 'Slim'] },
      ],
      [
        { name: 'Color Family', value: 'black' },
        { name: 'Warranty_Type', value: 'No Warranty / None' },
        { name: 'Battery Capacity', value: '5,000 mAh' },
        { name: 'waterproof', value: 'Yes' },
        { name: 'fit_note', value: 'N' },
      ]
    );
    assert.equal(mapped.color_family, 'Black');
    assert.equal(mapped.warranty_type, 'No Warranty');
    assert.equal(mapped.battery_mah, 5000);
    assert.equal(mapped.waterproof, true);
    assert.equal(mapped.fit_note, undefined);

    // Weight & dimension unit parsing (kg / cm)
    assert.equal(parseWeightKg('450 g'), 0.45);
    assert.equal(parseWeightKg('1.5 kg'), 1.5);
    assert.equal(parseWeightKg('400-500 grams'), 0.5);
    assert.equal(parseWeightKg('16 oz'), 0.454);
    assert.equal(parseWeightKg('1 lb'), 0.454);
    assert.equal(parseWeightKg('~0.35'), 0.35);
    assert.equal(parseWeightKg('unknown'), 0);

    assert.equal(parseDimensionCm('20 cm'), 20);
    assert.equal(parseDimensionCm('120 mm'), 12);
    assert.equal(parseDimensionCm('10 in'), 25.4);
    assert.equal(parseDimensionCm('0.3 m'), 30);
    assert.deepEqual(parseCombinedDimensionsCm('120 × 80 × 40 mm'), { length: 12, width: 8, height: 4 });
    assert.deepEqual(parseCombinedDimensionsCm({ length: 10, width: 5, height: 2, unit: 'in' }), {
      length: 25.4,
      width: 12.7,
      height: 5.1,
    });

    // Flexible listingFields extraction (snake_case, top-level, unit strings, combined dims, attributeValues fallback)
    const extracted = extractListingFieldsFromAiResponse(
      {
        listing_fields: {
          package_weight: '350 g',
          dimensions: '20 x 14 x 8 cm',
          urdu_name: 'وائرلیس ایئربڈز',
          dangerous_goods: 'Contains battery',
          highlights: '• Clear bass\n• Fast charging',
        },
        brand: 'SoundCore',
      },
      { seller_sku: 'SND-EB-01' }
    );
    assert.equal(extracted.packageWeight, 0.35);
    assert.equal(extracted.packageLength, 20);
    assert.equal(extracted.packageWidth, 14);
    assert.equal(extracted.packageHeight, 8);
    assert.equal(extracted.urduName, 'وائرلیس ایئربڈز');
    assert.equal(extracted.brand, 'SoundCore');
    assert.equal(extracted.dangerousGoods, 'Battery');
    assert.equal(extracted.sellerSku, 'SND-EB-01');
    assert.deepEqual(extracted.highlights, ['Clear bass', 'Fast charging']);

    const fromAttrs = extractListingFieldsFromAiResponse({}, [
      { key: 'package_weight', val: '0.8 kg' },
      { key: 'package_length', val: '18 cm' },
      { key: 'package_width', val: '12 cm' },
      { key: 'package_height', val: '60 mm' },
    ]);
    assert.equal(fromAttrs.packageWeight, 0.8);
    assert.equal(fromAttrs.packageLength, 18);
    assert.equal(fromAttrs.packageWidth, 12);
    assert.equal(fromAttrs.packageHeight, 6);

    // Object-map attributeValues, key/val aliases, synonyms, negation guard, numeric unit conversion, junk filter
    const mappedObj = mapAiAttributeValuesToSpecs(
      [
        { name: 'port_type', label: 'Port Type', required: false, inputType: 'select', options: ['USB-C', 'Micro USB'] },
        { name: 'color_family', label: 'Color', required: false, inputType: 'select', options: ['Gray', 'Multicolor'] },
        { name: 'warranty_type', label: 'Warranty', required: false, inputType: 'select', options: ['No Warranty', 'Local Seller Warranty'] },
        { name: 'item_weight_kg', label: 'Item Weight (kg)', required: false, inputType: 'number' },
        { name: 'cable_length_cm', label: 'Cable Length (cm)', required: false, inputType: 'number' },
        { name: 'model_code', label: 'Model Code', required: false, inputType: 'text' },
        { name: 'bluetooth_support', label: 'Bluetooth', required: false, inputType: 'boolean' },
      ],
      {
        port_type: 'Type-C',
        color_family: 'Dark Grey',
        warranty_type: 'Brand Warranty',
        item_weight_kg: '250 g',
        cable_length_cm: '1.5 m',
        model_code: 'N/A',
        bluetooth_support: 'Supported',
      }
    );
    assert.equal(mappedObj.port_type, 'USB-C');
    assert.equal(mappedObj.color_family, 'Gray');
    assert.equal(mappedObj.warranty_type, undefined); // Must NOT match "No Warranty" for positive "Brand Warranty"
    assert.equal(mappedObj.item_weight_kg, 0.25);
    assert.equal(mappedObj.cable_length_cm, 150);
    assert.equal(mappedObj.model_code, undefined);
    assert.equal(mappedObj.bluetooth_support, true);
  });

  it('routes to gemini-3.5-flash-lite on 429 and auto-resumes gemini-4-hydrogen after cooldown', async () => {
    resetGeminiModelCooldownsForTesting();
    let now = 1_000_000;
    let called: string[] = [];

    // 1. Primary hits 429 with retryDelay 45s -> falls back immediately
    const first = await executeWithGeminiFallback(
      async (model) => {
        called.push(model);
        if (model === GEMINI_PRIMARY_MODEL) {
          throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Please retry in 45s."}}');
        }
        return 'ok-fallback';
      },
      () => now
    );
    assert.equal(first.modelUsed, GEMINI_FALLBACK_MODEL);
    assert.equal(first.result, 'ok-fallback');
    assert.deepEqual(called, [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL]);

    // 2. During cooldown (10s later), skips primary and calls fallback directly
    now += 10_000;
    called = [];
    assert.equal(getGeminiModelOrder(now)[0], GEMINI_FALLBACK_MODEL);
    const second = await executeWithGeminiFallback(
      async (model) => {
        called.push(model);
        return 'ok-cached-fallback';
      },
      () => now
    );
    assert.equal(second.modelUsed, GEMINI_FALLBACK_MODEL);
    assert.deepEqual(called, [GEMINI_FALLBACK_MODEL]);

    // 3. After cooldown expires (+40s = 50s total), resumes primary automatically
    now += 40_000;
    called = [];
    assert.equal(getGeminiModelOrder(now)[0], GEMINI_PRIMARY_MODEL);
    const third = await executeWithGeminiFallback(
      async (model) => {
        called.push(model);
        return 'ok-primary-resumed';
      },
      () => now
    );
    assert.equal(third.modelUsed, GEMINI_PRIMARY_MODEL);
    assert.deepEqual(called, [GEMINI_PRIMARY_MODEL]);
    resetGeminiModelCooldownsForTesting();
  });

  it('probes gemini-4-hydrogen immediately when 3.5-flash-lite hits 429, throws clean dual-429, and never retries auth errors', async () => {
    resetGeminiModelCooldownsForTesting();
    let now = 2_000_000;

    // Put primary in cooldown (60s)
    await executeWithGeminiFallback(
      async (model) => {
        if (model === GEMINI_PRIMARY_MODEL) {
          throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Please retry in 60s."}}');
        }
        return 'fallback-ok';
      },
      () => now
    );
    assert.equal(getGeminiModelOrder(now)[0], GEMINI_FALLBACK_MODEL);

    // 10s later, fallback hits 429 while primary has recovered -> probes primary and clears its cooldown
    now += 10_000;
    const probed: string[] = [];
    const recovered = await executeWithGeminiFallback(
      async (model) => {
        probed.push(model);
        if (model === GEMINI_FALLBACK_MODEL) {
          throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Please retry in 30s."}}');
        }
        return 'primary-recovered';
      },
      () => now
    );
    assert.equal(recovered.modelUsed, GEMINI_PRIMARY_MODEL);
    assert.deepEqual(probed, [GEMINI_FALLBACK_MODEL, GEMINI_PRIMARY_MODEL]);
    assert.equal(getGeminiModelCooldownRemainingMs(GEMINI_PRIMARY_MODEL, now), 0);
    assert.equal(getGeminiModelOrder(now)[0], GEMINI_PRIMARY_MODEL);

    // When both models hit 429, throws clear 429 RESOURCE_EXHAUSTED with soonest retry wait
    resetGeminiModelCooldownsForTesting();
    await assert.rejects(
      () =>
        executeWithGeminiFallback(
          async (model) => {
            if (model === GEMINI_PRIMARY_MODEL) {
              throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Please retry in 42s."}}');
            }
            throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Please retry in 18s."}}');
          },
          () => now
        ),
      /429 RESOURCE_EXHAUSTED.*Please retry in 18s\./i
    );

    // Auth errors (401/API_KEY_INVALID) must immediately throw without cooldown or calling fallback
    resetGeminiModelCooldownsForTesting();
    const authCalled: string[] = [];
    await assert.rejects(
      () =>
        executeWithGeminiFallback(
          async (model) => {
            authCalled.push(model);
            const err = new Error('API_KEY_INVALID') as Error & { status?: number };
            err.status = 401;
            throw err;
          },
          () => now
        ),
      /API_KEY_INVALID/
    );
    assert.deepEqual(authCalled, [GEMINI_PRIMARY_MODEL]);
    assert.equal(getGeminiModelCooldownRemainingMs(GEMINI_PRIMARY_MODEL, now), 0);
    resetGeminiModelCooldownsForTesting();
  });

  it('parses Retry-After headers, retry_after JSON, and clamps short delays to 5s', () => {
    const now = 1_700_000_000_000;
    const h = new Headers({ 'Retry-After': '12' });
    assert.equal(parseGeminiRetryDelayMs({ headers: h }, now), 12_000);
    assert.equal(parseGeminiRetryDelayMs({ response: { headers: { 'retry-after': '2' } } }, now), 5_000);
    assert.equal(parseGeminiRetryDelayMs({ rawResponse: { headers: { 'retry-after-ms': '9000' } } }, now), 9_000);
    const futureDate = new Date(now + 25_000).toUTCString();
    assert.equal(parseGeminiRetryDelayMs({ headers: { 'Retry-After': futureDate } }, now), 25_000);
    assert.equal(parseGeminiRetryDelayMs(new Error('{"retry_after": 15}'), now), 15_000);
    assert.equal(parseGeminiRetryDelayMs(new Error('Please retry in 1s.'), now), 5_000);
  });

  it('drops Google Search on 429 and succeeds on same model without parking it, or falls back past 503 with global search cooldown', async () => {
    resetGeminiModelCooldownsForTesting();
    let now = Date.UTC(2026, 11, 19, 10, 0, 0); // 3:00 PM PKT (after 08:00 UTC reset)

    // Case 1: primary hits 429 on google_search and succeeds without search -> primary NOT put in cooldown
    const calls1: string[] = [];
    const quotaErr = Object.assign(
      new Error('You exceeded your current quota, please check your plan and billing details.'),
      { status: 429, name: 'RateLimitError' }
    );
    const res1 = await executeJsonModesWithFallback(
      { useGoogleSearch: true, timeoutMs: 20_000, totalBudgetMs: 60_000, logContext: 'test' },
      async (model, mode) => {
        calls1.push(`${model}:${mode.includeSearch}:${mode.jsonMode}`);
        if (mode.includeSearch) throw quotaErr;
        return { text: '{"ok":true}', webSources: [] };
      },
      () => now
    );
    assert.equal(res1.modelUsed, GEMINI_PRIMARY_MODEL);
    assert.deepEqual(calls1, [
      `${GEMINI_PRIMARY_MODEL}:true:schema`,
      `${GEMINI_PRIMARY_MODEL}:false:schema`,
    ]);
    assert.equal(getGeminiModelCooldownRemainingMs(GEMINI_PRIMARY_MODEL, now), 0);
    assert.equal(isSearchGroundingCoolingDown(GEMINI_PRIMARY_MODEL, now), true);

    // Case 2: primary hits 429 on google_search and 503 on non-search -> fallback skips search via global cooldown and primary only gets transient (20s) cooldown
    resetGeminiModelCooldownsForTesting();
    const calls2: string[] = [];
    const res2 = await executeJsonModesWithFallback(
      { useGoogleSearch: true, timeoutMs: 20_000, totalBudgetMs: 60_000, logContext: 'test' },
      async (model, mode) => {
        calls2.push(`${model}:${mode.includeSearch}:${mode.jsonMode}`);
        if (model === GEMINI_PRIMARY_MODEL && mode.includeSearch) throw quotaErr;
        if (model === GEMINI_PRIMARY_MODEL && !mode.includeSearch) {
          throw Object.assign(new Error('currently experiencing high demand'), { status: 503 });
        }
        return { text: '{"ok":"fallback"}', webSources: [] };
      },
      () => now
    );
    assert.equal(res2.modelUsed, GEMINI_FALLBACK_MODEL);
    assert.deepEqual(calls2, [
      `${GEMINI_PRIMARY_MODEL}:true:schema`,
      `${GEMINI_PRIMARY_MODEL}:false:schema`,
      `${GEMINI_FALLBACK_MODEL}:false:schema`,
    ]);
    assert.equal(getGeminiModelCooldownRemainingMs(GEMINI_PRIMARY_MODEL, now), 20_000);
    assert.equal(isSearchGroundingCoolingDown(GEMINI_FALLBACK_MODEL, now), true);

    // Next request skips search immediately without burning a 429 call
    const calls3: string[] = [];
    await executeJsonModesWithFallback(
      { useGoogleSearch: true, timeoutMs: 20_000 },
      async (model, mode) => {
        calls3.push(`${model}:${mode.includeSearch}`);
        return { text: '{"ok":true}', webSources: [] };
      },
      () => now + 1_000
    );
    assert.deepEqual(calls3, [`${GEMINI_FALLBACK_MODEL}:false`]);
    resetGeminiModelCooldownsForTesting();
  });

  it('parks daily-quota models until 1:00 PM PKT (08:00 UTC) and resets automatically at 08:00 UTC', async () => {
    resetGeminiModelCooldownsForTesting();
    const beforeReset = Date.UTC(2026, 11, 19, 7, 50, 0); // 12:50 PM PKT
    const exactReset = Date.UTC(2026, 11, 19, 8, 0, 0); // 1:00 PM PKT
    const afterReset = Date.UTC(2026, 11, 19, 8, 0, 1); // 1:00:01 PM PKT

    assert.equal(getLatestDailyResetMs(beforeReset), Date.UTC(2026, 11, 18, 8, 0, 0));
    assert.equal(getNextDailyResetMs(beforeReset), exactReset);
    assert.equal(getLatestDailyResetMs(exactReset), exactReset);

    const dailyErr = Object.assign(
      new Error('You exceeded your current quota, please check your plan and billing details.'),
      { status: 429 }
    );
    const rpmErr = new Error('You exceeded your current quota. Please retry in 32s.');
    assert.equal(isDailyQuotaError(dailyErr, beforeReset), true);
    assert.equal(isDailyQuotaError(new Error('GenerateRequestsPerDayPerProjectPerModel-FreeTier limit: 0'), beforeReset), true);
    assert.equal(isDailyQuotaError(rpmErr, beforeReset), false);
    assert.equal(isDailyQuotaError(new Error('Requests per minute exceeded'), beforeReset), false);

    // Calling markGeminiModelCooldown BEFORE getGeminiModelOrder must NOT be wiped on the same day
    const parkedMs = markGeminiModelCooldown(GEMINI_PRIMARY_MODEL, 'rate_limit', dailyErr, beforeReset);
    assert.equal(parkedMs, 10 * 60_000);
    assert.equal(getGeminiModelOrder(beforeReset)[0], GEMINI_FALLBACK_MODEL);
    assert.equal(getGeminiModelCooldownRemainingMs(GEMINI_PRIMARY_MODEL, beforeReset), 10 * 60_000);

    // Crossing 08:00 UTC (1:00 PM PKT) clears cooldown and switches back to gemini-4-hydrogen
    assert.equal(getGeminiModelOrder(afterReset)[0], GEMINI_PRIMARY_MODEL);
    assert.equal(getGeminiModelCooldownRemainingMs(GEMINI_PRIMARY_MODEL, afterReset), 0);

    // Also clear search cooldown at 08:00 UTC
    resetGeminiModelCooldownsForTesting();
    await executeJsonModesWithFallback(
      { useGoogleSearch: true },
      async (_m, mode) => {
        if (mode.includeSearch) throw dailyErr;
        return { text: '{"ok":true}', webSources: [] };
      },
      () => beforeReset
    );
    assert.equal(isSearchGroundingCoolingDown(GEMINI_PRIMARY_MODEL, beforeReset), true);
    assert.equal(isSearchGroundingCoolingDown(GEMINI_PRIMARY_MODEL, afterReset), false);

    // Both models hitting daily quota produce a clear message referencing 1:00 PM PKT (08:00 UTC)
    resetGeminiModelCooldownsForTesting();
    await assert.rejects(
      () =>
        executeWithGeminiFallback(
          async () => {
            throw dailyErr;
          },
          () => beforeReset
        ),
      /All Gemini models \(gemini-4-hydrogen and gemini-3\.5-flash-lite\) hit their daily quota limit \(429\).*1:00 PM PKT \(08:00 UTC\)/
    );
    resetGeminiModelCooldownsForTesting();
  });

  it('maps boolean/negation shorthand, attributeName/option aliases, and Urdu non-ASCII select values', () => {
    const mapped = mapAiAttributeValuesToSpecs(
      [
        { name: 'has_mic', label: 'Built-in Mic', required: false, inputType: 'select', options: ['Yes', 'No'] },
        { name: 'is_foldable', label: 'Foldable', required: false, inputType: 'select', options: ['Yes', 'No'] },
        { name: 'warranty_type', label: 'Warranty', required: true, inputType: 'select', options: ['No Warranty', 'Seller Warranty'] },
        { name: 'fabric_ur', label: 'Fabric Urdu', required: false, inputType: 'select', options: ['خالص کاٹن', 'پولیسٹر'] },
      ],
      [
        { attributeName: 'has_mic', option: 'true' },
        { attributeName: 'is_foldable', option: 'false' },
        { attribute_name: 'warranty_type', selected_value: 'None' },
        { attributeName: 'fabric_ur', value: 'خالص  کاٹن' },
      ]
    );
    assert.equal(mapped.has_mic, 'Yes');
    assert.equal(mapped.is_foldable, 'No');
    assert.equal(mapped.warranty_type, 'No Warranty');
    assert.equal(mapped.fabric_ur, 'خالص کاٹن');
  });

  it('extractDarazProductFields falls back past empty-string buyerPromotionImage to aiMetadata then images[0]', () => {
    const fromMeta = extractDarazProductFields({
      id: 'p1',
      ownerId: 'u1',
      name: 'Shirt',
      description: 'Desc',
      price: 500,
      currency: 'PKR',
      sku: 'S-1',
      brand: 'No Brand',
      category: 'Fashion',
      stockQuantity: 10,
      images: ['/api/media/u1/main.jpg'],
      attributes: { buyerPromotionImage: '   ' },
      aiMetadata: {
        keyFeatures: [],
        searchKeywords: [],
        highlights: [],
        suggestedCategory: '',
        missingInfoQuestions: [],
        missingInfoConfirmed: true,
        buyerPromotionImage: '/api/media/u1/promo.jpg',
      },
      weight: 0.5,
      dimensions: { length: 10, width: 10, height: 10, unit: 'cm' },
      variants: [],
      status: 'draft',
      createdAt: '',
      updatedAt: '',
    });
    assert.equal(fromMeta.buyerPromotionImage, '/api/media/u1/promo.jpg');

    const fromMain = extractDarazProductFields({
      id: 'p2',
      ownerId: 'u1',
      name: 'Shirt',
      description: 'Desc',
      price: 500,
      currency: 'PKR',
      sku: 'S-2',
      brand: 'No Brand',
      category: 'Fashion',
      stockQuantity: 10,
      images: ['  /api/media/u1/main.jpg  '],
      attributes: { buyerPromotionImage: '' },
      aiMetadata: {
        keyFeatures: [],
        searchKeywords: [],
        highlights: [],
        suggestedCategory: '',
        missingInfoQuestions: [],
        missingInfoConfirmed: true,
        buyerPromotionImage: '',
      },
      weight: 0.5,
      dimensions: { length: 10, width: 10, height: 10, unit: 'cm' },
      variants: [],
      status: 'draft',
      createdAt: '',
      updatedAt: '',
    });
    assert.equal(fromMain.buyerPromotionImage, '/api/media/u1/main.jpg');
  });

  it('formats Firestore and Gemini JSON errors into readable messages while preserving causes', () => {
    const fsErr = JSON.stringify({
      error: 'Missing or insufficient permissions.',
      operationType: 'delete',
      path: 'activities/abc',
    });
    assert.match(formatErrorMessage(fsErr), /permission denied.*delete.*activities\/abc/i);

    const geminiErr =
      'Image uploaded, but AI analysis failed: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota. Please retry in 32s."}}';
    const formatted = formatErrorMessage(geminiErr);
    assert.match(formatted, /Image uploaded, but AI analysis failed:/);
    assert.match(formatted, /429/);
    assert.match(formatted, /32 seconds/);
    assert.match(formatErrorMessage(new Error('Failed to fetch')), /Network error/i);

    const dualRpm =
      'Image uploaded, but AI analysis failed: Both Gemini models (gemini-4-hydrogen and gemini-3.5-flash-lite) hit their quota/rate limit (429 RESOURCE_EXHAUSTED). Please retry in 18s.';
    assert.equal(formatErrorMessage(dualRpm), dualRpm);

    const dualDaily =
      'All Gemini models (gemini-4-hydrogen and gemini-3.5-flash-lite) hit their daily quota limit (429). They will reset automatically at 1:00 PM PKT (08:00 UTC), or you can switch to a billing-enabled Gemini API key.';
    assert.equal(formatErrorMessage(dualDaily), dualDaily);
  });
});

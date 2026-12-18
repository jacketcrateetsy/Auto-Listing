import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { getFirebaseServerConfig } from '../auth/verifyFirebaseToken.ts';

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB raw (~10.7 MB base64, safely under 15 MB JSON limit)
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB raw binary (safely under 32 MB Cloud Run request limit)
const UPLOAD_ROOT = path.resolve(process.cwd(), '.server-uploads');
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_FILENAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type MediaStorageBackendType = 'local' | 'gcs';

export interface StoredMediaObject {
  buffer: Buffer;
  mimeType: string;
  filename: string;
  sizeBytes: number;
}

export interface MediaStorageProvider {
  readonly backend: MediaStorageBackendType;
  save(uid: string, filename: string, buffer: Buffer, mimeType: string): Promise<void>;
  read(uid: string, filename: string): Promise<Buffer | null>;
}

export interface MediaStorageHealth {
  backend: MediaStorageBackendType;
  persistent: boolean;
  bucketConfigured: boolean;
  warning?: string;
}

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const ALLOWED_VIDEO_MIME_TO_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};

function assertValidUid(uid: string): void {
  if (!uid || !SAFE_ID_REGEX.test(uid)) {
    throw new Error('Invalid user identifier.');
  }
}

function assertValidFilename(filename: string): void {
  if (!filename || !SAFE_FILENAME_REGEX.test(filename) || filename.includes('..')) {
    throw new Error('Invalid media filename.');
  }
}

function hasValidImageMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 4) return false;
  switch (mimeType) {
    case 'image/jpeg':
    case 'image/jpg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'image/gif': {
      if (buffer.length < 6) return false;
      const header = buffer.subarray(0, 6).toString('ascii');
      return header === 'GIF87a' || header === 'GIF89a';
    }
    default:
      return false;
  }
}

function hasValidVideoMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 4) return false;
  switch (mimeType) {
    case 'video/webm':
      return (
        buffer[0] === 0x1a &&
        buffer[1] === 0x45 &&
        buffer[2] === 0xdf &&
        buffer[3] === 0xa3
      );
    case 'video/mp4':
    case 'video/x-m4v':
      return buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
    case 'video/quicktime': {
      if (buffer.length < 12) return false;
      const boxSize = buffer.readUInt32BE(0);
      if (boxSize !== 0 && boxSize !== 1 && boxSize < 8) return false;
      const boxType = buffer.subarray(4, 8).toString('ascii');
      return (
        boxType === 'ftyp' ||
        boxType === 'moov' ||
        boxType === 'mdat' ||
        boxType === 'wide' ||
        boxType === 'free'
      );
    }
    default:
      return false;
  }
}

export class LocalMediaStorageProvider implements MediaStorageProvider {
  readonly backend = 'local' as const;
  private readonly rootDir: string;

  constructor(rootDir: string = UPLOAD_ROOT) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafePath(uid: string, filename: string): { userDir: string; filePath: string } {
    assertValidUid(uid);
    assertValidFilename(filename);
    const userDir = path.resolve(this.rootDir, uid);
    if (!userDir.startsWith(this.rootDir + path.sep)) {
      throw new Error('Invalid upload directory path.');
    }
    const filePath = path.resolve(userDir, filename);
    if (!filePath.startsWith(userDir + path.sep)) {
      throw new Error('Access denied: Invalid media path.');
    }
    return { userDir, filePath };
  }

  async save(uid: string, filename: string, buffer: Buffer): Promise<void> {
    const { userDir, filePath } = this.resolveSafePath(uid, filename);
    await fs.mkdir(userDir, { recursive: true, mode: 0o750 });
    await fs.writeFile(filePath, buffer, { mode: 0o640 });
  }

  async read(uid: string, filename: string): Promise<Buffer | null> {
    const { filePath } = this.resolveSafePath(uid, filename);
    try {
      return await fs.readFile(filePath);
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }
}

export class GcsMediaStorageProvider implements MediaStorageProvider {
  readonly backend = 'gcs' as const;
  private readonly bucketName: string;

  constructor(bucketName: string) {
    const clean = bucketName.trim().replace(/^gs:\/\//, '').replace(/\/+$/, '');
    if (!clean || !/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(clean)) {
      throw new Error('Invalid GCS_MEDIA_BUCKET name configured for persistent media storage.');
    }
    this.bucketName = clean;
  }

  private buildObjectKey(uid: string, filename: string): string {
    assertValidUid(uid);
    assertValidFilename(filename);
    return `users/${uid}/${filename}`;
  }

  private async getBucket() {
    const { getApp, getApps, initializeApp } = await import('firebase-admin/app');
    const { getStorage } = await import('firebase-admin/storage');
    const { projectId } = getFirebaseServerConfig();
    const app = getApps().length ? getApp() : initializeApp({ projectId, storageBucket: this.bucketName });
    return getStorage(app).bucket(this.bucketName);
  }

  async save(uid: string, filename: string, buffer: Buffer, mimeType: string): Promise<void> {
    const key = this.buildObjectKey(uid, filename);
    const bucket = await this.getBucket();
    const file = bucket.file(key);
    await file.save(buffer, {
      resumable: false,
      contentType: mimeType,
      metadata: {
        cacheControl: 'private, no-store',
        metadata: {
          ownerId: uid,
        },
      },
    });
  }

  async read(uid: string, filename: string): Promise<Buffer | null> {
    const key = this.buildObjectKey(uid, filename);
    const bucket = await this.getBucket();
    const file = bucket.file(key);
    const [exists] = await file.exists();
    if (!exists) return null;
    const [contents] = await file.download();
    return contents;
  }
}

let customProviderOverride: MediaStorageProvider | null = null;
let cachedProvider: MediaStorageProvider | null = null;
let cachedProviderKey = '';

export function setMediaStorageProviderForTesting(provider: MediaStorageProvider | null): void {
  customProviderOverride = provider;
}

export function resolveMediaStorageConfig(env: NodeJS.ProcessEnv = process.env): {
  backend: MediaStorageBackendType;
  bucketName: string;
} {
  const rawBackend = (env.MEDIA_STORAGE_BACKEND || '').trim().toLowerCase();
  const bucketName = (env.GCS_MEDIA_BUCKET || env.FIREBASE_STORAGE_BUCKET || '').trim();

  if (rawBackend === '' || rawBackend === 'local') {
    return { backend: 'local', bucketName };
  }
  if (rawBackend === 'gcs') {
    if (!bucketName) {
      throw new Error(
        'MEDIA_STORAGE_BACKEND=gcs requires GCS_MEDIA_BUCKET (or FIREBASE_STORAGE_BUCKET) to be set.'
      );
    }
    return { backend: 'gcs', bucketName };
  }
  throw new Error(`Unsupported MEDIA_STORAGE_BACKEND "${rawBackend}". Use "local" or "gcs".`);
}

export function getMediaStorageProvider(env: NodeJS.ProcessEnv = process.env): MediaStorageProvider {
  if (customProviderOverride) {
    return customProviderOverride;
  }
  const config = resolveMediaStorageConfig(env);
  const cacheKey = `${config.backend}:${config.bucketName}`;
  if (cachedProvider && cachedProviderKey === cacheKey) {
    return cachedProvider;
  }
  cachedProvider =
    config.backend === 'gcs'
      ? new GcsMediaStorageProvider(config.bucketName)
      : new LocalMediaStorageProvider();
  cachedProviderKey = cacheKey;
  return cachedProvider;
}

export function getMediaStorageHealth(env: NodeJS.ProcessEnv = process.env): MediaStorageHealth {
  if (customProviderOverride) {
    return {
      backend: customProviderOverride.backend,
      persistent: customProviderOverride.backend === 'gcs',
      bucketConfigured: customProviderOverride.backend === 'gcs',
    };
  }
  const config = resolveMediaStorageConfig(env);
  const runningOnCloudRun = Boolean(env.K_SERVICE?.trim());
  const isLocal = config.backend === 'local';
  return {
    backend: config.backend,
    persistent: !isLocal,
    bucketConfigured: Boolean(config.bucketName),
    ...(isLocal && runningOnCloudRun
      ? {
          warning:
            'Local filesystem media storage (.server-uploads) is ephemeral on Cloud Run. Configure MEDIA_STORAGE_BACKEND=gcs and GCS_MEDIA_BUCKET for persistent product images.',
        }
      : {}),
  };
}

export function parseMediaRef(imageRef: string): { fileUid: string; filename: string } | null {
  if (!imageRef || typeof imageRef !== 'string') return null;
  const trimmed = imageRef.trim();
  const match = /^\/api\/media\/([^/?#]+)\/([^/?#]+)$/.exec(trimmed);
  if (!match) return null;
  try {
    const fileUid = decodeURIComponent(match[1]);
    const filename = decodeURIComponent(match[2]);
    if (!SAFE_ID_REGEX.test(fileUid) || !SAFE_FILENAME_REGEX.test(filename) || filename.includes('..')) {
      return null;
    }
    return { fileUid, filename };
  } catch {
    return null;
  }
}

export function parseOwnedMediaRef(
  imageRef: string,
  expectedUid: string
): { fileUid: string; filename: string } | null {
  if (!expectedUid || !SAFE_ID_REGEX.test(expectedUid)) return null;
  const parsed = parseMediaRef(imageRef);
  if (!parsed) return null;
  if (parsed.fileUid !== expectedUid) return null;
  return parsed;
}

function getMimeTypeForFilename(filename: string): string {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

export async function saveUploadedBase64Image(
  uid: string,
  dataUrl: string
): Promise<{ url: string; mimeType: string; sizeBytes: number; backend: MediaStorageBackendType }> {
  assertValidUid(uid);
  if (!dataUrl || typeof dataUrl !== 'string') {
    throw new Error('Invalid image payload.');
  }
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    throw new Error('Invalid image payload. Expected a base64 image data URL.');
  }

  const header = dataUrl.slice(0, commaIndex).trim();
  const rawBase64 = dataUrl.slice(commaIndex + 1).replace(/\s+/g, '');
  const mimeMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64$/i.exec(header);
  if (!mimeMatch) {
    throw new Error('Invalid image header. Expected data:image/*;base64,...');
  }

  const rawMime = mimeMatch[1].toLowerCase();
  const ext = ALLOWED_MIME_TO_EXT[rawMime];
  if (!ext) {
    throw new Error(`Unsupported image format: ${rawMime}. Allowed: JPEG, PNG, WebP, GIF.`);
  }
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;

  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image size must be between 1 byte and ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`);
  }

  if (!hasValidImageMagicBytes(buffer, mimeType)) {
    throw new Error('Uploaded file bytes do not match the declared image format.');
  }

  const fileId = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
  const provider = getMediaStorageProvider();
  await provider.save(uid, fileId, buffer, mimeType);

  return {
    url: `/api/media/${encodeURIComponent(uid)}/${encodeURIComponent(fileId)}`,
    mimeType,
    sizeBytes: buffer.length,
    backend: provider.backend,
  };
}

export async function saveUploadedVideoBuffer(
  uid: string,
  buffer: Buffer,
  declaredMime: string
): Promise<{ url: string; mimeType: string; sizeBytes: number; backend: MediaStorageBackendType }> {
  assertValidUid(uid);
  const rawMime = (typeof declaredMime === 'string' ? declaredMime : '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const ext = ALLOWED_VIDEO_MIME_TO_EXT[rawMime];
  if (!ext) {
    throw new Error('Unsupported video format. Allowed: MP4, WebM, MOV.');
  }
  const mimeType = rawMime === 'video/x-m4v' ? 'video/mp4' : rawMime;

  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_VIDEO_BYTES) {
    throw new Error(
      `Video size must be between 1 byte and ${Math.floor(MAX_VIDEO_BYTES / (1024 * 1024))} MB.`
    );
  }

  if (!hasValidVideoMagicBytes(buffer, mimeType)) {
    throw new Error('Uploaded file bytes do not match the declared video format.');
  }

  const fileId = `vid_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
  const provider = getMediaStorageProvider();
  await provider.save(uid, fileId, buffer, mimeType);

  return {
    url: `/api/media/${encodeURIComponent(uid)}/${encodeURIComponent(fileId)}`,
    mimeType,
    sizeBytes: buffer.length,
    backend: provider.backend,
  };
}

export async function readMediaFileForUser(
  uid: string,
  filename: string
): Promise<StoredMediaObject> {
  assertValidUid(uid);
  assertValidFilename(filename);
  const provider = getMediaStorageProvider();
  const buffer = await provider.read(uid, filename);
  if (!buffer) {
    throw new Error('Media file not found.');
  }
  return {
    buffer,
    mimeType: getMimeTypeForFilename(filename),
    filename,
    sizeBytes: buffer.length,
  };
}

export async function readOwnedMediaRef(
  imageRef: string,
  expectedUid: string
): Promise<StoredMediaObject> {
  const parsed = parseMediaRef(imageRef);
  if (!parsed) {
    throw new Error('Invalid internal media reference.');
  }
  if (parsed.fileUid !== expectedUid) {
    throw new Error('Forbidden: Cannot access another user\'s uploaded image.');
  }
  return readMediaFileForUser(parsed.fileUid, parsed.filename);
}

export async function readMediaReferenceForAi(
  imageRef: string,
  uid: string
): Promise<{ mimeType: string; data: string } | null> {
  if (!imageRef || typeof imageRef !== 'string') return null;
  const trimmed = imageRef.trim();

  // 1. Base64 Data URL (strict MIME, size, and magic-byte validation)
  if (trimmed.startsWith('data:image/')) {
    const commaIndex = trimmed.indexOf(',');
    if (commaIndex <= 0) return null;
    const header = trimmed.slice(0, commaIndex).trim();
    const rawBase64 = trimmed.slice(commaIndex + 1).replace(/\s+/g, '');
    const mimeMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64$/i.exec(header);
    if (!mimeMatch || rawBase64.length === 0) return null;
    const rawMime = mimeMatch[1].toLowerCase();
    if (!ALLOWED_MIME_TO_EXT[rawMime]) return null;
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    const buffer = Buffer.from(rawBase64, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null;
    if (!hasValidImageMagicBytes(buffer, mimeType)) return null;
    return { mimeType, data: rawBase64 };
  }

  // 2. Internal media path: /api/media/:uid/:filename (strict owner check)
  const owned = parseOwnedMediaRef(trimmed, uid);
  if (!owned) {
    return null;
  }

  try {
    const stored = await readMediaFileForUser(owned.fileUid, owned.filename);
    if (!ALLOWED_MIME_TO_EXT[stored.mimeType]) {
      return null;
    }
    if (stored.sizeBytes === 0 || stored.sizeBytes > MAX_IMAGE_BYTES) {
      return null;
    }
    return { mimeType: stored.mimeType, data: stored.buffer.toString('base64') };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.warn(`Could not read stored media file for AI: ${msg}`);
    return null;
  }
}

export function filterOwnedMediaRefs(imageRefs: string[], uid: string): string[] {
  return imageRefs.filter((ref) => {
    if (typeof ref !== 'string') return false;
    const trimmed = ref.trim();
    if (trimmed.startsWith('/api/media/')) {
      return parseOwnedMediaRef(trimmed, uid) !== null;
    }
    return trimmed.startsWith('https://');
  });
}

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const UPLOAD_ROOT = path.resolve(process.cwd(), '.server-uploads');

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

function ensureUserUploadDir(uid: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) {
    throw new Error('Invalid user identifier.');
  }
  const userDir = path.resolve(UPLOAD_ROOT, uid);
  if (!userDir.startsWith(UPLOAD_ROOT + path.sep)) {
    throw new Error('Invalid upload directory path.');
  }
  if (!fs.existsSync(userDir)) {
    fs.mkdirSync(userDir, { recursive: true, mode: 0o750 });
  }
  return userDir;
}

export function saveUploadedBase64Image(
  uid: string,
  dataUrl: string
): { url: string; mimeType: string; sizeBytes: number } {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error('Invalid image payload. Expected a base64 image data URL.');
  }

  const mimeType = match[1].toLowerCase();
  const ext = ALLOWED_MIME_TO_EXT[mimeType];
  if (!ext) {
    throw new Error(`Unsupported image format: ${mimeType}. Allowed: JPEG, PNG, WebP, GIF.`);
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > 6 * 1024 * 1024) {
    throw new Error('Image size must be between 1 byte and 6 MB.');
  }

  const userDir = ensureUserUploadDir(uid);
  const fileId = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
  const targetPath = path.resolve(userDir, fileId);
  if (!targetPath.startsWith(userDir + path.sep)) {
    throw new Error('Path traversal check failed.');
  }

  fs.writeFileSync(targetPath, buffer, { mode: 0o640 });
  return {
    url: `/api/media/${encodeURIComponent(uid)}/${encodeURIComponent(fileId)}`,
    mimeType,
    sizeBytes: buffer.length,
  };
}

export function resolveMediaFilePath(uid: string, filename: string): { filePath: string; mimeType: string } {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(uid) || !/^[a-zA-Z0-9_.-]{1,128}$/.test(filename)) {
    throw new Error('Invalid media path parameters.');
  }
  const userDir = path.resolve(UPLOAD_ROOT, uid);
  const filePath = path.resolve(userDir, filename);
  if (!filePath.startsWith(userDir + path.sep)) {
    throw new Error('Access denied: Invalid media path.');
  }
  if (!fs.existsSync(filePath)) {
    throw new Error('Media file not found.');
  }
  const ext = path.extname(filename).slice(1).toLowerCase();
  const mimeType = EXT_TO_MIME[ext] ?? 'application/octet-stream';
  return { filePath, mimeType };
}

export function readMediaReferenceForAi(
  imageRef: string,
  uid: string
): { mimeType: string; data: string } | null {
  if (imageRef.startsWith('data:image/')) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(imageRef.trim());
    if (!match) return null;
    return { mimeType: match[1].toLowerCase(), data: match[2] };
  }

  const prefix = `/api/media/${encodeURIComponent(uid)}/`;
  if (imageRef.startsWith(prefix)) {
    let filename = '';
    try {
      filename = decodeURIComponent(imageRef.slice(prefix.length));
    } catch {
      return null;
    }
    const { filePath, mimeType } = resolveMediaFilePath(uid, filename);
    const buffer = fs.readFileSync(filePath);
    return { mimeType, data: buffer.toString('base64') };
  }

  return null;
}

export function filterOwnedMediaRefs(imageRefs: string[], uid: string): string[] {
  const ownedPrefix = `/api/media/${encodeURIComponent(uid)}/`;
  return imageRefs.filter((ref) => {
    if (typeof ref !== 'string') return false;
    const trimmed = ref.trim();
    if (trimmed.startsWith('/api/media/')) {
      return trimmed.startsWith(ownedPrefix);
    }
    return trimmed.startsWith('https://');
  });
}

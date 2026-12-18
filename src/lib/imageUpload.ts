export const MAX_UPLOAD_IMAGE_BYTES = 3 * 1024 * 1024;
export const TARGET_COMPRESSED_IMAGE_BYTES = Math.floor(2.7 * 1024 * 1024);
export const IMAGE_FILE_INPUT_ACCEPT =
  'image/jpeg,image/png,image/webp,image/gif,.jpg,.jpeg,.jfif,.png,.webp,.gif,.avif';

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function detectImageMimeFromBytes(
  bytes: Uint8Array
): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return 0;
  const b64 = dataUrl.slice(commaIdx + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function convertImageFileToJpegDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const naturalW = img.naturalWidth || img.width;
        const naturalH = img.naturalHeight || img.height;
        if (!naturalW || !naturalH) {
          reject(new Error(`Could not read dimensions of "${file.name}".`));
          return;
        }
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Browser canvas is unavailable to process this image.'));
          return;
        }

        const attempts = [
          { maxDim: 2048, quality: 0.9 },
          { maxDim: 2048, quality: 0.78 },
          { maxDim: 1600, quality: 0.72 },
          { maxDim: 1280, quality: 0.65 },
          { maxDim: 1024, quality: 0.6 },
          { maxDim: 800, quality: 0.55 },
        ];

        for (const { maxDim, quality } of attempts) {
          const scale = Math.min(1, maxDim / Math.max(naturalW, naturalH));
          canvas.width = Math.max(1, Math.round(naturalW * scale));
          canvas.height = Math.max(1, Math.round(naturalH * scale));
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          if (
            dataUrl.startsWith('data:image/jpeg;base64,') &&
            estimateBase64Bytes(dataUrl) <= TARGET_COMPRESSED_IMAGE_BYTES
          ) {
            resolve(dataUrl);
            return;
          }
        }

        reject(
          new Error(
            `"${file.name}" is still too large after compression. Please upload an image under 3 MB for Daraz compatibility.`
          )
        );
      } catch {
        reject(new Error(`Failed to process "${file.name}".`));
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(
        new Error(
          `"${file.name}" is not a supported image. Please upload a JPEG, PNG, WebP, or GIF image.`
        )
      );
    };
    img.src = objectUrl;
  });
}

/**
 * Validates, normalizes MIME headers, and compresses/converts non-JPEG/PNG or >3 MB images
 * into Daraz-compatible JPEG data URLs before uploading to `/api/media/upload`.
 */
export async function prepareImageDataUrl(file: File): Promise<string> {
  if (file.size === 0) {
    throw new Error(`"${file.name}" is empty.`);
  }
  if (file.type === 'image/svg+xml') {
    throw new Error('SVG files are not supported. Please upload a JPEG, PNG, WebP, or GIF image.');
  }

  const headerBytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const detectedMime = detectImageMimeFromBytes(headerBytes);

  if (
    (detectedMime === 'image/jpeg' || detectedMime === 'image/png') &&
    file.size <= MAX_UPLOAD_IMAGE_BYTES
  ) {
    const rawDataUrl = await readFileAsDataUrl(file);
    const commaIdx = rawDataUrl.indexOf(',');
    if (commaIdx !== -1) {
      return `data:${detectedMime};base64,${rawDataUrl.slice(commaIdx + 1)}`;
    }
  }

  return convertImageFileToJpegDataUrl(file);
}

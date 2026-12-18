import { ImageOff, Package } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { buildApiUrl } from '../lib/apiBaseUrl';

const MAX_CACHED_PREVIEWS = 60;
const uploadedPreviewCache = new Map<string, string>();

/**
 * Stores a local preview data/object URL for a freshly uploaded `/api/media/...` reference
 * so thumbnails render immediately without waiting on an extra authenticated GET round-trip.
 */
export function cacheUploadedMediaPreview(mediaRef: string, previewUrl: string): void {
  const key = (mediaRef || '').trim();
  const val = (previewUrl || '').trim();
  if (!key || !val) return;
  if (uploadedPreviewCache.has(key)) {
    const prev = uploadedPreviewCache.get(key);
    if (prev && prev !== val && prev.startsWith('blob:')) {
      URL.revokeObjectURL(prev);
    }
    uploadedPreviewCache.delete(key);
  } else if (uploadedPreviewCache.size >= MAX_CACHED_PREVIEWS) {
    const oldestKey = uploadedPreviewCache.keys().next().value;
    if (oldestKey) {
      const oldestVal = uploadedPreviewCache.get(oldestKey);
      if (oldestVal && oldestVal.startsWith('blob:')) {
        URL.revokeObjectURL(oldestVal);
      }
      uploadedPreviewCache.delete(oldestKey);
    }
  }
  uploadedPreviewCache.set(key, val);
}

export function getCachedUploadedMediaPreview(mediaRef: string): string | null {
  const key = (mediaRef || '').trim();
  if (!key) return null;
  return uploadedPreviewCache.get(key) ?? null;
}

export function evictCachedUploadedMediaPreview(mediaRef: string): void {
  const key = (mediaRef || '').trim();
  const prev = uploadedPreviewCache.get(key);
  if (prev && prev.startsWith('blob:')) {
    URL.revokeObjectURL(prev);
  }
  uploadedPreviewCache.delete(key);
}

function resolveDirectSrc(rawSrc: string): string | null {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('blob:')
  ) {
    return trimmed;
  }
  if (trimmed.startsWith('/api/media/')) {
    return getCachedUploadedMediaPreview(trimmed);
  }
  return null;
}

interface SecureMediaImageProps {
  src: string;
  alt: string;
  className?: string;
  onLoadStatusChange?: (status: 'loading' | 'loaded' | 'error' | 'empty') => void;
}

export function SecureMediaImage({
  src,
  alt,
  className,
  onLoadStatusChange,
}: SecureMediaImageProps) {
  const { user } = useAuth();
  const trimmedSrc = (src || '').trim();
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() => resolveDirectSrc(trimmedSrc));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!trimmedSrc) {
      setResolvedSrc(null);
      onLoadStatusChange?.('empty');
      return;
    }

    if (
      trimmedSrc.startsWith('https://') ||
      trimmedSrc.startsWith('http://') ||
      trimmedSrc.startsWith('data:image/') ||
      trimmedSrc.startsWith('blob:')
    ) {
      setResolvedSrc(trimmedSrc);
      onLoadStatusChange?.('loaded');
      return;
    }

    if (!trimmedSrc.startsWith('/api/media/')) {
      setResolvedSrc(null);
      setFailed(true);
      onLoadStatusChange?.('error');
      return;
    }

    const cached = getCachedUploadedMediaPreview(trimmedSrc);
    if (cached) {
      setResolvedSrc(cached);
      onLoadStatusChange?.('loaded');
      return;
    }

    let cancelled = false;
    setResolvedSrc(null);
    onLoadStatusChange?.('loading');

    const loadAuthenticatedMedia = async () => {
      try {
        if (!user || !user.emailVerified) {
          return;
        }
        const fetchWithToken = async (forceRefresh: boolean) => {
          const idToken = await user.getIdToken(forceRefresh);
          return fetch(buildApiUrl(trimmedSrc), {
            headers: { Authorization: `Bearer ${idToken}` },
          });
        };

        let res = await fetchWithToken(false);
        if (res.status === 401 && !cancelled) {
          res = await fetchWithToken(true);
        }
        if (!res.ok) {
          if (!cancelled) {
            setFailed(true);
            setResolvedSrc(null);
            onLoadStatusChange?.('error');
          }
          return;
        }
        const blob = await res.blob();
        if (cancelled) return;
        const objectUrl = URL.createObjectURL(blob);
        cacheUploadedMediaPreview(trimmedSrc, objectUrl);
        setResolvedSrc(objectUrl);
        setFailed(false);
        onLoadStatusChange?.('loaded');
      } catch {
        if (!cancelled) {
          setFailed(true);
          setResolvedSrc(null);
          onLoadStatusChange?.('error');
        }
      }
    };

    void loadAuthenticatedMedia();

    return () => {
      cancelled = true;
    };
  }, [trimmedSrc, user?.uid, user?.emailVerified]);

  if (!resolvedSrc) {
    return (
      <div
        className={`w-full h-full flex items-center justify-center ${
          failed ? 'bg-amber-50' : 'bg-slate-50'
        }`}
        title={failed ? 'Image could not be loaded — re-upload to replace.' : undefined}
      >
        {failed ? (
          <ImageOff className="w-4 h-4 text-amber-500" />
        ) : (
          <Package className="w-4 h-4 text-slate-400" />
        )}
      </div>
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onLoad={() => {
        setFailed(false);
        onLoadStatusChange?.('loaded');
      }}
      onError={() => {
        if (trimmedSrc.startsWith('/api/media/')) {
          evictCachedUploadedMediaPreview(trimmedSrc);
        }
        setResolvedSrc(null);
        setFailed(true);
        onLoadStatusChange?.('error');
      }}
      className={className}
    />
  );
}

import { AlertCircle, ExternalLink, Loader2, Trash2, Upload, Video } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { buildApiUrl } from '../lib/apiBaseUrl';
import { MAX_VIDEO_UPLOAD_BYTES, uploadMediaVideo } from '../lib/apiClient';
import { formatErrorMessage } from '../lib/formatError';

interface ProductVideoUploaderProps {
  value: string;
  onChange: (nextValue: string) => void;
  disabled?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
  label?: string;
  marketplaceNote?: string;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function extractFilenameFromRef(ref: string): string {
  const trimmed = ref.trim();
  const lastSlash = trimmed.lastIndexOf('/');
  if (lastSlash === -1) return 'product-video';
  try {
    return decodeURIComponent(trimmed.slice(lastSlash + 1)) || 'product-video';
  } catch {
    return trimmed.slice(lastSlash + 1) || 'product-video';
  }
}

export function ProductVideoUploader({
  value,
  onChange,
  disabled = false,
  onUploadingChange,
  label = 'Product Video (Optional)',
  marketplaceNote,
}: ProductVideoUploaderProps) {
  const { user } = useAuth();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const localCacheRef = useRef<{ mediaRef: string; objectUrl: string; name: string; size: number } | null>(null);

  const [uploading, setUploading] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [displaySize, setDisplaySize] = useState(0);

  const trimmedValue = (value || '').trim();
  const isInternalMedia = trimmedValue.startsWith('/api/media/');
  const isLegacyHttp = /^https?:\/\//i.test(trimmedValue);
  const hasVideo = isInternalMedia || isLegacyHttp;
  const maxMb = Math.floor(MAX_VIDEO_UPLOAD_BYTES / (1024 * 1024));

  useEffect(() => {
    return () => {
      if (localCacheRef.current) {
        URL.revokeObjectURL(localCacheRef.current.objectUrl);
        localCacheRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setError(null);
    if (!trimmedValue) {
      setPreviewSrc(null);
      setDisplayName('');
      setDisplaySize(0);
      setLoadingPreview(false);
      return;
    }

    if (isLegacyHttp) {
      setPreviewSrc(null);
      setDisplayName(trimmedValue);
      setDisplaySize(0);
      setLoadingPreview(false);
      return;
    }

    if (!isInternalMedia) {
      setPreviewSrc(null);
      setDisplayName('');
      setDisplaySize(0);
      setLoadingPreview(false);
      return;
    }

    if (localCacheRef.current && localCacheRef.current.mediaRef === trimmedValue) {
      setPreviewSrc(localCacheRef.current.objectUrl);
      setDisplayName(localCacheRef.current.name);
      setDisplaySize(localCacheRef.current.size);
      setLoadingPreview(false);
      return;
    }

    setDisplayName(extractFilenameFromRef(trimmedValue));
    setDisplaySize(0);

    let cancelled = false;
    let fetchedObjectUrl: string | null = null;
    setPreviewSrc(null);
    setLoadingPreview(true);

    const loadAuthenticatedVideo = async () => {
      try {
        if (!user || !user.emailVerified) return;
        const idToken = await user.getIdToken();
        const res = await fetch(buildApiUrl(trimmedValue), {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (!res.ok) return;
        const blob = await res.blob();
        if (cancelled) return;
        fetchedObjectUrl = URL.createObjectURL(blob);
        setPreviewSrc(fetchedObjectUrl);
        setDisplaySize(blob.size);
      } catch {
        if (!cancelled) setPreviewSrc(null);
      } finally {
        if (!cancelled) setLoadingPreview(false);
      }
    };

    void loadAuthenticatedVideo();

    return () => {
      cancelled = true;
      if (fetchedObjectUrl) {
        URL.revokeObjectURL(fetchedObjectUrl);
      }
    };
  }, [trimmedValue, isInternalMedia, isLegacyHttp, user?.uid, user?.emailVerified]);

  const handleFile = async (file: File | undefined) => {
    if (!file || disabled || uploading) return;
    setError(null);
    if (file.size === 0 || file.size > MAX_VIDEO_UPLOAD_BYTES) {
      setError(`Video file must be under ${maxMb} MB.`);
      return;
    }
    setUploading(true);
    onUploadingChange?.(true);
    try {
      const saved = await uploadMediaVideo(file);
      if (localCacheRef.current) {
        URL.revokeObjectURL(localCacheRef.current.objectUrl);
      }
      const nextObjUrl = URL.createObjectURL(file);
      localCacheRef.current = {
        mediaRef: saved.url,
        objectUrl: nextObjUrl,
        name: file.name || extractFilenameFromRef(saved.url),
        size: saved.sizeBytes,
      };
      setPreviewSrc(nextObjUrl);
      setDisplayName(localCacheRef.current.name);
      setDisplaySize(saved.sizeBytes);
      onChange(saved.url);
    } catch (err) {
      setError(formatErrorMessage(err, 'Video upload failed.'));
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
    }
  };

  const handleRemove = () => {
    if (disabled || uploading) return;
    if (localCacheRef.current) {
      URL.revokeObjectURL(localCacheRef.current.objectUrl);
      localCacheRef.current = null;
    }
    setPreviewSrc(null);
    setDisplayName('');
    setDisplaySize(0);
    setError(null);
    onChange('');
  };

  const isLocked = disabled || uploading;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-medium text-slate-700">
          {label}
        </label>
        <span className="text-[11px] text-slate-400">MP4 / WebM / MOV · max {maxMb} MB</span>
      </div>

      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.m4v"
        disabled={isLocked}
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = '';
          void handleFile(picked);
        }}
        className="sr-only"
      />

      {!hasVideo ? (
        <label
          htmlFor={inputId}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isLocked) setIsDragging(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDragging(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragging(false);
            const dropped = e.dataTransfer.files?.[0];
            void handleFile(dropped);
          }}
          className={`flex items-center justify-center gap-2 px-3 py-2.5 text-xs border border-dashed rounded-lg transition-colors ${
            isLocked
              ? 'border-slate-200 bg-slate-50 text-slate-400 cursor-not-allowed'
              : isDragging
                ? 'border-blue-500 bg-blue-50 text-blue-700 cursor-pointer'
                : 'border-slate-300 bg-white text-slate-600 hover:border-blue-400 hover:text-slate-800 cursor-pointer'
          }`}
        >
          {uploading ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
              <span className="font-medium text-blue-700">Uploading video...</span>
            </>
          ) : (
            <>
              <Upload className="w-3.5 h-3.5 shrink-0 text-slate-400" />
              <span>Upload product video</span>
            </>
          )}
        </label>
      ) : (
        <div className="p-2.5 border border-slate-200 rounded-lg bg-slate-50 space-y-2">
          {isInternalMedia && (
            loadingPreview ? (
              <div className="flex items-center justify-center gap-2 h-24 rounded-md bg-slate-100 text-xs text-slate-500">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Loading preview...</span>
              </div>
            ) : previewSrc ? (
              <video
                src={previewSrc}
                controls
                preload="metadata"
                className="w-full max-h-40 rounded-md bg-black"
              />
            ) : (
              <div className="flex items-center gap-2 px-2.5 py-2 rounded-md bg-white border border-slate-200 text-xs text-slate-600">
                <Video className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span className="truncate">Video attached (preview unavailable)</span>
              </div>
            )
          )}

          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5 min-w-0">
              <Video className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              {isLegacyHttp ? (
                <a
                  href={trimmedValue}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-blue-600 hover:underline truncate"
                >
                  <span className="truncate">{displayName}</span>
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              ) : (
                <span className="text-slate-700 font-medium truncate" title={displayName}>
                  {displayName}
                  {displaySize > 0 ? (
                    <span className="ml-1 font-normal text-slate-500">({formatBytes(displaySize)})</span>
                  ) : null}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isLocked}
                onClick={() => inputRef.current?.click()}
                className="px-2 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                {uploading ? 'Uploading...' : 'Replace'}
              </button>
              <button
                type="button"
                disabled={isLocked}
                onClick={handleRemove}
                title="Remove video"
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>Remove</span>
              </button>
            </div>
          </div>

          {isInternalMedia && marketplaceNote && (
            <p className="text-[11px] text-slate-500 leading-snug">{marketplaceNote}</p>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-start gap-1.5 text-[11px] text-red-700">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

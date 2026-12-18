import { Package } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { buildApiUrl } from '../lib/apiBaseUrl';

interface SecureMediaImageProps {
  src: string;
  alt: string;
  className?: string;
}

export function SecureMediaImage({ src, alt, className }: SecureMediaImageProps) {
  const { user } = useAuth();
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() => {
    if (src.startsWith('https://') || src.startsWith('http://') || src.startsWith('data:image/')) {
      return src;
    }
    return null;
  });

  useEffect(() => {
    if (!src) {
      setResolvedSrc(null);
      return;
    }

    if (src.startsWith('https://') || src.startsWith('http://') || src.startsWith('data:image/')) {
      setResolvedSrc(src);
      return;
    }

    if (!src.startsWith('/api/media/')) {
      setResolvedSrc(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setResolvedSrc(null);

    const loadAuthenticatedMedia = async () => {
      try {
        if (!user || !user.emailVerified) return;
        const idToken = await user.getIdToken();
        const res = await fetch(buildApiUrl(src), {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (!res.ok) return;
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setResolvedSrc(objectUrl);
      } catch {
        if (!cancelled) setResolvedSrc(null);
      }
    };

    void loadAuthenticatedMedia();

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [src, user?.uid, user?.emailVerified]);

  if (!resolvedSrc) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-slate-50">
        <Package className="w-4 h-4 text-slate-400" />
      </div>
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setResolvedSrc(null)}
      className={className}
    />
  );
}

import {
  Check,
  Copy,
  ExternalLink,
  FileText,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Unplug,
  Wrench,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest, buildApiUrl, getApiBaseUrl } from '../lib/apiClient';
import { formatErrorMessage } from '../lib/formatError';
import {
  createStoreDocument,
  deleteListingsForStore,
  deleteStoreDocument,
  logActivity,
  safeLogActivity,
  updateStoreDocument,
} from '../services/firestoreService';
import type {
  ConnectionMode,
  MarketplaceType,
  StoreConnection,
  StoreCredentialStatus,
} from '../types/domain';
import { marketplaceLabel, StatusText } from './StatusText';

interface AdapterDefinition {
  marketplaceType: MarketplaceType;
  label: string;
  defaultApiBaseUrl: string;
  supportsOAuth: boolean;
  supportsTokenRefresh: boolean;
  requiresCategoryAttributes: boolean;
  requiresImageUpload: boolean;
  authSummary: string;
  demoModeNotice?: string;
}

interface StoreConnectionsViewProps {
  stores: StoreConnection[];
}

function formatActionError(err: unknown, fallback: string): string {
  if (!(err instanceof Error) || !err.message) return fallback;
  const raw = err.message.trim();
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim();
      }
    } catch {
      // Keep original message
    }
  }
  return raw;
}

function getMissingDarazLiveFields(
  marketplaceType: MarketplaceType,
  mode: ConnectionMode,
  appKey: string,
  hasAppSecret: boolean,
  hasAccessToken: boolean
): string[] {
  if (marketplaceType !== 'daraz' || mode !== 'live') return [];
  const missing: string[] = [];
  if (!appKey.trim()) missing.push('App Key');
  if (!hasAppSecret) missing.push('App Secret');
  if (!hasAccessToken) missing.push('Access Token');
  return missing;
}

export function StoreConnectionsView({ stores }: StoreConnectionsViewProps) {
  const { user } = useAuth();
  const [definitions, setDefinitions] = useState<AdapterDefinition[]>([]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [editingStore, setEditingStore] = useState<StoreConnection | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [connectingOAuthId, setConnectingOAuthId] = useState<string | null>(null);
  const [copiedCallback, setCopiedCallback] = useState(false);
  const [configuredCallbackUrl, setConfiguredCallbackUrl] = useState<string>(() => {
    if (typeof window === 'undefined') return '/api/daraz/oauth/callback';
    const base = getApiBaseUrl();
    return `${base || window.location.origin}/api/daraz/oauth/callback`;
  });
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'info'; message: string } | null>(null);

  const storesRef = useRef(stores);
  storesRef.current = stores;
  const oauthPopupRef = useRef<Window | null>(null);
  const oauthPollTimerRef = useRef<number | null>(null);
  const oauthTimeoutRef = useRef<number | null>(null);
  const oauthCleanupListenersRef = useRef<(() => void) | null>(null);
  const oauthCheckRef = useRef<((opts?: { manual?: boolean; closed?: boolean }) => Promise<void>) | null>(null);
  const oauthCheckingInFlightRef = useRef(false);
  const oauthHandledRef = useRef(false);
  const oauthExpectedOriginRef = useRef<string>('');
  const [checkingOAuthStatus, setCheckingOAuthStatus] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{
    type: 'delete' | 'disconnect';
    store: StoreConnection;
  } | null>(null);
  const [actionProcessing, setActionProcessing] = useState(false);

  // Add / Edit Form State
  const [displayName, setDisplayName] = useState('');
  const [marketplaceType, setMarketplaceType] = useState<MarketplaceType>('daraz');
  const [mode, setMode] = useState<ConnectionMode>('demo');
  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.daraz.pk/rest');
  const [appKey, setAppKey] = useState('');
  const [accountIdentifier, setAccountIdentifier] = useState('');
  // Secrets (never stored in Firestore; sent directly to backend encrypted vault)
  const [appSecret, setAppSecret] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [customHeaderName, setCustomHeaderName] = useState('');
  const [customHeaderValue, setCustomHeaderValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    fetch(buildApiUrl('/api/adapters/definitions'))
      .then((r) => r.json())
      .then((d: { adapters?: AdapterDefinition[] }) => {
        if (Array.isArray(d.adapters)) setDefinitions(d.adapters);
      })
      .catch(() => {
        // Fallback metadata
      });
  }, []);

  useEffect(() => {
    if (!user?.emailVerified) return;
    let active = true;
    apiRequest<{ callbackUrl?: string }>('/api/daraz/oauth/config')
      .then((res) => {
        if (active && res.callbackUrl) {
          setConfiguredCallbackUrl(res.callbackUrl);
        }
      })
      .catch(() => {
        // Keep derived fallback callback URL
      });
    return () => {
      active = false;
    };
  }, [user?.emailVerified]);

  const clearOAuthTracking = useCallback(() => {
    if (oauthPollTimerRef.current !== null) {
      window.clearInterval(oauthPollTimerRef.current);
      oauthPollTimerRef.current = null;
    }
    if (oauthTimeoutRef.current !== null) {
      window.clearTimeout(oauthTimeoutRef.current);
      oauthTimeoutRef.current = null;
    }
    if (oauthCleanupListenersRef.current) {
      oauthCleanupListenersRef.current();
      oauthCleanupListenersRef.current = null;
    }
    oauthCheckRef.current = null;
    oauthCheckingInFlightRef.current = false;
    oauthPopupRef.current = null;
    oauthExpectedOriginRef.current = '';
    setConnectingOAuthId(null);
    setCheckingOAuthStatus(false);
  }, []);

  const syncStoreOAuthStatus = useCallback(
    async (storeId: string, status: StoreCredentialStatus) => {
      if (!user) return;
      const store = storesRef.current.find((s) => s.id === storeId);
      const storeName = store?.displayName || 'Daraz store';
      const note = 'Authorized via Daraz OAuth. Encrypted tokens saved. Click Test Connection to verify.';

      await updateStoreDocument(storeId, {
        oauthConnected: Boolean(status.hasAccessToken),
        hasAppSecret: status.hasAppSecret,
        hasAccessToken: status.hasAccessToken,
        hasRefreshToken: status.hasRefreshToken,
        secretFingerprint: status.secretFingerprint,
        status: 'disconnected',
        lastTestMessage: note,
      });

      await logActivity(user.uid, {
        action: 'Authorized Daraz via OAuth',
        entityType: 'credentials',
        entityName: storeName,
        status: 'success',
        details: `Daraz OAuth tokens encrypted and saved in backend vault (${status.storageBackend}).`,
      });

      setFeedback({
        tone: 'success',
        message: `${storeName}: ${note}`,
      });
    },
    [user]
  );

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!oauthPopupRef.current || event.source !== oauthPopupRef.current) {
        return;
      }

      let expectedOrigin = oauthExpectedOriginRef.current;
      if (!expectedOrigin) {
        try {
          expectedOrigin = new URL(configuredCallbackUrl).origin;
        } catch {
          expectedOrigin = getApiBaseUrl() || window.location.origin;
        }
      }
      if (event.origin !== expectedOrigin) {
        return;
      }

      const data = event.data as
        | { type?: 'DARAZ_OAUTH_SUCCESS'; storeId?: string; credentialStatus?: StoreCredentialStatus }
        | { type?: 'DARAZ_OAUTH_ERROR'; storeId?: string; error?: string }
        | null;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'DARAZ_OAUTH_SUCCESS' && data.storeId && data.credentialStatus) {
        oauthHandledRef.current = true;
        try {
          oauthPopupRef.current?.close();
        } catch {
          // Ignore cross-origin close restrictions
        }
        clearOAuthTracking();
        void syncStoreOAuthStatus(data.storeId, data.credentialStatus).catch((err) => {
          setFeedback({
            tone: 'error',
            message:
              err instanceof Error
                ? `Daraz authorized, but updating store status failed: ${err.message}`
                : 'Daraz authorized, but updating store status failed.',
          });
        });
      } else if (data.type === 'DARAZ_OAUTH_ERROR') {
        oauthHandledRef.current = true;
        clearOAuthTracking();
        setFeedback({
          tone: 'error',
          message: data.error || 'Daraz OAuth authorization failed. Please try again.',
        });
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [clearOAuthTracking, configuredCallbackUrl, syncStoreOAuthStatus]);

  useEffect(() => {
    return () => {
      clearOAuthTracking();
    };
  }, [clearOAuthTracking]);

  const currentDef = definitions.find((d) => d.marketplaceType === marketplaceType);

  const openCreateModal = (presetType: MarketplaceType = 'daraz') => {
    const def = definitions.find((d) => d.marketplaceType === presetType);
    setEditingStore(null);
    setMarketplaceType(presetType);
    setDisplayName('');
    setMode(presetType === 'daraz' ? 'demo' : 'demo');
    setApiBaseUrl(
      def?.defaultApiBaseUrl ||
        (presetType === 'daraz'
          ? 'https://api.daraz.pk/rest'
          : presetType === 'shopify'
            ? 'https://your-store.myshopify.com/admin/api/2025-01'
            : presetType === 'woocommerce'
              ? 'https://your-site.com/wp-json/wc/v3'
              : 'https://api.your-marketplace.com/v1')
    );
    setAppKey('');
    setAccountIdentifier('');
    setAppSecret('');
    setAccessToken('');
    setRefreshToken('');
    setCustomHeaderName('');
    setCustomHeaderValue('');
    setModalError(null);
    setShowAddModal(true);
  };

  const openEditModal = (store: StoreConnection) => {
    setEditingStore(store);
    setMarketplaceType(store.marketplaceType);
    setDisplayName(store.displayName);
    setMode(store.mode);
    setApiBaseUrl(store.apiBaseUrl);
    setAppKey(store.appKey || '');
    setAccountIdentifier(store.accountIdentifier || '');
    // Secrets are NEVER fetched back in plain text; leave blank unless rotating
    setAppSecret('');
    setAccessToken('');
    setRefreshToken('');
    setCustomHeaderName('');
    setCustomHeaderValue('');
    setModalError(null);
    setShowAddModal(true);
  };

  const handleSaveStore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || saving) return;
    setSaving(true);
    setModalError(null);
    setFeedback(null);

    try {
      const randomPart =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
          : Math.random().toString(36).slice(2, 12);
      const storeId =
        editingStore?.id || `store_${marketplaceType}_${Date.now().toString(36)}_${randomPart}`;
      const hasSecretInput = Boolean(
        appSecret.trim() || accessToken.trim() || refreshToken.trim() || customHeaderValue.trim()
      );
      const def = definitions.find((d) => d.marketplaceType === marketplaceType);
      const oauthSupported = Boolean(
        def?.supportsOAuth ??
          (marketplaceType === 'daraz' || marketplaceType === 'shopify' || marketplaceType === 'custom')
      );
      const trimmedName = displayName.trim();
      const trimmedBaseUrl = apiBaseUrl.trim();
      const trimmedAppKey = appKey.trim();
      const trimmedAccountId = accountIdentifier.trim();

      let savedCredStatus = {
        hasAppSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
      };

      if (editingStore) {
        const credStatus = hasSecretInput
          ? await apiRequest<StoreCredentialStatus>(
              `/api/stores/${encodeURIComponent(storeId)}/credentials`,
              {
                method: 'PUT',
                body: {
                  appSecret: appSecret.trim() || undefined,
                  accessToken: accessToken.trim() || undefined,
                  refreshToken: refreshToken.trim() || undefined,
                  customHeaderName: customHeaderName.trim() || undefined,
                  customHeaderValue: customHeaderValue.trim() || undefined,
                  mergeExisting: true,
                },
              }
            )
          : await apiRequest<StoreCredentialStatus>(
              `/api/stores/${encodeURIComponent(storeId)}/credentials/status`
            );
        savedCredStatus = {
          hasAppSecret: Boolean(credStatus.hasAppSecret),
          hasAccessToken: Boolean(credStatus.hasAccessToken),
          hasRefreshToken: Boolean(credStatus.hasRefreshToken),
        };

        const connectionChanged =
          hasSecretInput ||
          editingStore.mode !== mode ||
          trimmedBaseUrl !== editingStore.apiBaseUrl ||
          trimmedAppKey !== (editingStore.appKey || '');
        const hasAnySecret = credStatus.hasAccessToken || credStatus.hasAppSecret;
        const missingDaraz = getMissingDarazLiveFields(
          marketplaceType,
          mode,
          trimmedAppKey,
          savedCredStatus.hasAppSecret,
          savedCredStatus.hasAccessToken
        );
        const nextStatus =
          mode === 'demo'
            ? 'demo'
            : !hasAnySecret || connectionChanged
              ? 'disconnected'
              : editingStore.status;
        const nextTestMessage =
          mode === 'demo'
            ? 'Configured in Demo Mode (mock responses enabled).'
            : missingDaraz.length === 1 && missingDaraz[0] === 'Access Token'
              ? 'App Key and App Secret saved. Paste an Access Token or click "Authorize with Daraz" before running Test Connection.'
              : missingDaraz.length > 0
                ? `Missing for Live Daraz mode: ${missingDaraz.join(', ')}. Click Edit Credentials to add them.`
                : connectionChanged && hasAnySecret
                  ? 'Credentials or endpoint updated. Click Test Connection to verify.'
                  : !hasAnySecret
                    ? 'No credentials configured in backend vault.'
                    : editingStore.lastTestMessage || '';

        await updateStoreDocument(storeId, {
          displayName: trimmedName,
          marketplaceType,
          apiBaseUrl: trimmedBaseUrl,
          appKey: trimmedAppKey,
          accountIdentifier: trimmedAccountId,
          mode,
          status: nextStatus,
          oauthSupported,
          oauthConnected: Boolean(credStatus.hasAccessToken),
          hasAppSecret: credStatus.hasAppSecret,
          hasAccessToken: credStatus.hasAccessToken,
          hasRefreshToken: credStatus.hasRefreshToken,
          secretFingerprint: credStatus.secretFingerprint,
          lastTestMessage: nextTestMessage,
        });
        await logActivity(user.uid, {
          action: hasSecretInput ? 'Updated Store & Encrypted Credentials' : 'Updated Store Configuration',
          entityType: hasSecretInput ? 'credentials' : 'store',
          entityName: trimmedName,
          status: mode === 'demo' ? 'demo' : 'success',
          details: hasSecretInput
            ? `Credentials encrypted in backend vault (${credStatus.storageBackend}). Re-test connection to verify.`
            : 'Updated store metadata.',
        });
      } else {
        // Create the parent store document first so Firestore rules can verify ownership
        // before writing or reading encryptedCredentials/{storeId}.
        await createStoreDocument(storeId, user.uid, {
          displayName: trimmedName,
          marketplaceType,
          apiBaseUrl: trimmedBaseUrl,
          appKey: trimmedAppKey,
          accountIdentifier: trimmedAccountId,
          mode,
          status: mode === 'demo' ? 'demo' : 'disconnected',
          oauthSupported,
          oauthConnected: false,
          hasAppSecret: false,
          hasAccessToken: false,
          hasRefreshToken: false,
          secretFingerprint: '',
          lastTestedAt: '',
          lastTestMessage:
            mode === 'demo'
              ? 'Configured in Demo Mode (mock responses enabled).'
              : hasSecretInput
                ? 'Encrypting credentials...'
                : 'Store created. Add credentials and click Test Connection to verify.',
        });

        if (hasSecretInput) {
          try {
            const credStatus = await apiRequest<StoreCredentialStatus>(
              `/api/stores/${encodeURIComponent(storeId)}/credentials`,
              {
                method: 'PUT',
                body: {
                  appSecret: appSecret.trim() || undefined,
                  accessToken: accessToken.trim() || undefined,
                  refreshToken: refreshToken.trim() || undefined,
                  customHeaderName: customHeaderName.trim() || undefined,
                  customHeaderValue: customHeaderValue.trim() || undefined,
                  mergeExisting: false,
                },
              }
            );
            savedCredStatus = {
              hasAppSecret: Boolean(credStatus.hasAppSecret),
              hasAccessToken: Boolean(credStatus.hasAccessToken),
              hasRefreshToken: Boolean(credStatus.hasRefreshToken),
            };
            const missingDaraz = getMissingDarazLiveFields(
              marketplaceType,
              mode,
              trimmedAppKey,
              savedCredStatus.hasAppSecret,
              savedCredStatus.hasAccessToken
            );
            await updateStoreDocument(storeId, {
              oauthConnected: Boolean(credStatus.hasAccessToken),
              hasAppSecret: credStatus.hasAppSecret,
              hasAccessToken: credStatus.hasAccessToken,
              hasRefreshToken: credStatus.hasRefreshToken,
              secretFingerprint: credStatus.secretFingerprint,
              lastTestMessage:
                mode === 'demo'
                  ? 'Configured in Demo Mode (mock responses enabled).'
                  : missingDaraz.length === 1 && missingDaraz[0] === 'Access Token'
                    ? 'App Key and App Secret saved. Paste an Access Token or click "Authorize with Daraz" before running Test Connection.'
                    : missingDaraz.length > 0
                      ? `Missing for Live Daraz mode: ${missingDaraz.join(', ')}. Click Edit Credentials to add them.`
                      : 'Credentials saved. Click Test Connection to verify.',
            });
          } catch (credErr) {
            await deleteStoreDocument(storeId).catch(() => undefined);
            throw credErr;
          }
        }

        await logActivity(user.uid, {
          action: 'Added Store Account',
          entityType: 'store',
          entityName: trimmedName,
          status: mode === 'demo' ? 'demo' : 'success',
          details: `Added ${marketplaceLabel(marketplaceType)} account in ${mode.toUpperCase()} mode.`,
        });
      }

      setShowAddModal(false);
      setModalError(null);
      const finalMissingDaraz = getMissingDarazLiveFields(
        marketplaceType,
        mode,
        trimmedAppKey,
        savedCredStatus.hasAppSecret,
        savedCredStatus.hasAccessToken
      );
      if (mode === 'live' && finalMissingDaraz.length > 0) {
        setFeedback({
          tone: 'info',
          message:
            finalMissingDaraz.length === 1 && finalMissingDaraz[0] === 'Access Token'
              ? `Store "${trimmedName}" saved. App Key and App Secret are saved — paste an Access Token or click "Authorize with Daraz" on the store card before testing.`
              : `Store "${trimmedName}" saved, but Live Daraz mode is still missing: ${finalMissingDaraz.join(', ')}. Click "Edit Credentials" to add them.`,
        });
      } else {
        setFeedback({
          tone: 'success',
          message: hasSecretInput
            ? mode === 'live'
              ? `Store "${trimmedName}" saved. Secrets were encrypted on the backend (AES-256-GCM). Click "Test Connection" to verify live access.`
              : `Store "${trimmedName}" saved in Demo Mode with encrypted credentials stored as ciphertext.`
            : `Store "${trimmedName}" saved.`,
        });
      }
    } catch (err) {
      const message = formatActionError(err, 'Failed to save store connection.');
      setModalError(message);
      setFeedback({
        tone: 'error',
        message,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async (store: StoreConnection) => {
    if (!user) return;
    setTestingId(store.id);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        isDemoMock: boolean;
        status: 'connected' | 'demo' | 'error';
        message: string;
        latencyMs: number;
      }>(`/api/adapters/${store.marketplaceType}/test-connection`, {
        method: 'POST',
        body: {
          store: {
            storeId: store.id,
            ownerId: user.uid,
            displayName: store.displayName,
            marketplaceType: store.marketplaceType,
            apiBaseUrl: store.apiBaseUrl,
            appKey: store.appKey,
            accountIdentifier: store.accountIdentifier,
            mode: store.mode,
          },
        },
      });

      const testedAt = new Date().toISOString();
      const statusUpdates: Partial<Omit<StoreConnection, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>> = {
        status: res.status,
        lastTestedAt: testedAt,
        lastTestMessage: res.message.slice(0, 300),
      };
      if (res.ok && !res.isDemoMock && (!store.hasAppSecret || !store.hasAccessToken || !store.oauthConnected)) {
        const vaultStatus = await apiRequest<StoreCredentialStatus>(
          `/api/stores/${encodeURIComponent(store.id)}/credentials/status`
        ).catch(() => null);
        if (vaultStatus) {
          statusUpdates.oauthConnected = Boolean(vaultStatus.hasAccessToken);
          statusUpdates.hasAppSecret = vaultStatus.hasAppSecret;
          statusUpdates.hasAccessToken = vaultStatus.hasAccessToken;
          statusUpdates.hasRefreshToken = vaultStatus.hasRefreshToken;
          statusUpdates.secretFingerprint = vaultStatus.secretFingerprint;
        }
      }
      if (res.ok && connectingOAuthId === store.id) {
        oauthHandledRef.current = true;
        clearOAuthTracking();
      }
      await updateStoreDocument(store.id, statusUpdates);

      await logActivity(user.uid, {
        action: 'Tested Store Connection',
        entityType: 'store',
        entityName: store.displayName,
        status: res.ok ? (res.isDemoMock ? 'demo' : 'success') : 'error',
        details: `${res.message} (${res.latencyMs}ms)`,
      });

      setFeedback({
        tone: res.ok ? 'success' : 'error',
        message: `${store.displayName}: ${res.message} (${res.latencyMs}ms)`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: formatActionError(err, 'Connection test failed.'),
      });
    } finally {
      setTestingId(null);
    }
  };

  const handleRefreshToken = async (store: StoreConnection) => {
    if (!user) return;
    setRefreshingId(store.id);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        isDemoMock: boolean;
        message: string;
        credentialStatus: StoreCredentialStatus;
      }>(`/api/stores/${encodeURIComponent(store.id)}/credentials/refresh`, {
        method: 'POST',
        body: {
          store: {
            storeId: store.id,
            ownerId: user.uid,
            displayName: store.displayName,
            marketplaceType: store.marketplaceType,
            apiBaseUrl: store.apiBaseUrl,
            appKey: store.appKey,
            mode: store.mode,
          },
        },
      });

      await updateStoreDocument(store.id, {
        oauthConnected: res.credentialStatus.hasAccessToken,
        hasAppSecret: res.credentialStatus.hasAppSecret,
        hasAccessToken: res.credentialStatus.hasAccessToken,
        hasRefreshToken: res.credentialStatus.hasRefreshToken,
        secretFingerprint: res.credentialStatus.secretFingerprint,
        ...(res.ok && res.credentialStatus.hasAccessToken && store.status === 'error'
          ? { status: 'disconnected' as const }
          : !res.ok && store.mode === 'live'
            ? { status: 'error' as const }
            : {}),
        lastTestMessage: res.message.slice(0, 300),
      });

      await logActivity(user.uid, {
        action: 'Refreshed OAuth Token',
        entityType: 'credentials',
        entityName: store.displayName,
        status: res.isDemoMock ? 'demo' : 'success',
        details: res.message,
      });

      setFeedback({ tone: 'info', message: `${store.displayName}: ${res.message}` });
    } catch (err) {
      const errMsg = formatActionError(err, 'Token refresh failed.');
      if (store.mode === 'live') {
        await updateStoreDocument(store.id, {
          status: 'error',
          lastTestMessage: errMsg.slice(0, 300),
        }).catch(() => undefined);
      }
      setFeedback({
        tone: 'error',
        message: errMsg,
      });
    } finally {
      setRefreshingId(null);
    }
  };

  const handleConnectDarazOAuth = async (store: StoreConnection) => {
    if (!user || connectingOAuthId) return;
    setFeedback(null);

    if (store.marketplaceType !== 'daraz' || store.mode !== 'live') {
      setFeedback({
        tone: 'error',
        message: 'Switch this Daraz store to Live Mode before starting OAuth authorization.',
      });
      return;
    }

    if (!store.appKey?.trim() || !store.hasAppSecret) {
      setFeedback({
        tone: 'error',
        message: 'Save your Daraz App Key and App Secret first (click Edit Credentials), then click Authorize with Daraz.',
      });
      return;
    }

    setConnectingOAuthId(store.id);
    oauthHandledRef.current = false;
    const startedAtMs = Date.now();
    const hadTokenBefore = Boolean(store.hasAccessToken);
    const beforeFingerprint = store.secretFingerprint || '';

    try {
      const res = await apiRequest<{
        url: string;
        callbackUrl: string;
        expiresInSeconds?: number;
        serverTimestampMs?: number;
      }>(
        `/api/daraz/oauth/url?storeId=${encodeURIComponent(store.id)}`,
        { credentials: 'include', forceRefreshToken: true }
      );
      const serverStartedAtMs =
        typeof res.serverTimestampMs === 'number' && Number.isFinite(res.serverTimestampMs)
          ? res.serverTimestampMs
          : startedAtMs;

      if (res.callbackUrl) {
        setConfiguredCallbackUrl(res.callbackUrl);
        try {
          oauthExpectedOriginRef.current = new URL(res.callbackUrl).origin;
        } catch {
          oauthExpectedOriginRef.current = getApiBaseUrl() || window.location.origin;
        }
      }

      const popup = window.open(res.url, 'daraz_oauth_popup', 'width=600,height=700');
      if (!popup) {
        clearOAuthTracking();
        setFeedback({
          tone: 'error',
          message: 'Popup was blocked by your browser. Please allow popups for this site and click Authorize with Daraz again.',
        });
        return;
      }

      oauthPopupRef.current = popup;
      let disposed = false;
      let closedWhileChecking = false;

      const finishWithSuccess = async (credentialStatus: StoreCredentialStatus) => {
        oauthHandledRef.current = true;
        try {
          popup.close();
        } catch {
          // Ignore cross-origin close restrictions
        }
        clearOAuthTracking();
        try {
          await syncStoreOAuthStatus(store.id, credentialStatus);
        } catch (err) {
          setFeedback({
            tone: 'error',
            message: `Daraz authorized, but updating store status failed: ${formatActionError(err, 'Unknown error.')}`,
          });
        }
      };

      const checkOAuthStatus = async (opts: { manual?: boolean; closed?: boolean } = {}) => {
        if (disposed || oauthHandledRef.current) return;
        if (oauthCheckingInFlightRef.current) {
          if (opts.closed) closedWhileChecking = true;
          return;
        }

        oauthCheckingInFlightRef.current = true;
        if (opts.manual) setCheckingOAuthStatus(true);
        try {
          const statusRes = await apiRequest<{
            status: 'success' | 'error' | 'pending';
            credentialStatus?: StoreCredentialStatus;
            error?: string;
          }>(`/api/daraz/oauth/status?storeId=${encodeURIComponent(store.id)}`);
          if (disposed || oauthHandledRef.current) return;

          if (statusRes.status === 'success' && statusRes.credentialStatus) {
            await finishWithSuccess(statusRes.credentialStatus);
            return;
          }

          if (statusRes.status === 'error') {
            oauthHandledRef.current = true;
            clearOAuthTracking();
            setFeedback({
              tone: 'error',
              message: statusRes.error || 'Daraz OAuth authorization failed. Please try again.',
            });
            return;
          }

          const cred = statusRes.credentialStatus;
          if (cred) {
            const updatedMs = cred.updatedAt ? Date.parse(cred.updatedAt) : NaN;
            const freshlySaved =
              cred.hasAccessToken &&
              (!hadTokenBefore ||
                cred.secretFingerprint !== beforeFingerprint ||
                (Number.isFinite(updatedMs) && updatedMs >= serverStartedAtMs - 5000));
            if (freshlySaved) {
              await finishWithSuccess(cred);
              return;
            }
          }

          if (opts.closed || closedWhileChecking) {
            clearOAuthTracking();
            setFeedback({
              tone: 'info',
              message: `${store.displayName}: Daraz window closed before a new Access Token was received. If you approved it, click "Test Connection" or try "Authorize with Daraz" again.`,
            });
          } else if (opts.manual) {
            setFeedback({
              tone: 'info',
              message: `${store.displayName}: No new Daraz Access Token detected yet. Finish approving in the Daraz popup (or check it for an error message), then click "Check Status" again.`,
            });
          }
        } catch (err) {
          if (disposed || oauthHandledRef.current) return;
          if (opts.closed || closedWhileChecking) {
            clearOAuthTracking();
          } else if (opts.manual) {
            setFeedback({
              tone: 'error',
              message: formatActionError(err, 'Could not check Daraz authorization status.'),
            });
          }
        } finally {
          oauthCheckingInFlightRef.current = false;
          if (!disposed) setCheckingOAuthStatus(false);
        }
      };

      oauthCheckRef.current = checkOAuthStatus;

      const handleFocus = () => {
        void checkOAuthStatus();
      };
      const handleVisibility = () => {
        if (document.visibilityState === 'visible') {
          void checkOAuthStatus();
        }
      };
      window.addEventListener('focus', handleFocus);
      document.addEventListener('visibilitychange', handleVisibility);
      oauthCleanupListenersRef.current = () => {
        disposed = true;
        window.removeEventListener('focus', handleFocus);
        document.removeEventListener('visibilitychange', handleVisibility);
      };

      let lastStatusPollAt = Date.now();
      oauthPollTimerRef.current = window.setInterval(() => {
        if (disposed || oauthHandledRef.current) return;
        let isClosed = false;
        try {
          isClosed = Boolean(popup.closed);
        } catch {
          isClosed = false;
        }
        if (isClosed) {
          if (oauthPollTimerRef.current !== null) {
            window.clearInterval(oauthPollTimerRef.current);
            oauthPollTimerRef.current = null;
          }
          void checkOAuthStatus({ closed: true });
          return;
        }
        if (Date.now() - lastStatusPollAt >= 2500) {
          lastStatusPollAt = Date.now();
          void checkOAuthStatus();
        }
      }, 500);

      const timeoutMs =
        typeof res.expiresInSeconds === 'number' && res.expiresInSeconds > 0
          ? res.expiresInSeconds * 1000
          : 10 * 60 * 1000;
      oauthTimeoutRef.current = window.setTimeout(() => {
        if (disposed || oauthHandledRef.current) return;
        clearOAuthTracking();
        setFeedback({
          tone: 'error',
          message: `${store.displayName}: Daraz authorization timed out before completing. Please click "Authorize with Daraz" to try again.`,
        });
      }, timeoutMs);
    } catch (err) {
      clearOAuthTracking();
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to start Daraz OAuth authorization.',
      });
    }
  };

  const handleCancelDarazOAuth = () => {
    try {
      oauthPopupRef.current?.close();
    } catch {
      // Ignore cross-origin close restrictions
    }
    clearOAuthTracking();
    setFeedback({
      tone: 'info',
      message: 'Daraz authorization canceled. You can click "Authorize with Daraz" again anytime.',
    });
  };

  const handleCopyCallbackUrl = async () => {
    try {
      await navigator.clipboard.writeText(configuredCallbackUrl);
      setCopiedCallback(true);
      window.setTimeout(() => setCopiedCallback(false), 2000);
    } catch {
      setFeedback({
        tone: 'info',
        message: `Copy manually from the Callback URL field: ${configuredCallbackUrl}`,
      });
    }
  };

  const executeDisconnectStore = async (store: StoreConnection) => {
    if (!user) return;
    setActionProcessing(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/stores/${encodeURIComponent(store.id)}/credentials`, {
        method: 'DELETE',
      });
      await updateStoreDocument(store.id, {
        status: 'disconnected',
        oauthConnected: false,
        hasAppSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
        secretFingerprint: '',
        lastTestMessage: 'Store disconnected and encrypted credentials wiped from backend vault.',
      });
      await safeLogActivity(user.uid, {
        action: 'Disconnected Store & Wiped Vault',
        entityType: 'credentials',
        entityName: store.displayName,
        status: 'warning',
        details: 'Encrypted credentials removed from server vault and deletion verified.',
      });
      setFeedback({
        tone: 'info',
        message: `${store.displayName} disconnected and encrypted secrets wiped from backend vault.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: `Failed to disconnect store: ${formatErrorMessage(err, 'credential deletion could not be verified.')}`,
      });
    } finally {
      setConfirmAction(null);
      setActionProcessing(false);
    }
  };

  const executeDeleteStore = async (store: StoreConnection) => {
    if (!user) return;
    setActionProcessing(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/stores/${encodeURIComponent(store.id)}/credentials`, {
        method: 'DELETE',
      });
      const removedListings = await deleteListingsForStore(user.uid, store.id);
      await deleteStoreDocument(store.id);
      await safeLogActivity(user.uid, {
        action: 'Removed Store Connection',
        entityType: 'store',
        entityName: store.displayName,
        status: 'info',
        details: `Deleted store configuration, ${removedListings} linked listing(s), and verified encrypted credential deletion.`,
      });
      setFeedback({
        tone: 'success',
        message:
          removedListings > 0
            ? `Store "${store.displayName}" and ${removedListings} linked listing record(s) deleted from the database.`
            : `Store "${store.displayName}" deleted successfully.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: `Failed to delete store: ${formatErrorMessage(err, 'credential deletion could not be verified.')}`,
      });
    } finally {
      setConfirmAction(null);
      setActionProcessing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
            Store Connections
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Connect multiple accounts across Daraz Pakistan, Shopify, WooCommerce, and custom REST
            marketplaces. Secrets are encrypted on the server and never written to Firestore.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowGuideModal(true)}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileText className="w-4 h-4 text-blue-600" />
            <span>User Guide & OAuth Manual</span>
          </button>
          <button
            type="button"
            onClick={() => openCreateModal('daraz')}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Connect Store</span>
          </button>
        </div>
      </div>

      {/* Supported Marketplace Adapters Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-700">
            <Shield className="w-4 h-4 text-blue-600 shrink-0" />
            <span>Supported Marketplace Adapters (multiple accounts per marketplace supported)</span>
          </div>
          <span className="text-xs text-slate-500">Backend Vault: AES-256-GCM + GCP Secret Manager Ready</span>
        </div>

        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {(['daraz', 'shopify', 'woocommerce', 'custom'] as MarketplaceType[]).map((type) => {
            const count = stores.filter((s) => s.marketplaceType === type).length;
            const def = definitions.find((d) => d.marketplaceType === type);
            return (
              <button
                key={type}
                type="button"
                onClick={() => openCreateModal(type)}
                className="text-left p-3.5 rounded-lg border border-slate-200 hover:border-blue-300 hover:bg-blue-50/30 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-900">{marketplaceLabel(type)}</span>
                  <span className="text-xs text-slate-500 tabular-nums">{count} connected</span>
                </div>
                <p className="mt-1 text-xs text-slate-500 line-clamp-2">
                  {def?.authSummary || 'Modular REST API adapter with isolated encrypted credentials.'}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-lg border text-xs ${
            feedback.tone === 'error'
              ? 'bg-red-50 border-red-200 text-red-800'
              : feedback.tone === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-blue-50 border-blue-200 text-blue-800'
          }`}
        >
          {feedback.message}
        </div>
      )}

      {/* Connected Store Accounts */}
      {stores.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-12 text-center">
          <KeyRound className="w-9 h-9 text-slate-300 mx-auto" />
          <h2 className="mt-3 font-display text-base font-semibold text-slate-900">
            No Marketplace Stores Connected
          </h2>
          <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
            Add your first Daraz Pakistan (Demo or Live), Shopify, WooCommerce, or Custom Marketplace
            account. Credentials stay encrypted on the Node.js server.
          </p>
          <button
            type="button"
            onClick={() => openCreateModal('daraz')}
            className="mt-5 inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Add First Store Connection</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {stores.map((store) => (
            <div
              key={store.id}
              className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-4"
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-display text-base font-semibold text-slate-900 truncate">
                      {store.displayName}
                    </h3>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span>{marketplaceLabel(store.marketplaceType)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{store.mode === 'demo' ? 'Demo Mode (Mock)' : 'Live API Mode'}</span>
                      {store.accountIdentifier && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono">{store.accountIdentifier}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <StatusText
                    tone={
                      store.status === 'connected'
                        ? 'success'
                        : store.status === 'demo'
                          ? 'demo'
                          : store.status === 'error'
                            ? 'error'
                            : 'neutral'
                    }
                    label={
                      store.status === 'connected'
                        ? 'Connected'
                        : store.status === 'demo'
                          ? 'Demo Mode'
                          : store.status === 'error'
                            ? 'Connection Error'
                            : 'Disconnected'
                    }
                  />
                </div>

                <div className="mt-4 pt-4 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <span className="text-slate-500">API Base URL</span>
                    <div className="mt-0.5 font-mono text-slate-800 truncate">{store.apiBaseUrl}</div>
                  </div>
                  <div>
                    <span className="text-slate-500">App Key / Client ID</span>
                    <div
                      className={`mt-0.5 font-mono truncate ${
                        store.appKey?.trim()
                          ? 'text-slate-800'
                          : store.mode === 'live' &&
                              (store.marketplaceType === 'daraz' || store.marketplaceType === 'woocommerce')
                            ? 'text-amber-700 font-medium'
                            : 'text-slate-500'
                      }`}
                    >
                      {store.appKey?.trim() || 'Missing'}
                    </div>
                  </div>
                  <div>
                    <span className="text-slate-500">App Secret (Vault)</span>
                    <div className="mt-0.5 flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span
                        className={
                          store.hasAppSecret
                            ? 'text-slate-800'
                            : store.mode === 'live' &&
                                (store.marketplaceType === 'daraz' || store.marketplaceType === 'woocommerce')
                              ? 'text-amber-700 font-medium'
                              : 'text-slate-500'
                        }
                      >
                        {store.hasAppSecret
                          ? `Encrypted${store.secretFingerprint && !store.hasAccessToken ? ` ${store.secretFingerprint}` : ''}`
                          : store.mode === 'live' &&
                              (store.marketplaceType === 'daraz' || store.marketplaceType === 'woocommerce')
                            ? 'Missing'
                            : 'Not stored'}
                      </span>
                    </div>
                  </div>
                  <div>
                    <span className="text-slate-500">OAuth / Token State</span>
                    <div
                      className={`mt-0.5 ${
                        store.hasAccessToken
                          ? 'text-slate-800'
                          : store.mode === 'live' && store.marketplaceType === 'daraz'
                            ? 'text-amber-700 font-medium'
                            : 'text-slate-600'
                      }`}
                    >
                      {store.oauthSupported
                        ? store.hasAccessToken
                          ? `Access Token Saved${store.secretFingerprint ? ` (${store.secretFingerprint})` : ''}${store.hasRefreshToken ? ' · Refresh Saved' : ''}`
                          : 'Access Token Missing'
                        : 'Static Key Auth'}
                    </div>
                  </div>
                </div>

                {store.lastTestMessage && (
                  <p className="mt-3 text-xs text-slate-600 bg-slate-50 border border-slate-200/80 rounded-lg px-3 py-2">
                    {store.lastTestMessage}
                  </p>
                )}
              </div>

              <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {store.marketplaceType === 'daraz' && store.mode === 'live' && (
                    <>
                      {(() => {
                        const isWaiting = connectingOAuthId === store.id;
                        const isDarazAuthorized =
                          Boolean(
                            store.appKey?.trim() &&
                              store.hasAppSecret &&
                              store.hasAccessToken &&
                              (store.oauthConnected || store.status === 'connected')
                          ) && store.status !== 'error';
                        const isAuthorizedLocked = !isWaiting && isDarazAuthorized;

                        return (
                          <button
                            type="button"
                            onClick={() => void handleConnectDarazOAuth(store)}
                            disabled={connectingOAuthId !== null || isDarazAuthorized}
                            title={
                              isAuthorizedLocked
                                ? 'Already authorized. Use Refresh Token, or click Disconnect (or run Test Connection if expired) to re-authorize.'
                                : undefined
                            }
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 disabled:cursor-not-allowed ${
                              isAuthorizedLocked
                                ? 'text-emerald-700 bg-emerald-50 border border-emerald-200 opacity-75'
                                : store.oauthConnected
                                  ? 'text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 cursor-pointer disabled:opacity-60'
                                  : 'text-white bg-blue-600 hover:bg-blue-700 cursor-pointer disabled:opacity-60'
                            }`}
                          >
                            {isAuthorizedLocked ? (
                              <Check className="w-3.5 h-3.5" />
                            ) : (
                              <ExternalLink className="w-3.5 h-3.5" />
                            )}
                            <span>
                              {isWaiting
                                ? 'Waiting for Daraz...'
                                : isAuthorizedLocked
                                  ? 'Authorized'
                                  : store.oauthConnected
                                    ? 'Re-authorize Daraz'
                                    : 'Authorize with Daraz'}
                            </span>
                          </button>
                        );
                      })()}
                      {connectingOAuthId === store.id && (
                        <>
                          <button
                            type="button"
                            onClick={() => void oauthCheckRef.current?.({ manual: true })}
                            disabled={checkingOAuthStatus}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${checkingOAuthStatus ? 'animate-spin' : ''}`} />
                            <span>{checkingOAuthStatus ? 'Checking...' : 'Check Status'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={handleCancelDarazOAuth}
                            className="inline-flex items-center px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleTestConnection(store)}
                    disabled={testingId === store.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{testingId === store.id ? 'Testing...' : 'Test Connection'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => openEditModal(store)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    <span>Edit Credentials</span>
                  </button>

                  {store.oauthSupported && (
                    <button
                      type="button"
                      onClick={() => void handleRefreshToken(store)}
                      disabled={refreshingId === store.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${refreshingId === store.id ? 'animate-spin' : ''}`} />
                      <span>Refresh Token</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfirmAction({ type: 'disconnect', store })}
                    title="Disconnect Store & Wipe Encrypted Credentials"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Unplug className="w-3.5 h-3.5" />
                    <span>Disconnect</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmAction({ type: 'delete', store })}
                    title="Delete Store"
                    className="inline-flex items-center p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add / Edit Store Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full p-6 my-8">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  {editingStore ? `Edit Credentials · ${editingStore.displayName}` : 'Connect Marketplace Store'}
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  API Secrets and OAuth tokens are encrypted server-side using AES-256-GCM and never
                  saved in Firestore or returned to the browser.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowAddModal(false);
                  setModalError(null);
                }}
                className="text-xs font-medium text-slate-500 hover:text-slate-800 px-2 py-1 cursor-pointer"
              >
                Close
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveStore(e)} className="mt-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Store Display Name
                  </label>
                  <input
                    type="text"
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="e.g., Daraz PK Electronics Store"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Marketplace Type
                  </label>
                  <select
                    value={marketplaceType}
                    onChange={(e) => {
                      const next = e.target.value as MarketplaceType;
                      setMarketplaceType(next);
                      const def = definitions.find((d) => d.marketplaceType === next);
                      if (def?.defaultApiBaseUrl && !editingStore) {
                        setApiBaseUrl(def.defaultApiBaseUrl);
                      }
                    }}
                    disabled={Boolean(editingStore)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white disabled:bg-slate-50"
                  >
                    <option value="daraz">Daraz Pakistan</option>
                    <option value="shopify">Shopify</option>
                    <option value="woocommerce">WooCommerce</option>
                    <option value="custom">Custom Marketplace API</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Integration Mode
                  </label>
                  <select
                    value={mode}
                    onChange={(e) => setMode(e.target.value as ConnectionMode)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="demo">Demo Mode (Clearly-Labeled Simulated API)</option>
                    <option value="live">Live Mode (Official API Credentials)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Account / Seller Identifier
                  </label>
                  <input
                    type="text"
                    value={accountIdentifier}
                    onChange={(e) => setAccountIdentifier(e.target.value)}
                    placeholder="e.g., PK12345 or shop.myshopify.com"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              {marketplaceType === 'daraz' && mode === 'demo' && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
                  Daraz API credentials pending approval? Demo Mode runs full Daraz Open Platform
                  validation locally and marks all simulated listings clearly as Demo Mode so they are
                  never confused with live published items. Add official credentials later at any time.
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  API Base URL
                </label>
                <input
                  type="url"
                  required
                  value={apiBaseUrl}
                  onChange={(e) => setApiBaseUrl(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    App Key / Client ID / Consumer Key
                  </label>
                  <input
                    type="text"
                    value={appKey}
                    onChange={(e) => setAppKey(e.target.value)}
                    placeholder={mode === 'demo' ? 'Optional in Demo Mode' : 'Enter App Key / Client ID'}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    App Secret / Client Secret {editingStore?.hasAppSecret ? '(Leave blank to keep current)' : ''}
                  </label>
                  <input
                    type="password"
                    value={appSecret}
                    onChange={(e) => setAppSecret(e.target.value)}
                    placeholder={editingStore?.hasAppSecret ? '•••••••• (Encrypted in Vault)' : 'Encrypted server-side'}
                    autoComplete="new-password"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Access Token {editingStore?.hasAccessToken ? '(Leave blank to keep current)' : ''}
                  </label>
                  <input
                    type="password"
                    value={accessToken}
                    onChange={(e) => setAccessToken(e.target.value)}
                    placeholder={editingStore?.hasAccessToken ? '•••••••• (Encrypted in Vault)' : 'OAuth or Admin API Token'}
                    autoComplete="new-password"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Refresh Token {editingStore?.hasRefreshToken ? '(Leave blank to keep current)' : ''}
                  </label>
                  <input
                    type="password"
                    value={refreshToken}
                    onChange={(e) => setRefreshToken(e.target.value)}
                    placeholder={editingStore?.hasRefreshToken ? '•••••••• (Encrypted in Vault)' : 'Optional OAuth Refresh Token'}
                    autoComplete="new-password"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              {marketplaceType === 'custom' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Custom Auth Header Name (Optional)
                    </label>
                    <input
                      type="text"
                      value={customHeaderName}
                      onChange={(e) => setCustomHeaderName(e.target.value)}
                      placeholder="e.g., X-API-Key"
                      className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Custom Auth Header Secret
                    </label>
                    <input
                      type="password"
                      value={customHeaderValue}
                      onChange={(e) => setCustomHeaderValue(e.target.value)}
                      placeholder="Encrypted in vault"
                      autoComplete="new-password"
                      className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>
              )}

              {marketplaceType === 'daraz' ? (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2 text-xs text-slate-600">
                  <div className="font-medium text-slate-800">Daraz OAuth 2.0 Callback URL</div>
                  <p>
                    Register this exact Callback URL in the Daraz Developer Portal (open.daraz.pk &rarr; App
                    Management). In Live Mode, save your App Key and App Secret first (leave Access &amp; Refresh
                    Token blank), then click <strong>Authorize with Daraz</strong> on the store card.
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 min-w-0 truncate px-2.5 py-1.5 bg-white border border-slate-200 rounded font-mono text-[11px] text-slate-800">
                      {configuredCallbackUrl}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyCallbackUrl()}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {copiedCallback ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedCallback ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                currentDef?.supportsOAuth && (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between gap-3 text-xs text-slate-600">
                    <span>
                      OAuth 2.0 ready: Paste your authorized Access &amp; Refresh tokens or trigger OAuth token
                      refresh from the store card.
                    </span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                  </div>
                )
              )}

              {modalError && (
                <div
                  role="alert"
                  className="p-3 rounded-lg border bg-red-50 border-red-200 text-xs text-red-800"
                >
                  {modalError}
                </div>
              )}

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddModal(false);
                    setModalError(null);
                  }}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Encrypting & Saving...' : editingStore ? 'Update Store & Vault' : 'Save Store Connection'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* User Guide & OAuth Manual Modal */}
      {showGuideModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl max-w-3xl w-full p-6 my-8 space-y-6">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
              <div>
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  User Guide & Marketplace OAuth Manual
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Step-by-step instructions for connecting marketplace stores and generating API keys.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="text-xs font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="space-y-5 text-xs text-slate-700 leading-relaxed max-h-[60vh] overflow-y-auto pr-2">
              <div className="space-y-2">
                <h3 className="font-semibold text-sm text-slate-900">1. Security & AES-256-GCM Vault</h3>
                <p>
                  All marketplace credentials (App Secrets, Access Tokens, Refresh Tokens) are encrypted
                  server-side using AES-256-GCM with master keys secured in backend environment variables.
                  They are never saved in plain text in Firestore and never returned in browser logs or API responses.
                </p>
              </div>

              <div className="space-y-2">
                <h3 className="font-semibold text-sm text-slate-900">2. Daraz Pakistan Open Platform (OAuth & API Setup)</h3>
                <p>
                  <strong>Kya Daraz ke liye OAuth zaroori hai?</strong><br />
                  Haan, Daraz Open Platform par live products publish karne ke liye App Key, App Secret, aur OAuth Access Token zaroori hain. Agar aapki Daraz app approval pending hai, toh aap <strong>Demo Mode</strong> select kar sakte hain jo bina live keys ke local simulation provide karta hai.<br /><br />
                  <strong>Daraz OAuth Setup Steps (Detail Guide):</strong><br />
                  1. <strong>Seller Center Login:</strong> Sab se pehle sellercenter.daraz.pk par ja kar apna Daraz Seller Center account login karein.<br />
                  2. <strong>Open Platform Console:</strong> open.daraz.pk par jayein aur seller credentials se login karein.<br />
                  3. <strong>Create App &amp; Callback URL:</strong> Console &gt; App Management &gt; Create App par click karein. Apna App Name, description, aur exact Callback URL enter karein: <code>{configuredCallbackUrl}</code><br />
                  4. <strong>App Key &amp; Secret Hasil Karein:</strong> Daraz review aur approval ke baad aapko <strong>App Key (Client ID)</strong> aur <strong>App Secret</strong> mil jayega.<br />
                  5. <strong>Save App Credentials:</strong> Store Connections mein Daraz select karein, Mode ko <em>Live Mode</em> par set karein, aur apna App Key aur App Secret save karein (Access Token aur Refresh Token khali chor dein).<br />
                  6. <strong>Authorize with Daraz:</strong> Store card par <em>Authorize with Daraz</em> click karein. Popup mein official Daraz authorization page (<code>https://api.daraz.pk/oauth/authorize</code>) khulega. Seller account se approve karte hi backend callback (<code>/api/daraz/oauth/callback</code>) automatic state verify kar ke <code>/auth/token/create</code> se <strong>Access Token</strong> aur <strong>Refresh Token</strong> exchange karega aur encrypted vault mein save kar dega. Baad mein token expire hone par <em>Refresh Token</em> (<code>/auth/token/refresh</code>) use karein.<br />
                  7. <strong>Verify Connection:</strong> Authorization complete hone ke baad store card par <em>Test Connection</em> click karein.
                </p>
              </div>

              <div className="space-y-2">
                <h3 className="font-semibold text-sm text-slate-900">3. Shopify Admin API</h3>
                <p>
                  1. Log in to your Shopify Admin store dashboard.<br />
                  2. Navigate to Settings &gt; Apps and sales channels &gt; Develop apps.<br />
                  3. Create a custom app named &quot;Multi-Store AI Agent&quot;.<br />
                  4. Configure Admin API scopes: <code>read_products</code>, <code>write_products</code>, <code>read_inventory</code>, <code>write_inventory</code>.<br />
                  5. Install the app and copy your Admin API Access Token (starting with <code>shpat_</code>).<br />
                  6. Paste the Access Token into Store Connections.
                </p>
              </div>

              <div className="space-y-2">
                <h3 className="font-semibold text-sm text-slate-900">4. WooCommerce REST API v3</h3>
                <p>
                  1. Log in to your WordPress / WooCommerce dashboard.<br />
                  2. Go to WooCommerce &gt; Settings &gt; Advanced &gt; REST API.<br />
                  3. Click &quot;Add Key&quot; with Administrator permissions and Read/Write access.<br />
                  4. Generate the key and copy the <strong>Consumer Key</strong> and <strong>Consumer Secret</strong>.<br />
                  5. Enter your WooCommerce REST base URL (e.g., <code>https://your-site.com/wp-json/wc/v3</code>) and keys.
                </p>
              </div>

              <div className="space-y-2">
                <h3 className="font-semibold text-sm text-slate-900">5. Store Disconnection & Deletion</h3>
                <p>
                  • <strong>Disconnect:</strong> Instantly wipes the encrypted secrets from the server vault while keeping the store card.<br />
                  • <strong>Delete:</strong> Permanently removes the store record from Firestore and wipes encrypted credentials from the vault.
                </p>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-200 flex items-center justify-between gap-3">
              <a
                href={buildApiUrl('/api/docs/user-guide.pdf')}
                download="Multi-Store-AI-Agent-User-Guide.pdf"
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors"
              >
                <FileText className="w-4 h-4" />
                <span>Download Official PDF Manual</span>
              </a>
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Close Guide
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal for Delete and Disconnect (eliminates sandboxed iframe window.confirm blocking) */}
      {confirmAction && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl">
            <div className="flex items-start gap-3">
              <div
                className={`p-2.5 rounded-full shrink-0 ${
                  confirmAction.type === 'delete'
                    ? 'bg-red-50 text-red-600'
                    : 'bg-amber-50 text-amber-600'
                }`}
              >
                {confirmAction.type === 'delete' ? (
                  <Trash2 className="w-5 h-5" />
                ) : (
                  <Unplug className="w-5 h-5" />
                )}
              </div>
              <div className="min-w-0">
                <h3 className="font-display text-base font-semibold text-slate-900">
                  {confirmAction.type === 'delete'
                    ? 'Delete Store Connection'
                    : 'Disconnect Store'}
                </h3>
                <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                  {confirmAction.type === 'delete'
                    ? `Are you sure you want to permanently delete "${confirmAction.store.displayName}"? This will remove the store record from your catalog and clean up any encrypted credentials in the vault.`
                    : `Are you sure you want to disconnect "${confirmAction.store.displayName}"? This will wipe all encrypted API secrets and OAuth tokens from the backend vault while retaining the store in disconnected status.`}
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={actionProcessing}
                onClick={() => setConfirmAction(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={actionProcessing}
                onClick={() => {
                  if (confirmAction.type === 'delete') {
                    void executeDeleteStore(confirmAction.store);
                  } else {
                    void executeDisconnectStore(confirmAction.store);
                  }
                }}
                className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white rounded-lg cursor-pointer disabled:opacity-50 ${
                  confirmAction.type === 'delete'
                    ? 'bg-red-600 hover:bg-red-700'
                    : 'bg-amber-600 hover:bg-amber-700'
                }`}
              >
                {actionProcessing && (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>
                  {actionProcessing
                    ? confirmAction.type === 'delete'
                      ? 'Deleting...'
                      : 'Disconnecting...'
                    : confirmAction.type === 'delete'
                      ? 'Delete Store'
                      : 'Disconnect'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

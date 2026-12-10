import {
  Check,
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
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import {
  createStoreDocument,
  deleteStoreDocument,
  logActivity,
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

export function StoreConnectionsView({ stores }: StoreConnectionsViewProps) {
  const { user } = useAuth();
  const [definitions, setDefinitions] = useState<AdapterDefinition[]>([]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [editingStore, setEditingStore] = useState<StoreConnection | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'info'; message: string } | null>(null);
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

  useEffect(() => {
    fetch('/api/adapters/definitions')
      .then((r) => r.json())
      .then((d: { adapters?: AdapterDefinition[] }) => {
        if (Array.isArray(d.adapters)) setDefinitions(d.adapters);
      })
      .catch(() => {
        // Fallback metadata
      });
  }, []);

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
    setShowAddModal(true);
  };

  const handleSaveStore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || saving) return;
    setSaving(true);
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

      let credStatus: StoreCredentialStatus | null = null;
      if (hasSecretInput || !editingStore) {
        credStatus = await apiRequest<StoreCredentialStatus>(
          `/api/stores/${encodeURIComponent(storeId)}/credentials`,
          {
            method: 'PUT',
            body: {
              appSecret: appSecret.trim() || undefined,
              accessToken: accessToken.trim() || undefined,
              refreshToken: refreshToken.trim() || undefined,
              customHeaderName: customHeaderName.trim() || undefined,
              customHeaderValue: customHeaderValue.trim() || undefined,
              mergeExisting: Boolean(editingStore),
            },
          }
        );
      } else {
        credStatus = await apiRequest<StoreCredentialStatus>(
          `/api/stores/${encodeURIComponent(storeId)}/credentials/status`
        );
      }

      const def = definitions.find((d) => d.marketplaceType === marketplaceType);
      const nextStatus =
        mode === 'demo'
          ? 'demo'
          : credStatus.hasAccessToken || credStatus.hasAppSecret
            ? 'connected'
            : 'disconnected';

      if (editingStore) {
        await updateStoreDocument(storeId, {
          displayName: displayName.trim(),
          marketplaceType,
          apiBaseUrl: apiBaseUrl.trim(),
          appKey: appKey.trim(),
          accountIdentifier: accountIdentifier.trim(),
          mode,
          status: nextStatus,
          oauthSupported: Boolean(def?.supportsOAuth ?? (marketplaceType === 'daraz' || marketplaceType === 'shopify' || marketplaceType === 'custom')),
          oauthConnected: Boolean(credStatus.hasAccessToken),
          hasAppSecret: credStatus.hasAppSecret,
          hasAccessToken: credStatus.hasAccessToken,
          hasRefreshToken: credStatus.hasRefreshToken,
          secretFingerprint: credStatus.secretFingerprint,
        });
        await logActivity(user.uid, {
          action: 'Updated Store & Encrypted Credentials',
          entityType: 'credentials',
          entityName: displayName.trim(),
          status: mode === 'demo' ? 'demo' : 'success',
          details: `Credentials encrypted in backend vault (${credStatus.storageBackend}).`,
        });
      } else {
        await createStoreDocument(storeId, user.uid, {
          displayName: displayName.trim(),
          marketplaceType,
          apiBaseUrl: apiBaseUrl.trim(),
          appKey: appKey.trim(),
          accountIdentifier: accountIdentifier.trim(),
          mode,
          status: nextStatus,
          oauthSupported: Boolean(def?.supportsOAuth ?? (marketplaceType === 'daraz' || marketplaceType === 'shopify' || marketplaceType === 'custom')),
          oauthConnected: Boolean(credStatus.hasAccessToken),
          hasAppSecret: credStatus.hasAppSecret,
          hasAccessToken: credStatus.hasAccessToken,
          hasRefreshToken: credStatus.hasRefreshToken,
          secretFingerprint: credStatus.secretFingerprint,
          lastTestedAt: '',
          lastTestMessage: mode === 'demo' ? 'Configured in Demo Mode (mock responses enabled).' : '',
        });
        await logActivity(user.uid, {
          action: 'Connected Store Account',
          entityType: 'store',
          entityName: displayName.trim(),
          status: mode === 'demo' ? 'demo' : 'success',
          details: `Added ${marketplaceLabel(marketplaceType)} account in ${mode.toUpperCase()} mode.`,
        });
      }

      setShowAddModal(false);
      setFeedback({
        tone: 'success',
        message: `Store "${displayName.trim()}" saved. Secrets were encrypted on the backend (AES-256-GCM) with only ciphertext stored in Firestore.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to save store connection.',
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
      await updateStoreDocument(store.id, {
        status: res.status,
        lastTestedAt: testedAt,
        lastTestMessage: res.message.slice(0, 300),
      });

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
        message: err instanceof Error ? err.message : 'Connection test failed.',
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
        hasAccessToken: res.credentialStatus.hasAccessToken,
        hasRefreshToken: res.credentialStatus.hasRefreshToken,
        secretFingerprint: res.credentialStatus.secretFingerprint,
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
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Token refresh failed.',
      });
    } finally {
      setRefreshingId(null);
    }
  };

  const executeDisconnectStore = async (store: StoreConnection) => {
    if (!user) return;
    setActionProcessing(true);
    setFeedback(null);
    try {
      try {
        await apiRequest(`/api/stores/${encodeURIComponent(store.id)}/credentials`, {
          method: 'DELETE',
        });
      } catch (credErr) {
        console.warn('Backend credential wipe notice (non-fatal):', credErr);
      }
      await updateStoreDocument(store.id, {
        status: 'disconnected',
        oauthConnected: false,
        hasAppSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
        secretFingerprint: '',
        lastTestMessage: 'Store disconnected and encrypted credentials wiped from backend vault.',
      });
      await logActivity(user.uid, {
        action: 'Disconnected Store & Wiped Vault',
        entityType: 'credentials',
        entityName: store.displayName,
        status: 'warning',
        details: 'Encrypted credentials removed from server vault.',
      });
      setFeedback({
        tone: 'info',
        message: `${store.displayName} disconnected and encrypted secrets wiped from backend vault.`,
      });
      setConfirmAction(null);
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to disconnect store.',
      });
    } finally {
      setActionProcessing(false);
    }
  };

  const executeDeleteStore = async (store: StoreConnection) => {
    if (!user) return;
    setActionProcessing(true);
    setFeedback(null);
    try {
      try {
        await apiRequest(`/api/stores/${encodeURIComponent(store.id)}/credentials`, {
          method: 'DELETE',
        });
      } catch (credErr) {
        console.warn('Backend credential wipe notice (non-fatal):', credErr);
      }
      await deleteStoreDocument(store.id);
      await logActivity(user.uid, {
        action: 'Removed Store Connection',
        entityType: 'store',
        entityName: store.displayName,
        status: 'info',
        details: 'Deleted store configuration and encrypted secrets.',
      });
      setFeedback({
        tone: 'success',
        message: `Store "${store.displayName}" deleted successfully.`,
      });
      setConfirmAction(null);
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to delete store.',
      });
    } finally {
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
                    <div className="mt-0.5 font-mono text-slate-800 truncate">
                      {store.appKey || 'Not configured'}
                    </div>
                  </div>
                  <div>
                    <span className="text-slate-500">Encrypted Vault Secrets</span>
                    <div className="mt-0.5 flex items-center gap-1.5 text-slate-800">
                      <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="font-mono">
                        {store.hasAppSecret || store.hasAccessToken
                          ? `Encrypted ${store.secretFingerprint || '••••'}`
                          : 'No secrets stored'}
                      </span>
                    </div>
                  </div>
                  <div>
                    <span className="text-slate-500">OAuth / Token State</span>
                    <div className="mt-0.5 text-slate-800">
                      {store.oauthSupported
                        ? store.oauthConnected
                          ? 'Access Token Encrypted'
                          : 'OAuth Token Pending'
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
                onClick={() => setShowAddModal(false)}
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

              {currentDef?.supportsOAuth && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between gap-3 text-xs text-slate-600">
                  <span>
                    OAuth 2.0 ready: Paste your authorized Access & Refresh tokens or trigger OAuth token
                    refresh from the store card.
                  </span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                </div>
              )}

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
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
                  3. <strong>Create App:</strong> Console &gt; App Management &gt; Create App par click karein. Apna App Name, description, aur callback URL enter karein.<br />
                  4. <strong>App Key & Secret Hasil Karein:</strong> Daraz review aur approval ke baad aapko <strong>App Key (Client ID)</strong> aur <strong>App Secret</strong> mil jayega.<br />
                  5. <strong>OAuth Token Exchange:</strong> Daraz authorization URL (<code>https://auth.daraz.com/oauth/authorize?response_type=code&client_id=APP_KEY&redirect_uri=...</code>) ke zariye authorization code hasil karein. Hamara backend server /auth/token/create endpoint par HMAC-SHA256 signature signing ke sath Access Token aur Refresh Token securely generate karta hai.<br />
                  6. <strong>Platform Configuration:</strong> Store Connections mein Daraz select karein, Mode ko <em>Live Mode</em> par set karein, App Key aur Secret enter karein, aur <em>Test Connection</em> par click karein.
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
                href="/api/docs/user-guide.pdf"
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

import { AlertTriangle, CheckCircle2, Database, Lock, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import { formatErrorMessage } from '../lib/formatError';
import {
  clearActivityLogs,
  clearOwnedCollection,
  safeLogActivity,
  saveAppSettings,
} from '../services/firestoreService';
import type {
  ApplicationSettings,
  ConnectionMode,
  StoreConnection,
  VaultHealthSummary,
} from '../types/domain';
import { StatusText } from './StatusText';

interface SettingsViewProps {
  settings: ApplicationSettings | null;
  stores?: StoreConnection[];
  counts?: {
    products: number;
    listings: number;
    bulkJobs: number;
    activities: number;
  };
}

type CleanupActionId = 'activities' | 'bulkJobs' | 'listings' | 'products' | 'all';

export function SettingsView({ settings, stores = [], counts }: SettingsViewProps) {
  const { user } = useAuth();
  const [defaultCurrency, setDefaultCurrency] = useState<'PKR' | 'USD' | 'EUR' | 'GBP'>(
    settings?.defaultCurrency || 'PKR'
  );
  const [defaultIntegrationMode, setDefaultIntegrationMode] = useState<ConnectionMode>(
    settings?.defaultIntegrationMode || 'demo'
  );
  const [requireAiConfirmation, setRequireAiConfirmation] = useState<boolean>(
    settings?.requireAiConfirmation ?? true
  );
  const [requirePublishConfirmation, setRequirePublishConfirmation] = useState<boolean>(
    settings?.requirePublishConfirmation ?? true
  );

  const [vaultHealth, setVaultHealth] = useState<VaultHealthSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);
  const [confirmCleanup, setConfirmCleanup] = useState<CleanupActionId | null>(null);
  const [cleaningAction, setCleaningAction] = useState<CleanupActionId | null>(null);
  const [cleanupFeedback, setCleanupFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    if (settings) {
      setDefaultCurrency(settings.defaultCurrency);
      setDefaultIntegrationMode(settings.defaultIntegrationMode);
      setRequireAiConfirmation(settings.requireAiConfirmation);
      setRequirePublishConfirmation(settings.requirePublishConfirmation);
    }
  }, [settings]);

  useEffect(() => {
    apiRequest<VaultHealthSummary>('/api/vault/health')
      .then(setVaultHealth)
      .catch(() => {
        // Handled gracefully
      });
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      await saveAppSettings(
        user.uid,
        {
          defaultCurrency,
          defaultIntegrationMode,
          requireAiConfirmation,
          requirePublishConfirmation,
        },
        Boolean(settings)
      );
      await safeLogActivity(user.uid, {
        action: 'Updated Application Settings',
        entityType: 'credentials',
        entityName: 'Workspace Preferences',
        status: 'success',
        details: `Currency ${defaultCurrency}, default mode ${defaultIntegrationMode.toUpperCase()}.`,
      });
      setFeedback({ tone: 'success', message: 'Application settings saved to Cloud Firestore.' });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: formatErrorMessage(err, 'Failed to save application settings.'),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleCleanup = async (action: CleanupActionId) => {
    if (!user || cleaningAction) return;
    setCleaningAction(action);
    setCleanupFeedback(null);
    try {
      if (action === 'activities') {
        const count = await clearActivityLogs(user.uid);
        setCleanupFeedback({
          tone: 'success',
          message: `Permanently deleted ${count} activity log record(s) from Firestore.`,
        });
      } else if (action === 'bulkJobs') {
        const count = await clearOwnedCollection('bulkJobs', user.uid);
        setCleanupFeedback({
          tone: 'success',
          message: `Permanently deleted ${count} bulk job record(s) from Firestore.`,
        });
      } else if (action === 'listings') {
        const count = await clearOwnedCollection('listings', user.uid);
        setCleanupFeedback({
          tone: 'success',
          message: `Permanently deleted ${count} listing record(s) from Firestore.`,
        });
      } else if (action === 'products') {
        const listingsRemoved = await clearOwnedCollection('listings', user.uid);
        const productsRemoved = await clearOwnedCollection('products', user.uid);
        setCleanupFeedback({
          tone: 'success',
          message: `Permanently deleted ${productsRemoved} product(s) and ${listingsRemoved} linked listing(s) from Firestore.`,
        });
      } else if (action === 'all') {
        for (const store of stores) {
          await apiRequest(`/api/stores/${encodeURIComponent(store.id)}/credentials`, {
            method: 'DELETE',
          });
        }
        const storesRemoved = await clearOwnedCollection('stores', user.uid);
        const listingsRemoved = await clearOwnedCollection('listings', user.uid);
        const productsRemoved = await clearOwnedCollection('products', user.uid);
        const jobsRemoved = await clearOwnedCollection('bulkJobs', user.uid);
        const logsRemoved = await clearActivityLogs(user.uid);
        setCleanupFeedback({
          tone: 'success',
          message: `Workspace cleared: ${storesRemoved} store(s), ${productsRemoved} product(s), ${listingsRemoved} listing(s), ${jobsRemoved} bulk job(s), and ${logsRemoved} activity log(s) deleted permanently.`,
        });
      }
      setConfirmCleanup(null);
    } catch (err) {
      setCleanupFeedback({
        tone: 'error',
        message: formatErrorMessage(err, 'Failed to clear workspace data from the database.'),
      });
    } finally {
      setCleaningAction(null);
    }
  };

  const cleanupRows: Array<{
    id: CleanupActionId;
    title: string;
    description: string;
    buttonLabel: string;
    countLabel?: string;
    danger?: boolean;
  }> = [
    {
      id: 'activities',
      title: 'Clear Activity Logs',
      description: 'Permanently delete all Recent Activities records for your account.',
      buttonLabel: 'Clear Activity Logs',
      countLabel: counts ? `${counts.activities} records` : undefined,
    },
    {
      id: 'bulkJobs',
      title: 'Clear Bulk Jobs',
      description: 'Permanently delete all bulk import and queue batch history.',
      buttonLabel: 'Clear Bulk Jobs',
      countLabel: counts ? `${counts.bulkJobs} records` : undefined,
    },
    {
      id: 'listings',
      title: 'Clear All Listings',
      description: 'Delete all draft, failed, demo, and published listing records from Firestore (does not unpublish live marketplace items).',
      buttonLabel: 'Clear All Listings',
      countLabel: counts ? `${counts.listings} records` : undefined,
    },
    {
      id: 'products',
      title: 'Clear All Products',
      description: 'Delete every product in your Universal Catalog along with all linked listing records.',
      buttonLabel: 'Clear All Products',
      countLabel: counts ? `${counts.products} products` : undefined,
    },
    {
      id: 'all',
      title: 'Clear All Workspace Data',
      description: 'Wipes encrypted store credentials from the vault and deletes all stores, products, listings, bulk jobs, and activity logs. Account profile and preferences stay intact.',
      buttonLabel: 'Clear All Workspace Data',
      countLabel: `${stores.length} stores`,
      danger: true,
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
          Application Settings & Vault Architecture
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Configure your user-isolated listing preferences and inspect backend encryption status.
        </p>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-lg border text-xs ${
            feedback.tone === 'error'
              ? 'bg-red-50 border-red-200 text-red-800'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          {feedback.message}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Workspace Preferences
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Stored per authenticated user in Firestore (<span className="font-mono">appSettings/{user?.uid}</span>).
          </p>

          <form onSubmit={(e) => void handleSave(e)} className="mt-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Default Catalog Currency
                </label>
                <select
                  value={defaultCurrency}
                  onChange={(e) => setDefaultCurrency(e.target.value as 'PKR' | 'USD' | 'EUR' | 'GBP')}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="PKR">PKR (Pakistani Rupee)</option>
                  <option value="USD">USD (US Dollar)</option>
                  <option value="EUR">EUR (Euro)</option>
                  <option value="GBP">GBP (British Pound)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Default Store Integration Mode
                </label>
                <select
                  value={defaultIntegrationMode}
                  onChange={(e) => setDefaultIntegrationMode(e.target.value as ConnectionMode)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="demo">Demo Mode (Mock Simulation)</option>
                  <option value="live">Live Mode (Production API)</option>
                </select>
              </div>
            </div>

            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                checked={requireAiConfirmation}
                onChange={(e) => setRequireAiConfirmation(e.target.checked)}
                className="mt-0.5 rounded border-slate-300"
              />
              <div>
                <div className="text-xs font-medium text-slate-900">
                  Require confirmation for AI missing specifications
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Shows a verification reminder for AI-generated drafts; publishing to marketplaces
                  still enforces required fields and explicit confirmation.
                </div>
              </div>
            </label>

            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                checked={requirePublishConfirmation}
                onChange={(e) => setRequirePublishConfirmation(e.target.checked)}
                className="mt-0.5 rounded border-slate-300"
              />
              <div>
                <div className="text-xs font-medium text-slate-900">
                  Require explicit review before marketplace publishing
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Enforces category and attribute validation review before submitting listings.
                </div>
              </div>
            </label>

            <div className="pt-2 flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? 'Saving...' : 'Save Preferences'}</span>
              </button>
            </div>
          </form>
        </section>

        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-slate-900">
              Backend Credential Vault
            </h2>
            <Lock className="w-4 h-4 text-blue-600" />
          </div>

          {vaultHealth ? (
            <div className="space-y-3 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Cipher Algorithm</span>
                  <span className="font-mono font-medium text-slate-900 uppercase">
                    {vaultHealth.algorithm}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Storage Provider</span>
                  <span className="font-mono font-medium text-slate-900">
                    {vaultHealth.storageBackend}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">GCP Secret Manager</span>
                  <StatusText
                    tone={vaultHealth.gcpSecretManagerEnabled ? 'info' : 'neutral'}
                    label={vaultHealth.gcpSecretManagerEnabled ? 'Enabled' : 'Disabled (AES-256-GCM Active)'}
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Master Key Status</span>
                  <StatusText
                    tone={vaultHealth.masterKeyConfigured ? 'success' : 'warning'}
                    label={
                      vaultHealth.masterKeyConfigured
                        ? 'Loaded from Backend Env'
                        : 'Dev Fallback Active'
                    }
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Key Format / Mode</span>
                  <span className="font-mono text-slate-800">
                    {vaultHealth.keyFormat} ({vaultHealth.environment})
                  </span>
                </div>
                {vaultHealth.mediaStorage && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Media Storage</span>
                    <span className="font-mono text-slate-800">
                      {vaultHealth.mediaStorage.backend === 'gcs'
                        ? 'gcs (persistent)'
                        : 'local (ephemeral on Cloud Run)'}
                    </span>
                  </div>
                )}
              </div>

              {vaultHealth.mediaStorage?.warning && (
                <div className="p-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 leading-relaxed">
                  {vaultHealth.mediaStorage.warning}
                </div>
              )}

              <p className="text-slate-600 leading-relaxed">{vaultHealth.validationMessage}</p>

              <div className="pt-2 border-t border-slate-100 space-y-2 text-slate-600">
                <div className="flex items-start gap-2">
                  <Database className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                  <span>
                    Only encrypted <span className="font-mono">AES-256-GCM</span> ciphertext is stored in
                    Firestore (<span className="font-mono">encryptedCredentials</span>).
                  </span>
                </div>
                <div className="flex items-start gap-2">
                  <ShieldCheck className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                  <span>
                    Set <span className="font-mono">CREDENTIAL_VAULT_MASTER_KEY</span> in your Cloud Run
                    service Variables &amp; Secrets (for production deployment) or in a gitignored{' '}
                    <span className="font-mono">.env</span> / <span className="font-mono">.env.local</span>{' '}
                    file locally. Safe to continue building in Demo Mode while unconfigured.
                  </span>
                </div>
                <div className="flex items-start gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                  <span>
                    To switch to Google Cloud Secret Manager later, set{' '}
                    <span className="font-mono">GCP_SECRET_MANAGER_ENABLED=true</span> and{' '}
                    <span className="font-mono">GCP_PROJECT_ID</span> in backend environment variables.
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-500">Loading vault status...</p>
          )}
        </section>
      </div>

      {/* Workspace Data & Database Cleanup */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600" />
              <span>Workspace Data &amp; Database Cleanup</span>
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Permanently remove records from Cloud Firestore for your signed-in account. Deleted items cannot be recovered.
            </p>
          </div>
        </div>

        {cleanupFeedback && (
          <div
            className={`p-3 rounded-lg border text-xs ${
              cleanupFeedback.tone === 'error'
                ? 'bg-red-50 border-red-200 text-red-800'
                : 'bg-emerald-50 border-emerald-200 text-emerald-800'
            }`}
          >
            {cleanupFeedback.message}
          </div>
        )}

        <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
          {cleanupRows.map((row) => (
            <div
              key={row.id}
              className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                row.danger ? 'bg-red-50/40' : ''
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                  <span>{row.title}</span>
                  {row.countLabel && (
                    <span className="font-normal text-slate-500 tabular-nums">({row.countLabel})</span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-slate-600 leading-relaxed">{row.description}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {confirmCleanup === row.id ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCleanup(row.id)}
                      disabled={cleaningAction !== null}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{cleaningAction === row.id ? 'Deleting...' : 'Confirm Delete'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmCleanup(null)}
                      disabled={cleaningAction !== null}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap cursor-pointer"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmCleanup(row.id);
                      setCleanupFeedback(null);
                    }}
                    disabled={cleaningAction !== null}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap cursor-pointer disabled:opacity-60 ${
                      row.danger
                        ? 'text-white bg-red-600 hover:bg-red-700'
                        : 'text-red-700 bg-white border border-red-200 hover:bg-red-50'
                    }`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{row.buttonLabel}</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

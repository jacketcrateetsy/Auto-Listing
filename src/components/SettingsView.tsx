import { CheckCircle2, Database, Lock, Save, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import { logActivity, saveAppSettings } from '../services/firestoreService';
import type { ApplicationSettings, ConnectionMode, VaultHealthSummary } from '../types/domain';
import { StatusText } from './StatusText';

interface SettingsViewProps {
  settings: ApplicationSettings | null;
}

export function SettingsView({ settings }: SettingsViewProps) {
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
      await logActivity(user.uid, {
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
        message: err instanceof Error ? err.message : 'Failed to save application settings.',
      });
    } finally {
      setSaving(false);
    }
  };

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
                  Prevents saving AI-generated products until unverified materials or specs are confirmed.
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
    </div>
  );
}

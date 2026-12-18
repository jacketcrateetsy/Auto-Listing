import {
  ArrowRight,
  Database,
  FileSpreadsheet,
  Package,
  Plus,
  Send,
  Sparkles,
  Store,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { formatErrorMessage } from '../lib/formatError';
import {
  clearActivityLogs,
  createProductDocument,
  createStoreDocument,
  deleteActivityDocument,
  safeLogActivity,
} from '../services/firestoreService';
import type {
  ActivityLog,
  MarketplaceListing,
  StoreConnection,
  UniversalProduct,
} from '../types/domain';
import { StatusText } from './StatusText';

export type WorkspaceTab =
  | 'dashboard'
  | 'stores'
  | 'ai-generator'
  | 'products'
  | 'listing-workflow'
  | 'bulk-listing'
  | 'settings';

interface DashboardViewProps {
  stores: StoreConnection[];
  products: UniversalProduct[];
  listings: MarketplaceListing[];
  activities: ActivityLog[];
  onNavigate: (tab: WorkspaceTab) => void;
}

function formatTimestamp(ts: unknown): string {
  if (!ts) return 'Just now';
  if (typeof ts === 'object' && ts !== null && 'toDate' in ts && typeof (ts as { toDate: () => Date }).toDate === 'function') {
    return (ts as { toDate: () => Date }).toDate().toLocaleString();
  }
  return String(ts);
}

export function DashboardView({
  stores,
  products,
  listings,
  activities,
  onNavigate,
}: DashboardViewProps) {
  const { user } = useAuth();
  const [seeding, setSeeding] = useState(false);
  const [seedMessage, setSeedMessage] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [confirmClearLogs, setConfirmClearLogs] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [deletingActivityId, setDeletingActivityId] = useState<string | null>(null);
  const [activityFeedback, setActivityFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const connectedStoresCount = stores.filter(
    (s) => s.status === 'connected' || s.status === 'demo'
  ).length;
  const draftListingsCount = listings.filter((l) => l.status === 'draft' || l.status === 'queued').length;
  const livePublishedCount = listings.filter((l) => l.status === 'published' && !l.isDemoMock).length;
  const demoPublishedCount = listings.filter((l) => l.status === 'demo_published' || l.isDemoMock).length;
  const failedListingsCount = listings.filter((l) => l.status === 'failed').length;

  const handleLoadSampleWorkspace = async () => {
    if (!user || seeding) return;
    setSeeding(true);
    setSeedMessage(null);
    try {
      const darazStoreId = `store_daraz_${Date.now().toString(36)}`;
      const shopifyStoreId = `store_shopify_${(Date.now() + 1).toString(36)}`;

      await createStoreDocument(darazStoreId, user.uid, {
        displayName: 'Daraz PK Flagship (Demo)',
        marketplaceType: 'daraz',
        apiBaseUrl: 'https://api.daraz.pk/rest',
        appKey: 'DEMO_DARAZ_APP_KEY',
        accountIdentifier: 'PK-SELLER-DEMO-01',
        mode: 'demo',
        status: 'demo',
        oauthSupported: true,
        oauthConnected: false,
        hasAppSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
        secretFingerprint: '',
        lastTestedAt: new Date().toISOString(),
        lastTestMessage: 'DEMO MODE: Ready for simulated Daraz Pakistan testing while API credentials await approval.',
      });

      await createStoreDocument(shopifyStoreId, user.uid, {
        displayName: 'Global D2C Shopify (Demo)',
        marketplaceType: 'shopify',
        apiBaseUrl: 'https://demo-merchant.myshopify.com/admin/api/2025-01',
        appKey: 'DEMO_SHOPIFY_CLIENT',
        accountIdentifier: 'demo-merchant.myshopify.com',
        mode: 'demo',
        status: 'demo',
        oauthSupported: true,
        oauthConnected: false,
        hasAppSecret: false,
        hasAccessToken: false,
        hasRefreshToken: false,
        secretFingerprint: '',
        lastTestedAt: new Date().toISOString(),
        lastTestMessage: 'DEMO MODE: Shopify adapter ready for local simulation.',
      });

      await createProductDocument(user.uid, {
        name: 'Tactile Mechanical Keyboard 75% Hot-Swappable',
        description:
          'Compact 75% mechanical keyboard with hot-swappable PCB, PBT keycaps, and detachable USB-C braided cable.',
        images: [],
        brand: 'KeyCraft',
        sku: `KC-75-${Math.floor(100 + Math.random() * 899)}`,
        price: 18500,
        currency: 'PKR',
        stockQuantity: 42,
        weight: 0.92,
        dimensions: { length: 32, width: 14, height: 4, unit: 'cm' },
        category: 'Electronics Accessories > Keyboards',
        attributes: { Layout: '75%', Connection: 'USB-C Wired', Keycaps: 'PBT' },
        variants: [
          {
            id: 'v1',
            sku: 'KC-75-BLK',
            title: 'Matte Black / Tactile Brown',
            price: 18500,
            stockQuantity: 24,
            options: { Color: 'Matte Black', Switch: 'Tactile' },
          },
        ],
        status: 'ready',
      });

      await createProductDocument(user.uid, {
        name: 'Insulated Stainless Steel Travel Tumbler 900ml',
        description:
          'Double-wall vacuum insulated tumbler with leak-resistant lid and powder-coated exterior finish.',
        images: [],
        brand: 'NordicSip',
        sku: `NS-900-${Math.floor(100 + Math.random() * 899)}`,
        price: 3400,
        currency: 'PKR',
        stockQuantity: 115,
        weight: 0.45,
        dimensions: { length: 24, width: 9, height: 9, unit: 'cm' },
        category: 'Home & Living > Kitchen & Dining > Drinkware',
        attributes: { Capacity: '900ml', Material: 'Stainless Steel' },
        variants: [],
        status: 'ready',
      });

      await safeLogActivity(user.uid, {
        action: 'Loaded Sample Workspace',
        entityType: 'store',
        entityName: 'Daraz PK Demo & Shopify Demo + 2 Products',
        status: 'demo',
        details: 'Initialized clearly-labeled Demo Mode store adapters and sample universal products.',
      });

      setSeedMessage({ tone: 'info', text: 'Sample Demo Mode stores and universal products added.' });
    } catch (err) {
      setSeedMessage({
        tone: 'error',
        text: formatErrorMessage(err, 'Failed to load sample data.'),
      });
    } finally {
      setSeeding(false);
    }
  };

  const handleClearAllLogs = async () => {
    if (!user || clearingLogs) return;
    setClearingLogs(true);
    setActivityFeedback(null);
    try {
      const removed = await clearActivityLogs(user.uid);
      setConfirmClearLogs(false);
      setActivityFeedback({
        tone: 'success',
        text: removed > 0 ? `Cleared ${removed} activity log(s) from the database.` : 'Activity log is already empty.',
      });
    } catch (err) {
      setActivityFeedback({
        tone: 'error',
        text: formatErrorMessage(err, 'Failed to clear activity logs.'),
      });
    } finally {
      setClearingLogs(false);
    }
  };

  const handleDeleteActivity = async (activityId: string) => {
    if (!user || deletingActivityId) return;
    setDeletingActivityId(activityId);
    setActivityFeedback(null);
    try {
      await deleteActivityDocument(activityId);
    } catch (err) {
      setActivityFeedback({
        tone: 'error',
        text: formatErrorMessage(err, 'Failed to delete activity log entry.'),
      });
    } finally {
      setDeletingActivityId(null);
    }
  };

  const stats = [
    {
      label: 'Total Products',
      value: products.length,
      sub: `${products.filter((p) => p.status === 'ready').length} ready to list`,
      action: () => onNavigate('products'),
    },
    {
      label: 'Connected Stores',
      value: connectedStoresCount,
      sub: `${stores.length} total configured`,
      action: () => onNavigate('stores'),
    },
    {
      label: 'Draft Listings',
      value: draftListingsCount,
      sub: 'Awaiting confirmation',
      action: () => onNavigate('listing-workflow'),
    },
    {
      label: 'Published Listings',
      value: livePublishedCount,
      sub: demoPublishedCount > 0 ? `+ ${demoPublishedCount} Demo simulations` : 'Live marketplace items',
      action: () => onNavigate('listing-workflow'),
    },
    {
      label: 'Failed Listings',
      value: failedListingsCount,
      sub: failedListingsCount > 0 ? 'Retry available' : 'Zero active failures',
      action: () => onNavigate('listing-workflow'),
    },
  ];

  const quickActions = [
    {
      title: 'Analyze Product Images with AI',
      description: 'Upload multiple photos and let Gemini draft factual titles, SEO copy, and missing-spec prompts.',
      icon: Sparkles,
      cta: 'Open AI Generator',
      tab: 'ai-generator' as WorkspaceTab,
    },
    {
      title: 'Connect Marketplace Store',
      description: 'Configure Daraz Pakistan (Live or Demo Mode), Shopify, WooCommerce, or Custom REST APIs.',
      icon: Store,
      cta: 'Manage Stores',
      tab: 'stores' as WorkspaceTab,
    },
    {
      title: 'Publish & Map Listing',
      description: 'Select a universal product, map marketplace category attributes, preview, and confirm publish.',
      icon: Send,
      cta: 'Start Workflow',
      tab: 'listing-workflow' as WorkspaceTab,
    },
    {
      title: 'Bulk CSV / Excel Import',
      description: 'Import spreadsheets, enrich rows with AI, queue across stores, and monitor failures.',
      icon: FileSpreadsheet,
      cta: 'Open Bulk Engine',
      tab: 'bulk-listing' as WorkspaceTab,
    },
  ];

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
            Operations Overview
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Unified multi-marketplace catalog telemetry, adapter health, and publishing status.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => void handleLoadSampleWorkspace()}
            disabled={seeding}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
          >
            <Database className="w-3.5 h-3.5" />
            <span>{seeding ? 'Loading Demo...' : 'Load Sample Demo Data'}</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('ai-generator')}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New AI Product</span>
          </button>
        </div>
      </div>

      {seedMessage && (
        <div
          className={`p-3 border rounded-lg text-xs ${
            seedMessage.tone === 'error'
              ? 'bg-red-50 border-red-200 text-red-800'
              : 'bg-blue-50 border-blue-200 text-blue-800'
          }`}
        >
          {seedMessage.text}
        </div>
      )}

      {/* KPI Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        {stats.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={item.action}
            className="text-left bg-white border border-slate-200 rounded-xl p-5 hover:border-slate-300 transition-colors cursor-pointer"
          >
            <div className="text-xs font-medium text-slate-500">{item.label}</div>
            <div className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
              {item.value}
            </div>
            <div className="mt-1 text-xs text-slate-500 truncate">{item.sub}</div>
          </button>
        ))}
      </div>

      {/* Quick Actions & Recent Activities */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6">
          <h2 className="font-display text-base font-semibold text-slate-900">Quick Actions</h2>
          <p className="mt-1 text-xs text-slate-500">
            Jump directly into catalog creation, store adapters, or bulk operations.
          </p>

          <div className="mt-5 divide-y divide-slate-100">
            {quickActions.map((action) => {
              const Icon = action.icon;
              return (
                <div key={action.title} className="py-4 first:pt-0 last:pb-0 flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0 mt-0.5">
                      <Icon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm font-medium text-slate-900">{action.title}</h3>
                      <p className="mt-0.5 text-xs text-slate-500 leading-relaxed">{action.description}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate(action.tab)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 hover:bg-blue-50 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <span>{action.cta}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">Recent Activities</h2>
              <p className="mt-1 text-xs text-slate-500">
                Real-time log of store tests, AI analyses, credential updates, and listing submissions.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-xs text-slate-500 tabular-nums whitespace-nowrap">
                {activities.length} events
              </span>
              {activities.length > 0 && !confirmClearLogs && (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmClearLogs(true);
                    setActivityFeedback(null);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 whitespace-nowrap cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Clear Logs</span>
                </button>
              )}
              {confirmClearLogs && (
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleClearAllLogs()}
                    disabled={clearingLogs}
                    className="px-2.5 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-60 rounded-md whitespace-nowrap cursor-pointer"
                  >
                    {clearingLogs ? 'Clearing...' : 'Confirm Clear'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearLogs(false)}
                    disabled={clearingLogs}
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md whitespace-nowrap cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>

          {activityFeedback && (
            <div
              className={`mt-4 p-2.5 border rounded-lg text-xs ${
                activityFeedback.tone === 'error'
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-800'
              }`}
            >
              {activityFeedback.text}
            </div>
          )}

          {activities.length === 0 ? (
            <div className="mt-6 py-10 text-center border border-dashed border-slate-200 rounded-lg">
              <Package className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="mt-2 text-sm font-medium text-slate-700">No workspace activity recorded yet</p>
              <p className="mt-1 text-xs text-slate-500">
                Connect a store, analyze product images, or load sample Demo Mode data to get started.
              </p>
            </div>
          ) : (
            <div className="mt-5 overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                    <th className="py-2.5 pr-4">Action</th>
                    <th className="py-2.5 pr-4">Target</th>
                    <th className="py-2.5 pr-4">Outcome</th>
                    <th className="py-2.5 pr-2 text-right">Time</th>
                    <th className="py-2.5 text-right w-8" aria-label="Delete" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {activities.slice(0, 12).map((act) => (
                    <tr key={act.id} className="hover:bg-slate-50/70">
                      <td className="py-3 pr-4 font-medium text-slate-900 whitespace-nowrap">
                        {act.action}
                      </td>
                      <td className="py-3 pr-4 text-slate-600 max-w-[240px]">
                        <div className="truncate font-medium text-slate-800">{act.entityName}</div>
                        {act.details && <div className="truncate text-slate-500 mt-0.5">{act.details}</div>}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap">
                        <StatusText
                          tone={
                            act.status === 'success'
                              ? 'success'
                              : act.status === 'error'
                                ? 'error'
                                : act.status === 'warning'
                                  ? 'warning'
                                  : act.status === 'demo'
                                    ? 'demo'
                                    : 'info'
                          }
                          label={
                            act.status === 'demo'
                              ? 'Demo Mode'
                              : act.status.charAt(0).toUpperCase() + act.status.slice(1)
                          }
                        />
                      </td>
                      <td className="py-3 pr-2 text-right text-slate-500 tabular-nums whitespace-nowrap">
                        {formatTimestamp(act.createdAt)}
                      </td>
                      <td className="py-3 text-right">
                        <button
                          type="button"
                          onClick={() => void handleDeleteActivity(act.id)}
                          disabled={deletingActivityId === act.id}
                          title="Delete log entry"
                          aria-label="Delete log entry"
                          className="p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

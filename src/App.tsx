import {
  FileSpreadsheet,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  Plus,
  Send,
  Settings,
  Sparkles,
  Store,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { AiProductGeneratorView } from './components/AiProductGeneratorView';
import { AuthGate } from './components/AuthGate';
import { BulkListingView } from './components/BulkListingView';
import { DashboardView, type WorkspaceTab } from './components/DashboardView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ListingWorkflowView } from './components/ListingWorkflowView';
import { ProductsView } from './components/ProductsView';
import { SettingsView } from './components/SettingsView';
import { StoreConnectionsView } from './components/StoreConnectionsView';
import { AuthProvider, useAuth } from './context/AuthContext';
import { subscribeAppSettings, subscribeOwnedCollection } from './services/firestoreService';
import type {
  ActivityLog,
  ApplicationSettings,
  BulkListingJob,
  MarketplaceListing,
  StoreConnection,
  UniversalProduct,
} from './types/domain';

const NAV_ITEMS: Array<{
  id: WorkspaceTab;
  label: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'stores', label: 'Store Connections', icon: Store },
  { id: 'ai-generator', label: 'AI Product Generator', icon: Sparkles },
  { id: 'products', label: 'Universal Catalog', icon: Package },
  { id: 'listing-workflow', label: 'Listing Workflow', icon: Send },
  { id: 'bulk-listing', label: 'Bulk Listing', icon: FileSpreadsheet },
  { id: 'settings', label: 'Settings & Vault', icon: Settings },
];

function WorkspaceShell() {
  const { user, authReady, logout } = useAuth();
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [listingProductId, setListingProductId] = useState<string | null>(null);
  const [generatorProductId, setGeneratorProductId] = useState<string | null>(null);

  const [stores, setStores] = useState<StoreConnection[]>([]);
  const [products, setProducts] = useState<UniversalProduct[]>([]);
  const [listings, setListings] = useState<MarketplaceListing[]>([]);
  const [bulkJobs, setBulkJobs] = useState<BulkListingJob[]>([]);
  const [activities, setActivities] = useState<ActivityLog[]>([]);
  const [appSettings, setAppSettings] = useState<ApplicationSettings | null>(null);

  const uid = user?.uid;
  const isVerified = Boolean(user?.email && user?.emailVerified);

  useEffect(() => {
    if (!authReady || !uid || !isVerified) {
      setStores([]);
      setProducts([]);
      setListings([]);
      setBulkJobs([]);
      setActivities([]);
      setAppSettings(null);
      return;
    }

    const unsubStores = subscribeOwnedCollection<StoreConnection>('stores', uid, setStores, 100);
    const unsubProducts = subscribeOwnedCollection<UniversalProduct>('products', uid, setProducts, 100);
    const unsubListings = subscribeOwnedCollection<MarketplaceListing>('listings', uid, setListings, 100);
    const unsubBulk = subscribeOwnedCollection<BulkListingJob>('bulkJobs', uid, setBulkJobs, 50);
    const unsubActivities = subscribeOwnedCollection<ActivityLog>('activities', uid, setActivities, 50);
    const unsubSettings = subscribeAppSettings(uid, setAppSettings);

    return () => {
      unsubStores();
      unsubProducts();
      unsubListings();
      unsubBulk();
      unsubActivities();
      unsubSettings();
    };
  }, [authReady, uid, isVerified]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center">
        <div className="text-sm text-slate-500">Initializing workspace...</div>
      </div>
    );
  }

  if (!user || !isVerified) {
    return <AuthGate unverifiedEmail={user ? user.email || '' : undefined} />;
  }

  const activeItem = NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];

  const handleNavigate = (tab: WorkspaceTab) => {
    setActiveTab(tab);
    setMobileNavOpen(false);
  };

  const handleStartListingFromProduct = (productId: string) => {
    setListingProductId(productId);
    setActiveTab('listing-workflow');
    setMobileNavOpen(false);
  };

  const handleEditProductInGenerator = (productId: string) => {
    setGeneratorProductId(productId);
    setActiveTab('ai-generator');
    setMobileNavOpen(false);
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 bg-white border-r border-slate-200">
        <div className="h-16 px-5 flex items-center gap-2.5 border-b border-slate-200">
          <div className="w-8 h-8 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0">
            <Layers className="w-4 h-4" />
          </div>
          <span className="font-display text-sm font-bold text-slate-900 tracking-tight truncate">
            Multi-Store AI Agent
          </span>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavigate(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-blue-50 text-blue-700'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-900 truncate">
                {user.displayName || 'Operator'}
              </div>
              <div className="text-xs text-slate-500 truncate">{user.email}</div>
            </div>
            <button
              type="button"
              onClick={() => void logout()}
              title="Sign Out"
              className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg cursor-pointer shrink-0"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative w-64 max-w-xs bg-white h-full flex flex-col border-r border-slate-200 z-10">
            <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200">
              <span className="font-display text-sm font-bold text-slate-900">
                Multi-Store AI Agent
              </span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="p-1 text-slate-500 hover:text-slate-900"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 px-3 py-4 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNavigate(item.id)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-lg ${
                      active ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200">
              <button
                type="button"
                onClick={() => void logout()}
                className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign Out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-8 flex items-center justify-between gap-8 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 text-slate-600 hover:text-slate-900 rounded-lg"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-xs text-slate-500 whitespace-nowrap truncate">
              <span>Workspace</span>
              <span aria-hidden="true">/</span>
              <span className="font-medium text-slate-900">{activeItem.label}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => handleNavigate('ai-generator')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>AI Listing Draft</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-8 max-w-[1400px] w-full mx-auto">
          {activeTab === 'dashboard' && (
            <DashboardView
              stores={stores}
              products={products}
              listings={listings}
              activities={activities}
              onNavigate={handleNavigate}
            />
          )}
          {activeTab === 'stores' && <StoreConnectionsView stores={stores} />}
          {activeTab === 'ai-generator' && (
            <AiProductGeneratorView
              stores={stores}
              products={products}
              editingProductId={generatorProductId}
              onSelectEditingProduct={setGeneratorProductId}
              onSavedToCatalog={handleNavigate}
              onOpenListingWorkflow={handleStartListingFromProduct}
            />
          )}
          {activeTab === 'products' && (
            <ProductsView
              products={products}
              onStartListing={handleStartListingFromProduct}
              onEditInGenerator={handleEditProductInGenerator}
            />
          )}
          {activeTab === 'listing-workflow' && (
            <ListingWorkflowView
              products={products}
              stores={stores}
              listings={listings}
              initialProductId={listingProductId}
            />
          )}
          {activeTab === 'bulk-listing' && (
            <BulkListingView stores={stores} products={products} bulkJobs={bulkJobs} />
          )}
          {activeTab === 'settings' && (
            <SettingsView
              settings={appSettings}
              stores={stores}
              counts={{
                products: products.length,
                listings: listings.length,
                bulkJobs: bulkJobs.length,
                activities: activities.length,
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <WorkspaceShell />
      </AuthProvider>
    </ErrorBoundary>
  );
}

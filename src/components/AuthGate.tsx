import { Layers, Lock, LogOut, ShieldAlert, ShieldCheck, Sparkles, Store } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export function AuthGate({ unverifiedEmail }: { unverifiedEmail?: string }) {
  const { signInWithGoogle, signingIn, authError, logout } = useAuth();

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col justify-center px-6 py-12">
      <div className="max-w-4xl w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-8 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2.5 text-slate-900">
              <div className="w-9 h-9 rounded-lg bg-blue-600 text-white flex items-center justify-center">
                <Layers className="w-5 h-5" />
              </div>
              <span className="font-display text-lg font-bold tracking-tight">
                Multi-Store AI Listing Agent
              </span>
            </div>

            <h1 className="mt-6 font-display text-3xl font-bold tracking-tight text-slate-900 text-balance">
              Universal product intelligence across every marketplace adapter.
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-slate-600 max-w-xl">
              Analyze product photography with Gemini AI without invented specifications, maintain a
              marketplace-independent catalog, and publish safely to Daraz Pakistan, Shopify,
              WooCommerce, or custom REST marketplaces.
            </p>

            <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-4 pt-6 border-t border-slate-100">
              <div className="flex items-start gap-2.5">
                <Store className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-medium text-slate-900">Modular Adapters</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Separate adapters for Daraz, Shopify, WooCommerce, and custom APIs with Demo Mode.
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <Lock className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-medium text-slate-900">Encrypted Backend Vault</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    AES-256-GCM server-side credential storage. Zero plain-text secrets in Firestore.
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <Sparkles className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-medium text-slate-900">Factual AI Drafting</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Extracts visible features and prompts confirmation for unverified specifications.
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-medium text-slate-900">Confirmation Gates</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Category mapping, field validation, and explicit confirmation before publishing.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-8 flex flex-col justify-center">
          {unverifiedEmail !== undefined ? (
            <>
              <div className="w-10 h-10 rounded-lg bg-amber-50 border border-amber-200 text-amber-600 flex items-center justify-center mb-4">
                <ShieldAlert className="w-5 h-5" />
              </div>
              <h2 className="font-display text-xl font-semibold text-slate-900">
                Verified email required
              </h2>
              <p className="mt-2 text-sm text-slate-600 leading-relaxed">
                {unverifiedEmail
                  ? `Your account (${unverifiedEmail}) does not have a verified email address.`
                  : 'Your signed-in account does not have a verified email address.'}{' '}
                To keep frontend, Firestore rules, and backend credential vault policies aligned,
                only verified email accounts can access this workspace.
              </p>
              <button
                type="button"
                onClick={() => void logout()}
                className="mt-6 w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign Out</span>
              </button>
            </>
          ) : (
            <>
              <h2 className="font-display text-xl font-semibold text-slate-900">Sign in to Workspace</h2>
              <p className="mt-2 text-sm text-slate-600">
                Authenticate with your Google account to isolate your stores, universal catalog, and
                encrypted marketplace credentials.
              </p>

              {authError && (
                <div className="mt-4 p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
                  {authError}
                </div>
              )}

              <button
                type="button"
                onClick={() => void signInWithGoogle()}
                disabled={signingIn}
                className="mt-6 w-full inline-flex items-center justify-center gap-2.5 px-4 py-2.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
              >
                <span>{signingIn ? 'Signing in...' : 'Continue with Google'}</span>
              </button>

              <p className="mt-4 text-xs text-slate-500 leading-relaxed">
                Protected by Firebase Authentication (verified email required) and strict
                owner-scoped Firestore rules.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  Play,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { useState } from 'react';
import { readSheet } from 'read-excel-file/browser';
import { useAuth } from '../context/AuthContext';
import { apiRequest } from '../lib/apiClient';
import { formatErrorMessage } from '../lib/formatError';
import {
  clearOwnedCollection,
  createBulkJobDocument,
  createListingDocument,
  createProductDocument,
  deleteBulkJobDocument,
  safeLogActivity,
  updateBulkJobDocument,
  updateListingDocument,
} from '../services/firestoreService';
import type {
  BulkListingFailure,
  BulkListingJob,
  StoreConnection,
  UniversalProduct,
} from '../types/domain';
import { marketplaceLabel, StatusText } from './StatusText';

interface ImportedRow {
  sku: string;
  name: string;
  brand: string;
  category: string;
  price: number;
  currency: string;
  stockQuantity: number;
  weight: number;
  description: string;
  aiEnriched?: boolean;
  keyFeatures?: string[];
  searchKeywords?: string[];
}

interface BulkListingViewProps {
  stores: StoreConnection[];
  products: UniversalProduct[];
  bulkJobs: BulkListingJob[];
}

export function BulkListingView({ stores, products, bulkJobs }: BulkListingViewProps) {
  const { user } = useAuth();
  const [importedRows, setImportedRows] = useState<ImportedRow[]>([]);
  const [selectedExistingIds, setSelectedExistingIds] = useState<string[]>([]);
  const [selectedStoreIds, setSelectedStoreIds] = useState<string[]>([]);
  const [jobName, setJobName] = useState(`Bulk Batch ${new Date().toLocaleDateString()}`);
  const [enriching, setEnriching] = useState(false);
  const [runningQueue, setRunningQueue] = useState(false);
  const [confirmedBulk, setConfirmedBulk] = useState(false);
  const [queueProgress, setQueueProgress] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'info'; message: string } | null>(null);
  const [confirmDeleteJobId, setConfirmDeleteJobId] = useState<string | null>(null);
  const [deletingJobId, setDeletingJobId] = useState<string | null>(null);
  const [confirmClearJobs, setConfirmClearJobs] = useState(false);
  const [clearingJobs, setClearingJobs] = useState(false);

  const parseCsvText = (text: string): string[][] => {
    const clean = text.replace(/^\uFEFF/, '');
    const rows: string[][] = [];
    let currentRow: string[] = [];
    let currentCell = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            currentCell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          currentCell += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        currentRow.push(currentCell);
        currentCell = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && clean[i + 1] === '\n') i++;
        currentRow.push(currentCell);
        if (currentRow.some((cell) => cell.trim() !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentCell = '';
      } else {
        currentCell += ch;
      }
    }
    if (currentCell.length > 0 || currentRow.length > 0) {
      currentRow.push(currentCell);
      if (currentRow.some((cell) => cell.trim() !== '')) {
        rows.push(currentRow);
      }
    }
    return rows;
  };

  const rowsToRecordList = (grid: unknown[][]): Array<Record<string, unknown>> => {
    if (grid.length < 2) return [];
    const headers = grid[0].map((h) => String(h ?? '').trim());
    const result: Array<Record<string, unknown>> = [];
    const blockedKeys = new Set(['__proto__', 'constructor', 'prototype']);
    for (let r = 1; r < grid.length; r++) {
      const rowValues = grid[r];
      if (!rowValues || rowValues.every((v) => v === null || v === undefined || String(v).trim() === '')) {
        continue;
      }
      const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (let c = 0; c < headers.length; c++) {
        const key = headers[c];
        if (!key || blockedKeys.has(key)) continue;
        record[key] = rowValues[c] ?? '';
      }
      result.push(record);
    }
    return result;
  };

  const handleFileImport = async (file: File | null) => {
    if (!file) return;
    setFeedback(null);
    try {
      if (file.size > 5 * 1024 * 1024) {
        throw new Error('Spreadsheet exceeds the 5 MB upload limit.');
      }

      const lowerName = file.name.toLowerCase();
      let grid: unknown[][];
      if (lowerName.endsWith('.csv')) {
        const text = await file.text();
        grid = parseCsvText(text);
      } else if (lowerName.endsWith('.xlsx')) {
        grid = await readSheet(file);
      } else {
        throw new Error('Unsupported format. Please upload a .csv or .xlsx file.');
      }

      const rows = rowsToRecordList(grid);
      if (rows.length === 0) throw new Error('Spreadsheet contains no product rows.');

      const parsed: ImportedRow[] = rows.slice(0, 100).map((r, idx) => ({
        sku: String(r.sku ?? r.SKU ?? `IMP-${Date.now().toString(36)}-${idx + 1}`).trim(),
        name: String(r.name ?? r.title ?? r.Name ?? r.Title ?? `Imported Product ${idx + 1}`).trim(),
        brand: String(r.brand ?? r.Brand ?? '').trim(),
        category: String(r.category ?? r.Category ?? 'General Catalog').trim(),
        price: Math.max(0, Number(r.price ?? r.Price ?? 0) || 0),
        currency: String(r.currency ?? r.Currency ?? 'PKR').trim() || 'PKR',
        stockQuantity: Math.max(0, Math.floor(Number(r.stock ?? r.stockQuantity ?? r.Stock ?? 10) || 0)),
        weight: Math.max(0, Number(r.weight ?? r.Weight ?? 0.5) || 0.5),
        description: String(r.description ?? r.Description ?? '').trim(),
      }));

      setImportedRows(parsed);
      setFeedback({
        tone: 'info',
        message: `Parsed ${parsed.length} product rows from "${file.name}".`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to parse CSV/Excel file.',
      });
    }
  };

  const handleDownloadTemplate = () => {
    const csv = [
      'sku,name,brand,category,price,currency,stockQuantity,weight,description',
      'BLK-101,Wireless ANC Earbuds Pro,SoundWave,Wireless Earbuds & Audio,6999,PKR,45,0.2,Compact wireless earbuds with USB-C charging case.',
      'BLK-102,Ceramic Pour-Over Coffee Dripper,BrewHaus,Home & Kitchen,2450,PKR,30,0.6,Glazed ceramic V60 coffee dripper for 1-4 cups.',
    ].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'multi-store-bulk-import-template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleBulkAiEnrich = async () => {
    if (!user || importedRows.length === 0 || enriching) return;
    const maxBatch = 20;
    if (importedRows.length > maxBatch) {
      setFeedback({
        tone: 'error',
        message: `Bulk AI enrichment accepts at most ${maxBatch} rows per request (currently ${importedRows.length}). Split your spreadsheet into smaller batches before enriching.`,
      });
      return;
    }
    setEnriching(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        results: Array<{
          ok?: boolean;
          sku: string;
          title?: string;
          seoDescription?: string;
          keyFeatures?: string[];
          searchKeywords?: string[];
          suggestedCategory?: string;
          error?: string;
        }>;
        summary?: {
          total: number;
          succeeded: number;
          failed: number;
        };
      }>('/api/ai/bulk-enrich', {
        method: 'POST',
        body: {
          items: importedRows.map((r) => ({
            sku: r.sku,
            name: r.name,
            brand: r.brand,
            category: r.category,
            description: r.description,
          })),
        },
      });

      const bySku = new Map(
        res.results.filter((item) => item.ok !== false).map((item) => [item.sku, item])
      );
      const succeeded = res.summary?.succeeded ?? bySku.size;
      const failed = res.summary?.failed ?? res.results.length - succeeded;

      setImportedRows((prev) =>
        prev.map((row) => {
          const enriched = bySku.get(row.sku);
          if (!enriched) return row;
          return {
            ...row,
            name: enriched.title || row.name,
            description: enriched.seoDescription || row.description,
            category: enriched.suggestedCategory || row.category,
            keyFeatures: enriched.keyFeatures,
            searchKeywords: enriched.searchKeywords,
            aiEnriched: true,
          };
        })
      );

      await safeLogActivity(user.uid, {
        action: 'Bulk AI Catalog Enrichment',
        entityType: 'ai',
        entityName: `${res.results.length} Imported Products`,
        status: failed > 0 ? 'warning' : 'success',
        details: `${succeeded} enriched, ${failed} failed via Gemini.`,
      });

      setFeedback({
        tone: failed > 0 ? (succeeded > 0 ? 'info' : 'error') : 'success',
        message:
          failed > 0
            ? `Bulk AI enrichment completed with partial failures: ${succeeded} enriched, ${failed} failed.`
            : `Enriched ${succeeded} imported row(s) with Gemini AI.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: formatErrorMessage(err, 'Bulk AI enrichment failed.'),
      });
    } finally {
      setEnriching(false);
    }
  };

  const handleLaunchBulkQueue = async () => {
    if (!user || runningQueue || !confirmedBulk) return;
    const targetStores = stores.filter((s) => selectedStoreIds.includes(s.id));
    if (targetStores.length === 0) {
      setFeedback({ tone: 'error', message: 'Select at least one destination store.' });
      return;
    }

    const existingSelected = products.filter((p) => selectedExistingIds.includes(p.id));
    if (importedRows.length === 0 && existingSelected.length === 0) {
      setFeedback({
        tone: 'error',
        message: 'Import CSV/Excel rows or select existing products from the catalog.',
      });
      return;
    }

    setRunningQueue(true);
    setFeedback(null);

    try {
      // Save any imported rows to Universal Products first
      const batchProducts: UniversalProduct[] = [...existingSelected];
      for (const row of importedRows) {
        const newId = await createProductDocument(user.uid, {
          name: row.name,
          description: row.description,
          images: [],
          brand: row.brand,
          sku: row.sku,
          price: row.price,
          currency: row.currency,
          stockQuantity: row.stockQuantity,
          weight: row.weight,
          dimensions: { length: 15, width: 10, height: 8, unit: 'cm' },
          category: row.category,
          attributes: {},
          variants: [],
          ...(row.aiEnriched
            ? {
                aiMetadata: {
                  keyFeatures: row.keyFeatures || [],
                  searchKeywords: row.searchKeywords || [],
                  highlights: [],
                  suggestedCategory: row.category,
                  missingInfoQuestions: [],
                  missingInfoConfirmed: true,
                },
              }
            : {}),
          status: 'ready',
        });
        batchProducts.push({
          id: newId,
          ownerId: user.uid,
          name: row.name,
          description: row.description,
          images: [],
          brand: row.brand,
          sku: row.sku,
          price: row.price,
          currency: row.currency,
          stockQuantity: row.stockQuantity,
          weight: row.weight,
          dimensions: { length: 15, width: 10, height: 8, unit: 'cm' },
          category: row.category,
          attributes: {},
          variants: [],
          status: 'ready',
        });
      }

      const totalItems = batchProducts.length * targetStores.length;
      const mode = targetStores.some((s) => s.mode === 'live') ? 'live' : 'demo';

      const jobId = await createBulkJobDocument(user.uid, {
        name: jobName.trim() || 'Bulk Listing Batch',
        totalItems,
        completedItems: 0,
        failedItems: 0,
        status: 'processing',
        targetStoreIds: targetStores.map((s) => s.id),
        mode,
        failures: [],
      });

      setQueueProgress({ done: 0, total: totalItems, failed: 0 });
      let completed = 0;
      let failed = 0;
      const failures: BulkListingFailure[] = [];

      for (const prod of batchProducts) {
        for (const store of targetStores) {
          let listingId: string | null = null;
          try {
            const catRes = await apiRequest<{ categories: Array<{ id: string; name: string }> }>(
              `/api/adapters/${store.marketplaceType}/categories`,
              {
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
                  query: (prod.category || prod.name || '').slice(0, 200),
                },
              }
            );
            const matchedCat = catRes.categories[0];
            if (!matchedCat && store.mode === 'live' && store.marketplaceType === 'daraz') {
              throw new Error(
                `No matching Daraz leaf category found for "${prod.category || prod.name || 'product'}". Map a valid category in Listing Workflow.`
              );
            }
            const firstCat = matchedCat || { id: 'default', name: prod.category || 'General' };

            listingId = await createListingDocument(user.uid, {
              productId: prod.id,
              storeId: store.id,
              marketplaceType: store.marketplaceType,
              storeName: store.displayName,
              productName: prod.name,
              productSku: prod.sku,
              mappedCategoryId: firstCat.id,
              mappedCategoryName: firstCat.name,
              mappedAttributes: { brand: prod.brand || 'Generic' },
              listingTitle: prod.name,
              listingPrice: prod.price,
              listingStock: prod.stockQuantity,
              mode: store.mode,
              isDemoMock: store.mode === 'demo',
              status: 'queued',
              retryCount: 0,
              batchId: jobId,
              userConfirmed: true,
            });

            if (prod.price <= 0) {
              throw new Error('Validation blocked: Price must be greater than 0.');
            }

            const pubRes = await apiRequest<{
              ok: boolean;
              isDemoMock: boolean;
              status: 'published' | 'demo_published' | 'failed';
              externalListingId?: string;
              externalListingUrl?: string;
              message: string;
            }>(`/api/adapters/${store.marketplaceType}/publish`, {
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
                product: prod,
                mappedCategoryId: firstCat.id,
                mappedCategoryName: firstCat.name,
                mappedAttributes: { brand: prod.brand || 'Generic' },
                listingTitle: prod.name,
                listingPrice: prod.price,
                listingStock: prod.stockQuantity,
                userConfirmed: true,
              },
            });

            if (!pubRes.ok) {
              throw new Error(pubRes.message);
            }

            await updateListingDocument(listingId, {
              status: pubRes.status,
              isDemoMock: pubRes.isDemoMock,
              externalListingId: pubRes.externalListingId || '',
              externalListingUrl: pubRes.externalListingUrl || '',
              publishedAt: new Date().toISOString(),
            });
            completed += 1;
          } catch (err) {
            const errorMessage = formatErrorMessage(err, 'Bulk publish error');
            if (listingId) {
              await updateListingDocument(listingId, {
                status: 'failed',
                errorMessage,
              }).catch(() => undefined);
            }
            failed += 1;
            failures.push({
              productId: prod.id,
              productName: prod.name,
              sku: prod.sku,
              storeId: store.id,
              storeName: store.displayName,
              error: errorMessage,
            });
          }
          setQueueProgress({ done: completed + failed, total: totalItems, failed });
        }
      }

      const finalStatus =
        failed === 0 ? 'completed' : completed > 0 ? 'completed_with_errors' : 'failed';

      await updateBulkJobDocument(jobId, {
        completedItems: completed,
        failedItems: failed,
        status: finalStatus,
        failures: failures.slice(0, 50),
      });

      await safeLogActivity(user.uid, {
        action: 'Executed Bulk Listing Queue',
        entityType: 'bulk',
        entityName: jobName.trim(),
        status: failed > 0 ? 'warning' : mode === 'demo' ? 'demo' : 'success',
        details: `${completed} succeeded, ${failed} failed across ${targetStores.length} store(s).`,
      });

      setImportedRows([]);
      setSelectedExistingIds([]);
      setConfirmedBulk(false);
      setFeedback({
        tone: failed > 0 ? 'error' : 'success',
        message: `Bulk job finished: ${completed} processed, ${failed} failed.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: formatErrorMessage(err, 'Bulk listing job failed.'),
      });
    } finally {
      setRunningQueue(false);
    }
  };

  const handleDeleteBulkJob = async (job: BulkListingJob) => {
    if (!user || deletingJobId) return;
    setDeletingJobId(job.id);
    setFeedback(null);
    try {
      await deleteBulkJobDocument(job.id);
      setConfirmDeleteJobId(null);
      await safeLogActivity(user.uid, {
        action: 'Deleted Bulk Job',
        entityType: 'bulk',
        entityName: job.name,
        status: 'info',
        details: 'Removed bulk listing job record from database.',
      });
      setFeedback({ tone: 'success', message: `Deleted bulk job "${job.name}" from the database.` });
    } catch (err) {
      setFeedback({ tone: 'error', message: formatErrorMessage(err, 'Failed to delete bulk job.') });
    } finally {
      setDeletingJobId(null);
    }
  };

  const handleClearBulkJobs = async () => {
    if (!user || clearingJobs) return;
    setClearingJobs(true);
    setFeedback(null);
    try {
      const removed = await clearOwnedCollection('bulkJobs', user.uid);
      setConfirmClearJobs(false);
      setFeedback({
        tone: 'success',
        message:
          removed > 0
            ? `Cleared ${removed} bulk job record(s) from the database.`
            : 'Bulk job history is already empty.',
      });
    } catch (err) {
      setFeedback({ tone: 'error', message: formatErrorMessage(err, 'Failed to clear bulk job history.') });
    } finally {
      setClearingJobs(false);
    }
  };

  const exportFailureReport = (job: BulkListingJob) => {
    const escapeCsvCell = (raw: string): string => {
      const value = String(raw ?? '');
      const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const header = 'sku,productName,storeName,error';
    const rows = job.failures.map((f) =>
      [f.sku, f.productName, f.storeName, f.error].map(escapeCsvCell).join(',')
    );
    const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bulk-failures-${job.id}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
            Bulk Listing Engine
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Import CSV or Excel spreadsheets, run bulk Gemini AI copy enrichment, queue across
            multiple stores, and download failed listing reports.
          </p>
        </div>

        <button
          type="button"
          onClick={handleDownloadTemplate}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Download CSV Template</span>
        </button>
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

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Step 1: CSV / Excel Import & Existing Product Multi-Select */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-center justify-between gap-4">
            <h2 className="font-display text-base font-semibold text-slate-900">
              1. Upload CSV / Excel or Select Products
            </h2>
            {importedRows.length > 0 && (
              <button
                type="button"
                onClick={() => void handleBulkAiEnrich()}
                disabled={enriching}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-600 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
              >
                {enriching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                <span>{enriching ? 'Enriching...' : 'Bulk AI Enrich'}</span>
              </button>
            )}
          </div>

          <label className="block border-2 border-dashed border-slate-200 hover:border-blue-400 rounded-xl p-6 text-center cursor-pointer transition-colors">
            <input
              type="file"
              accept=".csv,.xlsx"
              onChange={(e) => {
                const file = e.target.files?.[0] || null;
                e.target.value = '';
                void handleFileImport(file);
              }}
              className="hidden"
            />
            <Upload className="w-7 h-7 text-slate-400 mx-auto" />
            <div className="mt-2 text-xs font-medium text-slate-700">
              Upload CSV or Excel (.xlsx) product sheet
            </div>
            <div className="mt-1 text-xs text-slate-400">
              Columns: sku, name, brand, category, price, currency, stockQuantity, weight, description
            </div>
          </label>

          {importedRows.length > 0 && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-medium text-slate-700">
                <span>Imported Rows ({importedRows.length})</span>
                <button
                  type="button"
                  onClick={() => setImportedRows([])}
                  className="text-red-600 hover:underline cursor-pointer"
                >
                  Clear Imported
                </button>
              </div>
              <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 text-xs">
                {importedRows.map((r, idx) => (
                  <div key={`${r.sku}-${idx}`} className="px-3 py-2 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 truncate">{r.name}</div>
                      <div className="text-slate-500 font-mono">
                        {r.sku} · {r.currency} {r.price} · Stock {r.stockQuantity}
                      </div>
                    </div>
                    {r.aiEnriched && <StatusText tone="success" label="AI Enriched" />}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Existing Catalog Selection */}
          <div>
            <div className="text-xs font-medium text-slate-700 mb-2">
              Or select existing Universal Catalog products ({selectedExistingIds.length} selected)
            </div>
            <div className="border border-slate-200 rounded-lg max-h-48 overflow-y-auto divide-y divide-slate-100">
              {products.length === 0 ? (
                <p className="p-4 text-xs text-slate-400 text-center">No catalog products available yet.</p>
              ) : (
                products.map((p) => {
                  const checked = selectedExistingIds.includes(p.id);
                  return (
                    <label
                      key={p.id}
                      className="px-3 py-2 flex items-center justify-between gap-3 text-xs hover:bg-slate-50 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            setSelectedExistingIds((prev) =>
                              e.target.checked ? [...prev, p.id] : prev.filter((id) => id !== p.id)
                            )
                          }
                        />
                        <span className="font-medium text-slate-900 truncate">{p.name}</span>
                      </div>
                      <span className="font-mono text-slate-500 shrink-0">{p.sku}</span>
                    </label>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Step 2: Bulk Marketplace Selection & Queue Launch */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <h2 className="font-display text-base font-semibold text-slate-900">
            2. Target Marketplaces & Queue Control
          </h2>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Batch Job Name</label>
            <input
              type="text"
              value={jobName}
              onChange={(e) => setJobName(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
            />
          </div>

          <div>
            <div className="text-xs font-medium text-slate-700 mb-2">
              Select Destination Stores ({selectedStoreIds.length} selected)
            </div>
            <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-52 overflow-y-auto">
              {stores.length === 0 ? (
                <p className="p-4 text-xs text-slate-400 text-center">Connect a store first.</p>
              ) : (
                stores.map((s) => {
                  const checked = selectedStoreIds.includes(s.id);
                  return (
                    <label
                      key={s.id}
                      className="px-3 py-2.5 flex items-center justify-between gap-3 text-xs hover:bg-slate-50 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            setSelectedStoreIds((prev) =>
                              e.target.checked ? [...prev, s.id] : prev.filter((id) => id !== s.id)
                            )
                          }
                        />
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 truncate">{s.displayName}</div>
                          <div className="text-slate-500">{marketplaceLabel(s.marketplaceType)}</div>
                        </div>
                      </div>
                      <StatusText
                        tone={s.mode === 'demo' ? 'demo' : 'success'}
                        label={s.mode === 'demo' ? 'Demo' : 'Live'}
                      />
                    </label>
                  );
                })
              )}
            </div>
          </div>

          {queueProgress && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
              <div className="flex items-center justify-between text-xs font-medium text-slate-700 tabular-nums">
                <span>Queue Progress</span>
                <span>
                  {queueProgress.done} / {queueProgress.total} ({queueProgress.failed} failed)
                </span>
              </div>
              <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all"
                  style={{
                    width: `${queueProgress.total > 0 ? Math.round((queueProgress.done / queueProgress.total) * 100) : 0}%`,
                  }}
                />
              </div>
            </div>
          )}

          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              checked={confirmedBulk}
              onChange={(e) => setConfirmedBulk(e.target.checked)}
              className="mt-0.5 rounded border-slate-300"
            />
            <span className="text-xs text-slate-700 leading-relaxed">
              I confirm queuing{' '}
              <strong className="tabular-nums">
                {(importedRows.length + selectedExistingIds.length) * selectedStoreIds.length}
              </strong>{' '}
              listing operations across the selected marketplace stores.
            </span>
          </label>

          <button
            type="button"
            onClick={() => void handleLaunchBulkQueue()}
            disabled={runningQueue || !confirmedBulk}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            {runningQueue ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            <span>{runningQueue ? 'Processing Bulk Queue...' : 'Start Bulk Listing Queue'}</span>
          </button>
        </div>
      </div>

      {/* Bulk Job History & Failure Reports */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Bulk Queue History & Failure Reports
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Monitor batch completion counts, delete old batches, and export per-SKU failure logs.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {bulkJobs.length > 0 && !confirmClearJobs && (
              <button
                type="button"
                onClick={() => setConfirmClearJobs(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>Clear History</span>
              </button>
            )}
            {confirmClearJobs && (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleClearBulkJobs()}
                  disabled={clearingJobs}
                  className="px-2.5 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-60 rounded-md cursor-pointer"
                >
                  {clearingJobs ? 'Clearing...' : 'Confirm Clear'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearJobs(false)}
                  disabled={clearingJobs}
                  className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
            <FileSpreadsheet className="w-4 h-4 text-slate-400" />
          </div>
        </div>

        {bulkJobs.length === 0 ? (
          <p className="text-xs text-slate-500 py-8 text-center border border-dashed border-slate-200 rounded-lg">
            No bulk listing jobs executed yet.
          </p>
        ) : (
          <div className="space-y-3">
            {bulkJobs.map((job) => (
              <div key={job.id} className="border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-sm text-slate-900">{job.name}</div>
                    <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
                      {job.completedItems} succeeded · {job.failedItems} failed · {job.totalItems} total ·{' '}
                      {job.mode === 'demo' ? 'Demo Mode' : 'Live Mode'}
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <StatusText
                      tone={
                        job.status === 'completed'
                          ? 'success'
                          : job.status === 'completed_with_errors'
                            ? 'warning'
                            : job.status === 'failed'
                              ? 'error'
                              : 'info'
                      }
                      label={job.status.replace(/_/g, ' ')}
                    />
                    {job.failures && job.failures.length > 0 && (
                      <button
                        type="button"
                        onClick={() => exportFailureReport(job)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        <span>Export Failures CSV</span>
                      </button>
                    )}
                    {confirmDeleteJobId === job.id ? (
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDeleteBulkJob(job)}
                          disabled={deletingJobId === job.id}
                          className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-60 rounded-md cursor-pointer"
                        >
                          {deletingJobId === job.id ? 'Deleting...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteJobId(null)}
                          disabled={deletingJobId === job.id}
                          className="px-2 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteJobId(job.id)}
                        title="Delete bulk job"
                        aria-label="Delete bulk job"
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {job.failures && job.failures.length > 0 && (
                  <div className="bg-red-50/60 border border-red-200 rounded-md p-3 space-y-1 text-xs">
                    <div className="flex items-center gap-1.5 font-medium text-red-800">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>Failed Items ({job.failures.length})</span>
                    </div>
                    <ul className="space-y-1 text-red-700">
                      {job.failures.slice(0, 5).map((f, idx) => (
                        <li key={`${f.sku}-${idx}`}>
                          <span className="font-mono">{f.sku}</span> ({f.storeName}): {f.error}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {job.status === 'completed' && job.failedItems === 0 && (
                  <div className="flex items-center gap-1.5 text-xs text-emerald-700">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>All queued items processed without errors.</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

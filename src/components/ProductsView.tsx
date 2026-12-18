import {
  Edit3,
  Package,
  Plus,
  Search,
  Send,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { formatErrorMessage } from '../lib/formatError';
import {
  createProductDocument,
  deleteListingsForProduct,
  deleteProductDocument,
  safeLogActivity,
  updateProductDocument,
} from '../services/firestoreService';
import type { ProductStatus, ProductVariant, UniversalProduct } from '../types/domain';
import { SecureMediaImage } from './SecureMediaImage';
import { StatusText } from './StatusText';

interface ProductsViewProps {
  products: UniversalProduct[];
  onStartListing: (productId: string) => void;
  onEditInGenerator?: (productId: string) => void;
}

export function ProductsView({ products, onStartListing, onEditInGenerator }: ProductsViewProps) {
  const { user } = useAuth();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | ProductStatus>('all');
  const [editing, setEditing] = useState<UniversalProduct | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [saving, setSaving] = useState(false);

  // Form state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [brand, setBrand] = useState('');
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState('0');
  const [currency, setCurrency] = useState('PKR');
  const [stockQuantity, setStockQuantity] = useState('10');
  const [weight, setWeight] = useState('0.5');
  const [length, setLength] = useState('15');
  const [width, setWidth] = useState('10');
  const [height, setHeight] = useState('8');
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState<ProductStatus>('ready');
  const [attributesJson, setAttributesJson] = useState('{}');
  const [variants, setVariants] = useState<ProductVariant[]>([]);
  const [imageUrlInput, setImageUrlInput] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [pageFeedback, setPageFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setDescription('');
    setBrand('');
    setSku(`UNI-${Date.now().toString(36).toUpperCase()}`);
    setPrice('0');
    setCurrency('PKR');
    setStockQuantity('20');
    setWeight('0.5');
    setLength('15');
    setWidth('10');
    setHeight('8');
    setCategory('');
    setStatus('ready');
    setAttributesJson('{\n  "Condition": "New"\n}');
    setVariants([]);
    setImages([]);
    setImageUrlInput('');
    setFormError(null);
    setShowModal(true);
  };

  const openEdit = (p: UniversalProduct) => {
    setEditing(p);
    setName(p.name);
    setDescription(p.description);
    setBrand(p.brand);
    setSku(p.sku);
    setPrice(String(p.price));
    setCurrency(p.currency || 'PKR');
    setStockQuantity(String(p.stockQuantity));
    setWeight(String(p.weight));
    setLength(String(p.dimensions?.length ?? 0));
    setWidth(String(p.dimensions?.width ?? 0));
    setHeight(String(p.dimensions?.height ?? 0));
    setCategory(p.category);
    setStatus(p.status);
    setAttributesJson(JSON.stringify(p.attributes || {}, null, 2));
    setVariants(p.variants || []);
    setImages(p.images || []);
    setImageUrlInput('');
    setFormError(null);
    setShowModal(true);
  };

  const addVariantRow = () => {
    setVariants((prev) => [
      ...prev,
      {
        id: `var_${Date.now().toString(36)}`,
        sku: `${sku || 'SKU'}-V${prev.length + 1}`,
        title: `Variant ${prev.length + 1}`,
        price: Number(price) || 0,
        stockQuantity: 10,
        options: { Option: 'Standard' },
      },
    ]);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || saving) return;
    setFormError(null);

    let parsedAttrs: Record<string, string | number | boolean> = {};
    try {
      const raw = JSON.parse(attributesJson || '{}') as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Attributes must be a JSON object.');
      }
      parsedAttrs = raw as Record<string, string | number | boolean>;
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Invalid attributes JSON.');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        images,
        brand: brand.trim(),
        sku: sku.trim(),
        price: Math.max(0, Number(price) || 0),
        currency,
        stockQuantity: Math.max(0, Math.floor(Number(stockQuantity) || 0)),
        weight: Math.max(0, Number(weight) || 0),
        dimensions: {
          length: Math.max(0, Number(length) || 0),
          width: Math.max(0, Number(width) || 0),
          height: Math.max(0, Number(height) || 0),
          unit: 'cm' as const,
        },
        category: category.trim(),
        attributes: parsedAttrs,
        variants,
        status,
      };

      if (editing) {
        await updateProductDocument(editing.id, payload);
        await safeLogActivity(user.uid, {
          action: 'Updated Universal Product',
          entityType: 'product',
          entityName: payload.name,
          status: 'success',
          details: `SKU ${payload.sku} updated.`,
        });
      } else {
        await createProductDocument(user.uid, payload);
        await safeLogActivity(user.uid, {
          action: 'Created Universal Product',
          entityType: 'product',
          entityName: payload.name,
          status: 'success',
          details: `SKU ${payload.sku} added to universal catalog.`,
        });
      }
      setShowModal(false);
    } catch (err) {
      setFormError(formatErrorMessage(err, 'Failed to save product.'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: UniversalProduct) => {
    if (!user || deletingId) return;
    setDeletingId(p.id);
    setPageFeedback(null);
    try {
      const removedListings = await deleteListingsForProduct(user.uid, p.id);
      await deleteProductDocument(p.id);
      await safeLogActivity(user.uid, {
        action: 'Deleted Universal Product',
        entityType: 'product',
        entityName: p.name,
        status: 'info',
        details: `Removed SKU ${p.sku} and ${removedListings} linked listing record(s).`,
      });
      setConfirmDeleteId(null);
      setPageFeedback({
        tone: 'success',
        message:
          removedListings > 0
            ? `Deleted "${p.name}" and ${removedListings} linked listing record(s) from the database.`
            : `Deleted "${p.name}" from the database.`,
      });
    } catch (err) {
      setPageFeedback({
        tone: 'error',
        message: formatErrorMessage(err, 'Failed to delete product.'),
      });
    } finally {
      setDeletingId(null);
    }
  };

  const filtered = products.filter((p) => {
    const matchesStatus = statusFilter === 'all' || p.status === statusFilter;
    const q = search.trim().toLowerCase();
    const matchesQuery =
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.sku.toLowerCase().includes(q) ||
      p.brand.toLowerCase().includes(q) ||
      p.category.toLowerCase().includes(q);
    return matchesStatus && matchesQuery;
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
            Universal Product Catalog
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Marketplace-independent master schema containing pricing, inventory, weight,
            dimensions, attributes, and variants.
          </p>
        </div>

        <button
          type="button"
          onClick={openCreate}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>Add Product</span>
        </button>
      </div>

      {pageFeedback && (
        <div
          className={`p-3.5 rounded-lg border text-xs ${
            pageFeedback.tone === 'error'
              ? 'border-red-200 bg-red-50 text-red-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          {pageFeedback.message}
        </div>
      )}

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by title, SKU, brand, or category..."
            className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-200 rounded-lg"
          />
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start sm:self-auto">
          {(['all', 'ready', 'draft', 'archived'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                statusFilter === tab
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab === 'all' ? 'All' : tab.charAt(0).toUpperCase() + tab.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Product Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-12 text-center">
            <Package className="w-9 h-9 text-slate-300 mx-auto" />
            <h2 className="mt-3 font-display text-base font-semibold text-slate-900">
              No Universal Products Found
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Use the AI Product Generator, Bulk CSV/Excel Import, or Add Product to create catalog items.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Product</th>
                  <th className="py-3 px-4">SKU</th>
                  <th className="py-3 px-4 text-right">Price</th>
                  <th className="py-3 px-4 text-right">Stock</th>
                  <th className="py-3 px-4">Specs</th>
                  <th className="py-3 px-4">State</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filtered.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 max-w-[280px]">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden shrink-0 flex items-center justify-center">
                          {p.images?.[0] ? (
                            <SecureMediaImage
                              src={p.images[0]}
                              alt={p.name}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Package className="w-4 h-4 text-slate-400" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 truncate">{p.name}</div>
                          <div className="text-slate-500 truncate mt-0.5">
                            {p.brand || 'Unbranded'} · {p.category || 'Uncategorized'}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-700 whitespace-nowrap">{p.sku}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                      {p.currency} {Number(p.price).toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {p.stockQuantity}
                    </td>
                    <td className="py-3 px-4 text-slate-600 whitespace-nowrap">
                      {p.weight}kg · {p.variants?.length || 0} var
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <StatusText
                        tone={p.status === 'ready' ? 'success' : p.status === 'draft' ? 'warning' : 'neutral'}
                        label={p.status.charAt(0).toUpperCase() + p.status.slice(1)}
                      />
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onStartListing(p.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-600 hover:bg-blue-50 rounded-md cursor-pointer"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>List</span>
                        </button>
                        {onEditInGenerator && (
                          <button
                            type="button"
                            onClick={() => onEditInGenerator(p.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md cursor-pointer"
                            title="Reopen in AI Product Generator"
                          >
                            <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                            <span>AI Edit</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openEdit(p)}
                          className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md cursor-pointer"
                          title="Quick Edit Product"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        {confirmDeleteId === p.id ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleDelete(p)}
                              disabled={deletingId === p.id}
                              className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-60 rounded-md cursor-pointer"
                            >
                              {deletingId === p.id ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              disabled={deletingId === p.id}
                              className="px-2 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteId(p.id);
                              setPageFeedback(null);
                            }}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md cursor-pointer"
                            title="Delete Product"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add / Edit Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl max-w-3xl w-full p-6 my-8">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-lg font-semibold text-slate-900">
                {editing ? `Edit Universal Product · ${editing.sku}` : 'New Universal Product'}
              </h2>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="text-xs font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Close
              </button>
            </div>

            {formError && (
              <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                {formError}
              </div>
            )}

            <form onSubmit={(e) => void handleSave(e)} className="mt-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Product Name</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">SKU</label>
                  <input
                    type="text"
                    required
                    value={sku}
                    onChange={(e) => setSku(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Brand</label>
                  <input
                    type="text"
                    value={brand}
                    onChange={(e) => setBrand(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Category (Optional)
                  </label>
                  <input
                    type="text"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    placeholder="Optional (set in Listing Workflow)"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Catalog Status</label>
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as ProductStatus)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="ready">Ready</option>
                    <option value="draft">Draft</option>
                    <option value="archived">Archived</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Description</label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Price</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={price}
                    onChange={(e) => setPrice(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Currency</label>
                  <select
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="PKR">PKR</option>
                    <option value="USD">USD</option>
                    <option value="EUR">EUR</option>
                    <option value="GBP">GBP</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Stock</label>
                  <input
                    type="number"
                    min="0"
                    value={stockQuantity}
                    onChange={(e) => setStockQuantity(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Weight (kg)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={weight}
                    onChange={(e) => setWeight(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">L × W × H (cm)</label>
                  <div className="flex items-center gap-1 col-span-2">
                    <input
                      type="number"
                      min="0"
                      value={length}
                      onChange={(e) => setLength(e.target.value)}
                      className="w-12 px-1.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                    />
                    <input
                      type="number"
                      min="0"
                      value={width}
                      onChange={(e) => setWidth(e.target.value)}
                      className="w-12 px-1.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                    />
                    <input
                      type="number"
                      min="0"
                      value={height}
                      onChange={(e) => setHeight(e.target.value)}
                      className="w-12 px-1.5 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Image URLs ({images.length})
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={imageUrlInput}
                    onChange={(e) => setImageUrlInput(e.target.value)}
                    placeholder="https://... or /api/media/..."
                    className="flex-1 px-3 py-1.5 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (imageUrlInput.trim()) {
                        setImages((prev) => [...prev, imageUrlInput.trim()].slice(0, 10));
                        setImageUrlInput('');
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                  >
                    Add Image
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Attributes (JSON Object)
                  </label>
                  <textarea
                    rows={4}
                    value={attributesJson}
                    onChange={(e) => setAttributesJson(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium text-slate-700">
                      Variants ({variants.length})
                    </label>
                    <button
                      type="button"
                      onClick={addVariantRow}
                      className="text-xs font-medium text-blue-600 hover:underline cursor-pointer"
                    >
                      + Add Variant
                    </button>
                  </div>
                  <div className="border border-slate-200 rounded-lg p-2.5 space-y-2 max-h-32 overflow-y-auto">
                    {variants.length === 0 ? (
                      <p className="text-xs text-slate-400">No variants configured (single SKU).</p>
                    ) : (
                      variants.map((v, i) => (
                        <div key={v.id} className="grid grid-cols-3 gap-1.5 text-xs">
                          <input
                            type="text"
                            value={v.title}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, idx) => (idx === i ? { ...row, title: e.target.value } : row))
                              )
                            }
                            placeholder="Title"
                            className="px-2 py-1 border border-slate-200 rounded"
                          />
                          <input
                            type="text"
                            value={v.sku}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, idx) => (idx === i ? { ...row, sku: e.target.value } : row))
                              )
                            }
                            placeholder="SKU"
                            className="px-2 py-1 font-mono border border-slate-200 rounded"
                          />
                          <input
                            type="number"
                            value={v.stockQuantity}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((row, idx) =>
                                  idx === i ? { ...row, stockQuantity: Number(e.target.value) || 0 } : row
                                )
                              )
                            }
                            placeholder="Stock"
                            className="px-2 py-1 font-mono border border-slate-200 rounded"
                          />
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Saving...' : editing ? 'Save Changes' : 'Create Product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../lib/auth";
import { formatQuantityDisplay } from "../lib/review-helpers";

interface CategoryRow {
  id: string;
  name: string;
  is_default: boolean;
}

interface ProductRow {
  id: string;
  name: string;
  category_id: string | null;
  category_name: string;
  brand_name: string | null;
  pack_size: string | null;
  base_unit: "g" | "ml" | "pcs" | "m" | null;
  box_to_piece: string | null;
}

interface AliasRow {
  id: string;
  supplier_name: string | null;
  product_name: string;
  alias: string;
  pack_size: string | null;
  base_unit: string | null;
}

export function ProductsPage() {
  const [tab, setTab] = useState<"products" | "categories" | "aliases">("products");
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [aliases, setAliases] = useState<AliasRow[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // New product form
  const [prodName, setProdName] = useState("");
  const [prodCatId, setProdCatId] = useState("");
  const [prodBrand, setProdBrand] = useState("");
  const [prodPack, setProdPack] = useState("");
  const [prodUnit, setProdUnit] = useState<"" | "g" | "ml" | "pcs" | "m">("");
  const [prodBox, setProdBox] = useState("");

  // Edit product inline
  const [editProdId, setEditProdId] = useState<string | null>(null);
  const [editProdCatId, setEditProdCatId] = useState("");
  const [editProdBox, setEditProdBox] = useState("");

  // Category form
  const [catName, setCatName] = useState("");
  const [renameCatId, setRenameCatId] = useState<string | null>(null);
  const [renameCatVal, setRenameCatVal] = useState("");

  const loadAll = useCallback(async (search = "") => {
    setLoading(true);
    setError(null);
    try {
      const qs = search.trim() ? `?q=${encodeURIComponent(search.trim())}` : "";
      const [pRes, cRes, aRes] = await Promise.all([
        apiFetch(`/v1/products${qs}`),
        apiFetch("/v1/categories"),
        apiFetch("/v1/aliases"),
      ]);
      if (pRes.ok) {
        const pj = (await pRes.json()) as { products: ProductRow[] };
        setProducts(pj.products);
      }
      if (cRes.ok) {
        const cj = (await cRes.json()) as { categories: CategoryRow[] };
        setCategories(cj.categories);
      }
      if (aRes.ok) {
        const aj = (await aRes.json()) as { aliases: AliasRow[] };
        setAliases(aj.aliases);
      }
    } catch {
      setError("Network error while loading catalogue.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleCreateProduct(e: React.FormEvent) {
    e.preventDefault();
    if (!prodName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch("/v1/products", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: prodName.trim(),
          categoryId: prodCatId || null,
          brandName: prodBrand.trim() || null,
          packSize: prodPack.trim() || null,
          baseUnit: prodUnit || null,
          boxToPiece: prodBox.trim() || null,
        }),
      });
      const json = (await res.json()) as { error?: string; message?: string };
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Could not add product");
        return;
      }
      setProdName("");
      setProdBrand("");
      setProdPack("");
      setProdUnit("");
      setProdBox("");
      await loadAll(query);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveProductEdit(productId: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch(`/v1/products/${productId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          categoryId: editProdCatId || null,
          boxToPiece: editProdBox.trim() || null,
        }),
      });
      const json = (await res.json()) as { error?: string; message?: string };
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Could not update product");
        return;
      }
      setEditProdId(null);
      await loadAll(query);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!catName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch("/v1/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: catName.trim() }),
      });
      const json = (await res.json()) as { error?: string; message?: string };
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Could not create category");
        return;
      }
      setCatName("");
      await loadAll(query);
    } finally {
      setBusy(false);
    }
  }

  async function handleRenameCategory(catId: string) {
    if (!renameCatVal.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch(`/v1/categories/${catId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: renameCatVal.trim() }),
      });
      const json = (await res.json()) as { error?: string; message?: string };
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Could not rename category");
        return;
      }
      setRenameCatId(null);
      await loadAll(query);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAlias(aliasId: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch(`/v1/aliases/${aliasId}`, { method: "DELETE" });
      if (!res.ok) {
        setError("Could not remove alias");
        return;
      }
      await loadAll(query);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-gray-900">Products & Categories</h1>
        <p className="text-sm text-gray-600">
          Manage your shop catalogue, categories, confirmed aliases, and box-to-piece units.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {(
          [
            ["products", "📦 Products"],
            ["categories", "🏷️ Categories"],
            ["aliases", "🔗 Saved aliases"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`min-h-[44px] rounded-lg px-4 py-2 text-sm font-semibold ${
              tab === key
                ? "bg-green-900 text-white"
                : "border border-gray-300 bg-white text-gray-800 hover:bg-gray-50"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-900"
        >
          ❌ {error}
        </div>
      )}

      {tab === "products" && (
        <div className="space-y-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadAll(query);
            }}
            className="flex gap-2"
          >
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search products..."
              className="min-h-[44px] flex-1 rounded-lg border border-gray-300 px-3 text-sm"
            />
            <button
              type="submit"
              className="min-h-[44px] rounded-lg border border-gray-300 bg-white px-4 text-sm font-semibold text-gray-800"
            >
              Search
            </button>
          </form>

          <form
            onSubmit={(e) => void handleCreateProduct(e)}
            className="space-y-3 rounded-xl border border-gray-200 bg-white p-4 shadow-sm"
          >
            <h2 className="text-base font-bold text-gray-900">Add product</h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                required
                value={prodName}
                onChange={(e) => setProdName(e.target.value)}
                placeholder="Product name (e.g. Amul Taaza 500ml)"
                className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm sm:col-span-2"
              />
              <select
                value={prodCatId}
                onChange={(e) => setProdCatId(e.target.value)}
                className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm"
              >
                <option value="">Uncategorised</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={prodBrand}
                onChange={(e) => setProdBrand(e.target.value)}
                placeholder="Brand (optional)"
                className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm"
              />
              <input
                type="text"
                value={prodPack}
                onChange={(e) => setProdPack(e.target.value)}
                placeholder="Pack size (e.g. 500)"
                className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm"
              />
              <select
                value={prodUnit}
                onChange={(e) =>
                  setProdUnit(e.target.value as "" | "g" | "ml" | "pcs" | "m")
                }
                className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm"
              >
                <option value="">Base unit (g / ml / pcs / m)</option>
                <option value="g">g</option>
                <option value="ml">ml</option>
                <option value="pcs">pcs</option>
                <option value="m">m</option>
              </select>
              <input
                type="text"
                value={prodBox}
                onChange={(e) => setProdBox(e.target.value)}
                placeholder="Pieces per box (optional)"
                className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm sm:col-span-2"
              />
            </div>
            <button
              type="submit"
              disabled={busy}
              className="min-h-[48px] w-full rounded-xl bg-green-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              Add product
            </button>
          </form>

          {loading ? (
            <p className="text-sm text-gray-600">Loading products...</p>
          ) : products.length === 0 ? (
            <p className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
              No products yet. Add one above or confirm a match on a bill.
            </p>
          ) : (
            <div className="space-y-2">
              {products.map((p) => (
                <div
                  key={p.id}
                  className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-semibold text-gray-900">{p.name}</p>
                      <p className="text-xs text-gray-600">
                        {p.category_name}
                        {p.brand_name ? ` · ${p.brand_name}` : ""}
                        {p.pack_size && p.base_unit
                          ? ` · ${formatQuantityDisplay(p.pack_size)} ${p.base_unit}`
                          : ""}
                        {p.box_to_piece
                          ? ` · 1 box = ${formatQuantityDisplay(p.box_to_piece)} pcs`
                          : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (editProdId === p.id) {
                          setEditProdId(null);
                        } else {
                          setEditProdId(p.id);
                          setEditProdCatId(p.category_id ?? "");
                          setEditProdBox(formatQuantityDisplay(p.box_to_piece));
                        }
                      }}
                      className="min-h-[36px] rounded-lg border border-gray-300 px-3 text-xs font-semibold text-gray-800"
                    >
                      {editProdId === p.id ? "Close" : "Edit"}
                    </button>
                  </div>

                  {editProdId === p.id && (
                    <div className="mt-3 grid grid-cols-1 gap-2 border-t border-gray-100 pt-3 sm:grid-cols-3">
                      <select
                        value={editProdCatId}
                        onChange={(e) => setEditProdCatId(e.target.value)}
                        className="min-h-[44px] rounded-lg border border-gray-300 px-2 text-xs"
                      >
                        <option value="">Uncategorised</option>
                        {categories.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        value={editProdBox}
                        onChange={(e) => setEditProdBox(e.target.value)}
                        placeholder="Pieces per box"
                        className="min-h-[44px] rounded-lg border border-gray-300 px-2 text-xs"
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleSaveProductEdit(p.id)}
                        className="min-h-[44px] rounded-lg bg-green-900 px-3 text-xs font-semibold text-white"
                      >
                        Save
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "categories" && (
        <div className="space-y-4">
          <form
            onSubmit={(e) => void handleCreateCategory(e)}
            className="flex gap-2 rounded-xl border border-gray-200 bg-white p-4 shadow-sm"
          >
            <input
              type="text"
              required
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
              placeholder="New category name"
              className="min-h-[44px] flex-1 rounded-lg border border-gray-300 px-3 text-sm"
            />
            <button
              type="submit"
              disabled={busy}
              className="min-h-[44px] rounded-lg bg-green-900 px-4 text-sm font-semibold text-white"
            >
              Add
            </button>
          </form>

          <div className="space-y-2">
            {categories.map((c) => (
              <div
                key={c.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-white p-3"
              >
                {renameCatId === c.id ? (
                  <div className="flex flex-1 gap-2">
                    <input
                      type="text"
                      value={renameCatVal}
                      onChange={(e) => setRenameCatVal(e.target.value)}
                      className="min-h-[40px] flex-1 rounded-lg border border-gray-300 px-2 text-sm"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRenameCategory(c.id)}
                      className="min-h-[40px] rounded-lg bg-green-900 px-3 text-xs font-semibold text-white"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenameCatId(null)}
                      className="min-h-[40px] rounded-lg border border-gray-300 px-3 text-xs"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    <span className="font-medium text-gray-900">
                      {c.name}{" "}
                      {c.is_default && (
                        <span className="text-xs text-gray-500">(default)</span>
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setRenameCatId(c.id);
                        setRenameCatVal(c.name);
                      }}
                      className="min-h-[36px] rounded-lg border border-gray-300 px-3 text-xs font-semibold text-gray-800"
                    >
                      Rename
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "aliases" && (
        <div className="space-y-2">
          {aliases.length === 0 ? (
            <p className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
              No saved supplier aliases yet. Confirm a product match on a bill to save one.
            </p>
          ) : (
            aliases.map((a) => (
              <div
                key={a.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-white p-3"
              >
                <div>
                  <p className="text-sm font-semibold text-gray-900">
                    “{a.alias}” → {a.product_name}
                  </p>
                  <p className="text-xs text-gray-600">
                    Supplier: {a.supplier_name ?? "Any"}
                    {a.pack_size && a.base_unit
                      ? ` · ${formatQuantityDisplay(a.pack_size)} ${a.base_unit}`
                      : a.base_unit
                        ? ` · loose (${a.base_unit})`
                        : ""}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDeleteAlias(a.id)}
                  className="min-h-[36px] rounded-lg border border-red-300 bg-red-50 px-3 text-xs font-semibold text-red-900"
                >
                  Remove
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

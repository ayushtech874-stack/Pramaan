import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAuth } from "../components/AuthContext";
import { apiFetch } from "../lib/auth";
import {
  displayOrDash,
  findLineDetailById,
  formatBaseQuantityWithUnit,
  formatDecimalMin2,
  formatQuantityDisplay,
  formatQuantityWithUnit,
  getBillOriginBanner,
  hasUnsavedBillChanges,
} from "../lib/review-helpers";

interface CheckItem {
  code: string;
  field: string;
  rowIndex?: number;
  status: "pass" | "warning" | "fail" | "cannot_check";
  label: string;
  message: string;
}

interface ChecksSummary {
  taxMode: "inclusive" | "exclusive" | "ambiguous" | "neither";
  checks: CheckItem[];
  hasFailures: boolean;
  hasWarnings: boolean;
}

interface PageImage {
  id: string;
  page: number;
  signedUrl: string;
}

interface LineItemForm {
  id?: string;
  rowIndex: number;
  rawName: string;
  quantity: string;
  freeQuantity: string;
  unit: string;
  rate: string;
  discount: string;
  taxRate: string;
  taxAmount: string;
  amount: string;
  batch: string;
  expiry: string;
}

interface MatchSuggestion {
  productId: string;
  productName: string;
  categoryName: string;
  brandName: string | null;
  packSize: string | null;
  baseUnit: "g" | "ml" | "pcs" | "m" | null;
  similarity: number;
}

interface MockSuggestion {
  isMock: true;
  label: string;
  suggestedProductName: string;
  suggestedCategory: string;
  suggestedBrand: string | null;
  packSize: string | null;
  baseUnit: "g" | "ml" | "pcs" | "m" | null;
}

interface LineDetail {
  id: string;
  row_index: number;
  product_id: string | null;
  product_name: string | null;
  category_id: string | null;
  category_name: string;
  brand_name: string | null;
  raw_name: string;
  quantity: string | null;
  free_quantity: string | null;
  unit: string | null;
  base_quantity: string | null;
  base_unit: string | null;
  rate: string | null;
  discount: string | null;
  tax_rate: string | null;
  tax_amount: string | null;
  amount: string | null;
  batch: string | null;
  expiry: string | null;
  metadata?: {
    matchStatus?: "matched" | "needs_confirmation" | "unmatched" | "needs_rematch";
    matchedBy?: string | null;
    suggestions?: MatchSuggestion[];
    mockSuggestion?: MockSuggestion | null;
  };
}

interface ProductOption {
  id: string;
  name: string;
  category_name: string;
  pack_size: string | null;
  base_unit: "g" | "ml" | "pcs" | "m" | null;
}

interface CategoryOption {
  id: string;
  name: string;
}

interface BillDetailResponse {
  bill: {
    id: string;
    supplier_name: string | null;
    supplier_gstin: string | null;
    number: string | null;
    bill_date: string | null;
    taxable: string | null;
    cgst: string | null;
    sgst: string | null;
    igst: string | null;
    other: string | null;
    round_off: string | null;
    total: string | null;
    status: string;
    blur_warning: boolean;
    updated_at: string;
  };
  files: PageImage[];
  renderedPages: PageImage[];
  lineItems: LineDetail[];
  checksSummary: ChecksSummary;
  possibleDuplicates: Array<{
    id: string;
    number: string | null;
    bill_date: string | null;
    total: string | null;
    status: string;
  }>;
  isMock: boolean;
  isSyntheticDemo?: boolean;
}

const TAX_MODE_TEXT: Record<ChecksSummary["taxMode"], string> = {
  exclusive: "Tax added on top of line amounts",
  inclusive: "Tax included in line prices",
  ambiguous: "Cannot tell — both tax-included and tax-added totals fit",
  neither: "Neither tax-included nor tax-added total matches printed total",
};

function checkBadgeClass(status: CheckItem["status"]): string {
  if (status === "pass") return "border-green-300 bg-green-50 text-green-900";
  if (status === "warning") return "border-amber-300 bg-amber-50 text-amber-950";
  if (status === "fail") return "border-red-300 bg-red-50 text-red-900";
  return "border-gray-300 bg-gray-100 text-gray-800";
}

function checkIcon(status: CheckItem["status"]): string {
  if (status === "pass") return "✅";
  if (status === "warning") return "⚠️";
  if (status === "fail") return "❌";
  return "❔";
}

export function BillReviewPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const [data, setData] = useState<BillDetailResponse | null>(null);
  const [downloadingCsv, setDownloadingCsv] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [pageIdx, setPageIdx] = useState(0);
  const [zoomed, setZoomed] = useState(false);

  const [products, setProducts] = useState<ProductOption[]>([]);
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [matchingBusy, setMatchingBusy] = useState(false);
  const [activeMatchItemId, setActiveMatchItemId] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState("");
  const [newProdName, setNewProdName] = useState("");
  const [newProdCatId, setNewProdCatId] = useState("");
  const [newProdBrand, setNewProdBrand] = useState("");
  const [newProdPack, setNewProdPack] = useState("");
  const [newProdUnit, setNewProdUnit] = useState<"" | "g" | "ml" | "pcs" | "m">("");
  const [boxToPieceInput, setBoxToPieceInput] = useState("");

  // Editable form state
  const [supplierName, setSupplierName] = useState("");
  const [supplierGstin, setSupplierGstin] = useState("");
  const [billNumber, setBillNumber] = useState("");
  const [billDate, setBillDate] = useState("");
  const [taxable, setTaxable] = useState("");
  const [cgst, setCgst] = useState("");
  const [sgst, setSgst] = useState("");
  const [igst, setIgst] = useState("");
  const [other, setOther] = useState("");
  const [roundOff, setRoundOff] = useState("");
  const [total, setTotal] = useState("");
  const [items, setItems] = useState<LineItemForm[]>([]);

  const hydrateForm = useCallback((d: BillDetailResponse) => {
    setSupplierName(d.bill.supplier_name ?? "");
    setSupplierGstin(d.bill.supplier_gstin ?? "");
    setBillNumber(d.bill.number ?? "");
    setBillDate(d.bill.bill_date ?? "");
    setTaxable(formatDecimalMin2(d.bill.taxable));
    setCgst(formatDecimalMin2(d.bill.cgst));
    setSgst(formatDecimalMin2(d.bill.sgst));
    setIgst(formatDecimalMin2(d.bill.igst));
    setOther(formatDecimalMin2(d.bill.other));
    setRoundOff(formatDecimalMin2(d.bill.round_off));
    setTotal(formatDecimalMin2(d.bill.total));
    setItems(
      d.lineItems.map((li) => ({
        id: li.id,
        rowIndex: li.row_index,
        rawName: li.raw_name,
        quantity: formatQuantityDisplay(li.quantity),
        freeQuantity: formatQuantityDisplay(li.free_quantity),
        unit: li.unit ?? "",
        rate: formatDecimalMin2(li.rate),
        discount: formatDecimalMin2(li.discount),
        taxRate: formatDecimalMin2(li.tax_rate),
        taxAmount: formatDecimalMin2(li.tax_amount),
        amount: formatDecimalMin2(li.amount),
        batch: li.batch ?? "",
        expiry: li.expiry ?? "",
      }))
    );
  }, []);

  const loadBill = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    setStaleConflict(false);
    setConfirmApprove(false);
    try {
      const res = await apiFetch(`/v1/bills/${id}`);
      const json = (await res.json()) as BillDetailResponse & { error?: string };
      if (!res.ok) {
        setError(json.error ?? "Could not load bill");
        return;
      }
      setData(json);
      hydrateForm(json);
    } catch {
      setError("Network error while loading bill.");
    } finally {
      setLoading(false);
    }
  }, [id, hydrateForm]);

  const loadCatalogue = useCallback(async () => {
    try {
      const [pRes, cRes] = await Promise.all([
        apiFetch("/v1/products"),
        apiFetch("/v1/categories"),
      ]);
      if (pRes.ok) {
        const pJson = (await pRes.json()) as { products: ProductOption[] };
        setProducts(pJson.products);
      }
      if (cRes.ok) {
        const cJson = (await cRes.json()) as { categories: CategoryOption[] };
        setCategories(cJson.categories);
      }
    } catch {
      // Non-blocking
    }
  }, []);

  useEffect(() => {
    void loadBill();
    void loadCatalogue();
  }, [loadBill, loadCatalogue]);

  async function handleRunMatching() {
    if (!id) return;
    setMatchingBusy(true);
    setError(null);
    try {
      const res = await apiFetch(`/v1/bills/${id}/match`, { method: "POST" });
      const json = (await res.json()) as { lineItems?: LineDetail[]; error?: string; message?: string };
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Matching failed");
        return;
      }
      if (json.lineItems && data) {
        setData({ ...data, lineItems: json.lineItems });
      }
    } catch {
      setError("Network error while matching products.");
    } finally {
      setMatchingBusy(false);
    }
  }

  function openMatchPicker(line: LineDetail, prefillMock?: MockSuggestion | null) {
    setActiveMatchItemId(line.id);
    setSelectedProductId(line.product_id ?? "");
    setNewProdName(prefillMock?.suggestedProductName ?? line.raw_name);
    setNewProdCatId(line.category_id ?? "");
    setNewProdBrand(prefillMock?.suggestedBrand ?? "");
    setNewProdPack(prefillMock?.packSize ?? "");
    setNewProdUnit(prefillMock?.baseUnit ?? "");
    setBoxToPieceInput("");
  }

  async function handleConfirmMatch(
    itemId: string,
    payload:
      | { productId: string; boxToPiece?: string | null }
      | {
          newProduct: {
            name: string;
            categoryId?: string | null;
            brandName?: string | null;
            packSize?: string | null;
            baseUnit?: "g" | "ml" | "pcs" | "m" | null;
            boxToPiece?: string | null;
          };
        }
  ) {
    if (!id) return;
    setMatchingBusy(true);
    setError(null);
    try {
      const res = await apiFetch(`/v1/bills/${id}/items/${itemId}/confirm-match`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        lineItem?: LineDetail;
        error?: string;
        message?: string;
      };
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Could not confirm match");
        return;
      }
      if (json.lineItem && data) {
        setData({
          ...data,
          lineItems: data.lineItems.map((li) =>
            li.id === itemId ? json.lineItem! : li
          ),
        });
      }
      setActiveMatchItemId(null);
      void loadCatalogue();
    } catch {
      setError("Network error while confirming product match.");
    } finally {
      setMatchingBusy(false);
    }
  }

  async function handleSave() {
    if (!id || !data) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    setStaleConflict(false);
    setConfirmApprove(false);

    try {
      const res = await apiFetch(`/v1/bills/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedUpdatedAt: data.bill.updated_at,
          supplierName: supplierName.trim() || null,
          supplierGstin: supplierGstin.trim() || null,
          number: billNumber.trim() || null,
          billDate: billDate.trim() || null,
          taxable: taxable.trim() || null,
          cgst: cgst.trim() || null,
          sgst: sgst.trim() || null,
          igst: igst.trim() || null,
          other: other.trim() || null,
          roundOff: roundOff.trim() || null,
          total: total.trim() || null,
          lineItems: items.map((it) => ({
            ...(it.id ? { id: it.id } : {}),
            rowIndex: it.rowIndex,
            rawName: it.rawName.trim() || "Item",
            quantity: it.quantity.trim() || null,
            freeQuantity: it.freeQuantity.trim() || null,
            unit: it.unit.trim() || null,
            rate: it.rate.trim() || null,
            discount: it.discount.trim() || null,
            taxRate: it.taxRate.trim() || null,
            taxAmount: it.taxAmount.trim() || null,
            amount: it.amount.trim() || null,
            batch: it.batch.trim() || null,
            expiry: it.expiry.trim() || null,
          })),
        }),
      });
      const json = (await res.json()) as Partial<BillDetailResponse> & {
        error?: string;
        message?: string;
      };
      if (res.status === 409 && json.error === "STALE_EDIT") {
        setStaleConflict(true);
        setError(json.message ?? "Another edit was saved first. Reload latest.");
        return;
      }
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Save failed");
        return;
      }
      const next: BillDetailResponse = {
        ...data,
        bill: json.bill!,
        lineItems: json.lineItems!,
        checksSummary: json.checksSummary!,
        possibleDuplicates: json.possibleDuplicates ?? data.possibleDuplicates,
      };
      setData(next);
      hydrateForm(next);
      setSavedMsg("Saved and checks recomputed.");
    } catch {
      setError("Network error while saving.");
    } finally {
      setSaving(false);
    }
  }

  async function handleApprove(confirmWarningsFlag: boolean) {
    if (!id || !data) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    setStaleConflict(false);
    try {
      const res = await apiFetch(`/v1/bills/${id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedUpdatedAt: data.bill.updated_at,
          confirmWarnings: confirmWarningsFlag,
        }),
      });
      const json = (await res.json()) as {
        bill?: BillDetailResponse["bill"];
        checksSummary?: ChecksSummary;
        error?: string;
        message?: string;
      };
      if (res.status === 409 && json.error === "CONFIRMATION_REQUIRED") {
        setConfirmApprove(true);
        if (json.checksSummary) {
          setData({ ...data, checksSummary: json.checksSummary });
        }
        return;
      }
      if (res.status === 409 && json.error === "STALE_EDIT") {
        setStaleConflict(true);
        setError(json.message ?? "Bill changed in another tab. Reload latest.");
        return;
      }
      if (!res.ok) {
        setError(json.message ?? json.error ?? "Approval failed");
        return;
      }
      setConfirmApprove(false);
      setData({
        ...data,
        bill: json.bill!,
        checksSummary: json.checksSummary ?? data.checksSummary,
      });
      setSavedMsg("Bill approved.");
    } catch {
      setError("Network error while approving.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="py-12 text-center text-sm text-gray-600">
        Loading bill review...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="space-y-4">
        <p className="text-red-700">{error ?? "Bill not found"}</p>
        <Link to="/" className="text-sm font-semibold text-green-900 underline">
          Back to bills
        </Link>
      </div>
    );
  }

  const pages =
    data.renderedPages.length > 0 ? data.renderedPages : data.files;
  const currentPage = pages[pageIdx] ?? pages[0];
  const editable = data.bill.status === "needs_review";

  // Problems first: fail -> warning -> cannot_check -> pass
  const rank: Record<CheckItem["status"], number> = {
    fail: 0,
    warning: 1,
    cannot_check: 2,
    pass: 3,
  };
  const sortedChecks = [...data.checksSummary.checks].sort(
    (a, b) => rank[a.status] - rank[b.status]
  );
  const hasUnsavedChanges = hasUnsavedBillChanges(
    data.bill,
    data.lineItems,
    {
      supplierName,
      supplierGstin,
      billNumber,
      billDate,
      taxable,
      cgst,
      sgst,
      igst,
      other,
      roundOff,
      total,
    },
    items
  );

  async function handleDownloadCsv() {
    if (!id) return;
    setDownloadingCsv(true);
    setError(null);
    try {
      const res = await apiFetch(`/v1/bills/${id}/export.csv`);
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        setError(errJson.error ?? "CSV download failed");
        return;
      }
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const filename = match?.[1] ?? `bill-${id.slice(0, 8)}.csv`;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError("Network error during CSV download.");
    } finally {
      setDownloadingCsv(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to="/"
          className="inline-flex min-h-[44px] items-center gap-1 text-sm font-semibold text-green-900 underline"
        >
          <span>← Back to bills</span>
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          {user?.role === "owner" && (
            <button
              type="button"
              disabled={downloadingCsv}
              onClick={() => void handleDownloadCsv()}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-green-900 bg-white px-3 py-1.5 text-xs font-semibold text-green-900 hover:bg-green-50 disabled:opacity-50"
            >
              <span aria-hidden="true">⬇️</span>
              <span>{downloadingCsv ? "Downloading..." : "Download CSV"}</span>
            </button>
          )}
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${
              data.bill.status === "approved"
                ? "border-green-300 bg-green-50 text-green-900"
                : "border-amber-300 bg-amber-50 text-amber-950"
            }`}
          >
            <span>{data.bill.status === "approved" ? "✅ Approved" : "⚠️ Needs review"}</span>
          </span>
        </div>
      </div>

      {(() => {
        const originBanner = getBillOriginBanner({
          isMock: data.isMock,
          isSyntheticDemo: data.isSyntheticDemo,
        });
        if (!originBanner) return null;
        return (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm font-semibold text-amber-950"
          >
            <span aria-hidden="true">🧪</span>
            <span>{originBanner}</span>
          </div>
        );
      })()}

      {data.possibleDuplicates.length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          <p className="font-semibold">⚠️ Possible duplicate bill details</p>
          <ul className="mt-1 list-inside list-disc text-xs">
            {data.possibleDuplicates.map((d) => (
              <li key={d.id}>
                <Link to={`/bills/${d.id}`} className="underline">
                  Bill #{d.number ?? d.id.slice(0, 8)} ({d.bill_date ?? "no date"}, ₹
                  {d.total ?? "?"})
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Mobile-first: image on top, fields below; desktop: side-by-side */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Image column */}
        <section className="space-y-3 lg:sticky lg:top-4 lg:self-start">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-gray-900">Bill image</h2>
            <div className="flex flex-wrap gap-1.5">
              {pages.map((p, idx) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPageIdx(idx)}
                  className={`min-h-[40px] rounded-lg border px-3 text-xs font-semibold ${
                    idx === pageIdx
                      ? "border-green-900 bg-green-900 text-white"
                      : "border-gray-300 bg-white text-gray-800"
                  }`}
                >
                  Page {p.page}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setZoomed((z) => !z)}
                className="min-h-[40px] rounded-lg border border-gray-300 bg-white px-3 text-xs font-medium text-gray-800"
              >
                {zoomed ? "🔍 Fit" : "🔍 Zoom"}
              </button>
            </div>
          </div>

          <div className="overflow-auto rounded-xl border border-gray-200 bg-gray-50 p-2">
            {currentPage ? (
              <img
                src={currentPage.signedUrl}
                alt={`Bill page ${currentPage.page}`}
                className={
                  zoomed
                    ? "max-w-none w-[160%] rounded"
                    : "mx-auto max-h-[65vh] w-auto rounded object-contain"
                }
              />
            ) : (
              <p className="py-8 text-center text-sm text-gray-500">
                No page image available.
              </p>
            )}
          </div>
        </section>

        {/* Problems first + Editable fields column */}
        <section className="space-y-5">
          {/* Problems first */}
          <div className="space-y-2 rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-bold text-gray-900">
                Checks (problems first)
              </h2>
              <span className="text-xs text-gray-600">
                {TAX_MODE_TEXT[data.checksSummary.taxMode]}
              </span>
            </div>
            <ul className="space-y-2">
              {sortedChecks.map((c, idx) => (
                <li
                  key={`${c.code}-${c.field}-${idx}`}
                  className={`rounded-lg border p-2.5 text-sm ${checkBadgeClass(c.status)}`}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <span aria-hidden="true">{checkIcon(c.status)}</span>
                    <span>{c.label}</span>
                  </div>
                  <p className="mt-0.5 text-xs">{c.message}</p>
                </li>
              ))}
            </ul>
          </div>

          {error && (
            <div
              role="alert"
              className="space-y-2 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-900"
            >
              <p className="font-semibold">⚠️ {error}</p>
              {staleConflict && (
                <button
                  type="button"
                  onClick={() => void loadBill()}
                  className="min-h-[44px] rounded-lg bg-red-900 px-4 py-2 text-xs font-semibold text-white"
                >
                  Reload latest bill
                </button>
              )}
            </div>
          )}

          {savedMsg && (
            <div className="rounded-xl border border-green-300 bg-green-50 p-3 text-sm font-medium text-green-900">
              ✅ {savedMsg}
            </div>
          )}

          {confirmApprove && (
            <div className="space-y-3 rounded-xl border border-amber-400 bg-amber-50 p-4 text-amber-950">
              <p className="text-sm font-semibold">
                ⚠️ This bill has check failures, warnings, or unchecked fields. Approve anyway?
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleApprove(true)}
                  className="min-h-[44px] rounded-lg bg-green-900 px-4 py-2 text-sm font-semibold text-white"
                >
                  Approve anyway
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmApprove(false)}
                  className="min-h-[44px] rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Header & totals form */}
          <div className="space-y-4 rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
            <h2 className="text-base font-bold text-gray-900">Bill details</h2>
            {!editable ? (
              <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {[
                  ["Supplier name", data.bill.supplier_name],
                  ["Supplier GSTIN", data.bill.supplier_gstin],
                  ["Bill number", data.bill.number],
                  ["Bill date", data.bill.bill_date],
                  ["Taxable (₹)", data.bill.taxable],
                  ["CGST (₹)", data.bill.cgst],
                  ["SGST (₹)", data.bill.sgst],
                  ["IGST (₹)", data.bill.igst],
                  ["Other charges (₹)", data.bill.other],
                  ["Round-off (₹)", data.bill.round_off],
                  ["Grand Total (₹)", data.bill.total],
                ].map(([label, val]) => (
                  <div
                    key={label}
                    className={`rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 ${
                      label === "Grand Total (₹)" ? "sm:col-span-2" : ""
                    }`}
                  >
                    <dt className="text-xs font-medium text-gray-600">{label}</dt>
                    <dd
                      className={`mt-0.5 text-sm text-gray-900 ${
                        label === "Grand Total (₹)" ? "text-base font-bold" : "font-medium"
                      }`}
                    >
                      {displayOrDash(val)}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="text-xs font-medium text-gray-700">
                Supplier name
                <input
                  type="text"
                  value={supplierName}
                  placeholder="-"
                  onChange={(e) => setSupplierName(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                Supplier GSTIN
                <input
                  type="text"
                  value={supplierGstin}
                  placeholder="-"
                  onChange={(e) => setSupplierGstin(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm uppercase text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                Bill number
                <input
                  type="text"
                  value={billNumber}
                  placeholder="-"
                  onChange={(e) => setBillNumber(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                Bill date (YYYY-MM-DD)
                <input
                  type="text"
                  value={billDate}
                  onChange={(e) => setBillDate(e.target.value)}
                  placeholder="-"
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                Taxable (₹)
                <input
                  type="text"
                  value={taxable}
                  placeholder="-"
                  onChange={(e) => setTaxable(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                CGST (₹)
                <input
                  type="text"
                  value={cgst}
                  placeholder="-"
                  onChange={(e) => setCgst(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                SGST (₹)
                <input
                  type="text"
                  value={sgst}
                  placeholder="-"
                  onChange={(e) => setSgst(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                IGST (₹)
                <input
                  type="text"
                  value={igst}
                  placeholder="-"
                  onChange={(e) => setIgst(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                Other charges (₹)
                <input
                  type="text"
                  value={other}
                  placeholder="-"
                  onChange={(e) => setOther(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700">
                Round-off (₹)
                <input
                  type="text"
                  value={roundOff}
                  placeholder="-"
                  onChange={(e) => setRoundOff(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900"
                />
              </label>
              <label className="text-xs font-medium text-gray-700 sm:col-span-2">
                Grand Total (₹)
                <input
                  type="text"
                  value={total}
                  placeholder="-"
                  onChange={(e) => setTotal(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-3 text-base font-semibold text-gray-900"
                />
              </label>
            </div>
            )}
          </div>

          {/* Line items */}
          <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-bold text-gray-900">
                Line items ({items.length})
              </h2>
              {(data.bill.status === "needs_review" || data.bill.status === "approved") && (
                <button
                  type="button"
                  disabled={matchingBusy || hasUnsavedChanges}
                  onClick={() => void handleRunMatching()}
                  className="min-h-[44px] rounded-lg border border-green-900 bg-white px-3 text-sm font-semibold text-green-900 hover:bg-green-50 disabled:opacity-50"
                >
                  {matchingBusy ? "Matching..." : "Match products"}
                </button>
              )}
            </div>
            {hasUnsavedChanges && (
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-950">
                ⚠️ Save changes before matching or confirming products.
              </p>
            )}
            {items.map((it, idx) => {
              const detailLine = findLineDetailById(data.lineItems, it.id);
              const matchStatus = !detailLine
                ? "unsaved"
                : detailLine.product_id
                  ? "matched"
                  : detailLine.metadata?.matchStatus === "needs_confirmation"
                    ? "needs_confirmation"
                    : "unmatched";
              const suggestions = detailLine?.metadata?.suggestions ?? [];
              const mockSug = detailLine?.metadata?.mockSuggestion ?? null;
              const canMatch =
                Boolean(detailLine?.id) &&
                !hasUnsavedChanges &&
                (data.bill.status === "needs_review" || data.bill.status === "approved");
              const baseQtyDisplay = formatBaseQuantityWithUnit(
                detailLine?.base_quantity,
                detailLine?.base_unit
              );
              const qtyUnitSummary = formatQuantityWithUnit(
                editable ? it.quantity : detailLine?.quantity,
                editable ? it.unit : detailLine?.unit
              );

              return (
              <div
                key={it.id ?? `unsaved-${it.rowIndex}`}
                className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {matchStatus === "unsaved" ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-gray-300 bg-white px-2.5 py-0.5 text-xs font-medium text-gray-700">
                        Save first to match
                      </span>
                    ) : matchStatus === "matched" ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-green-300 bg-green-50 px-2.5 py-0.5 text-xs font-semibold text-green-900">
                        ✅ Matched: {detailLine?.product_name} ({detailLine?.category_name ?? "Uncategorised"})
                        {baseQtyDisplay ? ` · ${baseQtyDisplay}` : ""}
                      </span>
                    ) : matchStatus === "needs_confirmation" ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-950">
                        ⚠️ Needs confirmation ({detailLine?.category_name ?? "Uncategorised"})
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full border border-gray-300 bg-white px-2.5 py-0.5 text-xs font-medium text-gray-700">
                        ❔ Unmatched · {detailLine?.category_name ?? "Uncategorised"}
                      </span>
                    )}
                    {qtyUnitSummary && (
                      <span className="inline-flex items-center rounded-full border border-gray-200 bg-white px-2 py-0.5 text-xs font-medium text-gray-700">
                        {qtyUnitSummary}
                      </span>
                    )}
                  </div>

                  {detailLine && (data.bill.status === "needs_review" || data.bill.status === "approved") && (
                    <button
                      type="button"
                      disabled={hasUnsavedChanges}
                      onClick={() =>
                        activeMatchItemId === detailLine.id
                          ? setActiveMatchItemId(null)
                          : openMatchPicker(detailLine, mockSug)
                      }
                      className="min-h-[36px] rounded-lg border border-gray-300 bg-white px-2.5 text-xs font-semibold text-gray-800 hover:bg-gray-100 disabled:opacity-50"
                    >
                      {activeMatchItemId === detailLine.id
                        ? "Close"
                        : detailLine.product_id
                          ? "Change product"
                          : "Match product"}
                    </button>
                  )}
                </div>

                {canMatch && detailLine && suggestions.length > 0 && !detailLine.product_id && (
                  <div className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2">
                    <p className="text-xs font-semibold text-amber-950">
                      Suggested matches (tap to confirm):
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {suggestions.map((s) => (
                        <button
                          key={s.productId}
                          type="button"
                          disabled={matchingBusy || hasUnsavedChanges}
                          onClick={() =>
                            void handleConfirmMatch(detailLine.id, {
                              productId: s.productId,
                            })
                          }
                          className="min-h-[40px] rounded-lg border border-amber-400 bg-white px-3 text-xs font-semibold text-gray-900 hover:bg-amber-100 disabled:opacity-50"
                        >
                          Confirm: {s.productName} ({s.categoryName})
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {canMatch && detailLine && mockSug && !detailLine.product_id && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-950">
                    <span>
                      <strong>{mockSug.label}:</strong> {mockSug.suggestedProductName}
                    </span>
                    <button
                      type="button"
                      disabled={hasUnsavedChanges}
                      onClick={() => openMatchPicker(detailLine, mockSug)}
                      className="min-h-[36px] rounded-lg bg-amber-900 px-2.5 text-xs font-semibold text-white disabled:opacity-50"
                    >
                      Review & create
                    </button>
                  </div>
                )}

                {canMatch && detailLine && activeMatchItemId === detailLine.id && (
                  <div className="space-y-3 rounded-lg border border-green-300 bg-white p-3">
                    <div className="space-y-2">
                      <label className="block text-xs font-semibold text-gray-800">
                        Pick existing product
                        <select
                          value={selectedProductId}
                          onChange={(e) => setSelectedProductId(e.target.value)}
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 px-2 text-sm"
                        >
                          <option value="">-- Select product --</option>
                          {products.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.category_name})
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="text"
                          value={boxToPieceInput}
                          onChange={(e) => setBoxToPieceInput(e.target.value)}
                          placeholder="Pieces per box (only if box)"
                          className="min-h-[44px] flex-1 rounded-lg border border-gray-300 px-2 text-xs"
                        />
                        <button
                          type="button"
                          disabled={!selectedProductId || matchingBusy}
                          onClick={() =>
                            void handleConfirmMatch(detailLine.id, {
                              productId: selectedProductId,
                              boxToPiece: boxToPieceInput.trim() || null,
                            })
                          }
                          className="min-h-[44px] rounded-lg bg-green-900 px-3 text-xs font-semibold text-white disabled:opacity-50"
                        >
                          Confirm selected
                        </button>
                      </div>
                    </div>

                    <div className="border-t border-gray-200 pt-2">
                      <p className="mb-2 text-xs font-semibold text-gray-800">
                        Or create new product & save alias:
                      </p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <input
                          type="text"
                          value={newProdName}
                          onChange={(e) => setNewProdName(e.target.value)}
                          placeholder="Product name"
                          className="min-h-[44px] rounded-lg border border-gray-300 px-2 text-xs sm:col-span-2"
                        />
                        <select
                          value={newProdCatId}
                          onChange={(e) => setNewProdCatId(e.target.value)}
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
                          value={newProdBrand}
                          onChange={(e) => setNewProdBrand(e.target.value)}
                          placeholder="Brand (optional)"
                          className="min-h-[44px] rounded-lg border border-gray-300 px-2 text-xs"
                        />
                        <input
                          type="text"
                          value={newProdPack}
                          onChange={(e) => setNewProdPack(e.target.value)}
                          placeholder="Pack size (e.g. 500)"
                          className="min-h-[44px] rounded-lg border border-gray-300 px-2 text-xs"
                        />
                        <select
                          value={newProdUnit}
                          onChange={(e) =>
                            setNewProdUnit(
                              e.target.value as "" | "g" | "ml" | "pcs" | "m"
                            )
                          }
                          className="min-h-[44px] rounded-lg border border-gray-300 px-2 text-xs"
                        >
                          <option value="">Base unit (optional)</option>
                          <option value="g">g</option>
                          <option value="ml">ml</option>
                          <option value="pcs">pcs</option>
                          <option value="m">m</option>
                        </select>
                      </div>
                      <button
                        type="button"
                        disabled={!newProdName.trim() || matchingBusy}
                        onClick={() =>
                          void handleConfirmMatch(detailLine.id, {
                            newProduct: {
                              name: newProdName.trim(),
                              categoryId: newProdCatId || null,
                              brandName: newProdBrand.trim() || null,
                              packSize: newProdPack.trim() || null,
                              baseUnit: newProdUnit || null,
                              boxToPiece: boxToPieceInput.trim() || null,
                            },
                          })
                        }
                        className="mt-2 min-h-[44px] w-full rounded-lg bg-green-900 px-3 text-xs font-semibold text-white disabled:opacity-50"
                      >
                        Create product & confirm match
                      </button>
                    </div>
                  </div>
                )}

                {!editable ? (
                  <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-3">
                    <p className="text-sm font-semibold text-gray-900">
                      #{it.rowIndex + 1} · {displayOrDash(it.rawName)}
                    </p>
                    <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs sm:grid-cols-3">
                      {[
                        [
                          "Qty",
                          formatQuantityWithUnit(detailLine?.quantity, detailLine?.unit) || null,
                        ],
                        ["Free qty", formatQuantityDisplay(detailLine?.free_quantity) || null],
                        ["Unit", detailLine?.unit],
                        ["Rate (₹)", formatDecimalMin2(detailLine?.rate) || null],
                        ["Discount", formatDecimalMin2(detailLine?.discount) || null],
                        ["Tax rate (%)", formatDecimalMin2(detailLine?.tax_rate) || null],
                        ["Tax amount (₹)", formatDecimalMin2(detailLine?.tax_amount) || null],
                        ["Amount (₹)", formatDecimalMin2(detailLine?.amount) || null],
                        ["Batch", detailLine?.batch],
                        ["Expiry", detailLine?.expiry],
                        ["Product", detailLine?.product_name],
                        ["Category", detailLine?.category_name],
                      ].map(([lbl, v]) => (
                        <div key={lbl}>
                          <dt className="text-gray-500">{lbl}</dt>
                          <dd className="font-medium text-gray-900">
                            {displayOrDash(v)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ) : (
                  <>
                    <input
                      type="text"
                      value={it.rawName}
                      placeholder="-"
                      onChange={(e) =>
                        setItems((prev) =>
                          prev.map((p, i) =>
                            i === idx ? { ...p, rawName: e.target.value } : p
                          )
                        )
                      }
                      className="min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-3 text-sm font-medium text-gray-900"
                    />
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      <label className="text-xs text-gray-600">
                        Qty
                        <input
                          type="text"
                          value={it.quantity}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, quantity: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Free qty
                        <input
                          type="text"
                          value={it.freeQuantity}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, freeQuantity: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Unit
                        <input
                          type="text"
                          value={it.unit}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, unit: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Rate (₹)
                        <input
                          type="text"
                          value={it.rate}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, rate: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Discount
                        <input
                          type="text"
                          value={it.discount}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, discount: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Tax rate (%)
                        <input
                          type="text"
                          value={it.taxRate}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, taxRate: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Tax amount (₹)
                        <input
                          type="text"
                          value={it.taxAmount}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, taxAmount: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Amount (₹)
                        <input
                          type="text"
                          value={it.amount}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, amount: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm font-semibold"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Batch
                        <input
                          type="text"
                          value={it.batch}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, batch: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                      <label className="text-xs text-gray-600">
                        Expiry
                        <input
                          type="text"
                          value={it.expiry}
                          placeholder="-"
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, expiry: e.target.value } : p
                              )
                            )
                          }
                          className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-2 text-sm"
                        />
                      </label>
                    </div>
                    <p className="text-xs text-gray-600">
                      Product: <span className="font-medium text-gray-900">{displayOrDash(detailLine?.product_name)}</span>
                      {" · "}
                      Category: <span className="font-medium text-gray-900">{displayOrDash(detailLine?.category_name)}</span>
                    </p>
                  </>
                )}
              </div>
              );
            })}
            {items.length === 0 && (
              <p className="rounded-lg border border-dashed border-gray-300 p-4 text-center text-sm text-gray-600">
                No line items stored on this bill.
              </p>
            )}
          </div>

          {editable && (
            <div className="flex flex-col gap-3 sm:flex-row">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="min-h-[48px] flex-1 rounded-xl border border-green-900 bg-white px-4 py-3 text-base font-semibold text-green-900 hover:bg-green-50 disabled:opacity-50"
              >
                {saving ? "Saving..." : "Save changes"}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleApprove(false)}
                className="min-h-[48px] flex-1 rounded-xl bg-green-900 px-4 py-3 text-base font-semibold text-white hover:bg-green-800 disabled:opacity-50"
              >
                Approve bill
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

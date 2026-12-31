import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../components/AuthContext";
import { apiFetch } from "../lib/auth";

interface BillSummary {
  id: string;
  supplier_name: string | null;
  number: string | null;
  bill_date: string | null;
  total: string | null;
  status: "uploaded" | "processing" | "needs_review" | "approved" | "failed";
  blur_warning: boolean;
  is_mock: boolean;
  is_synthetic_demo?: boolean;
  item_count: number;
  original_image_url: string | null;
  error_message: string | null;
  created_at: string;
}

const STATUS_BADGE: Record<
  BillSummary["status"],
  { icon: string; label: string; classes: string }
> = {
  uploaded: {
    icon: "⏳",
    label: "Queued",
    classes: "bg-gray-100 text-gray-800 border-gray-300",
  },
  processing: {
    icon: "⚙️",
    label: "Reading",
    classes: "bg-gray-100 text-gray-800 border-gray-300",
  },
  needs_review: {
    icon: "⚠️",
    label: "Needs review",
    classes: "bg-amber-50 text-amber-900 border-amber-300",
  },
  approved: {
    icon: "✅",
    label: "Approved",
    classes: "bg-green-50 text-green-900 border-green-300",
  },
  failed: {
    icon: "❌",
    label: "Failed",
    classes: "bg-red-50 text-red-900 border-red-300",
  },
};

const PAGE_SIZE = 20;

export function BillsListPage() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const [bills, setBills] = useState<BillSummary[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [offset, setOffset] = useState(0);

  const [filter, setFilter] = useState<string>(
    () => searchParams.get("status") ?? "all"
  );
  const [searchQ, setSearchQ] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [undatedOnly, setUndatedOnly] = useState(
    () => searchParams.get("undated") === "true"
  );

  const [loading, setLoading] = useState(true);
  const [exportingKind, setExportingKind] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const buildFilterParams = useCallback(
    (includePagination: boolean) => {
      const params = new URLSearchParams();
      if (filter !== "all") params.set("status", filter);
      if (searchQ.trim()) params.set("q", searchQ.trim());
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      if (undatedOnly) params.set("undated", "true");
      if (includePagination) {
        params.set("limit", String(PAGE_SIZE));
        params.set("offset", String(offset));
      }
      const qs = params.toString();
      return qs ? `?${qs}` : "";
    },
    [filter, searchQ, fromDate, toDate, undatedOnly, offset]
  );

  const loadBills = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch(`/v1/bills${buildFilterParams(true)}`);
      const data = (await res.json()) as {
        bills?: BillSummary[];
        pagination?: { total: number };
        error?: string;
      };
      if (!res.ok) {
        setError(data.error ?? "Failed to load bills");
        return;
      }
      setBills(data.bills ?? []);
      setTotalCount(data.pagination?.total ?? data.bills?.length ?? 0);
    } catch {
      setError("Network error while loading bills.");
    } finally {
      setLoading(false);
    }
  }, [buildFilterParams]);

  useEffect(() => {
    void loadBills();
  }, [loadBills]);

  async function handleDownload(
    kind: string,
    urlPath: string,
    fallbackFilename: string
  ) {
    setExportingKind(kind);
    setError(null);
    try {
      const res = await apiFetch(urlPath);
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        setError(data.message ?? data.error ?? "Download failed");
        return;
      }
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const filename = match?.[1] ?? fallbackFilename;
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
      setError("Network error during file download.");
    } finally {
      setExportingKind(null);
    }
  }

  async function handleRetry(billId: string) {
    setBusyId(billId);
    setError(null);
    try {
      const res = await apiFetch(`/v1/bills/${billId}/retry`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string; message?: string };
        setError(data.message ?? data.error ?? "Retry failed");
        return;
      }
      await loadBills();
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(billId: string) {
    if (!window.confirm("Delete this bill and its stored files?")) return;
    setBusyId(billId);
    setError(null);
    try {
      const res = await apiFetch(`/v1/bills/${billId}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        setError(data.error ?? "Delete failed");
        return;
      }
      await loadBills();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Bills</h1>
          <p className="text-sm text-gray-600">
            Uploaded supplier bills for your shop
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {user?.role === "owner" && (
            <>
              <button
                type="button"
                disabled={exportingKind !== null}
                onClick={() =>
                  void handleDownload(
                    "summary",
                    `/v1/exports/bills.csv${buildFilterParams(false)}`,
                    "pramaan-bills.csv"
                  )
                }
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-green-900 bg-white px-3 py-2 text-sm font-semibold text-green-900 hover:bg-green-50 disabled:opacity-50"
              >
                <span aria-hidden="true">⬇️</span>
                <span>
                  {exportingKind === "summary" ? "Exporting..." : "Summary CSV"}
                </span>
              </button>
              <button
                type="button"
                disabled={exportingKind !== null}
                onClick={() =>
                  void handleDownload(
                    "items",
                    `/v1/exports/items.csv${buildFilterParams(false)}`,
                    "pramaan-items.csv"
                  )
                }
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-green-900 bg-white px-3 py-2 text-sm font-semibold text-green-900 hover:bg-green-50 disabled:opacity-50"
              >
                <span aria-hidden="true">📋</span>
                <span>
                  {exportingKind === "items" ? "Exporting..." : "All items CSV"}
                </span>
              </button>
              <button
                type="button"
                disabled={exportingKind !== null}
                onClick={() =>
                  void handleDownload(
                    "zip",
                    `/v1/exports/bills.zip${buildFilterParams(false)}`,
                    "pramaan-bills.zip"
                  )
                }
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-green-900 bg-white px-3 py-2 text-sm font-semibold text-green-900 hover:bg-green-50 disabled:opacity-50"
              >
                <span aria-hidden="true">🗜️</span>
                <span>
                  {exportingKind === "zip" ? "Exporting..." : "Separate files (ZIP)"}
                </span>
              </button>
            </>
          )}
          <Link
            to="/upload"
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-green-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-green-800"
          >
            <span aria-hidden="true">➕</span>
            <span>Upload bill</span>
          </Link>
        </div>
      </div>

      {/* Search & Date Filters */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setOffset(0);
          void loadBills();
        }}
        className="grid grid-cols-1 gap-2 rounded-xl border border-gray-200 bg-white p-3 sm:grid-cols-4"
      >
        <input
          type="text"
          value={searchQ}
          onChange={(e) => {
            setSearchQ(e.target.value);
            setOffset(0);
          }}
          placeholder="Search bill # or supplier..."
          className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm sm:col-span-2"
        />
        <input
          type="date"
          aria-label="From date"
          value={fromDate}
          onChange={(e) => {
            setFromDate(e.target.value);
            setOffset(0);
          }}
          className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm"
        />
        <input
          type="date"
          aria-label="To date"
          value={toDate}
          onChange={(e) => {
            setToDate(e.target.value);
            setOffset(0);
          }}
          className="min-h-[44px] rounded-lg border border-gray-300 px-3 text-sm"
        />
        <label className="flex min-h-[36px] items-center gap-2 text-xs font-medium text-gray-700 sm:col-span-4">
          <input
            type="checkbox"
            checked={undatedOnly}
            onChange={(e) => {
              setUndatedOnly(e.target.checked);
              setOffset(0);
            }}
            className="h-4 w-4 accent-green-900"
          />
          <span>Only bills missing bill date</span>
        </label>
      </form>

      <div className="flex flex-wrap gap-2">
        {[
          ["all", "All"],
          ["needs_review", "Needs review"],
          ["uploaded", "Queued"],
          ["failed", "Failed"],
          ["approved", "Approved"],
        ].map(([val, label]) => (
          <button
            key={val}
            type="button"
            onClick={() => {
              setFilter(val);
              setOffset(0);
            }}
            className={`min-h-[40px] rounded-lg border px-3 py-1.5 text-sm font-medium ${
              filter === val
                ? "border-green-900 bg-green-900 text-white"
                : "border-gray-300 bg-white text-gray-800 hover:bg-gray-50"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
        >
          <span aria-hidden="true">⚠️</span>
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-600">
          Loading bills...
        </div>
      ) : bills.length === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-300 p-8 text-center">
          <p className="text-base font-medium text-gray-800">No matching bills</p>
          <p className="mt-1 text-sm text-gray-600">
            Upload a photo or PDF of a supplier bill, or clear your filters.
          </p>
        </div>
      ) : (
        <>
          <ul className="space-y-3">
            {bills.map((bill) => {
              const badge = STATUS_BADGE[bill.status];
              return (
                <li
                  key={bill.id}
                  className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${badge.classes}`}
                        >
                          <span aria-hidden="true">{badge.icon}</span>
                          <span>{badge.label}</span>
                        </span>
                        {bill.blur_warning && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900">
                            <span aria-hidden="true">📷</span>
                            <span>Blurry photo</span>
                          </span>
                        )}
                        {bill.is_mock && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900">
                            <span>Sample data</span>
                          </span>
                        )}
                        {!bill.is_mock && bill.is_synthetic_demo && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900">
                            <span>Synthetic demo bill</span>
                          </span>
                        )}
                      </div>
                      <p className="text-base font-semibold text-gray-900">
                        <Link
                          to={`/bills/${bill.id}`}
                          className="text-green-900 underline hover:text-green-800"
                        >
                          {bill.number
                            ? `Bill #${bill.number}`
                            : `Bill ${bill.id.slice(0, 8)}`}
                        </Link>
                        {bill.supplier_name ? ` · ${bill.supplier_name}` : ""}
                      </p>
                      <p className="text-sm text-gray-600">
                        {bill.bill_date ? `Date: ${bill.bill_date} · ` : "Date missing · "}
                        {bill.total ? `Total: ₹${bill.total}` : "Total pending"} ·{" "}
                        {bill.item_count} {bill.item_count === 1 ? "item" : "items"}
                      </p>
                      {bill.error_message && (
                        <p className="text-xs text-red-700">{bill.error_message}</p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {user?.role === "owner" && (
                        <button
                          type="button"
                          disabled={exportingKind !== null}
                          onClick={() =>
                            void handleDownload(
                              `bill-${bill.id}`,
                              `/v1/bills/${bill.id}/export.csv`,
                              `bill-${bill.id.slice(0, 8)}.csv`
                            )
                          }
                          className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50"
                        >
                          <span aria-hidden="true">📄</span>
                          <span>Download CSV</span>
                        </button>
                      )}
                      {bill.original_image_url && (
                        <a
                          href={bill.original_image_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50"
                        >
                          <span aria-hidden="true">🖼️</span>
                          <span>Original</span>
                        </a>
                      )}
                      {(bill.status === "failed" || bill.status === "uploaded") && (
                        <button
                          type="button"
                          disabled={busyId === bill.id}
                          onClick={() => handleRetry(bill.id)}
                          className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50"
                        >
                          <span aria-hidden="true">🔄</span>
                          <span>Retry</span>
                        </button>
                      )}
                      {user?.role === "owner" && (
                        <button
                          type="button"
                          disabled={busyId === bill.id}
                          onClick={() => handleDelete(bill.id)}
                          className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-800 hover:bg-red-100 disabled:opacity-50"
                        >
                          <span aria-hidden="true">🗑️</span>
                          <span>Delete</span>
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>

          {/* Pagination */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-sm text-gray-700">
            <span>
              Showing {offset + 1}–{Math.min(offset + bills.length, totalCount)} of{" "}
              {totalCount}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                className="min-h-[40px] rounded-lg border border-gray-300 bg-white px-3 font-medium disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={offset + PAGE_SIZE >= totalCount}
                onClick={() => setOffset((o) => o + PAGE_SIZE)}
                className="min-h-[40px] rounded-lg border border-gray-300 bg-white px-3 font-medium disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

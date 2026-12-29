import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../components/AuthContext";
import { apiFetch } from "../lib/auth";

interface BillSummary {
  id: string;
  number: string | null;
  bill_date: string | null;
  total: string | null;
  status: "uploaded" | "processing" | "needs_review" | "approved" | "failed";
  blur_warning: boolean;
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

export function BillsListPage() {
  const { user } = useAuth();
  const [bills, setBills] = useState<BillSummary[]>([]);
  const [filter, setFilter] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadBills = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const qs = filter === "all" ? "" : `?status=${encodeURIComponent(filter)}`;
      const res = await apiFetch(`/v1/bills${qs}`);
      const data = (await res.json()) as { bills?: BillSummary[]; error?: string };
      if (!res.ok) {
        setError(data.error ?? "Failed to load bills");
        return;
      }
      setBills(data.bills ?? []);
    } catch {
      setError("Network error while loading bills.");
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    void loadBills();
  }, [loadBills]);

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
      setBills((prev) => prev.filter((b) => b.id !== billId));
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
        <Link
          to="/upload"
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-green-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-green-800"
        >
          <span aria-hidden="true">➕</span>
          <span>Upload bill</span>
        </Link>
      </div>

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
            onClick={() => setFilter(val)}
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
          <p className="text-base font-medium text-gray-800">No bills yet</p>
          <p className="mt-1 text-sm text-gray-600">
            Upload a photo or PDF of a supplier bill to get started.
          </p>
          <Link
            to="/upload"
            className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-green-900 px-4 py-2 text-sm font-semibold text-white"
          >
            <span aria-hidden="true">⬆️</span>
            <span>Upload your first bill</span>
          </Link>
        </div>
      ) : (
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
                    </div>
                    <p className="text-base font-semibold text-gray-900">
                      {bill.number ? `Bill #${bill.number}` : `Bill ${bill.id.slice(0, 8)}`}
                    </p>
                    <p className="text-sm text-gray-600">
                      {bill.bill_date ? `Date: ${bill.bill_date} · ` : ""}
                      {bill.total ? `Total: ₹${bill.total}` : "Total pending"}
                    </p>
                    {bill.error_message && (
                      <p className="text-xs text-red-700">{bill.error_message}</p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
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
      )}
    </div>
  );
}

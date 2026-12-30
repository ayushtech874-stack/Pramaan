import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiFetch } from "../lib/auth";

interface SpendGroupRow {
  key: string;
  id: string | null;
  name: string;
  spend: string;
  sharePercent: number;
  billCount: number;
  lineCount: number;
}

interface SpendReportResponse {
  month: string;
  prevMonth: string;
  groupBy: "category" | "brand" | "product";
  summary: {
    itemSpend: string;
    unexplainedDifference: string;
    hasUnexplainedDifference: boolean;
    unexplainedBillIds: string[];
    cgst: string;
    sgst: string;
    igst: string;
    taxTotal: string;
    other: string;
    roundOff: string;
    grandTotal: string;
    billCount: number;
  };
  comparison: {
    prevGrandTotal: string;
    deltaAmount: string;
    deltaPercent: number | null;
  };
  warnings: {
    undatedApprovedCount: number;
    missingTotalApprovedCount: number;
    duplicateWarningCount: number;
    duplicateBillIds: string[];
    includesMockData: boolean;
  };
  rows: SpendGroupRow[];
}

function getDefaultMonth(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value ?? "2026";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${y}-${m}`;
}

export function SpendPage() {
  const [month, setMonth] = useState<string>(getDefaultMonth);
  const [groupBy, setGroupBy] = useState<"category" | "brand" | "product">("category");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [categoryLabel, setCategoryLabel] = useState<string | null>(null);
  const [brandId, setBrandId] = useState<string | null>(null);
  const [brandLabel, setBrandLabel] = useState<string | null>(null);

  const [report, setReport] = useState<SpendReportResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ month, group_by: groupBy });
      if (categoryId) params.set("categoryId", categoryId);
      if (brandId) params.set("brandId", brandId);
      const res = await apiFetch(`/v1/reports/spend?${params.toString()}`);
      const json = (await res.json()) as SpendReportResponse & { error?: string };
      if (!res.ok) {
        setError(json.error ?? "Failed to load spend report");
        return;
      }
      setReport(json);
    } catch {
      setError("Network error while loading spend report.");
    } finally {
      setLoading(false);
    }
  }, [month, groupBy, categoryId, brandId]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  function resetDrill() {
    setCategoryId(null);
    setCategoryLabel(null);
    setBrandId(null);
    setBrandLabel(null);
    setGroupBy("category");
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Monthly Spend</h1>
          <p className="text-sm text-gray-600">
            Approved bills only, grouped by bill date
          </p>
        </div>
        <input
          type="month"
          aria-label="Select month"
          value={month}
          onChange={(e) => setMonth(e.target.value)}
          className="min-h-[44px] rounded-lg border border-gray-300 bg-white px-3 text-sm font-medium"
        />
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-900"
        >
          ❌ {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-600">
          Loading spend report...
        </div>
      ) : (
        report && (
          <>
            {/* Warnings */}
            <div className="space-y-2">
              {report.warnings.includesMockData && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                  ⚠️ <strong>Sample data included:</strong> Some approved bills in this
                  report use mock extraction data (excluded in production).
                </div>
              )}
              {report.warnings.undatedApprovedCount > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                  ⚠️ <strong>{report.warnings.undatedApprovedCount}</strong> approved
                  bill(s) have no bill date and are not counted here.{" "}
                  <Link
                    to="/?status=approved&undated=true"
                    className="font-semibold underline"
                  >
                    View undated bills
                  </Link>
                </div>
              )}
              {report.warnings.missingTotalApprovedCount > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                  ⚠️ <strong>{report.warnings.missingTotalApprovedCount}</strong>{" "}
                  approved bill(s) in {report.month} have no grand total and are
                  excluded.
                </div>
              )}
              {report.warnings.duplicateWarningCount > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                  ⚠️ <strong>{report.warnings.duplicateWarningCount}</strong> approved
                  bill(s) look like duplicates:{" "}
                  {report.warnings.duplicateBillIds.map((bid, i) => (
                    <span key={bid}>
                      {i > 0 ? ", " : ""}
                      <Link to={`/bills/${bid}`} className="font-semibold underline">
                        {bid.slice(0, 8)}
                      </Link>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Summary & Month Comparison */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                  Total Spend ({report.month})
                </p>
                <p className="mt-1 text-3xl font-bold text-green-900">
                  ₹{report.summary.grandTotal}
                </p>
                <p className="mt-1 text-xs text-gray-600">
                  Across {report.summary.billCount} approved bill(s)
                </p>
              </div>

              <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                  Vs {report.prevMonth}
                </p>
                <p className="mt-1 text-2xl font-bold text-gray-900">
                  {Number(report.comparison.deltaAmount) >= 0 ? "+" : ""}₹
                  {report.comparison.deltaAmount}
                  {report.comparison.deltaPercent !== null && (
                    <span className="ml-2 text-sm font-semibold text-gray-600">
                      ({report.comparison.deltaPercent > 0 ? "+" : ""}
                      {report.comparison.deltaPercent}%)
                    </span>
                  )}
                </p>
                <p className="mt-1 text-xs text-gray-600">
                  Previous month: ₹{report.comparison.prevGrandTotal}
                </p>
              </div>
            </div>

            {/* Reconciliation Breakdown */}
            <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
              <h2 className="text-base font-bold text-gray-900">
                Reconciliation with bill totals
              </h2>
              <dl className="mt-3 space-y-2 text-sm">
                <div className="flex justify-between">
                  <dt className="text-gray-600">Item spend (pre-tax)</dt>
                  <dd className="font-semibold text-gray-900">
                    ₹{report.summary.itemSpend}
                  </dd>
                </div>
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-1 ${
                    report.summary.hasUnexplainedDifference
                      ? "border border-amber-300 bg-amber-50 text-amber-950"
                      : ""
                  }`}
                >
                  <dt>
                    Unexplained difference
                    {report.summary.unexplainedBillIds.length > 0 && (
                      <span className="ml-2 text-xs">
                        (Check:{" "}
                        {report.summary.unexplainedBillIds.map((bid, i) => (
                          <span key={bid}>
                            {i > 0 ? ", " : ""}
                            <Link
                              to={`/bills/${bid}`}
                              className="font-semibold underline"
                            >
                              {bid.slice(0, 8)}
                            </Link>
                          </span>
                        ))}
                        )
                      </span>
                    )}
                  </dt>
                  <dd className="font-semibold">
                    ₹{report.summary.unexplainedDifference}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-gray-600">
                    Tax (CGST ₹{report.summary.cgst} + SGST ₹{report.summary.sgst} +
                    IGST ₹{report.summary.igst})
                  </dt>
                  <dd className="font-semibold text-gray-900">
                    ₹{report.summary.taxTotal}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-gray-600">Other charges</dt>
                  <dd className="font-semibold text-gray-900">
                    ₹{report.summary.other}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-gray-600">Round-off</dt>
                  <dd className="font-semibold text-gray-900">
                    ₹{report.summary.roundOff}
                  </dd>
                </div>
                <div className="flex justify-between border-t border-gray-200 pt-2 text-base font-bold text-gray-900">
                  <dt>Bill grand total</dt>
                  <dd>₹{report.summary.grandTotal}</dd>
                </div>
              </dl>
            </div>

            {/* Drill-down Controls & Table */}
            <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                  {(["category", "brand", "product"] as const).map((g) => (
                    <button
                      key={g}
                      type="button"
                      onClick={() => setGroupBy(g)}
                      className={`min-h-[40px] rounded-lg px-3 py-1.5 text-sm font-semibold capitalize ${
                        groupBy === g
                          ? "bg-green-900 text-white"
                          : "border border-gray-300 bg-white text-gray-800"
                      }`}
                    >
                      {g}
                    </button>
                  ))}
                </div>
                {(categoryId || brandId) && (
                  <button
                    type="button"
                    onClick={resetDrill}
                    className="min-h-[36px] rounded-lg border border-gray-300 px-3 text-xs font-semibold text-gray-800"
                  >
                    Reset drill-down
                  </button>
                )}
              </div>

              {(categoryLabel || brandLabel) && (
                <p className="text-xs text-gray-600">
                  Filter: {categoryLabel ?? "All categories"}
                  {brandLabel ? ` → ${brandLabel}` : ""}
                </p>
              )}

              {report.rows.length === 0 ? (
                <p className="text-sm text-gray-600">
                  No line-item spend recorded for {report.month}.
                </p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {report.rows.map((row) => {
                    const canDrill =
                      (groupBy === "category" && row.id) ||
                      (groupBy === "brand" && row.id);
                    return (
                      <li
                        key={row.key}
                        className="flex flex-wrap items-center justify-between gap-2 py-3"
                      >
                        <div>
                          {canDrill ? (
                            <button
                              type="button"
                              onClick={() => {
                                if (groupBy === "category" && row.id) {
                                  setCategoryId(row.id);
                                  setCategoryLabel(row.name);
                                  setGroupBy("brand");
                                } else if (groupBy === "brand" && row.id) {
                                  setBrandId(row.id);
                                  setBrandLabel(row.name);
                                  setGroupBy("product");
                                }
                              }}
                              className="text-left font-semibold text-green-900 underline"
                            >
                              {row.name}
                            </button>
                          ) : (
                            <span className="font-semibold text-gray-900">
                              {row.name}
                            </span>
                          )}
                          <p className="text-xs text-gray-500">
                            {row.billCount} bill(s) · {row.lineCount} item(s) ·{" "}
                            {row.sharePercent}% of item spend
                          </p>
                        </div>
                        <span className="text-base font-bold text-gray-900">
                          ₹{row.spend}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )
      )}
    </div>
  );
}

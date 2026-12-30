# Phase 6 — History, Spend Reports & CSV Export

---

## Step 6(a): Filtered History, Reconciled Monthly Spend & Safe CSV Export

### 1. What Was Built and Why
- **Exact-Decimal Spend Calculation ([reports.ts](../../packages/shared/src/reports.ts)):** `computeMonthlySpendReport()` aggregates only `approved` bills by `bill_date` (`YYYY-MM`), splits tax-inclusive line items using `tax_amount`, then `tax_rate` (`amount * 100 / (100 + rate)`), and only then proportional allocation, and computes `unexplainedDifference = total - tax - other - roundOff - itemSpend` (flagged when `> ₹1.00`) so reports never hide unexplained money even when `taxable` is empty.
- **Paginated History ([filters.ts](../../apps/api/src/modules/bills/filters.ts), [bills/routes.ts](../../apps/api/src/modules/bills/routes.ts)):** `GET /v1/bills` supports `status`, `q`, `from`, `to`, `supplierId`, `undated`, `limit`, and `offset`, returning `supplier_name`, `is_mock`, `original_image_url`, and `pagination`.
- **Owner-Only Reports & CSV Export ([reports/routes.ts](../../apps/api/src/modules/reports/routes.ts)):**
  - `GET /v1/reports/spend` (`requireRole("owner")`): excludes mock bills in `production`, reports `undatedApprovedCount`, `missingTotalApprovedCount`, `duplicateWarningCount`, and month-over-month comparison.
  - `GET /v1/exports/bills.csv` (`requireRole("owner")`): exports **all** bills matching the active filters (no pagination limit), prepends UTF-8 BOM (`0xEF 0xBB 0xBF`) for Excel Hindi support, includes `is_mock`, and applies spreadsheet formula injection protection (`'` prefix) to **text cells only** (leaving negative numbers like `-0.50` intact).
- **Tests:** Added [packages/shared/tests/reports.test.ts](../../packages/shared/tests/reports.test.ts) and [apps/api/tests/reports-export.test.ts](../../apps/api/tests/reports-export.test.ts).

### 2. The Intuition
A shop owner needs numbers they can trust and reconcile with their bank/cash register. Showing `"Unexplained difference"` when a bill doesn't add up, keeping negative `round_off` numeric in Excel, and blocking `staff` from viewing shop-wide spend totals prevents silent errors and data leaks.

### 3. How Data and Code Flow
```mermaid
flowchart LR
    Bills["GET /v1/bills (paginated + filters)"] --> Filter["buildBillFilterWhere()"]
    CSV["GET /v1/exports/bills.csv (owner-only, all rows)"] --> Filter
    Spend["GET /v1/reports/spend (owner-only)"] --> Load["loadApprovedBillsForRange()"]
    Load --> Calc["computeMonthlySpendReport() (BigInt paise)"]
    Calc --> Reconcile["itemSpend + unexplained + tax + other + roundOff = grandTotal"]
```

### 4. Key Files & Functions
- `computeMonthlySpendReport()` in `packages/shared/src/reports.ts`
- `buildBillFilterWhere()` in `apps/api/src/modules/bills/filters.ts`
- `createReportsRouter()`, `sanitizeCsvText()`, `formatCsvNumericCell()` in `apps/api/src/modules/reports/routes.ts`

### 5. Why This Approach & Alternatives
- **Exact `BigInt` paise math in shared TypeScript** vs SQL `SUM` only: Reusing `runBillConsistencyChecks()` in TypeScript guarantees the review screen and spend reports agree on tax mode (`inclusive`, `exclusive`, `ambiguous`, `neither`) without floating-point drift.

### 6. Errors We Hit and How We Fixed Them
- `fetch().text()` strips the 3-byte UTF-8 BOM (`0xEF 0xBB 0xBF`), causing `.startsWith("\uFEFF")` in the test to return `false`; verified raw BOM bytes via `Buffer.from(await csvRes.arrayBuffer())`.
- Raised `testTimeout` to `15_000` in `vitest.config.ts` so `argon2id` + BullMQ + PDF integration tests don't time out at 5s.

### 7. Security & Scaling Points
- `GET /v1/reports/spend` and `GET /v1/exports/bills.csv` enforce `requireRole("owner")` (`403` for `staff`) and RLS via `withShopTransaction`.
- Formula injection guard (`=`, `+`, `-`, `@`, `\t`, `\r`) protects Excel users on untrusted supplier/bill text while keeping numeric columns strictly numeric.

### 8. Full-Stack Concepts Used
- Exact integer-paise arithmetic, UTF-8 BOM (`EF BB BF`) for Excel, CSV formula injection (CWE-1236) mitigation, RBAC (`owner` vs `staff`), and RLS shop isolation.

### 9. Interview Questions with Answers
1. **Why must the CSV formula guard apply only to text cells and not numeric cells?**
   A negative `round_off` like `-0.50` starts with `-`. Prefixing it with `'` turns it into a text string in Excel so `SUM()` formulas ignore it. Applying the guard only to text columns neutralizes `=CMD|...` payloads while keeping numbers valid.
2. **Why subtract `tax_amount` or divide by `(100 + tax_rate)` before proportional allocation on tax-inclusive bills?**
   If a bill has mixed GST rates (e.g., 5% atta and 18% soap), proportional allocation would shift tax from the 18% item onto the 5% item, distorting category spend.

### 10. Questions for You to Answer Yourself
1. Why are approved bills with `bill_date IS NULL` excluded from monthly spend totals and shown as a warning instead?
2. What does `"Unexplained difference"` tell the shop owner when a bill has `"neither"` tax mode?
3. Why does `GET /v1/exports/bills.csv` ignore `limit` and `offset` while `GET /v1/bills` paginates them?

---

## Step 6(b): Web History Filters, Authenticated CSV Download & `/spend` Screen

### 1. Pre-6(b) Fix
- **`sanitizeCsvText()` ([reports/routes.ts](../../apps/api/src/modules/reports/routes.ts)):** Updated to check `/^[=+\-@\t\r]/.test(str)` on the untrimmed string as well as `/^[=+\-@]/.test(str.trimStart())`, so text starting with a tab or carriage return is also guarded (tested in `reports-export.test.ts`).

### 2. Web Screens Added/Updated
- **`apps/web/src/pages/BillsListPage.tsx`:** Added search (`q`), date range (`from`/`to`), `undated` checkbox, pagination (`Previous`/`Next`), `"Original"` image link, and owner-only `"Export CSV"` button using `apiFetch()` + `Blob` download (so the `Authorization` header is sent).
- **`apps/web/src/pages/SpendPage.tsx`**, **`App.tsx`**, **`AppShell.tsx`:** Added `/spend` (hidden from `staff` in `AppShell` and redirected to `/` for `staff` via `RequireAuth ownerOnly`) with month selector, month-over-month comparison, warnings (mock data, undated bills link, missing totals, duplicate bill links), full reconciliation breakdown (`Unexplained difference` linking to affected bills), and `Category → Brand → Product` drill-down.

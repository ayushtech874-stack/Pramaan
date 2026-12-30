# Phase 4 — Consistency Checks, Duplicates & Review Screen (Step 4a)

> **Stack:** React + Vite + React Router + Tailwind CSS (TypeScript) in `apps/web`.
> **Status:** Step 4(a) built and production-built; DB-backed suites require Docker Desktop running to execute.

---

## 1. What was built and why (Step 4a)

1. **Web scaffold (`apps/web`)**:
   - Vite + React 19 + React Router 7 + Tailwind CSS v4 (TypeScript), mobile-first white background, dark text, deep green accent (`bg-green-900`), amber warnings, Noto Sans + Noto Sans Devanagari font stack, and `>= 44px` touch targets with icon + text labels.
   - Dev server on port `3000` (`host: true` so a phone on the same Wi-Fi can open it) proxying `/v1` to the Express API (`http://localhost:4000`, `changeOrigin: false`, `xfwd: true`).
2. **Same-origin cookies, CSRF & proxy rate-limit safety**:
   - Because Vite proxies `/v1/*` directly to Express, `Path=/v1/auth` on the `HttpOnly` `pramaan_refresh` cookie works on the same origin without exposing the refresh token to JavaScript.
   - `apps/web/src/lib/auth.ts` keeps the access token **only in memory**, sends `X-Requested-With: XMLHttpRequest` on `/v1/auth/refresh` and `/v1/auth/logout`, and serializes refreshes across tabs using `navigator.locks` when available — falling back to a `localStorage` lease + `BroadcastChannel` when `navigator.locks` is unavailable (such as plain HTTP on a phone LAN IP).
   - `apps/api/src/app.ts` sets `app.set("trust proxy", 1)` so `express-rate-limit` uses the client's `X-Forwarded-For` IP rather than treating every proxied user as `127.0.0.1`.
3. **Production same-origin serving**:
   - In production, `apps/web` builds static files to `apps/web/dist`. Either Express serves `apps/web/dist` as static assets (with an `index.html` fallback for non-`/v1` routes) or a reverse proxy (Nginx/Caddy) routes `/v1/*` to Express and `/` to `apps/web/dist` on the same origin.
4. **Screens built in 4(a)**:
   - `/login` ([LoginPage.tsx](file:///d:/Pramaan/apps/web/src/pages/LoginPage.tsx))
   - `/signup` ([SignupPage.tsx](file:///d:/Pramaan/apps/web/src/pages/SignupPage.tsx))
   - `/change-password` ([ChangePasswordPage.tsx](file:///d:/Pramaan/apps/web/src/pages/ChangePasswordPage.tsx))
   - `/` ([BillsListPage.tsx](file:///d:/Pramaan/apps/web/src/pages/BillsListPage.tsx)) — filterable bills list, status badges, retry, owner-only delete
   - `/upload` ([UploadPage.tsx](file:///d:/Pramaan/apps/web/src/pages/UploadPage.tsx)) — JPG/PNG/PDF upload, `409 DUPLICATE_FILE` warning defaulting to Cancel, `blurWarning` notice

---

## 2. How data and code flow

```mermaid
flowchart LR
  Phone["Phone / Laptop Browser<br/>:3000 (React + Memory Token)"] -->|/v1/* + HttpOnly Cookie| Vite["Vite Dev Proxy / Prod Reverse Proxy<br/>(sets X-Forwarded-For)"]
  Vite -->|/v1/*| Express["Express API :4000<br/>(trust proxy = 1, CSRF, RLS)"]
```

---

## 3. Errors we hit and how we fixed them

1. **`tsconfig.base.json` inherited `NodeNext` module resolution in `apps/web`**: `tsc --noEmit` rejected extensionless React/Vite imports. Overrode `"module": "ESNext"` and `"moduleResolution": "Bundler"` in `apps/web/tsconfig.json`.
2. **Docker Desktop not running during final `vitest run`**: `npm run typecheck`, `vite build`, and all 7 non-Docker test suites (26 tests, including `auth-refresh.test.ts`) passed; the 7 DB suites failed in `beforeAll` with `ECONNREFUSED 127.0.0.1:5433`.

---

## 4. 3 questions for you to answer yourself

1. Why does `apps/web` keep the `accessToken` in a JavaScript variable instead of `localStorage`, while keeping the refresh token in an `HttpOnly` cookie?
2. Why did we need `app.set("trust proxy", 1)` on Express once Vite began proxying `/v1` requests?
3. What happens on a phone over `http://<laptop-ip>:3000` if `navigator.locks` is `undefined`, and how does `auth.ts` still prevent two tabs from racing on `/v1/auth/refresh`?

### `TRUST_PROXY` Fix
- `TRUST_PROXY` is now an environment setting (`0` by default in `apps/api/src/config/env.ts` and `.env.example`).
- When `TRUST_PROXY=0` (direct API exposure), Express ignores `X-Forwarded-For` so attackers cannot spoof the header to bypass login/signup rate limits.
- When `TRUST_PROXY=1` (behind the Vite dev proxy or a single-hop reverse proxy), Express uses `X-Forwarded-For` so users behind the proxy do not share a single `127.0.0.1` rate-limit bucket. Both cases are verified in `apps/api/tests/proxy-rate-limit.test.ts`, and the full suite passes (**67/67 tests**).


---

## Step 4(b) — Consistency Checks, PDF/Image Processing & Migration 006

### 1. What was built and why
- **Migration `006_derived_pages_and_corrections.sql`** (applied to dev & test DBs; `001`–`005` untouched):
  - Added `bill_rendered_pages` with composite FK `(shop_id, bill_id)` and RLS so every derived PNG page is tracked by shop.
  - Added `corrections` audit table and `bills.approved_by` / `bills.approved_at` (ready for Step 4c).
  - Updated `sweeper_find_unreferenced_keys()` to check **both** `bill_files` and `bill_rendered_pages`, protecting derived pages from the orphan sweep while their bill exists.
  - Updated `auth_delete_shop_account()` and `DELETE /v1/bills/:id` to queue derived `bill_rendered_pages` keys into `pending_file_deletions` alongside `bill_files`.
- **Exact-Decimal Consistency Checks (`packages/shared/src/checks.ts`)**:
  - Uses `BigInt` scaled by `10^4` (`parseDecimalScaled`) so there is zero JavaScript floating-point drift.
  - Infers **tax-inclusive vs tax-exclusive** from bill totals (`detectTaxMode`): if `sum(line_items.amount) + other + round_off ≈ total` while `taxSum > 0`, rates/amounts are tax-inclusive; if `sum(line_items.amount) + taxSum + other + round_off ≈ total`, they are tax-exclusive.
  - Stated tolerances: **±₹0.50** per line, **±₹1.00** for bill total, **±₹0.02** for CGST=SGST. Free quantity adds `0` to line amount.
  - Missing inputs return `"Cannot check"` (never `"Numbers agree"`). Unusual GSTIN state codes (`< 01` or `> 38`) return a `warning` (`"Unusual state code"`), not an error. Never labels a bill `"genuine"` or `"fake"`.
- **PDF-to-PNG & Image Resizing (`apps/worker/src/media.ts`, `processor.ts`)**:
  - Renders up to 5 PDF pages via `pdfjs-dist` + `@napi-rs/canvas`, auto-rotates images by EXIF (`sharp().rotate()`), resizes all pages to `<= 2048px` on the longest side, strips metadata, uploads to `shops/<shop_id>/bills/<bill_id>/rendered-page-<n>.png`, and records them in `bill_rendered_pages`.

### Step 4(b) Review Fixes
- **Unique per-run storage keys:** Derived pages now upload to `shops/<shop_id>/bills/<bill_id>/runs/<run_id>/rendered-page-<n>.png`, so an overlapping job run that sees `protected` never deletes the first run's recorded images. Replaced keys on retry are queued into `pending_file_deletions`.
- **Duplicate reuse:** Now renders and records `bill_rendered_pages` for the duplicate bill as well, and copies `isMock` from the source bill's latest `ok` `extraction_runs` row instead of always setting `isMock: true`.
- **PDF scale cap:** Removed the `0.5` minimum scale floor in `media.ts` so huge PDFs (e.g. `10000×10000` pt) still cap at `<= 2048px` before rendering; verified visible PDF text renders non-blank.
- **Checks improvements:**
  - Missing one of CGST/SGST returns `"Cannot check"`.
  - `"today"` uses `Asia/Kolkata` (`getTodayKolkataIso`).
  - `detectTaxMode` returns `"exclusive" | "inclusive" | "ambiguous" | "neither"`, catches wrong `totals.taxable` on exclusive bills, and returns `"Cannot check"` if a line amount is missing when tax is present.
  - Tiered line tolerances: `<= ₹0.05` pass (`"Numbers agree"`), `₹0.05–₹0.50` warning (`"Small rounding difference"`), `> ₹0.50` fail (`"Check needed"`).


---

## Step 4(c): Edit, Approve, Concurrency & Mobile-First Review Screen

### 1. What Was Built and Why
- **`packages/shared/src/checks.ts`**: Allowed `sector: "other"` in `BillCheckInput` and updated `"neither"` and `"ambiguous"` `BILL_TOTAL` messages to plain English (`"Neither tax-included nor tax-added total matches printed total..."` and `"Both tax-included and tax-added totals fit."`).
- **`apps/api/src/modules/bills/review-service.ts`**: Added Zod validation (`PatchBillSchema`, `ApproveBillSchema`), `computeChecksForBill`, `resolveOrCreateSupplier` (looks up or inserts a shop supplier by GSTIN or name), `loadPossibleDuplicates` (metadata duplicate warning when another non-failed bill shares `number` + `bill_date`), `isBillMockFromRuns` (`model === 'mock-phase3'` or `raw_output.isMock === true`), and `sameTimestamp`.
- **`apps/api/src/modules/bills/routes.ts`**:
  - Extended `GET /v1/bills/:id` to join supplier/shop sector and return `checksSummary`, `possibleDuplicates`, and `isMock`.
  - Added `PATCH /v1/bills/:id` (`needs_review` only, `FOR UPDATE OF b`, `expectedUpdatedAt` optimistic concurrency, supplier link/create, `corrections` audit rows, `line_items` replacement preserving `boxes`/`metadata`, server-side check recomputation).
  - Added `POST /v1/bills/:id/approve` (`needs_review` only, `FOR UPDATE OF b`, `expectedUpdatedAt` check, production mock block via `extraction_runs`, `confirmWarnings` gate when any check is `fail`/`warning`/`cannot_check`, sets `approved` + `approved_by` + `approved_at`).
- **`apps/web/src/pages/BillReviewPage.tsx`**, **`App.tsx`**, **`BillsListPage.tsx`**: Mobile-first Review screen (`/bills/:id`) with image viewer above fields on phones (sticky left on desktop), clear `"Sample data, not read from your bill"` mock banner, `possibleDuplicates` warning, problems-first checks list with plain-English `taxMode` text, editable header/totals/line items, `STALE_EDIT` reload banner, `CONFIRMATION_REQUIRED` inline confirmation, and read-only lock after approval.
- **`apps/api/tests/bills-review.test.ts`**: 3 integration tests verifying edits, supplier link/create, `corrections`, `STALE_EDIT`, cross-shop `404`, `CONFIRMATION_REQUIRED`, concurrent double-approval (`[200, 409]`), post-approval edit lock, metadata duplicate detection, and production mock blocking even after line edits.

### 2. The Intuition
Extracting numbers with AI is only half the job—owners need to see the bill photo next to the numbers, understand what passed or failed in plain words, fix mistakes, and approve the bill without two people accidentally overwriting each other or letting sample mock data get approved in production.

### 3. How Data and Code Flow
```mermaid
sequenceDiagram
    participant Phone as Review UI (/bills/:id)
    participant API as Express API (/v1/bills/:id)
    participant DB as PostgreSQL (RLS + FOR UPDATE)

    Phone->>API: GET /v1/bills/:id
    API->>DB: Read bill + lines + runs + duplicates
    DB-->>API: Row + updated_at
    API-->>Phone: Detail + checksSummary + isMock
    Phone->>API: PATCH /v1/bills/:id (expectedUpdatedAt)
    API->>DB: SELECT ... FOR UPDATE OF b + check timestamp
    DB-->>API: Log corrections + update + recompute checks
    API-->>Phone: Updated bill + new updated_at + checksSummary
    Phone->>API: POST /v1/bills/:id/approve (expectedUpdatedAt, confirmWarnings)
    API->>DB: FOR UPDATE + check mock runs + check warnings -> status='approved'
```

### 4. Key Files & Functions
- `PATCH /v1/bills/:id` & `POST /v1/bills/:id/approve` in `apps/api/src/modules/bills/routes.ts`: Both lock the bill row with `FOR UPDATE OF b` inside `withShopTransaction`, verify `status === 'needs_review'`, and compare `expectedUpdatedAt` via `sameTimestamp()` before mutating anything.
- `isBillMockFromRuns` in `apps/api/src/modules/bills/review-service.ts`: Reads `extraction_runs` instead of trusting editable fields on `bills` or `line_items`, so re-editing a mock bill cannot strip its mock marker.

### 5. Why This Approach & Alternatives
- **Optimistic concurrency (`expectedUpdatedAt`) + `FOR UPDATE OF b`:** Prevents silent lost updates across two tabs or two concurrent approvals without holding long-lived database locks while the user is typing on their phone.
- **Alternative:** Last-write-wins (simpler, but silently drops a coworker's edits) or pessimistic checkout locks (complex to expire if a phone closes).

### 6. Errors We Hit and How We Fixed Them
- No runtime test failures in Step 4(c): `npm run typecheck`, `npm run build --workspace=@pramaan/web`, and `npx vitest run --reporter=verbose` passed on the first full run (16 test files, 81/81 tests).

### 7. Security & Scaling Points
- Every query runs inside `withShopTransaction` (RLS scoped by `app.current_shop_id`). Cross-shop `PATCH` / `POST approve` returns `404`.
- `NODE_ENV === "production"` blocks approval of any bill whose `extraction_runs` indicate mock data (`409 MOCK_APPROVAL_BLOCKED`).
- `corrections` builds a clean audit trail per field for future accuracy tracking.

### 8. Full-Stack Concepts Used
- Optimistic Concurrency Control (`expectedUpdatedAt` + `409 STALE_EDIT`), pessimistic row serialization (`FOR UPDATE OF b`), server-authoritative validation/checks, audit logging (`corrections`), and responsive mobile-first layout (`grid-cols-1 lg:grid-cols-2`).

### 9. Interview Questions with Answers
1. **Why use both `expectedUpdatedAt` and `SELECT ... FOR UPDATE OF b`?**
   `expectedUpdatedAt` catches stale edits made while the user was typing (across minutes), while `FOR UPDATE OF b` serializes two requests arriving at the exact same millisecond (like two concurrent `approve` clicks) so only one wins and the second sees the new `status` or `updated_at` and gets `409`.
2. **Why check `extraction_runs` instead of a boolean on `line_items` to block mock approvals in production?**
   Users can edit or replace `line_items` on the review screen. `extraction_runs` is an immutable record of what produced the bill's data, so editing lines cannot bypass the production mock guard.

### 10. Questions for You to Answer Yourself
1. If you open the same bill in two tabs, save an edit in Tab A, and then try to save in Tab B, why does Tab B get a `409` instead of overwriting Tab A?
2. Why does `POST /v1/bills/:id/approve` recompute checks on the server instead of trusting a `checksPassed: true` boolean sent by the browser?
3. Why is the mock bill banner (`"Sample data, not read from your bill"`) important when demonstrating Step 4(c) to a shop owner?

### Step 4(c) Review Fixes
- **`CORS_ORIGIN` takes one origin:** Updated run notes — `CORS_ORIGIN` accepts a single origin (e.g. `http://localhost:3000` on laptop, or `http://<YOUR_IP>:3000` on phone), never a comma-separated list, because CSRF origin checks compare `Origin` against `CORS_ORIGIN` exactly.
- **`PATCH /v1/bills/:id` line-item preservation & full corrections:** Added `resolveLineItemForPatch()` and `collectLineItemCorrections()` in `review-service.ts` so re-inserting `line_items` preserves `base_quantity` and any omitted optional field (`undefined`), and `corrections` logs every edited field (`raw_name`, `quantity`, `free_quantity`, `unit`, `rate`, `discount`, `tax_rate`, `tax_amount`, `amount`, `batch`, `expiry`), added rows, and removed rows.
- **Duplicate `rowIndex` validation:** Added `.superRefine` in `PatchBillSchema` so duplicate `rowIndex` values return `400 INVALID_PAYLOAD` instead of a PostgreSQL unique-constraint `500`.

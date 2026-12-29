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

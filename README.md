# Pramaan

Multi-tenant GST purchase-bill verification, product normalisation, and monthly spend tracking for Indian small retail shops.

> [!NOTE]
> **Project Status & Honest Framing:** Pramaan explores an **assumed** workflow problem: that small shop owners want help spotting bill arithmetic mismatches and tracking item-level supplier spend. **No real shop pilot has been conducted**, real bills are never sent to free-tier AI models, and all measured numbers below come from locally generated synthetic bills only.

---

## Architecture

```mermaid
flowchart LR
  Web["React + Vite Web App (Port 3000)"] -->|"/v1 Proxy + Cookies + CSRF"| API["Express 5 API (Port 4000)"]
  API -->|"RLS-Scoped SQL (pramaan_app)"| PG[("PostgreSQL 16 + pg_trgm")]
  API -->|"Private Signed Upload/Read"| S3["RustFS / S3-Compatible Storage"]
  API -->|"BullMQ Enqueue"| Redis[("Redis 7")]
  Redis -->|"extract-bill Jobs"| Worker["BullMQ Worker"]
  Worker -->|"Read Bill Bytes & SHA-256 Gate"| S3
  Worker -->|"Synthetic Allowlist Only (Non-Prod)"| Gemini["Gemini Vision Free Tier"]
  Worker -->|"PDF -> PNG + Blur + Totals Checks"| PG
  Sweeper["File Sweeper (pramaan_file_sweeper)"] -->|"Pending + Grace-Windowed Orphans"| PG
  Sweeper -->|"Batch Delete (<= 1000)"| S3
```

---

## Key Engineering Highlights

- **Strict Multi-Tenant Isolation:** Every shop-owned table enforces PostgreSQL Row-Level Security (`current_setting('app.current_shop_id', true)`), composite `(shop_id, bill_id)` / `(shop_id, supplier_id)` foreign keys, and `storage_key` path prefixes (`shops/<shop_id>/...`). Runtime uses non-superuser `pramaan_app`, auth lookups use `pramaan_auth_definer`, and cleanup uses least-privilege `pramaan_file_sweeper`.
- **Authentication & Abuse Controls:** `argon2id` passwords, `HttpOnly` refresh cookies with rotation and reuse detection, CSRF origin validation, `helmet` security headers, and fail-closed rate limits across login, refresh, upload, and export endpoints.
- **Private Storage & Fail-Safe Lifecycle:** Uploaded files are validated by magic bytes/content (rejecting encrypted, owner-password-locked, or >5-page PDFs and oversized images), stored privately, rendered to 2048 px PNGs (`pdfjs-dist` + `@napi-rs/canvas` + `sharp`), and cleaned up asynchronously via `pending_file_deletions` and a grace-windowed orphan sweeper.
- **Fail-Closed Vision Gate:** In `apps/worker`, `NODE_ENV=production` refuses to start in either mock or synthetic demo mode. Live Gemini calls run **only** when `GEMINI_DEMO_SYNTHETIC_ONLY=true` outside production **and** every file's SHA-256 matches `synthetic-allowlist.json`. All other uploads run in local `MOCK` mode so real bills never leave your machine.
- **Exact Decimal Consistency Checks:** Server-side string-decimal arithmetic checks line amounts, auto-detected tax-inclusive vs. tax-exclusive totals (`±₹1.00`), CGST/SGST/IGST splits, GSTIN format (reporting unusual state codes as warnings), and future dates. Missing values report `"Cannot check"` rather than passing silently. Bills are never labelled `"genuine"` or `"fake"`.
- **Product Matching & Exports:** Unicode-aware normalisation (`\p{L}\p{M}\p{N}` keeping Devanagari vowel marks) maps units to canonical bases (`g`, `ml`, `pcs`, `m`), automatically matching confirmed exact aliases per supplier/pack while keeping `pg_trgm` fuzzy matches as suggestions only. Owner-only monthly spend reports reconcile `total = itemSpend + tax + other + round_off + unexplained`, paired with Excel-safe UTF-8 BOM CSV/ZIP exports guarded against formula injection on text cells.

---

## Screenshots

| Bill Review (`#SYN-17`, Synthetic Demo) | Second-Bill Alias Auto-Match (`#SYN-11`) |
| :---: | :---: |
| ![Bill review screen for synthetic bill SYN-17](docs/screenshots/bill-review.png) | ![Automatic alias match on Bill SYN-11](docs/screenshots/bill-auto-match.png) |

---

## Measured Extraction Results (40 Synthetic Kirana Bills)

Evaluated on `eval/synthetic` (`syn-kirana-001`..`040` across 5+ suppliers, 3 months, Hindi/English, thermal/printed layouts, blurred, rotated, and `handwriting-style` digital fonts) using `gemini-3.5-flash-lite` on the free tier (`PROMPT_VERSION="v1"`, `$0` billed; simulated cost `$0.1051`, `4028 ms` avg latency, `1530` avg input / `867` avg output tokens).

### 1. v2 Baseline (`PARSER_VERSION="v2"` — 10 Cached + 30 New Calls)

- **Execution:** `40/40` schema valid (`0` failed, `0` not run). `syn-kirana-007` and `syn-kirana-010` (`test` split) had previously failed `v1` schema validation due to trailing `%` in `tax_rate` and were inspected before `v2`.
- **Planted check bills (`011`–`040`):** `015` (`LINE_AMOUNT:fail`, `BILL_TOTAL:fail`), `022` (`BILL_TOTAL:fail`), and `028` (`TAX_SPLIT:fail`) plant arithmetic/total mistakes; **`syn-kirana-033` is a GSTIN format warning (`GSTIN_FORMAT:warning`), not an arithmetic error**.

| Group | Bills | Schema Valid | Key Headers | Non-Null Field Acc | Full Line-Item Acc | Invented-Null Errors |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Overall** | 40 | 100.00% | 100.00% | 98.48% | 86.33% | 1 |
| **Split: `dev`** | 26 | 100.00% | 100.00% | 98.59% | 87.91% | 0 |
| **Split: `test`** *(note `007`/`010`)* | 14 | 100.00% | 100.00% | **98.25%** | **83.33%** | 1 |
| **Slice: `hindi`** | 14 | 100.00% | 100.00% | 95.43% | 60.42% | 1 |
| **Slice: `blurred`** | 11 | 100.00% | 100.00% | 99.01% | 88.24% | 1 |
| **Slice: `rotated`** | 10 | 100.00% | 100.00% | 100.00% | 100.00% | 0 |

### 2. v3 Offline Re-Score (`PARSER_VERSION="v3"` — 0 API Calls)

Inspecting `v2` failures showed `18/19` errors came from 2-line stacked Hindi thermal layouts where line 2 (`qty x rate (tax)`) was captured inside `raw_name` (plus Unicode NFD vs. NFC Devanagari nukta differences). Updating `parseExtractionOutput` to keep the first non-empty line and normalise to `NFC` (`eval/src/rescore.ts`, offline, `0` Gemini calls) produced:

> [!IMPORTANT]
> Because `test` split bills were already inspected under `v2`, the **`v3` `test` numbers below are NOT a blind held-out evaluation**. Keep `98.25%` (`v2` test) as the primary held-out field accuracy figure.

| Group | Bills | Schema Valid | Key Headers | Non-Null Field Acc | Full Line-Item Acc | Invented-Null Errors |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Overall (`v3`)** | 40 | 100.00% | 100.00% | 100.00% | 99.28% | 1 |
| **Split: `dev`** | 26 | 100.00% | 100.00% | **100.00%** | **100.00%** | 0 |
| **Split: `test` *(already seen under v2)*** | 14 | 100.00% | 100.00% | **100.00%** | **97.92%** | 1 |
| **Slice: `hindi`** | 14 | 100.00% | 100.00% | 100.00% | 97.92% | 1 |
| **Slice: `blurred`** | 11 | 100.00% | 100.00% | 100.00% | 97.06% | 1 |
| **Slice: `rotated`** | 10 | 100.00% | 100.00% | 100.00% | 100.00% | 0 |

Remaining single mismatch in `v3`: `syn-kirana-040` (`test`, `hindi`, `blurred`) `items[0].tax_amount` returned `"0.00"` where expected was `null`.

---

## Local Setup & Commands

### Prerequisites
- Node.js 22+ and npm
- Docker Desktop (for `postgres`, `postgres_test`, `redis`, and `rustfs`)

### 1. Start Infrastructure & Configure Environment

```powershell
cd D:\Pramaan
Copy-Item .env.example .env
# Fill local DB passwords, JWT secret (32+ chars), and RustFS keys in .env
docker compose up -d --wait
npm install
npm run migrate --workspace=@pramaan/api
```

### 2. Run API, Worker & Web App

```powershell
# Terminal 1 (API)
$env:TRUST_PROXY = "1"
node --env-file=.env --import tsx apps/api/src/server.ts

# Terminal 2 (Worker — starts in local MOCK mode by default)
node --env-file=.env --import tsx apps/worker/src/index.ts

# Terminal 3 (Web UI at http://localhost:3000)
npm run dev --workspace=@pramaan/web
```

Optional file sweeper: `node --env-file=.env --import tsx apps/worker/src/sweeper-cli.ts`.

### 3. Run Verification Suite

```powershell
npm run typecheck
npx vitest run
npm run build --workspace=@pramaan/web
npm run test:e2e
npm audit
```

CI runs automatically on push/PR via `.github/workflows/ci.yml` with throwaway test credentials and zero Gemini API calls.

---

## Honest Limitations & Known Issues

- **Assumed Problem / No Shop Pilot:** Designed from researched hypotheses; no kirana store owner has validated the problem or piloted the app with real bills.
- **Synthetic Data Only:** Accuracy figures are measured exclusively on 40 locally generated synthetic PNGs (`eval/synthetic`). Items labelled `handwriting-style` use cursive computer fonts, not real human handwriting.
- **Untested Thresholds on Real Inputs:** Both the blur detector (`computeImageBlurScore`, Laplacian top-8 tile variance threshold `1500`) and product matching rules/fuzzy suggestions are **untested on real camera photos or real supplier item lists**.
- **Skipped/Disabled Vision Models:** `gemini-3.8-flash` returned HTTP 503 during initial evaluation and was skipped; `gpt-6-luna` stays disabled in code.
- **Deferred Production Deployment (Option A):** `apps/worker` blocks `NODE_ENV=production`, single-origin static SPA serving is not configured for live hosting, and managed PostgreSQL services that restrict `NOLOGIN BYPASSRLS` (`pramaan_auth_definer`) would require role-ownership adaptation before cloud deployment.
- **Deferred Verticals:** Pharmacy (`batch`/`expiry` checks) and Hardware unit specifications remain out of scope (`"do later"`).

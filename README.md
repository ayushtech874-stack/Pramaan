# Pramaan

[![CI](https://github.com/ayushtech874-stack/Pramaan/actions/workflows/ci.yml/badge.svg)](https://github.com/ayushtech874-stack/Pramaan/actions/workflows/ci.yml)

**Pramaan** is a multi-tenant purchase-bill checking, product normalisation, and monthly spend-tracking web application for Indian small retail shops.

> [!NOTE]
> **Honest Scope & Status:** Pramaan explores an **assumed** workflow problem: that small kirana shops want help catching arithmetic errors on supplier bills and tracking item-level monthly spend. **No real shop pilot has taken place**, real bills never leave the local machine on free-tier AI models, and all accuracy metrics below are measured on **40 locally generated synthetic bills** only. **Pharmacy, hardware, real bills, and a live hosted link are left for later.**

---

## What Is Built vs. Left for Later

| Built & Verified (Kirana v1) | Left for Later |
| :--- | :--- |
| Multi-tenant shops with PostgreSQL Row-Level Security (`RLS`) & composite foreign keys | Real-bill kirana pilot (requires shop consent + paid/private model) |
| Cookie + CSRF authentication (`argon2id` + rotating refresh tokens + owner/staff roles) | **Phase 8:** Pharmacy (`batch` / `expiry` rules) |
| Private S3/RustFS file upload, magic-byte validation, PDF-to-PNG rendering & orphan sweeper | **Phase 9:** Hardware specs & dimensions (`metre`, hardware SKUs) |
| Server-side decimal math & GST checks (`LINE_AMOUNT`, `BILL_TOTAL`, `TAX_SPLIT`, `GSTIN_FORMAT`, `FUTURE_DATE`) | **Live Public Hosting:** Managed Postgres `BYPASSRLS` role adaptation, static SPA serving, and production worker gate |
| Unicode-aware unit normalisation (`g`, `ml`, `pcs`, `m`), exact alias auto-matching & `pg_trgm` suggestions | Live `gemini-3.8-flash` comparison (skipped after HTTP 503 during initial eval) |
| Owner-only monthly Spend drill-down (`Category > Brand > Product`) & Excel-safe CSV / ZIP exports | — |

---

## Architecture & How It Works

```mermaid
flowchart LR
  Web["React + Vite Web App (Port 3000)"] -->|"/v1 API Proxy + Cookies + CSRF"| API["Express 5 API (Port 4000)"]
  API -->|"RLS-Scoped Queries (pramaan_app)"| PG[("PostgreSQL 16 + pg_trgm")]
  API -->|"Private Signed Upload / Read"| S3["RustFS / S3 Storage"]
  API -->|"BullMQ Queue"| Redis[("Redis 7")]
  Redis -->|"extract-bill Jobs"| Worker["BullMQ Worker"]
  Worker -->|"Read Bytes & SHA-256 Gate"| S3
  Worker -->|"Synthetic Allowlist Only (Non-Prod)"| Gemini["Gemini Vision Free Tier"]
  Worker -->|"PDF -> PNG + Blur Check + Math Checks"| PG
  Sweeper["File Sweeper (pramaan_file_sweeper)"] -->|"Pending + Grace-Windowed Orphans"| PG
  Sweeper -->|"Batch Delete (<= 1000)"| S3
```

### Plain-English Walkthrough (Design Decisions)
1. **Tenant isolation at the database, not just in routes:** Every shop-owned table enables PostgreSQL Row-Level Security using `current_setting('app.current_shop_id', true)` plus composite foreign keys like `(shop_id, bill_id)` and `storage_key` constraints (`shops/<shop_id>/...`). A bug in route code cannot read, link, or delete another shop's bill.
2. **Least-privilege database roles:** The API and worker connect as non-superuser `pramaan_app` (subject to RLS). Login/password-change lookups use a restricted `pramaan_auth_definer` function, and background storage deletion runs under `pramaan_file_sweeper` so the runtime app cannot inspect another shop's deletion queue.
3. **Fail-closed AI gate:** `apps/worker` refuses to start in `NODE_ENV=production` right now. Locally, it runs in **`MOCK` mode** by default; real Gemini API calls are permitted only when `GEMINI_DEMO_SYNTHETIC_ONLY=true` **and** every file's SHA-256 hash matches `synthetic-allowlist.json` (`eval/synthetic`). Any failure marks the bill `"failed"` instead of falling back to mock data.
4. **Honest math checks, never "genuine vs. fake":** Server-side exact decimal string math auto-detects tax-inclusive vs. tax-exclusive totals (`±₹1.00`), verifies CGST/SGST/IGST splits and GSTIN format (unusual state codes emit a warning, not an error), and reports `"Cannot check"` when numbers are missing instead of passing silently.
5. **Safe product matching & exports:** Normalisation keeps Devanagari vowel marks (`\p{L}\p{M}\p{N}`) and extracts pack sizes so `"TATA SALT 1 KG"` and `"Tata Salt 1kg"` resolve to `1000 g`. Only confirmed exact supplier aliases auto-match (`pg_trgm` fuzzy hits stay suggestions so variants like Milk Gold vs. Taaza never merge silently). CSV/ZIP exports include a UTF-8 BOM for Hindi in Excel and guard text cells against spreadsheet formula injection without corrupting negative numbers like `-0.01`.

---

## Screenshots

### Desktop: Bills List & Review Flow (`Bill #SYN-17`, Synthetic Demo)

| Bills List & Export Actions | Review Screen (`4 bag` → `4000 g`, `Tax added on top`) |
| :---: | :---: |
| <img src="docs/screenshots/bills-list.png" alt="Bills list showing search, filters, export actions, and synthetic demo bill SYN-17" width="430" /> | <img src="docs/screenshots/bill-review-desktop.png" alt="Desktop review screen showing bill SYN-17 image, bill details, and matched item Tata Salt 1kg (4000 g)" width="430" /> |

### Mobile-First Review & Second-Bill Auto-Match (`Bill #SYN-11`)

| Mobile Bill Review (`Synthetic demo bill`) | Second-Bill Auto-Match (`Bill #SYN-11`: `5000 g`) |
| :---: | :---: |
| <img src="docs/screenshots/bill-review.png" alt="Mobile view of synthetic demo bill SYN-17 review screen" width="280" /> | <img src="docs/screenshots/bill-auto-match.png" alt="Automatic alias match on Bill SYN-11 linking Tata Salt 1kg to 5000 g" width="280" /> |

---

## Measured Extraction Results (40 Synthetic Kirana Bills)

Evaluated on `eval/synthetic` (`syn-kirana-001`..`040` across 5+ suppliers, 3 months, Hindi/English, thermal/printed layouts, blurred, rotated, and `handwriting-style` digital fonts) using `gemini-3.5-flash-lite` on the free tier (`PROMPT_VERSION="v1"`, `$0` billed; simulated cost `$0.1051`, `4028 ms` avg latency, `1530` avg input / `867` avg output tokens).

### 1. `v2` Baseline (`PARSER_VERSION="v2"` — 10 Cached + 30 New Calls)
- **Completion:** `40/40` schema valid (`0` failed, `0` not run). *(Note: `syn-kirana-007` and `syn-kirana-010` in `test` failed `v1` schema validation due to trailing `%` on `tax_rate` and were inspected before `v2`.)*
- **Planted check bills (`011`–`040`):** `015` (`LINE_AMOUNT:fail`, `BILL_TOTAL:fail`), `022` (`BILL_TOTAL:fail`), and `028` (`TAX_SPLIT:fail`) contain planted arithmetic/total errors; **`syn-kirana-033` is a GSTIN format warning (`GSTIN_FORMAT:warning`), not an arithmetic error**.

| Group | Bills | Schema Valid | Key Headers | Non-Null Field Acc | Full Line-Item Acc | Invented-Null Errors |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Overall (`v2`)** | 40 | 100.00% | 100.00% | 98.48% | 86.33% | 1 |
| **Split: `dev`** | 26 | 100.00% | 100.00% | 98.59% | 87.91% | 0 |
| **Split: `test`** *(held-out; note `007`/`010`)* | 14 | 100.00% | 100.00% | **98.25%** | **83.33%** | 1 |
| **Slice: `hindi`** | 14 | 100.00% | 100.00% | 95.43% | 60.42% | 1 |
| **Slice: `blurred`** | 11 | 100.00% | 100.00% | 99.01% | 88.24% | 1 |
| **Slice: `rotated`** | 10 | 100.00% | 100.00% | 100.00% | 100.00% | 0 |

### 2. `v3` Offline Re-Score (`PARSER_VERSION="v3"` — 0 API Calls)
Inspecting `v2` errors showed `18/19` mismatches came from 2-line Hindi thermal bills where line 2 (`qty x rate (tax)`) landed inside `raw_name` (plus Unicode `NFD` vs. `NFC` Devanagari nukta differences). Updating `parseExtractionOutput` to keep the first non-empty line and normalise to `NFC` (`eval/src/rescore.ts`, offline, `0` Gemini calls) yielded:

> [!IMPORTANT]
> Because `test` split outputs were already inspected under `v2`, **`v3` `test` metrics are NOT a blind held-out result**. Quote **`98.25%`** (`v2` `test`) as the primary held-out field accuracy figure.

| Group | Bills | Schema Valid | Key Headers | Non-Null Field Acc | Full Line-Item Acc | Invented-Null Errors |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Overall (`v3`)** | 40 | 100.00% | 100.00% | 100.00% | 99.28% | 1 |
| **Split: `dev`** | 26 | 100.00% | 100.00% | **100.00%** | **100.00%** | 0 |
| **Split: `test`** *(seen under v2)* | 14 | 100.00% | 100.00% | **100.00%** | **97.92%** | 1 |
| **Slice: `hindi`** | 14 | 100.00% | 100.00% | 100.00% | 97.92% | 1 |
| **Slice: `blurred`** | 11 | 100.00% | 100.00% | 100.00% | 97.06% | 1 |
| **Slice: `rotated`** | 10 | 100.00% | 100.00% | 100.00% | 100.00% | 0 |

Remaining single mismatch in `v3`: `syn-kirana-040` (`test`, `hindi`, `blurred`) `items[0].tax_amount` returned `"0.00"` where expected was `null`.

---

## Verification Summary

| Check | Result | Scope |
| :--- | :--- | :--- |
| `npm run typecheck` | **Passed** | All 5 workspaces (`shared`, `api`, `web`, `worker`, `eval`) |
| `npx vitest run` | **27/27 files, 130/130 tests passed** | Unit, RLS/composite-FK, upload validation, worker/sweeper, matching, CSV/ZIP exports, offline eval |
| `npm run build --workspace=@pramaan/web` | **Passed** | Vite React + TypeScript + Tailwind production bundle |
| `npm run test:e2e` | **1/1 passed** | Playwright Chromium login, bill upload, image load, CSV download & cross-shop isolation |
| `npm audit` | **0 vulnerabilities** | Clean production and dev dependency trees |
| GitHub Actions CI | **Green** | Runs automatically on push/PR via `.github/workflows/ci.yml` with zero Gemini API calls |

---

## Local Setup & Commands

### Prerequisites
- **Node.js 22+** and **npm**
- **Docker Desktop** (for `postgres`, `postgres_test`, `redis`, and `rustfs`)

### 1. Clone, Start Containers & Run Migrations

```powershell
git clone https://github.com/ayushtech874-stack/Pramaan.git
cd Pramaan
Copy-Item .env.example .env
# Edit .env: set local DB passwords, JWT_ACCESS_SECRET (32+ chars), and RustFS keys

docker compose up -d --wait
npm install
node --env-file=.env --import tsx apps/api/src/db/migrate.ts
```

### 2. Run API, Worker & Web App Locally

```powershell
# Terminal 1 — API (http://localhost:4000)
$env:TRUST_PROXY = "1"
node --env-file=.env --import tsx apps/api/src/server.ts

# Terminal 2 — Worker (runs in safe local MOCK mode by default)
node --env-file=.env --import tsx apps/worker/src/index.ts

# Terminal 3 — Web App (http://localhost:3000)
npm run dev --workspace=@pramaan/web
```

Optional orphan & pending file cleanup worker:

```powershell
node --env-file=.env --import tsx apps/worker/src/sweeper-cli.ts
```

### 3. Run the Full Test & E2E Suite

```powershell
npm run typecheck
npx vitest run
npm run test:e2e
npm audit
```

*(Need a guided walkthrough? Follow the 3-minute script in [docs/demo-script.md](docs/demo-script.md).)*

---

## Repository Layout & Docs

- `apps/web` — React 19, Vite, React Router, Tailwind CSS UI
- `apps/api` — Express 5 API, Zod validation, `argon2id` auth, SQL migrations (`migrations/`), CSV/ZIP exports
- `apps/worker` — BullMQ worker, PDF/image normalisation, SHA-256 synthetic Gemini gate, RustFS file sweeper
- `packages/shared` — Shared extraction prompt/parser, exact decimal checks, unit normaliser, spend math
- `eval/` — 40 synthetic kirana bills (`eval/synthetic`), committed SHA-256 allowlist, offline eval & rescore runner
- `e2e/` — Playwright cross-shop isolation browser test
- Docs: [Demo Script](docs/demo-script.md) · [Technical Spec](docs/spec.md) · [Learning Journal](docs/journal/index.md) · [Progress](docs/PROGRESS.md) · [Checklist](docs/CHECKLIST.md)

---

## Honest Limitations & Known Issues

- **Assumed Problem / No Shop Pilot:** Designed from researched hypotheses; no kirana store owner has validated the problem or tested the app on real bills.
- **Synthetic Bills Only:** Metrics cover 40 locally generated synthetic PNGs (`eval/synthetic`). Items tagged `handwriting-style` use cursive computer fonts, not real human handwriting.
- **Untested Thresholds on Real Inputs:** Both the blur score threshold (`1500` on the sharpest 8 Laplacian tiles) and fuzzy product-matching thresholds are **untested on real phone photos or real supplier item catalogs**.
- **Skipped / Disabled Vision Models:** `gemini-3.8-flash` returned HTTP 503 during initial evaluation and was skipped; `gpt-6-luna` stays disabled behind the provider interface.
- **Deferred Hosting & Verticals:** `apps/worker` blocks `NODE_ENV=production`, single-origin static SPA serving is deferred, managed PostgreSQL hosts restricting `NOLOGIN BYPASSRLS` would require role adaptation before cloud deployment, and Phases 8–9 (Pharmacy and Hardware) remain `"do later"`.

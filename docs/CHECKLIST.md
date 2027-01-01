# Pramaan — Master Checklist

> **Rule:** Tick an item (`[x]`) **only** when its tests or concrete evidence exist. Includes both engineering steps and your own tasks (shop visits, sample bills, journal questions).

---

## Phase 0: Rules, Journal, Progress File
- [x] Create `AGENTS.md` (under 12,000 chars) and `CLAUDE.md` (`@AGENTS.md`) — *Evidence: files exist, `AGENTS.md` verified*
- [x] Create `docs/spec.md` from PDF and record Phase 0 spec decisions — *Evidence: `docs/spec.md`*
- [x] Create `docs/PROGRESS.md`, `docs/journal/index.md`, and `docs/journal/phase-0.md` — *Evidence: files exist*
- [x] Create `docs/CHECKLIST.md` — *Evidence: this file*
- [ ] **[Your Task]** Answer the 3 self-check questions in `docs/journal/phase-0.md`

---

## Phase 1: Repository, Database, Authentication & Shop Isolation
- [x] **1(a)** Repo (`npm` workspaces), `docker-compose.yml`, `.env.example`, `@pramaan/shared`, `@pramaan/api` `/v1/health` — *Evidence: `npm run typecheck` passed, `npm test` 4/4 passed, `docker compose config --quiet` valid*
- [x] **[Your Task]** Start Docker Desktop and save Phase 1 git checkpoint — *Evidence: Docker healthy, repo initialized and pushed (`de0d957`)*
- [ ] **[Your Task]** Answer Step 1(a)'s 3 self-check questions in `docs/journal/phase-1.md`
- [x] **1(b)** Migrations, roles (`pramaan_app`, `pramaan_auth_definer`), RLS, hardened `SECURITY DEFINER` functions, `postgres_test` isolation, and 9 isolation/misuse/parallel-refresh tests — *Evidence: `001_init_auth_rls.sql`, dev & test DBs migrated, `npm run typecheck` passed, `npm test` 13/13 passed (`rls-isolation.test.ts` 9/9)*
- [x] **1(c)** Auth endpoints (`signup`, `login`, atomic `refresh` + parallel test, `logout`, `change-password`, rate limits, CSRF, cookie-only refresh token) — *Evidence: `apps/api/src/modules/auth/*`, `npm run typecheck` passed, `npm test` 21/21 passed (`auth.test.ts` 8/8)*
- [x] **1(d)** Staff & account deletion (`GET/POST/DELETE /v1/members`, `DELETE /v1/account` with zero orphaned users, migration `002` `FOR UPDATE` race lock, migration `003` user lock + per-user rate limits + prod cookie guard + same-password & 400/413 checks) — *Evidence: migrations `002` & `003` on dev & test DBs, `npm run typecheck` passed, `npm test` 28/28 passed*
- [ ] **[Your Task]** Answer remaining Phase 1 journal questions

---

## Phase 2: Extraction Script & Evaluation
- [ ] **[Your Task]** Conduct shop visits, collect sample kirana bills (with consent, masked), and define labelling rules (target: 15 to start, 50 total)
- [x] **2(a)** `eval/` workspace, `.gitignore` for `eval/private` & `eval/results`, Extraction Contract & Bounding-Box Zod schemas, precision/recall/IoU/null-penalty scorer, and synthetic tests — *Evidence: `npm run typecheck` passed, `eval/tests/score.test.ts` 6/6 passed*
- [x] **2(b)** Free-tier guardrails, scorer fixes, 10 synthetic kirana bills, `gemini-3.5-flash-lite` / `gemini-3.8-flash` provider (`gpt-6-luna` disabled), and resumable batch runner `eval/src/run-eval.ts` (`--model`, `--limit`, Hindi/blurred/rotated slices, `429` stop/resume) — *Evidence: `npm run typecheck` passed, `npm test` 44/44 passed (mocked, zero live calls)*
- [x] **2(c)** Run 10 synthetic bills on `gemini-3.5-flash-lite` (synthetic baseline done: 6/10 v1, 10/10 parser v2) — *Note: real bills and `gemini-3.8-flash` (`HTTP 503` earlier) pending*
- [ ] **2(d) [Remaining]** Run `gemini-3.8-flash` on 10 synthetic bills once available + evaluate 15–50 real masked kirana bills
- [ ] **[Your Task]** Answer Phase 2 journal questions

---

## Phase 3: Upload, Storage & Background Jobs
- [x] **Step 3(a)**: S3-compatible private storage (`StorageProvider` + `S3StorageProvider` on pinned `rustfs/rustfs:1.0.0-alpha.89`, expiring signed URLs, delete), migration `004_bills_files_jobs.sql` (composite FKs, `ON DELETE SET NULL (supplier_id/duplicate_of_bill_id)`, `storage_key` prefix check, `line_items.boxes JSONB`, RLS on all 6 tables, `pending_file_deletions` + `pramaan_file_sweeper`), verified by 5/5 tests in `phase3-storage-rls.test.ts` (52/52 total Vitest tests passing)
- [x] **Step 3(b)**: `POST /v1/bills` upload validation (magic bytes, streaming 10 MB total + multipart field/part limits, max 5 pages, 40 MP pixel cap, encrypted/owner-password/broken PDF rejection, rate limit), blur warning (*threshold untested on real photos*), duplicate `sha256` warning (`409` / `confirmDuplicate`), rollback queueing failed S3 deletes, `GET /v1/bills`, `GET /v1/bills/:id` (signed URLs), owner-only `DELETE /v1/bills/:id` (queues `pending_file_deletions`; actual S3 deletion comes in 3(c)), and production S3 credential guard — verified by `bills-upload.test.ts` (**58/58 total Vitest tests passing**)
- [x] **Step 3(c–d)**: `apps/worker` with BullMQ + Redis (`MOCK ONLY` extraction marked `isMock: true` / `mock-phase3`, refuses `NODE_ENV=production`), `POST /v1/bills/:id/retry`, duplicate extraction reuse, idempotent retries, `needs_review`/`approved` protection, mid-job delete handling, `enqueueExtractBillIdempotent` + `recoverStuckBills` + `FileSweeper` (migration `005`, grace-windowed orphan check), and end-to-end upload→worker→`needs_review`→delete→S3-gone test *(Note: Phase 4 must block approval of mock results; PDF-to-image conversion and resizing are not built yet)*
- [ ] **[Your Task]** Answer Phase 3 journal questions

---

## Phase 4: Consistency Checks, Duplicates & Review Screen
- [x] **Step 4(a)**: React + Vite + React Router + Tailwind web scaffold (TypeScript, port `3000` proxying `/v1` to API, `TRUST_PROXY=0` default + `TRUST_PROXY=1` per-client-IP rate-limit tests), single-flight cross-tab auth (with `navigator.locks` fallback), login, signup, change password, bills list, upload (duplicate `409` default Cancel + blur warning), production build (**67/67 Vitest tests passing**)
- [x] **Step 4(b)**: Server-side exact decimal consistency checks (`Cannot check` on missing values, tax-inclusive/exclusive from totals, line tolerances ±₹0.50, free qty excluded, unusual GSTIN state code warning), PDF-to-PNG + 2048px resize, derived page DB tracking (`006_derived_pages_and_corrections.sql`) + orphan sweep protection, bill & account deletion tests (**73/73 total Vitest tests passing**)
- [x] **Step 4(c)**: `PATCH /v1/bills/:id` & `POST /v1/bills/:id/approve` (only `needs_review`, optimistic concurrency, supplier link/create, `corrections` log, confirm on check failures, production mock block via `extraction_runs`), similar-bill warning, mobile-first Review UI (**82/82 total Vitest tests passing**)
- [ ] **[Your Task]** Answer Phase 4 journal questions

---

## Phase 5: Product Matching & Categories
- [x] **Step 5(a)**: Phase 4 follow-ups (numeric `corrections` comparison, stable `line_items.id` + clear `product_id` on `raw_name` change) + Migration `007` (`pg_trgm`, `categories`, `brands`, `products`, `product_aliases`, default sector categories, RLS & isolation tests) (**86/86 total Vitest tests passing**)
- [x] **Step 5(b)**: Unicode-aware text & unit normalisation (`g`, `ml`, `pcs`, `m`, `bag`, `dozen`), `base_quantity` with `free_quantity` (count multiplies pack; weight/vol is total), exact-alias auto-match (including loose goods with same supplier & unit type) + `pg_trgm` suggestion-only, hard negative tests (`1.5L` vs `15L` vs `1L`), mock-only batch suggester (disabled in production), `/v1/categories`, `/v1/brands`, `/v1/products`, alias replace/delete, matching on `approved` bills (**93/93 total Vitest tests passing**)
- [x] **Step 5(c)**: Review screen product-match confirmation UI (`"Uncategorised"` default, mock label, works on `needs_review` & `approved`, id-only row matching + `"Save first to match"`, unsaved-edits guard, `base_quantity` + `base_unit` display) + Products/Categories/Aliases/Box-to-piece screen (`/products`) + `matching.ts` skip-already-matched & `units.ts` loose `dozen`/`pcs` fixes (**97/97 total Vitest tests passing**)
- [ ] **[Your Task]** Collect real kirana item names (no personal details) to tune suggestion thresholds (untested until collected)
- [ ] **[Your Task]** Answer Phase 5 journal questions

---

## Phase 6: History, Spend Reports & CSV Export
- [x] **Step 6(a)**: Paginated `GET /v1/bills` (search, date, supplier, undated filters + `original_image_url`), owner-only `GET /v1/reports/spend` (exact decimal reconciliation with `"Unexplained difference"` > ₹1 flag, `tax_amount` -> `tax_rate` -> proportional inclusive split, `"Uncategorised"`, month-over-month, undated/missing-total/duplicate warnings, prod mock exclusion), owner-only `GET /v1/exports/bills.csv` (all filtered rows, `is_mock`, UTF-8 BOM, text-only formula guard) + tests (**100/100 total Vitest tests passing**)
- [x] **Step 6(b)**: Web History filters + authenticated CSV export button + mobile-first `/spend` drill-down screen (reconciliation, `"Unexplained difference"` bill links, undated/missing-total/duplicate/mock warnings, hidden from `staff` in UI) + `sanitizeCsvText` leading tab/CR fix (**100/100 total Vitest tests passing**)
- [ ] **[Your Task]** Answer Phase 6 journal questions

---

## Phase 7: Synthetic Demo (Real-Bill Pilot Deferred)
- [x] **Step 7(a)**: Keep `001`–`010` unchanged; generate 30 new harder synthetic bills (`011`–`040` across 5+ suppliers, 3 months, Hindi, blur, rotation, `"handwriting-style"`, deliberate errors) + committed SHA-256 `synthetic-allowlist.json` + overlap & hash-match tests (no API calls) (**102/102 total Vitest tests passing**)
- [x] **Step 7(b)**: Connect Gemini free tier to worker **strictly** for SHA-256 allowlisted synthetic files (impossible in `NODE_ENV=production`; every file of bill allowlisted; pages from verified bytes; failed call/parse -> `failed` with no mock fallback; no auto-retry on `429`; daily cap + result reuse; never log key) + tests (**109/109**)
- [x] **Step 7(b) follow-up**: Fix RGBA/margin blur check (`computeImageBlurScore`, `BLUR_LAPLACIAN_VARIANCE_THRESHOLD = 1500` on `dev`, untested on real photos; not a clean held-out test since top 8 tiles was tuned after seeing scores), full bill display (read-only approved + phone cards + `"-"` + `item_count`), owner-only per-bill CSV / all-items CSV / ZIP exports, migration `009` + API/worker pending-migration startup guard, and isolated test BullMQ queue names + tests
- [x] **[Your Task]** Test product matching on Bill `#SYN-17` (`TATA SALT 1 KG` → `Tata Salt 1kg`, `Staples & Grains`, `4000 g`) — *Evidence: browser verified + `final_step_72.png`*
- [x] **[Your Task]** Test auto-matching on a second uploaded Mahalaxmi bill (`Bill #SYN-11`, `Tata Salt 1kg` auto-matched via `TATA SALT 1 KG` alias → `5000 g`) — *Evidence: browser verified + `final_step_106.png`*
- [ ] **[Pending — Real-Bill Pilot]** Run pilot with at least one kirana shop (with consent) when a local/private model or paid tier is chosen
- [ ] **[Your Task]** Answer Phase 7 journal questions

---

## Phase 8: Pharmacy *(Deferred — "do later")*
- [ ] Pharmacy-specific fields (`batch`, `expiry`, `MRP`, `pack`, `free_quantity`)
- [ ] Pharmacy consistency checks (expiry earlier than bill date flagged) and tests
- [ ] **[Your Task]** Answer Phase 8 journal questions

---

## Phase 9: Hardware *(Deferred — "do later")*
- [ ] Hardware-specific fields (`size`/specification, units like `metre`, `kg`, `piece`)
- [ ] Unit handling tests
- [ ] **[Your Task]** Answer Phase 9 journal questions

---

## Phase 10: Security Review, Deployment, Demo & README *(Option A Approved — Step 10a Done)*
- [x] **10(a)** Fix trailing `.0000` UI number display (`"4 bag"`, `"4000 g"`, `"25.00"`, pack sizes) & keep dirty-check/corrections numeric comparison consistent — *Evidence: committed `9d4b787`, verified on Bill `#SYN-17` (`final_step_80.png`), `review-helpers.test.ts` (7/7), `npx vitest run` (26/26 files, 123/123 tests)*
- [x] **10(b)** Full security & RLS audit fixes (security headers, rate limits on `/auth/refresh` & `/exports/*`, safe download headers, `npm audit`, GitHub Actions CI with no secrets/Gemini, Playwright login + cross-shop E2E test) — *Evidence: `cbe4baf` CI green + 4 dep upgrades (`sharp`, `bullmq`, `zod`, `vitest`) CI green, `npm audit`: 0 vulnerabilities*
- [x] **10(c) [Offline]** Add `--split dev|test|all`, `--dry-run`, `bySplit`, `failedBillIds`, `notRunBillIds`, and `007`/`010` seen note to `eval/src/run-eval.ts` + verify eval/worker prompt & parser parity — *Evidence: `eval/tests/run-eval.test.ts` (6/6), `npx vitest run` (27/27 files, 128/128 tests), `npm run typecheck`, `--dry-run` (`10` cached, `30` new calls needed)*
- [x] **10(c) [Live — `gemini-3.5-flash-lite` 40-Bill Eval]** Run remaining 30 `gemini-3.5-flash-lite` synthetic calls (`gemini-3.8-flash` skipped) and record `dev` (`26`) vs `test` (`14`), Hindi/blurred/rotated slices, and exact wrong fields — *Evidence: `eval/results/gemini-3.5-flash-lite/summary.json` (`40/40` done, `0` failed, `0` not-run, `dev` `98.59%` / `test` `98.25%` non-null accuracy)*
- [ ] **10(d)** *[Deferred — Option A]* Production SPA serving, managed Postgres `BYPASSRLS` adaptation, and production worker deployment (documented as known limits)
- [x] **10(e)** Parser v3 offline re-score (first-line/NFC `raw_name`, backward-compatible worker reuse, `0` API calls; `v2` `98.25%` test baseline kept; `v3` `100%` dev / `97.92%` non-blind test) + final `README.md` (architecture diagram, setup, `docs/screenshots/`, measured results, honest limits: assumed problem & synthetic bills only) + 3-minute `docs/demo-script.md`
- [ ] **[Your Task]** Record the 3-minute local demo walkthrough using [docs/demo-script.md](file:///d:/Pramaan/docs/demo-script.md) and answer Phase 10 journal questions

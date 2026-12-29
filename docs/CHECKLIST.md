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
- [ ] **Step 4(c)**: `PATCH /v1/bills/:id` & `POST /v1/bills/:id/approve` (only `needs_review`, optimistic concurrency, supplier link/create, `corrections` log, confirm on check failures, production mock block via `extraction_runs`), similar-bill warning, mobile-first Review UI
- [ ] **[Your Task]** Answer Phase 4 journal questions

---

## Phase 5: Product Matching & Categories
- [ ] Text & unit normalisation (`500 g = 0.5 kg`)
- [ ] Exact supplier+shop alias match, `pg_trgm` similarity with pack-size check, single batched AI fallback
- [ ] Box-to-piece user-confirmed conversions
- [ ] `GET/POST/PATCH /v1/categories`, `/v1/products`, and confirmed alias reuse tests
- [ ] **[Your Task]** Answer Phase 5 journal questions

---

## Phase 6: History, Spend Reports & CSV Export
- [ ] `GET /v1/bills` search, date, and supplier filters + original image link
- [ ] `GET /v1/reports/spend` monthly drill-down (Category → Brand → Product, tax/adjustments separate, totals reconcile)
- [ ] `GET /v1/exports/bills.csv` matching filtered view
- [ ] **[Your Task]** Answer Phase 6 journal questions

---

## Phase 7: Kirana Pilot & Fixes
- [ ] **[Your Task]** Run pilot with at least one kirana shop (with consent) and collect feedback
- [ ] Fix pilot bugs and measure against v1 targets (header ≥90%, line items ≥80%, review <2m, repeat match ≥80%)
- [ ] **[Your Task]** Answer Phase 7 journal questions

---

## Phase 8: Pharmacy
- [ ] Pharmacy-specific fields (`batch`, `expiry`, `MRP`, `pack`, `free_quantity`)
- [ ] Pharmacy consistency checks (expiry earlier than bill date flagged) and tests
- [ ] **[Your Task]** Answer Phase 8 journal questions

---

## Phase 9: Hardware
- [ ] Hardware-specific fields (`size`/specification, units like `metre`, `kg`, `piece`)
- [ ] Unit handling tests
- [ ] **[Your Task]** Answer Phase 9 journal questions

---

## Phase 10: Security Review, Deployment, Demo & README
- [ ] Full security & RLS audit (HTTPS, headers, rate limits, no bill contents in logs, cross-shop E2E tests)
- [ ] Playwright E2E suite & GitHub Actions CI green
- [ ] Production deployment + public demo with **sample data only**
- [ ] Final `README.md`
- [ ] **[Your Task]** Answer Phase 10 journal questions

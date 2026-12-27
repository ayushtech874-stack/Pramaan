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
- [ ] **[Your Task]** Start Docker Desktop and save Phase 1(a) git commit
- [ ] **[Your Task]** Answer Step 1(a)'s 3 self-check questions in `docs/journal/phase-1.md`
- [x] **1(b)** Migrations, roles (`pramaan_app`, `pramaan_auth_definer`), RLS, hardened `SECURITY DEFINER` functions, `postgres_test` isolation, and 9 isolation/misuse/parallel-refresh tests — *Evidence: `001_init_auth_rls.sql`, dev & test DBs migrated, `npm run typecheck` passed, `npm test` 13/13 passed (`rls-isolation.test.ts` 9/9)*
- [x] **1(c)** Auth endpoints (`signup`, `login`, atomic `refresh` + parallel test, `logout`, `change-password`, rate limits, CSRF, cookie-only refresh token) — *Evidence: `apps/api/src/modules/auth/*`, `npm run typecheck` passed, `npm test` 21/21 passed (`auth.test.ts` 8/8)*
- [x] **1(d)** Staff & account deletion (`GET/POST/DELETE /v1/members`, `DELETE /v1/account` with zero orphaned users, migration `002` `FOR UPDATE` race lock, migration `003` user lock + per-user rate limits + prod cookie guard) — *Evidence: migrations `002` & `003` on dev & test DBs, `npm run typecheck` passed, `npm test` 27/27 passed*
- [ ] **[Your Task]** Answer remaining Phase 1 journal questions

---

## Phase 2: Extraction Script & Evaluation
- [ ] **[Your Task]** Conduct shop visits, collect sample kirana bills (with consent), and define labelling rules (Week 1 exit check)
- [ ] Build vision model provider interface and extraction script (`eval/`)
- [ ] Compare low-cost vs stronger vision models on sample bills (accuracy, cost, speed, data terms)
- [ ] Record baseline accuracy and cost per page
- [ ] **[Your Task]** Answer Phase 2 journal questions

---

## Phase 3: Upload, Storage & Background Jobs
- [ ] S3-compatible private storage + expiring signed URLs
- [ ] `POST /v1/bills` upload validation (JPG/PNG/PDF, max 10 MB, max 5 pages), blur warning, duplicate `sha256` warning
- [ ] `apps/worker` with BullMQ + Redis, `sharp` rotate/resize, per-page extraction, stronger-model retry, idempotency tests
- [ ] End-to-end single-bill processing test (<30s target)
- [ ] **[Your Task]** Answer Phase 3 journal questions

---

## Phase 4: Consistency Checks, Duplicates & Review Screen
- [ ] Arithmetic & format checks (line amount, tax-inclusive detection, total within ₹1, CGST=SGST, IGST exclusivity, GSTIN format, dates)
- [ ] Duplicate bill detection & reuse of earlier extraction when user keeps identical file
- [ ] Review API (`PATCH /v1/bills/:id`, `POST /v1/bills/:id/approve`, `POST /v1/bills/:id/retry`, `corrections` log)
- [ ] Simple mobile-friendly Review UI (side-by-side / stacked on phone, problems first, bounding-box/image trace)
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

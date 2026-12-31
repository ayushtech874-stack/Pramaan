# Pramaan — Progress Tracker

## Current Phase
**Phase 7 — Step 7(b) complete (worker synthetic-allowlist Gemini gate built & verified with mocked HTTP; zero real calls); awaiting user review before any real call**
*(Phase 0–4 closed; Phase 5–6 built & verified; Phase 7(a) committed locally (`ac651b0`), push blocked by GitHub secret-scanning on `.env.example:35` in commit `05de226`; Phase 2 real bills and `gemini-3.8-flash` pending)*

## Done
- **Phase 0:** Rules (`AGENTS.md`, `CLAUDE.md`), `docs/spec.md`, `docs/PROGRESS.md`, `docs/CHECKLIST.md`, `docs/journal/`.
- **Phase 1 (Closed):** Monorepo (`npm` workspaces), Docker (`postgres`, `postgres_test`, `redis`), migrations `001`–`003`, roles (`pramaan_app`, `pramaan_auth_definer`), RLS + column grants, `/v1/auth/*` (`argon2id`, `HttpOnly` cookie, CSRF, per-user/IP rate limits, `must_change_password`), `/v1/members`, `/v1/account`, and 28/28 passing Vitest tests.
- **Phase 2(a):** Verified model IDs, pricing, 2027 schedules, and data terms (`gpt-6-luna` is **active** at $0.10/$0.50 per 1M tokens — `gpt-5.4-nano` is the one deprecated Oct 1, 2026 / retiring Apr 1, 2027; `gemini-3.5-flash-lite` $0.30/$2.50; `gemini-3.8-flash` $0.75/$3.75 doubling 2027-01-01 to $1.50/$7.50). Added `eval/private/` & `eval/results/` to `.gitignore`. Created `packages/shared/src/extraction.ts` (Extraction Contract + `BoundingBoxSchema`), `eval/` workspace, `eval/src/score.ts` (precision/recall line matching, null-invention penalty, supplier-split validator, bounding-box IoU), `eval/synthetic/syn-kirana-001.json`, and `eval/tests/score.test.ts` (6/6 passing, zero API calls).
- **Phase 2(c) Synthetic Baseline:**
  - **v1 baseline (`summary.json`):** Ran all 10 synthetic bills on `gemini-3.5-flash-lite` (free tier): 6/10 passed 100%, 4/10 (`001`, `004`, `007`, `010`) failed schema validation solely because `tax_rate` included `%` (`"5.00%"` etc.), `0` not run, `0` invented-null errors. `gemini-3.8-flash` returned `HTTP 503` and stopped immediately (`10` not run).
  - **Parser v2 (`summary-parser-v2.json`, offline re-score, zero API calls):** Added `parseExtractionOutput()` in `eval/src/extract.ts` stripping one trailing `%` from `items[].tax_rate` only. Re-scoring saved raw outputs yielded **10/10 schema valid (100%)**, `keyHeaderAccuracy: 100%`, `allFieldsNonNullAccuracy: 100%`, `0` wrong fields *(note: `007` and `010` are `test` bills whose `%` failures were already seen in v1)*. Labels, images, prompt, and scorer were not changed.

## Pending
- **Phase 2 (Remaining):** Collect 15–50 real masked kirana bills and retry `gemini-3.8-flash` once available.
- **Phase 3:** Approved with 6 refinements (composite FKs `(shop_id, bill_id)`, MOCK ONLY extraction in Phase 3, `pending_file_deletions` + stuck-job sweeper + halfway-upload cleanup, `uploaded`/`processing` state-machine guard, 10 MB / 5 pages / pixel cap / encrypted-broken PDF rejection / upload rate limit, `pdfjs-dist` Apache-2.0 + `@napi-rs/canvas` MIT, pinned `rustfs/rustfs:1.0.0-alpha.89`).
  - **Step 3(a) complete (committed):** Applied `004_bills_files_jobs.sql` to dev DB as well. Added account-deletion test with active supplier link + duplicate-bill link.
  - **Step 3(b) complete (committed):** Production S3 credential validation, `file-validation.ts`, `POST /v1/bills`, `GET /v1/bills`, `GET /v1/bills/:id`, `DELETE /v1/bills/:id` (owner-only).
  - **Step 3(c) complete (under review):** Migration `005_sweeper_orphan_and_stuck_jobs.sql` (applied to dev DB), `POST /v1/bills/:id/retry`, `apps/worker` (`loadWorkerConfig` refusing mock mode in `NODE_ENV=production`, `processExtractBillJob` with MOCK ONLY extraction clearly marked `isMock: true` / `mock-phase3`, duplicate extraction reuse, idempotent retries, `needs_review`/`approved` protection, mid-job deletion guard, `enqueueExtractBillIdempotent` + `recoverStuckBills`, `FileSweeper` deleting `pending_file_deletions` + grace-windowed orphan check), and `worker-sweeper.test.ts`.
- **Phase 4 Plan (React + Vite + React Router + Tailwind, TypeScript):**
  - **Checks (server-side, exact decimal math):** Line amounts, bill total (within ₹1), CGST/SGST/IGST, GSTIN format, future date, pharmacy expiry. State line tolerances. Decide tax-inclusive or exclusive from totals; free quantity adds no amount. Missing values show `"Cannot check"`. Unusual GSTIN state code is a warning. Never label a bill genuine or fake.
  - **Duplicates:** Identical file warns, default Cancel. Similar bill details: warning only.
  - **Files:** PDF to PNG (max 5 pages), auto-rotate, resize to 2048 px. Record every derived image in DB, delete with bill/account, protect from orphan sweep.
  - **Review:** Edit/approve only `needs_review` bills. Recompute checks server-side, confirm before approving with failures, block overwriting newer edits. Record `corrections`; editing supplier name/GSTIN links or creates a supplier. Block mock approval in production using `extraction_runs`. New numbered migrations with RLS + cross-shop tests.
  - **Web (`apps/web`):** React + Vite + React Router + Tailwind (TypeScript). Screens: login, signup, change password, bills list, upload, review. Mobile-first, green accent, amber warnings, Noto Sans, icon + text. Vite dev server on port `3000` proxying `/v1` to API; cookies + CSRF preserved; access token in memory, single-flight refresh across tabs (with fallback when `navigator.locks` is unavailable); `trust proxy` on API so rate limits use client IP. Production serves `apps/web/dist` on the same origin (Express static + SPA fallback or reverse proxy).
  - **Build order:** `4(a)` web scaffold, auth, bills list, upload → `4(b)` checks, PDF/image processing, migrations → `4(c)` edit, approve, review screen.
- **Web Phase Note:** Web client must serialize refresh requests so only one refresh runs at a time, including across browser tabs (e.g., via `navigator.locks` / `BroadcastChannel`). Also decide between a same-origin proxy (Next.js BFF/rewrites) and CORS with `credentials: true` restricted to `CORS_ORIGIN` (no CORS middleware is mounted yet).
- **Phase 5 Plan (Approved with 8 Changes):**
  - **Phase 4 Follow-ups (in 5a):** Compare numbers by exact decimal value in `corrections` (`"2"` vs `"2.0000"` not logged as an edit); keep `line_items.id` stable across edits/reorders and clear `product_id` when `raw_name` changes.
  - **Matching Rules (v1):** Only an **exact saved alias** matches automatically; fuzzy `pg_trgm` matches are **suggestions** the user confirms. Pack size & unit stay part of the alias; missing pack size never auto-matches. One base unit per type: `g`, `ml`, `pcs`, `m`.
  - **Normalisation & `base_quantity`:** Unicode-aware normalisation preserving Hindi vowel marks (`\p{L}\p{M}\p{N}`). `base_quantity` includes `free_quantity` (e.g. `(quantity + free_quantity) * pack_size` in base unit).
  - **Aliases & Approved Bills:** Wrong aliases can be corrected/removed (confirming again replaces them). Product/category matching is also allowed on `approved` bills without changing any bill values; unmatched items display as `"Uncategorised"`.
  - **Mock AI & Thresholds:** Mock batch suggestions are clearly labelled, never saved without user confirmation, and disabled in `NODE_ENV=production`. Real kirana item names will decide suggestion thresholds (reported as **untested** on real items until collected).
  - **Build Order:** `5(a)` Phase 4 follow-ups + migration `007` (`pg_trgm`, `categories`, `brands`, `products`, `product_aliases`, default sector categories, RLS) → `5(b)` normalisation, matching engine, hard negative tests, mock suggester, catalogue APIs → `5(c)` Review matching UI + Products/Categories screen.
- **Phase 6 Plan (Approved with 7 Changes):**
  - **Scope & Owner-Only:** Count only `approved` bills by `bill_date`. `GET /v1/reports/spend` and `GET /v1/exports/bills.csv` are owner-only (`403` for `staff`).
  - **Inclusive vs Exclusive & Unexplained Difference:** Inclusive lines use `tax_amount`, then `tax_rate` (`amount * 100 / (100 + rate)`), and only then proportional allocation. `"ambiguous"` treats lines as pre-tax; `"neither"` uses exclusive + surfaces the gap. `unexplained = total - tax - other - round_off - itemSpend` works even when `taxable` is empty, named `"Unexplained difference"`, and flagged if `> ₹1`.
  - **Warnings & Mock Exclusion:** Approved bills with no `bill_date` or no `total` are excluded from month totals and shown as warnings; approved bills that look like duplicates trigger a warning. Mock bills are excluded from reports in `production` and clearly labelled in non-prod.
  - **History & CSV:** `GET /v1/bills` is paginated (`limit`/`offset` + filters + `original_image_url`). `GET /v1/exports/bills.csv` exports **all** filtered bills with UTF-8 BOM, `is_mock` column, and formula guard on **text cells only** (never numeric values like `-0.50`).
  - **Build Order:** `6(a)` backend filters, `/reports/spend`, `/exports/bills.csv`, tests → `6(b)` web History filters + CSV download + `/spend` drill-down screen.
- **Phase 7 Plan ("Synthetic Demo", Approved with 7 Changes):**
  - **Hard Production Guard:** Live Gemini is **impossible** when `NODE_ENV=production`, even if the synthetic flag is set.
  - **Strict Allowlist:** Call Gemini only if **every** file of a bill has its SHA-256 on the committed `synthetic-allowlist.json`, and send only pages made from the verified bytes. A test verifies every allowlisted hash matches a committed synthetic file.
  - **No Silent Mock Fallback:** An allowlisted bill whose Gemini call or parsing fails becomes `"failed"` — never replaced with mock data.
  - **Rate Limits & No Auto-Retry on 429:** No automatic retry after HTTP `429`. Cap calls per day, reuse saved results, and never log `GEMINI_API_KEY`.
  - **Dataset Rules:** Keep the original 10 bills (`001`–`010`) unchanged. Tune only on `dev` bills, never on `test`. Call cursive/handwritten fonts `"handwriting-style"` (never reported as handwriting accuracy). Include deliberate bill errors so checks and reports catch them.
  - **External Dataset Licence Note:** `Divya52/indian-gst-invoices` (Hugging Face) is licensed under **CC-BY-4.0** (attribution required if imported later).
- **Phases 7–10:** Synthetic demo, pharmacy, hardware, deploy.

## Decisions
- **Product Name:** Always `Pramaan`.
- **Source of Truth:** `docs/spec.md` (PDF `docs/Pramaan PRD, SRS, tech spec and build plan.pdf` kept for reference only).
- **Single Shop per User (v1):** `UNIQUE (user_id)` in `memberships`; server derives `shop_id` from the logged-in user's membership, never from the client.
- **Auth & Staff Flow:** Signup creates user, shop, and owner membership in one transaction. Owner sets a temporary password for staff (`users.must_change_password = true`), no email invites in v1. Membership is checked in the DB on every request; removing staff deletes their membership and revokes hashed tokens in `refresh_tokens`.
- **Account Deletion:** `DELETE /account` is owner-only, requires re-entering password + confirmation, and deletes the entire shop (staff accounts, records, stored files).
- **Duplicate Files:** `(shop_id, sha256)` is a non-unique index on `bill_files`. Identical uploads warn before processing (default cancel); if kept, reuse the earlier extraction without calling AI again. Job retries must not create duplicates.
- **Money & Tax:** `bills` stores `taxable, cgst, sgst, igst, other, round_off, total` as `NUMERIC` columns (never JS floating point). `line_items` stores both `tax_rate` and `tax_amount` (`null` if not printed, and code-calculated values are marked).
- **Vision Model:** Kept open until Phase 2 evaluation compares low-cost vs stronger models on accuracy, cost, speed, and data terms.
- **Repository Structure:** Single monorepo with `apps/web`, `apps/api`, `apps/worker`, `packages/shared`, `eval`, and `docs`.
- **Tech Stack:** React + Vite + React Router + TypeScript + Tailwind (Web); Node.js + Express 5 + Zod (API); PostgreSQL + `pg_trgm` + Row-Level Security (Database); BullMQ + Redis (Jobs); `sharp` + S3-compatible private storage (Images); vision model behind a provider interface (AI); Vitest + Playwright + Docker + GitHub Actions (Quality).

## Known Problems / Notes
- **Managed Hosting Note:** `pramaan_auth_definer` uses `NOLOGIN BYPASSRLS`, which works in self-hosted/Docker PostgreSQL. Managed hosts (Supabase, Neon, RDS, Render) often restrict `BYPASSRLS` or `CREATEROLE`; we will adapt role ownership to the managed host's non-superuser owner role during Phase 10 deployment if needed.

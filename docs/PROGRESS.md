# Pramaan — Progress Tracker

## Current Phase
**Phase 4 — Step 4(b) complete (73/73 tests passing + web production build verified); Step 4(c) not started**
*(Phase 0, 1, 3 closed; Phase 2 synthetic baseline done — `gemini-3.5-flash-lite`: 60% v1, 100% parser v2; real bills and `gemini-3.8-flash` pending)*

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
- **Phases 4–10:** Review/checks, product matching, reports, pilots, deploy.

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

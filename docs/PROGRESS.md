# Pramaan — Progress Tracker

## Current Phase
**Phase 1:** Repository, database, authentication, shop isolation — **Complete (Steps 1a–1d done; waiting for user review before Phase 2)**

## Done
- Read `docs/Pramaan PRD, SRS, tech spec and build plan.pdf` (Version 1.0 draft, 23 December 2026).
- Created `AGENTS.md` with permanent project, working method, journal, and phase rules.
- Created `CLAUDE.md` referencing `@AGENTS.md`.
- Created `docs/spec.md` from the PDF, incorporating Phase 0 and Phase 1 plan refinements.
- Created `docs/PROGRESS.md`.
- Created `docs/CHECKLIST.md` and added the checklist rule to `AGENTS.md`.
- Created `docs/journal/index.md` and `docs/journal/phase-0.md`.
- **Phase 1(a):** Created `npm` workspaces monorepo (`packages/shared`, `apps/api`, `apps/web`, `apps/worker`, `eval`), `docker-compose.yml` (Postgres 16 + Redis 7), `.env.example`, `.gitignore`, shared Zod auth schemas (with 8-char min password), Express 5 `/v1/health` endpoint, and Vitest tests (4/4 passing).
- **Phase 1(b):** Started Docker Postgres 16 + Redis 7 + dedicated `postgres_test` (`pramaan_test` on port 5433, tmpfs). Created `apps/api/migrations/001_init_auth_rls.sql`, `apps/api/src/db/migrate.ts`, and `apps/api/src/db/pool.ts`. Configured `pramaan_app` (`NOSUPERUSER NOBYPASSRLS`, password set via `PRAMAAN_APP_PASSWORD` env var in `migrate.ts`), `pramaan_auth_definer` (`NOLOGIN BYPASSRLS`), `FORCE ROW LEVEL SECURITY` on all 4 tables, column-restricted `users` grants, zero direct grants on `refresh_tokens`, and hardened `SECURITY DEFINER` functions reading transaction-local `app.current_shop_id` + `app.current_user_id`. Recreated dev `pramaan` DB cleanly and verified all 12 functions + 13/13 Vitest tests passing (including 9 verbose isolation tests).
- **Phase 1(c):** Implemented `apps/api/src/config/env.ts` (strict startup validation, no default JWT secret), `apps/api/src/modules/auth/crypto.ts` (`argon2id` outside DB transactions, timing-equalized dummy hash, `SHA-256` refresh token hashing, `jose` HS256 access tokens), `apps/api/src/middleware/auth.ts` (DB membership/role/`must_change_password` check on every request + CSRF guard), `apps/api/src/modules/auth/routes.ts` (`signup`, `login`, atomic `refresh`, `logout`, `change-password`, `me`, rate limiting, `HttpOnly` cookie), and `apps/api/tests/auth.test.ts`. Verified 21/21 Vitest tests passing.
- **Phase 1(d):** Added migration `002_lock_shop_for_account_and_staff.sql` (grants `UPDATE` on `shops` to `pramaan_auth_definer` and locks `shops` row `FOR UPDATE` in `auth_create_staff_member` and `auth_delete_shop_account`), applied it to dev & test DBs, added `requireRole`, implemented `GET/POST/DELETE /v1/members` and `DELETE /v1/account`, and verified 24/24 Vitest tests passing (including the concurrent add-staff + delete-account race test).
- **Phase 1 Review Fixes:** Added per-user rate limiting on `POST /v1/auth/change-password` and `DELETE /v1/account`, made `loadConfig` refuse `COOKIE_SECURE=false` when `NODE_ENV=production`, and added migration `003_lock_user_on_refresh_and_password_change.sql` (locks `users` row before `refresh_tokens` in `auth_rotate_refresh_token` so concurrent refresh + password change leaves zero active tokens). Recorded known v1 limits in `docs/journal/phase-1.md`.

## Pending
- **Phase 2:** Extraction script and evaluation (requires sample bills / labelling rules from shop visits and model comparison plan approval).
- **Web Phase Note:** Web client must serialize refresh requests so only one refresh runs at a time, including across browser tabs (e.g., via `navigator.locks` / `BroadcastChannel`).
- **Phases 3–10:** Upload/jobs, review, matching, reports, pilots, deploy.
- **Phase 2:** Extraction script and evaluation.
- **Phase 3:** Upload, storage, background jobs.
- **Phase 4:** Consistency checks, duplicates, review screen.
- **Phase 5:** Product matching and categories.
- **Phase 6:** History, spend reports, CSV export.
- **Phase 7:** Kirana pilot and fixes.
- **Phase 8:** Pharmacy.
- **Phase 9:** Hardware.
- **Phase 10:** Security review, deployment, demo, README.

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
- **Tech Stack:** Next.js + TypeScript + Tailwind (Web); Node.js + Express 5 + Zod (API); PostgreSQL + `pg_trgm` + Row-Level Security (Database); BullMQ + Redis (Jobs); `sharp` + S3-compatible private storage (Images); vision model behind a provider interface (AI); Vitest + Playwright + Docker + GitHub Actions (Quality).

## Known Problems / Notes
- **Managed Hosting Note:** `pramaan_auth_definer` uses `NOLOGIN BYPASSRLS`, which works in self-hosted/Docker PostgreSQL. Managed hosts (Supabase, Neon, RDS, Render) often restrict `BYPASSRLS` or `CREATEROLE`; we will adapt role ownership to the managed host's non-superuser owner role during Phase 10 deployment if needed.

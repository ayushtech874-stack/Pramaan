# Phase 1: Repository, Database, Authentication & Shop Isolation

*This journal entry is updated step by step as we complete Phase 1(a), 1(b), 1(c), and 1(d).*

---

## Step 1(a): Monorepo (`npm` Workspaces) & Docker Setup

### 1. What Was Built and Why
We created the foundational monorepo structure for **Pramaan** using `npm` workspaces, strict TypeScript (`tsconfig.base.json`), Docker Compose for PostgreSQL 16 and Redis 7, a `@pramaan/shared` package with Zod validation schemas, and an Express 5 API skeleton (`@pramaan/api`) with `GET /v1/health` and Vitest tests.

**Why this matters:** Putting `shared`, `api`, `web`, and `worker` in one repository lets all apps share the exact same Zod schemas and TypeScript types—so if a field like `sector` or `PASSWORD_MIN_LENGTH` changes, both the frontend and backend see it immediately.

---

### 2. The Intuition
Think of a monorepo like a workshop with separate rooms (`apps/api`, `apps/web`, `apps/worker`) that all share one central toolchest (`packages/shared`). Instead of copying and pasting validation rules between the browser and the server, we define them once in `@pramaan/shared`.

Docker Compose gives every developer (and CI) the exact same PostgreSQL 16 and Redis 7 databases in isolated containers, without cluttering your Windows system with manual database installs.

---

### 3. How Data and Code Flow
```mermaid
flowchart LR
    Client["Test / Browser"] -->|GET /v1/health| API["apps/api (Express 5)"]
    API -->|Uses Zod Schemas| Shared["packages/shared"]
    API -.->|Phase 1b+| PG[("Docker: PostgreSQL 16")]
    API -.->|Phase 3+| Redis[("Docker: Redis 7")]
```

---

### 4. New Files and Functions Explained

- **`package.json` & `tsconfig.base.json`**: Configures `npm` workspaces (`packages/*`, `apps/*`), shared strict TypeScript compiler options (`strict: true`, `NodeNext`), and root `typecheck` / `test` scripts.
- **`docker-compose.yml`**: Defines two local services with healthchecks and persistent volumes:
  - `postgres` (`postgres:16-alpine` on port `5432`, DB `pramaan`)
  - `redis` (`redis:7-alpine` on port `6379`)
- **`.env.example` & `.gitignore`**: Documents required environment variables (separating `DATABASE_ADMIN_URL` for migrations from `DATABASE_URL` for the non-superuser `pramaan_app` role) and ensures `.env`, `node_modules`, and `uploads/` are never committed.
- **`packages/shared/src/index.ts`**:
  - `SectorSchema`, `RoleSchema`: Allowed shop sectors and user roles.
  - `EmailSchema`: Trims and lowercases email addresses so `Owner@Shop.in` and `owner@shop.in` are treated identically.
  - `PasswordSchema`: Enforces `PASSWORD_MIN_LENGTH = 8` and `PASSWORD_MAX_LENGTH = 128`.
  - `SignupSchema`, `LoginSchema`, `CreateMemberSchema`, `ChangePasswordSchema`, `DeleteAccountSchema`: Strict request contracts.
- **`apps/api/src/app.ts`**:
  - `createApp()`: Builds the Express 5 app with `express.json({ limit: "1mb" })` and `GET /v1/health`. Separating `createApp()` from `server.ts` (`app.listen`) lets Vitest start the app on an ephemeral port (`0`) without port conflicts.
- **Placeholder workspaces**: `apps/web/package.json`, `apps/worker/package.json`, and `eval/README.md`.

---

- **Hardening updates in Step 1(b):**
  - Removed any hardcoded `pramaan_app` password from `001_init_auth_rls.sql`; `migrate.ts` now sets it from `PRAMAAN_APP_PASSWORD`.
  - Authenticated `SECURITY DEFINER` functions (`auth_get_user_password_hash`, `auth_change_password`, `auth_create_staff_member`, `auth_delete_staff_member`, `auth_delete_shop_account`) now read `app_current_shop_id()` instead of trusting a `p_shop_id` parameter, and verify `role = 'owner'` / shop membership inside the function itself.
  - Added 2 new misuse tests in `rls-isolation.test.ts` (8 tests total, all passing).

### 5. Why These Tools (and Alternatives)
- **`npm` workspaces** vs `pnpm`/`Turborepo`: `npm` comes pre-installed with Node.js (zero extra tooling) and is plenty fast for a 4-package repo. `pnpm` or `Turborepo` would be better if the repo grew to 20+ packages needing remote build caching.
- **Zod** vs `Joi`/`class-validator`: Zod validates runtime JSON *and* infers TypeScript types (`z.infer<typeof SignupSchema>`) from one definition.
- **Vitest** vs `Jest`: Vitest handles native ESM + TypeScript out of the box with much faster startup.

---

### 6. Errors Hit and Fixed
1. **PowerShell `&&` syntax error:** Windows PowerShell 5.1 does not support `&&` as a command separator. Fixed by using `;` with `$LASTEXITCODE` checks.
2. **Docker Desktop daemon not running:** `docker info` could not connect to `npipe:////./pipe/dockerDesktopLinuxEngine`. We validated `docker-compose.yml` syntax with `docker compose config --quiet` and noted that Docker Desktop needs to be started before Step 1(b).

---

### 7. Security and Scaling Points
- **Separate DB URLs in `.env.example`:** Keeping `DATABASE_ADMIN_URL` (migrations only) separate from `DATABASE_URL` (`pramaan_app` runtime) prevents accidental superuser usage in app code.
- **Password bounds (`8`–`128` chars):** A minimum length blocks trivial passwords; a maximum length (`128`) prevents denial-of-service from hashing multi-megabyte strings with `argon2id`.
- **Body size limit (`1mb`):** Express JSON parser rejects oversized payloads early.

---

### 8. Full-Stack Concepts Used
- **Monorepo Workspaces:** Sharing internal packages (`@pramaan/shared`) via symlinks in `node_modules`.
- **App Factory Pattern (`createApp`):** Decoupling HTTP route registration from `server.listen()` for clean integration testing.
- **Containerized Dev Dependencies:** Running Postgres and Redis in Docker with healthchecks.

---

### 9. Interview Questions & Answers
**Q1: Why separate `createApp()` in `app.ts` from `app.listen()` in `server.ts`?**  
*Answer:* If `app.listen(4000)` runs on import, tests cannot run in parallel or on random free ports, and closing the server cleanly after tests is harder. A factory function lets tests bind to port `0` (`127.0.0.1`) and close cleanly in `afterAll`.

**Q2: Why set a maximum password length (e.g., 128 characters) in addition to a minimum?**  
*Answer:* Password hashing algorithms like `argon2id` are intentionally slow and memory-intensive. Allowing huge passwords (e.g., 1 MB) lets an attacker burn server CPU/RAM with a single login request.

---

### 10. Three Questions for You to Answer Yourself
1. Why does `EmailSchema` call `.trim().toLowerCase()` before validating `.email()`?
2. Why does `.env.example` define two different PostgreSQL connection strings (`DATABASE_ADMIN_URL` and `DATABASE_URL`)?
3. What happens in `apps/api/tests/health.test.ts` when we pass `0` as the port to `app.listen(0, "127.0.0.1")`?

---

## Step 1(b): Migrations, Roles, Row-Level Security (RLS) & Isolation Tests

### 1. What Was Built and Why
We brought up PostgreSQL 16 and Redis 7 in Docker, wrote our first SQL migration (`apps/api/migrations/001_init_auth_rls.sql`), built a migration runner (`apps/api/src/db/migrate.ts`) and a shop-scoped transaction helper (`apps/api/src/db/pool.ts`), and proved with automated tests (`apps/api/tests/rls-isolation.test.ts`) that the database itself blocks cross-shop reads, password-hash leaks, and direct `refresh_tokens` access.

**Why this matters:** Application code can have bugs (e.g., forgetting a `WHERE shop_id = $1`). Putting Row-Level Security (RLS) and column-level grants inside PostgreSQL creates a second, unbypassable wall.

---

### 2. The Intuition
Imagine a shared apartment building where every tenant (`pramaan_app`) only gets a key that opens *their* apartment (`app.current_shop_id`).
- What about the **lobby** (login/signup, before we know which apartment you live in)? You shouldn't give every tenant a master key to all apartments just to check their name at the front desk!
- Instead, we hire a strict **front-desk clerk** (`pramaan_auth_definer`, a `NOLOGIN` role with `BYPASSRLS`) who sits behind a glass window (`SECURITY DEFINER` functions). The clerk only answers specific questions (e.g., "look up this one email for login" or "atomically rotate this one refresh token") and never hands out the master key.

---

### 3. How Data and Code Flow
```mermaid
flowchart TD
    API["apps/api (connects as pramaan_app)"] -->|1. Pre-login / Auth| FN["SECURITY DEFINER Functions<br/>(owned by pramaan_auth_definer)"]
    FN -->|BYPASSRLS + narrow grants| DBAuth[("users, shops, memberships, refresh_tokens")]
    API -->|2. Normal Request| TX["withShopTransaction(shopId)"]
    TX -->|SET LOCAL app.current_shop_id| RLS["PostgreSQL RLS Policies<br/>(FORCE ROW LEVEL SECURITY)"]
    RLS -->|Only matching shop_id| DBRls[("shops, memberships, users<br/>(no password_hash)")]
```

---

### 4. New Files and Functions Explained
- **`apps/api/migrations/001_init_auth_rls.sql`**:
  - Enables `pgcrypto` and `pg_trgm`.
  - Creates `pramaan_app` (`LOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`) and `pramaan_auth_definer` (`NOLOGIN`, `BYPASSRLS`).
  - Creates `shops`, `users`, `memberships` (`UNIQUE (user_id)` for 1 shop per user in v1), and `refresh_tokens`.
  - Grants `pramaan_app` column-restricted `SELECT (id, email, must_change_password, created_at, updated_at)` on `users` (excluding `password_hash`) and **zero** grants on `refresh_tokens`.
  - Enables + forces RLS on all 4 tables using `app_current_shop_id()`.
  - Defines 10 narrow `SECURITY DEFINER` functions (`auth_signup_shop`, `auth_get_login_context`, `auth_issue_refresh_token`, `auth_rotate_refresh_token`, `auth_revoke_refresh_token`, `auth_get_user_password_hash`, `auth_change_password`, `auth_create_staff_member`, `auth_delete_staff_member`, `auth_delete_shop_account`), each with `SET search_path = public, pg_temp`, `REVOKE ALL ... FROM PUBLIC`, and `GRANT EXECUTE ... TO pramaan_app`.
- **`apps/api/src/db/migrate.ts`**:
  - `runMigrations(adminConnectionString)`: Creates `schema_migrations`, reads `.sql` files in order, runs each unapplied file inside `BEGIN ... COMMIT`, and records it.
- **`apps/api/src/db/pool.ts`**:
  - `withShopTransaction(pool, shopId, fn)`: Checks out a client, runs `BEGIN`, sets `app.current_shop_id` **transaction-locally** (`set_config(..., true)`), executes `fn(client)`, and commits (or rolls back on error). Using `true` guarantees a pooled connection never leaks one shop's ID to the next request.
- **`apps/api/tests/rls-isolation.test.ts`**:
  - Resets `public` schema, runs migrations on an empty DB (and checks idempotency), then runs 6 assertions as `pramaan_app`.

---

- **Hardening updates in Step 1(b):**
  - Removed any hardcoded `pramaan_app` password from `001_init_auth_rls.sql`; `migrate.ts` now sets it from `PRAMAAN_APP_PASSWORD`.
  - Authenticated `SECURITY DEFINER` functions (`auth_get_user_password_hash`, `auth_change_password`, `auth_create_staff_member`, `auth_delete_staff_member`, `auth_delete_shop_account`) now read `app_current_shop_id()` instead of trusting a `p_shop_id` parameter, and verify `role = 'owner'` / shop membership inside the function itself.
  - Added 2 new misuse tests in `rls-isolation.test.ts` (8 tests total, all passing).

### 5. Why These Tools (and Alternatives)
- **Raw SQL migrations (`001_init_auth_rls.sql`)** vs ORM migrations (`Prisma` / `Drizzle`): ORMs often struggle with PostgreSQL-specific features like `FORCE ROW LEVEL SECURITY`, column-level `GRANT SELECT (cols)`, and `SECURITY DEFINER` function ownership. Plain SQL is explicit and exact.
- **`pramaan_auth_definer` (`NOLOGIN BYPASSRLS`)** vs `postgres` superuser: A `SECURITY DEFINER` function runs with the privileges of its owner. If `postgres` owns it, any bug inside the function has superuser power. Using a dedicated `NOLOGIN` role with only the table grants it needs follows the **principle of least privilege**.
- **Hosting limit note:** Managed Postgres providers (Supabase, Neon, RDS, Render) often disallow `BYPASSRLS` or `CREATEROLE` for customer admin roles. When deploying in Phase 10, we will check whether the host supports `BYPASSRLS` or adapt ownership to the host's restricted schema-owner role.

---

### 6. Errors Hit and Fixed (Including Earlier Exit Code 1s)
1. **Earlier `docker info` / `docker compose up` exit code 1:** Failed with `open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.` because the **Docker Desktop** engine was not running on Windows. Fixed once Docker Desktop was started and `Engine running` was active.
2. **Earlier PowerShell `&&` exit code 1:** Windows PowerShell 5.1 does not support `&&` as a command separator. Fixed by using `;` with `$LASTEXITCODE` checks.

---

### 7. Security and Scaling Points
- **Limit of this RLS design (important!):** Any code that can run arbitrary SQL as `pramaan_app` (for example, if the API server itself is compromised via RCE or SQL injection) can run `set_config('app.current_shop_id', ...)` / `set_config('app.current_user_id', ...)` itself and can call the pre-login `SECURITY DEFINER` functions (`auth_get_login_context`, etc.). Therefore, **RLS guards against missing `WHERE shop_id = ...` filters and accidental bugs**, not against a compromised application server.
- **Column-level `SELECT` on `users`:** Even if `pramaan_app` has an accidental `SELECT *` bug, PostgreSQL itself rejects reading `password_hash`.
- **Atomic `auth_rotate_refresh_token`:** Uses `SELECT ... FOR UPDATE` on the token row so two parallel refresh requests cannot both succeed; if an already-revoked token is replayed, it revokes all active tokens for that user. (Note: in Step 1(c), the web app must also serialize refresh calls across tabs so two tabs don't accidentally trigger reuse revocation.)
- **Transaction-local `set_config(..., true)`:** Safe with `pg.Pool` connection pooling.
- **Isolated `postgres_test` container:** Tests run against `pramaan_test` (port `5433`, `tmpfs`) and refuse to `DROP SCHEMA` unless the database name ends in `_test`, so development data and roles are never touched.

---

### 8. Full-Stack Concepts Used
- **PostgreSQL Row-Level Security (RLS)** (`ENABLE` + `FORCE`)
- **Principle of Least Privilege** (column-level grants, `NOLOGIN` definer role, `NOBYPASSRLS` app role)
- **Transaction-Local Session Variables** (`set_config(..., true)`)
- **Idempotent Database Migrations** (`schema_migrations`)

---

### 9. Interview Questions & Answers
**Q1: Why do we need `FORCE ROW LEVEL SECURITY` in addition to `ENABLE ROW LEVEL SECURITY`?**  
*Answer:* By default in PostgreSQL, table owners bypass RLS policies. `FORCE ROW LEVEL SECURITY` ensures even the table owner is subject to RLS (unless the role has `BYPASSRLS` or `SUPERUSER`).

**Q2: Why set `SET search_path = public, pg_temp` on every `SECURITY DEFINER` function?**  
*Answer:* Without a fixed `search_path`, a caller could create a malicious table or function in another schema earlier in `search_path` and trick the privileged function into executing it (*search_path hijacking*).

---

### 10. Three Questions for You to Answer Yourself
1. Why is `set_config('app.current_shop_id', $1, true)` safer than `SET app.current_shop_id = ...` when using a connection pool?
2. What happens in `001_init_auth_rls.sql` if `pramaan_app` runs `SELECT id, email FROM users` without calling `withShopTransaction`?
3. Why did we give `pramaan_app` zero grants on `refresh_tokens` instead of just relying on RLS?

---

## Step 1(c): Authentication Endpoints, Cookies, CSRF & Rate Limiting

### 1. What Was Built and Why
We built the full authentication layer under `/v1/auth` (`signup`, `login`, `refresh`, `logout`, `change-password`, and `me`), along with strict startup config validation, `argon2id` password hashing, `HttpOnly` refresh cookies, CSRF protection, rate limiting, and per-request database membership verification.

**Why this matters:** Authentication is the front door of Pramaan. Even with PostgreSQL RLS in place, weak session handling (like long-lived tokens, JS-accessible refresh tokens, or trusting stale JWT claims after staff removal) would let attackers or removed staff stay logged in.

---

### 2. The Intuition
Think of Pramaan's two tokens like a **hotel keycard** and a **check-in receipt**:
- The **access token** (JWT, 15 minutes) is kept only in JavaScript memory (never `localStorage`) and sent as `Authorization: Bearer ...`. On every request, the API still checks the database (`memberships` + `users`) to confirm the user hasn't been removed and doesn't have `must_change_password = true`.
- The **refresh token** (30 days) is a random secret stored **only** in an `HttpOnly`, `SameSite=Lax` (`Secure` in production) cookie, and stored in PostgreSQL **only as a SHA-256 hash**. Every refresh rotates the token atomically—if an old token is replayed, all active tokens for that user are revoked.

---

### 3. How Data and Code Flow
```mermaid
sequenceDiagram
    participant C as Client / Browser
    participant API as Express /v1/auth
    participant DB as Postgres (pramaan_app)

    C->>API: POST /login (email, password)
    API->>DB: auth_get_login_context(email)
    Note over API: Verify argon2id OUTSIDE any DB tx<br/>(dummy hash if email unknown)
    API->>DB: auth_issue_refresh_token(userId, sha256)
    API-->>C: 200 { accessToken, user } + Set-Cookie: pramaan_refresh (HttpOnly)

    C->>API: POST /refresh (Cookie + X-Requested-With)
    API->>API: requireCsrf() checks header & Origin
    API->>DB: auth_rotate_refresh_token(oldHash, newHash)
    API-->>C: 200 { accessToken } + rotated Set-Cookie
```

---

### 4. New Files and Functions Explained
- **`apps/api/src/config/env.ts`**:
  - `loadConfig(env)`: Validates `DATABASE_URL` and `JWT_ACCESS_SECRET` (minimum 32 chars, **no default**) at startup. If missing, the API refuses to boot.
- **`apps/api/src/modules/auth/crypto.ts`**:
  - `hashPassword` / `verifyPassword`: Uses `argon2id` (`memoryCost: 19456`, `timeCost: 2`).
  - `getDummyPasswordHash`: Pre-computes a valid `argon2id` hash so unknown-email logins still run `argon2.verify()` and take similar time to wrong-password logins.
  - `generateRefreshToken` / `hashRefreshToken`: 32 random bytes (`base64url`) hashed with `SHA-256`.
  - `signAccessToken` / `verifyAccessToken`: `HS256` JWT via `jose` containing only `{ sub, shopId }`.
- **`apps/api/src/middleware/auth.ts`**:
  - `requireAuth(pool, secret, options)`: Verifies JWT, opens `withShopTransaction(pool, payload.shopId, ..., payload.sub)`, reads `role` and `must_change_password` from PostgreSQL, rejects `401` if membership was deleted, and rejects `403` (`MUST_CHANGE_PASSWORD`) if `must_change_password = true` (unless `allowMustChangePassword: true`).
  - `requireCsrf(allowedOrigin)`: Requires `X-Requested-With` header and checks `Origin` against `CORS_ORIGIN` on cookie endpoints (`/refresh`, `/logout`).
- **`apps/api/src/modules/auth/routes.ts`**:
  - `createAuthRouter(pool, config, rateLimitOptions)`: Implements `/signup`, `/login` (both rate-limited), `/refresh`, `/logout`, `/change-password`, and `/me`. Password hashing/verification always happens **outside** DB transactions.
- **`vitest.config.ts`**:
  - Sets `fileParallelism: false` so integration test files that reset `pramaan_test` in `beforeAll` run sequentially.

---

### 5. Why These Tools (and Alternatives)
- **`argon2` (`argon2id`)** vs `bcrypt`: `argon2id` is memory-hard (resists GPU/ASIC cracking) and has no 72-byte password truncation quirk.
- **`jose`** vs `jsonwebtoken`: `jose` is modern, ESM-native, and uses WebCrypto/standard APIs without legacy CommonJS quirks.
- **`HttpOnly` cookie + in-memory access token** vs `localStorage`: Storing refresh tokens in `localStorage` exposes them to any XSS script. `HttpOnly` cookies cannot be read by JavaScript, and pairing them with `SameSite=Lax` + CSRF header/origin checks blocks cross-site attacks.

---

### 6. Errors Hit and Fixed
- None during Step 1(c) Vitest tests; all 21 tests passed on the first run.
- **Manual testing quirk (Windows PowerShell 5.1):** `Invoke-WebRequest` without `-UseBasicParsing` hung on the `204 No Content` response from `POST /v1/auth/logout` (a known PowerShell 5.1 IE COM parsing quirk, not an API issue). Using `Invoke-RestMethod` completed cleanly (`204` + `401` on subsequent `/refresh`).
- **Important notes for upcoming steps:**
  - **Web phase (`apps/web`):** Because rotating refresh tokens revoke the family on reuse, two browser tabs calling `/v1/auth/refresh` simultaneously would look like token theft and log the user out. The web app must coordinate refreshes (e.g. `navigator.locks` or `BroadcastChannel`) so **only one refresh runs at a time, including across tabs**.
  - **Step 1(d):** Add migration `002` that locks the `shops` row (`SELECT 1 FROM shops WHERE id = v_shop_id FOR UPDATE`) inside `auth_delete_shop_account()` and `auth_create_staff_member()` (with `UPDATE` grant on `shops` for `pramaan_auth_definer` if needed for `FOR UPDATE`), and test the concurrent add-staff + delete-account race.

---

### 7. Security and Scaling Points
- **No transaction open during hashing:** `argon2id` takes ~30–100ms of CPU. Doing it outside `BEGIN ... COMMIT` prevents holding Postgres connections and locks while hashing.
- **Rate limiting:** Protects `/signup` and `/login` from brute-force and credential stuffing. (For multi-instance production in Phase 10, swap the in-memory store for Redis-backed rate limiting.)

---

### 8. Full-Stack Concepts Used
- **Timing-attack mitigation** (dummy `argon2id` verification on unknown emails)
- **CSRF defense** (`SameSite` cookie + custom header + `Origin` check)
- **Refresh token rotation & reuse detection**
- **Fail-fast configuration** (Zod env validation at boot)

---

### 9. Interview Questions & Answers
**Q1: Why not store `role` and `must_change_password` in the JWT and skip the database query on each request?**  
*Answer:* A JWT cannot be revoked before it expires without extra state. If an owner removes a staff member (`FR2`), that staff member must lose access *immediately*, not 15 minutes later when their JWT expires.

**Q2: Why do we still run `argon2.verify` against a dummy hash when an email isn't found during login?**  
*Answer:* If unknown emails return in 1ms while wrong passwords take 60ms, an attacker can enumerate which email addresses have Pramaan accounts by measuring response time.

---

### 10. Three Questions for You to Answer Yourself
1. Why is the refresh token cookie scoped to `path: "/v1/auth"` instead of `"/"`?
2. What happens if two browser tabs call `POST /v1/auth/refresh` at the exact same millisecond with the same cookie?
3. Why did we require `X-Requested-With` on `POST /v1/auth/refresh` even though the cookie already has `SameSite=Lax`?

---

## Step 1(d): Staff Management, Account Deletion & Concurrency Lock (`002`)

### 1. What Was Built and Why
We completed Phase 1 by adding owner-only staff management (`GET /v1/members`, `POST /v1/members`, `DELETE /v1/members/:userId`), full shop account deletion (`DELETE /v1/account`), role-based middleware (`requireRole`), and **migration `002_lock_shop_for_account_and_staff.sql`** to fix a subtle race condition between adding staff and deleting a shop account.

**Why this matters:** In real shops, an owner might delete their account while another request (or tab) is adding a staff member. Without locking the `shops` row, the staff user could be inserted *after* `auth_delete_shop_account` collected the shop's user IDs, leaving an orphaned user row.

---

### 2. The Intuition
Think of the `shops` row as a **talking stick** in PostgreSQL. Both `auth_create_staff_member()` and `auth_delete_shop_account()` must hold the `shops` row lock (`SELECT 1 FROM shops WHERE id = v_shop_id FOR UPDATE`) before touching `users` or `memberships`:
- If `create_staff` gets the lock first, it finishes adding the staff member, commits, and then `delete_shop_account` acquires the lock and deletes *all* users (including the new staff member) plus the shop.
- If `delete_shop_account` gets the lock first, it deletes all users and the shop; when `create_staff` wakes up, the shop row no longer exists (`NOT FOUND`), so it aborts cleanly.

---

### 3. How Data and Code Flow
```mermaid
sequenceDiagram
    participant O as Owner
    participant API as /v1/members or /v1/account
    participant DB as Postgres (pramaan_auth_definer)

    O->>API: DELETE /v1/account { password, confirm: "DELETE" }
    API->>DB: auth_get_user_password_hash()
    Note over API: Verify argon2id password OUTSIDE tx
    API->>DB: auth_delete_shop_account()
    Note over DB: SELECT 1 FROM shops WHERE id = shop_id FOR UPDATE<br/>Delete users -> cascades memberships & tokens -> delete shop
    API-->>O: 204 No Content + Clear Cookie
```

---

### 4. New Files and Functions Explained
- **`apps/api/migrations/002_lock_shop_for_account_and_staff.sql`**:
  - Grants `UPDATE ON TABLE shops TO pramaan_auth_definer` (required in PostgreSQL for `SELECT ... FOR UPDATE`).
  - Updates `auth_create_staff_member` and `auth_delete_shop_account` to lock `shops` with `FOR UPDATE` before reading/modifying `memberships` or `users`.
- **`apps/api/src/middleware/auth.ts`**:
  - `requireRole(...allowedRoles)`: Checks `req.auth.role` (freshly read from DB on every request) and returns `403 Forbidden` if a staff member tries to call `/v1/members` or `/v1/account`.
- **`apps/api/src/modules/members/routes.ts`**:
  - `GET /v1/members`: Lists shop members (RLS-scoped).
  - `POST /v1/members`: Validates `CreateMemberSchema`, hashes temporary password outside any DB tx, calls `auth_create_staff_member`.
  - `DELETE /v1/members/:userId`: Validates UUID, blocks self-deletion, calls `auth_delete_staff_member` (deletes `users` row so email can be reused).
- **`apps/api/src/modules/account/routes.ts`**:
  - `DELETE /v1/account`: Validates `DeleteAccountSchema` (`confirm === "DELETE"`), verifies owner's password outside any DB tx, calls `auth_delete_shop_account()`, clears `pramaan_refresh` cookie, returns `204`.
- **`apps/api/tests/members-account.test.ts`**:
  - Tests owner/staff permissions, instant revocation on staff deletion, email reuse, `DELETE /v1/account` validation & cleanup, and concurrent `auth_create_staff_member` + `auth_delete_shop_account` race.

---

### 5. Why These Tools (and Alternatives)
- **Pessimistic row locking (`FOR UPDATE`)** vs `SERIALIZABLE` isolation: `FOR UPDATE` on the single `shops` row serializes only operations on *that* shop without causing serialization-failure retries across unrelated shops.
- **Numbered migration `002`** vs editing `001`: Once `001` was committed and applied to dev, editing `001` would be skipped by `schema_migrations`. Adding `002` keeps dev, test, and future production databases in sync.

---

### 6. Errors Hit and Fixed
- **Vitest 5000ms default timeout on multi-step `argon2id` test:** The first test in `members-account.test.ts` performs ~7 sequential `argon2id` hashes/verifications (signups, staff creations, login, password change) and timed out at `5464ms`. Increased that test's timeout to `15_000ms`; all 24 tests then passed.

---

### 7. Security and Scaling Points
- **No orphaned users:** Deleting `users` before `shops` (while holding the `shops` `FOR UPDATE` lock) guarantees zero orphaned users and zero dangling `refresh_tokens`.
- **Re-authentication on destructive action:** `DELETE /v1/account` requires both the owner's current password and `"DELETE"` confirmation, and both `change-password` and `DELETE /v1/account` are rate-limited per user.
- **Fail-closed production cookies:** `loadConfig()` refuses to start if `NODE_ENV=production` and `COOKIE_SECURE=false`.
- **User-row lock ordering (migration `003`):** Both `auth_rotate_refresh_token` and `auth_change_password` lock the `users` row *before* updating `refresh_tokens`, preventing deadlocks and guaranteeing no refresh token from a concurrent refresh survives a password change. (Edge note: a refresh that collides with a password change may be treated as token reuse and log the user out—which fails on the safe side.)
- **Known limits of Phase 1 (recorded for later phases):**
  1. Access tokens stay valid for up to 15 minutes after a password change or logout (because JWT verification only rejects deleted memberships, not still-valid JWTs after a voluntary logout/password change).
  2. `POST /v1/auth/signup` reveals whether an email is already registered (`409 Conflict`), even though `POST /v1/auth/login` hides it.
  3. Rate limits are per IP (on signup/login) and stored in memory, so deployment behind a reverse proxy or across multiple instances will need `trust proxy` + a Redis-backed store in Phase 10.
  4. **CORS (web phase decision):** There is no CORS middleware in `app.ts` yet. When building `apps/web`, decide between a same-origin proxy (Next.js rewrites/BFF) and CORS with `credentials: true` restricted to `CORS_ORIGIN`.

---

### 8. Full-Stack Concepts Used
- **Pessimistic Row-Level Locking (`SELECT ... FOR UPDATE`)**
- **Role-Based Access Control (RBAC)** (`owner` vs `staff`)
- **Forward-Only Schema Migrations**

---

### 9. Interview Questions & Answers
**Q1: Why does `SELECT ... FOR UPDATE` on `shops` require `GRANT UPDATE ON TABLE shops` in PostgreSQL?**  
*Answer:* `FOR UPDATE` acquires an exclusive row lock that blocks other writers/lockers, so PostgreSQL treats it as an `UPDATE`-level privilege rather than a plain `SELECT`.

**Q2: Why delete `users` before `shops` in `auth_delete_shop_account()`?**  
*Answer:* `memberships` has `ON DELETE CASCADE` to both `users` and `shops`. Deleting `shops` first would cascade `memberships` away and leave `users` rows orphaned; deleting the captured `users` first cascades `memberships` and `refresh_tokens`, and then deleting `shops` leaves zero leftovers.

---

### 10. Three Questions for You to Answer Yourself
1. What would happen if `auth_delete_staff_member` only deleted the `memberships` row instead of the `users` row?
2. Why did we add migration `002` instead of editing `001_init_auth_rls.sql`?
3. If `auth_delete_shop_account` and `auth_create_staff_member` run concurrently for *two different shops* (Shop A and Shop B), do they block each other? Why or why not?




# Phase 3 — Upload, Private Storage & Background Jobs (Step 3a)

> **Status:** Step 3(a) built and verified (`52/52` Vitest tests passing); awaiting review before committing and starting Step 3(b).
> **Important rule:** Extraction in Phase 3 is **MOCK ONLY** — no live Gemini calls in the API or worker.

---

## 1. What was built and why

In **Step 3(a)**, we laid the storage and database foundation for uploading and storing bill files safely:

1. **Private S3-compatible object storage (`StorageProvider` + `S3StorageProvider`)** backed by **RustFS** (`rustfs/rustfs:1.0.0-alpha.89`) in Docker:
   - Stores uploaded bill pages privately under `shops/<shop_id>/...` so no file is ever publicly readable.
   - Generates short-lived **signed read URLs** so the browser can view a bill image only while the link is valid.
2. **Migration `004_bills_files_jobs.sql`** (verified on `pramaan_test`; not yet applied to dev):
   - Adds the core billing tables: `suppliers`, `bills`, `bill_files`, `line_items`, `extraction_runs`, and `pending_file_deletions`.
   - Enforces **composite foreign keys** like `(shop_id, bill_id)` so PostgreSQL itself blocks cross-shop references.
   - Enforces **column-specific `ON DELETE SET NULL (supplier_id)`** and **`ON DELETE SET NULL (duplicate_of_bill_id)`** so deleting a supplier or an original bill never tries to clear `shop_id`.
   - Enforces `storage_key LIKE ('shops/' || shop_id::text || '/%')` on both `bill_files` and `pending_file_deletions`.
   - Stores `line_items.boxes` as `JSONB` so bounding-box coordinates (`page`, `box`) can be saved for the Review UI.
   - Isolates `pending_file_deletions` with **RLS** for `pramaan_app` (`SELECT, INSERT` only) and creates a dedicated least-privilege role **`pramaan_file_sweeper`** (`SELECT, UPDATE, DELETE` on `pending_file_deletions` only, zero access to `bills` or `users`).
   - Updates `auth_delete_shop_account()` so deleting a shop atomically queues all of its `bill_files` into `pending_file_deletions` before the shop rows cascade-delete.

---

## 2. The intuition

Think of two layers of locks on a bank vault:
1. **Row-Level Security (RLS)** is the guard at each room's door: Shop A can only see Shop A's rows.
2. **Composite Foreign Keys `(shop_id, bill_id)`** are the rule that a receipt inside Shop A's folder can *only* staple to an invoice inside Shop A's folder — because PostgreSQL's internal foreign-key checker bypasses RLS! Without composite FKs, a bug inserting `(shop_A, bill_of_shop_B)` into `line_items` could still pass the FK check.
3. **Outbox table (`pending_file_deletions`)**: Database transactions can roll back, but S3 deletes cannot. So when a bill or shop is deleted in Postgres, we write the S3 key into `pending_file_deletions` *inside the same DB transaction*. Later, the sweeper deletes the file from RustFS and only then deletes the outbox row. Because `pending_file_deletions.shop_id` has **no foreign key** to `shops`, the deletion ticket survives after the shop itself is gone!

---

## 3. How data and code flow

```mermaid
flowchart LR
  App["pramaan_app<br/>(RLS: shop_id = current_shop_id)"] -->|SELECT, INSERT| Outbox["pending_file_deletions<br/>(no FK on shop_id)"]
  Definer["auth_delete_shop_account()<br/>(pramaan_auth_definer)"] -->|SELECT bill_files +<br/>INSERT ON CONFLICT| Outbox
  Sweeper["pramaan_file_sweeper<br/>(least-privilege role)"] -->|SELECT, UPDATE, DELETE| Outbox
  Sweeper -->|deleteObjects| RustFS["RustFS (S3-compatible)<br/>shops/&lt;shop_id&gt;/..."]
```

---

## 4. Every new file and function, explained

### `apps/api/src/storage/provider.ts`
- `StorageProvider` interface: `ensureBucket()`, `putObject()`, `getObject()`, `getSignedReadUrl()`, `deleteObjects()`, `close()`. Keeping storage behind an interface means we can swap RustFS for AWS S3, Cloudflare R2, or MinIO without changing routes or workers.
- `S3StorageProvider`: wraps `@aws-sdk/client-s3` with `forcePathStyle: true` (required by local S3 servers like RustFS so requests go to `http://localhost:9000/<bucket>/<key>` instead of `<bucket>.localhost:9000`) and `@aws-sdk/s3-request-presigner` for time-limited signed URLs.

### `apps/api/migrations/004_bills_files_jobs.sql`
- Creates role `pramaan_file_sweeper` (`LOGIN NOSUPERUSER ... NOBYPASSRLS`) with password injected at runtime by `migrate.ts` (`PRAMAAN_SWEEPER_PASSWORD`), never hardcoded in SQL.
- Tables: `suppliers`, `bills`, `bill_files`, `line_items` (`boxes JSONB`), `extraction_runs`, `pending_file_deletions`.
- `REVOKE ALL ... FROM PUBLIC` on all 6 tables, followed by narrow `GRANT`s per role.
- `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` on all 6 tables.

### `apps/api/src/db/migrate.ts` & `.env.example`
- `runMigrations(adminUrl, appPassword, sweeperPassword?)` optionally sets `pramaan_file_sweeper`'s password if `sweeperPassword` (or `PRAMAAN_SWEEPER_PASSWORD`) is provided.

### `docker-compose.yml`
- Pinned `rustfs/rustfs:1.0.0-alpha.89` with `rustfs-init` creating the private bucket, and healthcheck `curl -sf http://127.0.0.1:9000/health`.

### `apps/api/tests/phase3-storage-rls.test.ts`
- Tests real RustFS upload, signed URL read (`200`), expired signed URL (`403`), and delete (`404`).
- Tests RLS reads and `UPDATE`s across Shop A and Shop B on `suppliers`, `bills`, `bill_files`, `line_items`, and `extraction_runs`.
- Tests composite FK rejection across shops and `storage_key` prefix `CHECK` constraint rejection.
- Tests `ON DELETE SET NULL (supplier_id)` and `ON DELETE SET NULL (duplicate_of_bill_id)` keeping `shop_id` intact.
- Tests `pending_file_deletions` shop isolation for `pramaan_app`, `auth_delete_shop_account()` queueing `bill_files`, and `pramaan_file_sweeper` having access to `pending_file_deletions` but `permission denied` on `bills`.

---

## 5. Why this tool or database, and alternatives

- **RustFS (`1.0.0-alpha.89`)**: Open-source, lightweight, Apache-2.0 licensed S3-compatible server. Alternative: **MinIO** (heavier, AGPLv3/commercial licensing changes) or **local filesystem** (doesn't teach signed URLs or match cloud S3/R2 in production). Because we use `StorageProvider`, swapping is one file.
- **PostgreSQL Composite Foreign Keys + Column-Specific `ON DELETE SET NULL (col)`** (introduced in PostgreSQL 15): Ensures multi-tenant referential integrity at the database level without writing custom triggers.

---

## 6. Errors we hit and how we fixed them

1. **RustFS container healthcheck failed (`rustfs status`):**
   - `rustfs status` is not a valid subcommand in `1.0.0-alpha.89`, so Docker marked the container `(unhealthy)`.
   - **Fix:** Checked the container logs/endpoint and changed the healthcheck to `["CMD", "curl", "-sf", "http://127.0.0.1:9000/health"]`, which returns HTTP 200 `{"ready":true,"service":"rustfs-endpoint","status":"ok"}`.
2. **`permission denied for table pending_file_deletions` inside `auth_delete_shop_account()`:**
   - `pramaan_auth_definer` had `INSERT` on `pending_file_deletions`, but `INSERT INTO ... ON CONFLICT (storage_key) DO NOTHING` also requires `SELECT` privilege in PostgreSQL to check the unique index for conflicts!
   - **Fix:** Updated the grant in `004_bills_files_jobs.sql` to `GRANT SELECT, INSERT ON TABLE pending_file_deletions TO pramaan_auth_definer;`.
3. **`members-account.test.ts` asserted exact migration list `["001...", "002...", "003..."]`:**
   - Adding `004_bills_files_jobs.sql` made `runMigrations()` return 4 files, failing the strict `toEqual` check (and causing `afterAll` to hang on `server?.close` when `server` was undefined).
   - **Fix:** Added `"004_bills_files_jobs.sql"` to the expected array and guarded `if (server)` in `afterAll`.

---

## 7. Security and scaling points

- **No hardcoded DB passwords** in migrations (`004` creates the role without a password; `migrate.ts` sets it from `PRAMAAN_SWEEPER_PASSWORD`).
- **`storage_key` prefix check** (`shops/<shop_id>/%`) prevents path-spoofing or accidental cross-shop object overwrites.
- **Least-privilege sweeper**: If the file-cleanup worker is compromised, `pramaan_file_sweeper` can only read/update/delete `pending_file_deletions` — it cannot read `users`, `bills`, or `suppliers`.
- **Scaling**: Using S3 signed URLs lets the browser download bill images directly from object storage instead of streaming megabytes through the Node.js API server.

---

## 8. Full-stack concepts used

- **Transactional Outbox Pattern** (`pending_file_deletions` for eventual S3 cleanup)
- **Composite Foreign Keys** (`FOREIGN KEY (shop_id, bill_id)`) for multi-tenant integrity
- **PostgreSQL 15+ Column-Specific `ON DELETE SET NULL (column)`**
- **Pre-signed S3 URLs** (`getSignedUrl` with short TTL)
- **Least-Privilege Database Roles** (`pramaan_app` vs `pramaan_auth_definer` vs `pramaan_file_sweeper`)

---

## 9. Interview questions with answers

1. **Why isn't RLS alone enough to prevent cross-shop foreign key references in PostgreSQL?**
   Because PostgreSQL's internal foreign key constraint checks run bypassing RLS. A composite FK `(shop_id, bill_id) REFERENCES bills(shop_id, id)` guarantees at the schema level that a child row cannot point to a parent row in another shop.
2. **Why does `pending_file_deletions` have `shop_id` without a foreign key to `shops`?**
   When a shop deletes its account, the `shops` row is deleted immediately in Postgres, while deleting files from S3 happens asynchronously afterwards. If `pending_file_deletions.shop_id` had `ON DELETE CASCADE`, the queued deletion records would vanish before S3 deleted the files, leaving orphaned files in storage.
3. **Why did `INSERT ... ON CONFLICT (storage_key) DO NOTHING` need `SELECT` privilege?**
   To check whether a conflicting `storage_key` already exists in the unique index, PostgreSQL reads from the table/index, which requires `SELECT` permission in addition to `INSERT`.

---

## 10. 3 questions for you to answer yourself

1. Why do we store `storage_key` as `shops/<shop_id>/...` and enforce that with a `CHECK` constraint instead of letting the API pass any arbitrary string?
2. What happens if the API deletes a shop from PostgreSQL, queues 10 keys in `pending_file_deletions`, and the sweeper crashes after deleting 4 of them from RustFS?
3. Why is `S3StorageProvider` hidden behind a `StorageProvider` interface instead of calling `@aws-sdk/client-s3` directly inside `apps/api` routes?


---

## Step 3(b) Update — Upload, File Validation, Signed URLs & Transactional Delete

### What was built in Step 3(b)
- **Production storage guard (`apps/api/src/config/env.ts`)**: When `NODE_ENV=production`, startup throws an error if `S3_ACCESS_KEY` or `S3_SECRET_KEY` is missing or still set to defaults (`rustfsadmin`, `minioadmin`, or `replace-with-...`).
- **Content-based file validation (`apps/api/src/modules/bills/file-validation.ts`)**:
  - Ignores client MIME/filename and sniffs magic bytes (`FF D8 FF` for JPEG, `89 50 4E 47...` for PNG, `%PDF-` for PDF).
  - Enforces **10 MB total** per bill and **5 pages total** per bill.
  - Uses `sharp` with `limitInputPixels: 40_000_000` (40 MP) to block decompression bombs and computes a grayscale Laplacian variance to set `blurWarning` (FR4).
  - Uses `pdfjs-dist` to reject encrypted (`PasswordException`), broken, empty, or `>5` page PDFs.
- **Bill routes (`apps/api/src/modules/bills/routes.ts`) & Queue (`apps/api/src/modules/bills/queue.ts`)**:
  - `POST /v1/bills`: rate-limited upload, duplicate `sha256` check (`409 DUPLICATE_FILE` unless `confirmDuplicate=true`), uploads to RustFS under `shops/<shop_id>/bills/<bill_id>/...`, inserts `bills` + `bill_files` in one shop-scoped transaction, and enqueues `{ shopId, billId }` to BullMQ (`extract-bill`). If DB or queue fails, compensates by deleting the DB row and S3 objects so nothing is orphaned.
  - `GET /v1/bills` & `GET /v1/bills/:id`: shop-scoped via RLS, returning short-lived (300s) signed read URLs for `bill_files`.
  - `DELETE /v1/bills/:id`: deletes `bills` and queues `bill_files.storage_key`s into `pending_file_deletions` inside the **same** database transaction.
  - Extraction remains **MOCK ONLY** in Phase 3 (no live Gemini calls).

### Errors we hit in Step 3(b) and how we fixed them
1. `pdfjs-dist` TypeScript types: `isEvalSupported` was not in `DocumentInitParameters`, and `task.destroy()` is on the loading task rather than `PDFDocumentProxy`. Fixed in `file-validation.ts`.
2. `Buffer` vs `BlobPart` in Node 22 TypeScript: `new Blob([Uint8Array.from(buf)])` resolved the `SharedArrayBuffer` type mismatch in `bills-upload.test.ts`.
3. Test signup payload used `vertical` instead of `sector`, causing `400` in `beforeAll`; fixed to `sector: "kirana"`.

### Step 3(b) Review Fixes & Notes
- **Owner-only delete:** `DELETE /v1/bills/:id` now uses `requireRole("owner")`; staff receive `403`. Note that `DELETE /v1/bills/:id` removes the DB rows and **queues** the `storage_key`s in `pending_file_deletions` — actual S3 deletion by the sweeper worker is not built yet and comes in **Step 3(c)**.
- **Streaming 10 MB total & multipart limits:** Replaced `multer.memoryStorage()` with `createTotalLimitMemoryStorage()` (aborts mid-stream at `> 10 MB` total across all files) plus `fields: 5`, `parts: 10`, `fieldSize: 64 KB`, and an early `Content-Length` check.
- **Owner-password-only PDFs:** Added `await doc.getPermissions() !== null` in `validatePdfBuffer` so PDFs encrypted only with an owner password (which open without prompting for a user password) are rejected as `ENCRYPTED_PDF`.
- **Failed rollback cleanup & 3(c) crash-orphan proposal:** If `storage.deleteObjects` fails during upload rollback, the error is logged and the keys are queued in `pending_file_deletions`. To catch files left behind if the API process crashes *after* `putObject` and *before* the DB transaction commits, Step 3(c) will run a periodic S3 reconciliation sweep (listing `shops/` objects older than a grace window, e.g. 15 minutes, and deleting any key that has no matching `bill_files` row via a narrow `SECURITY DEFINER` lookup for `pramaan_file_sweeper`).
- **Known limits:**
  - `BLUR_LAPLACIAN_VARIANCE_THRESHOLD = 18` is **untested on real shop photos** and will need tuning against real blurred vs sharp kirana bills.
  - **Duplicate extraction reuse** (reusing the earlier bill's extracted fields/line items instead of calling extraction again when `confirmDuplicate=true`) comes in **Step 3(c)**.


---

## Step 3(c) Update — Mock Worker, Retry, Stuck Recovery, File Sweeper & Orphan Check

### What was built in Step 3(c)
- **Migration `005_sweeper_orphan_and_stuck_jobs.sql`**:
  - `sweeper_find_unreferenced_keys(p_keys TEXT[])` (`SECURITY DEFINER`, owned by `pramaan_auth_definer`, executable **only** by `pramaan_file_sweeper`): returns only keys that do not exist in `bill_files`.
  - `worker_list_stuck_bills(p_stale_seconds INT)` (`SECURITY DEFINER`, owned by `pramaan_auth_definer`, executable **only** by `pramaan_app`): returns `(shop_id, bill_id)` for bills stuck in `uploaded` or `processing`.
- **Retry endpoint (`POST /v1/bills/:id/retry` in `apps/api/src/modules/bills/routes.ts`)**:
  - Re-queues `failed` or `uploaded` bills, refuses `needs_review` or `approved` with `409`, and isolates by shop (`404` cross-shop).
- **Worker (`apps/worker/src/processor.ts`, `stuck-jobs.ts`, `index.ts`)**:
  - Runs **MOCK ONLY** extraction (`model: "mock-phase3"`, `isMock: true` in `raw_output` and `line_items.metadata`).
  - Reuses earlier extraction (`model: "reuse-duplicate"`) when `duplicate_of_bill_id` points to a processed bill.
  - Protects `needs_review` / `approved` bills, handles bills deleted before or mid-job (`deleted_mid_job`), and replaces `line_items` atomically so retries create no duplicates.
- **File Sweeper (`apps/worker/src/sweeper.ts`, `sweeper-cli.ts`)**:
  - Connects as `pramaan_file_sweeper`, deletes `pending_file_deletions` keys from RustFS and removes the DB row only on S3 success (on S3 failure, keeps the row and increments `attempts` + `last_error`).
  - `sweepOrphanedObjects()` lists `shops/` objects older than the 15-minute grace window and deletes only keys returned by `sweeper_find_unreferenced_keys`.

### Errors we hit in Step 3(c) and how we fixed them
1. **BullMQ in native ESM needed `ioredis` installed explicitly** (`BullMQ could not load the optional 'ioredis' package`): installed `ioredis` in `@pramaan/api` and `@pramaan/worker` and passed explicit `new Redis(url, { maxRetriesPerRequest: null })` instances.
2. **Orphan grace-window test saw 10 leftover objects in persistent RustFS bucket**: earlier test runs left old unreferenced objects in `pramaan-test-bills`; updated the test to assert the newly uploaded unreferenced file survives (`200`) during the 15-minute grace window and is deleted (`404`) after the grace window while the referenced file survives (`200`).

### Step 3(c) Review Fixes & Phase 4 Notes
- **Polling assertions:** Every polling loop in `apps/worker/tests/worker-sweeper.test.ts` now asserts the final status outside the loop so a timeout always fails the test.
- **BullMQ job ID cleanup on stuck-job recovery:** Extracted `enqueueExtractBillIdempotent` in `apps/worker/src/stuck-jobs.ts` (and used it in `apps/worker/src/index.ts`) so completed or failed jobs with the same `extract-<shopId>-<billId>` ID are removed before re-enqueueing, matching `queue.ts`.
- **Production mock-mode guard:** `loadWorkerConfig()` in `apps/worker/src/config.ts` throws and refuses to start in Phase 3 mock mode when `NODE_ENV=production`.
- **Important Phase 4 & Deferred Notes:**
  - **Phase 4 must block approval of mock results** (`line_items.metadata.isMock === true` / `extraction_runs.model === 'mock-phase3'`).
  - **PDF-to-image conversion and image resizing** in the worker are **not built yet** (the worker currently validates/reads the stored files and runs mock extraction).
- **Orphan sweep safety warning:** `sweepOrphanedObjects()` deletes any object in the bucket under `shops/` (older than the 15-minute grace window) that `bill_files` in its database does not know about. Therefore, **the database and object storage bucket must always belong to the exact same environment/setup** — never point a test/dev database at a production bucket or share a bucket across separate databases.
- **S3 `DeleteObjects` batching & partial errors:** Both `S3StorageProvider` and `S3WorkerStorageProvider` now delete in batches of at most 1,000 keys and inspect `res.Errors`, throwing if any key failed so `FileSweeper` keeps failed keys in `pending_file_deletions` for retry.

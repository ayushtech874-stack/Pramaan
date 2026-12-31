# Phase 7 — Synthetic Demo (Real-Bill Pilot Deferred)

---

## Step 7(a): 40 Synthetic Kirana Bills & Committed SHA-256 Allowlist

### 1. What Was Built and Why
- **40 Synthetic Bills ([generate-synthetic.ts](../../eval/src/generate-synthetic.ts)):** Kept `syn-kirana-001` through `010` completely unchanged on disk, and generated 30 new harder synthetic bills (`syn-kirana-011` through `040`) across 6 suppliers (`dev` vs `test` split with zero supplier overlap), 3 months (`2026-10` to `2026-12`), repeated items with spelling variants, Hindi, blur, rotation, `"handwriting-style"` fonts, and deliberate bill errors (line mismatch on `015`, total mismatch on `022`, `CGST != SGST` on `028`, unusual GSTIN state code on `033`, missing date + missing taxable on `036`).
- **Committed SHA-256 Allowlist ([synthetic-allowlist.json](../../packages/shared/src/synthetic-allowlist.json), [allowlist.ts](../../packages/shared/src/allowlist.ts)):** Maps the exact SHA-256 hex digest of all 40 committed `.png` files to their fixture IDs, with `isAllowlistedSyntheticHash()` and `getAllowlistedFixtureId()`.
- **Overlap & Hash Tests ([synthetic.test.ts](../../eval/tests/synthetic.test.ts)):** Verified zero overlapping/clipped text boxes across all 40 bills, supplier-level `dev`/`test` split, and that every hash in `SYNTHETIC_ALLOWLIST` matches a committed `.png` file on disk.
- **External Dataset Licence Note:** `Divya52/indian-gst-invoices` (Hugging Face) is licensed under **CC-BY-4.0**.

### 2. The Intuition
In Step 7(b), the worker will only send an uploaded bill to Gemini free tier if **every** file in that bill has its verified SHA-256 in `synthetic-allowlist.json`. That makes it impossible for any non-allowlisted or real bill to leave the user's machine.

### 3. How Data and Code Flow
```mermaid
flowchart LR
    Gen["generate-synthetic.ts (011..040)"] --> PNG["eval/synthetic/*.png (001..040)"]
    PNG --> Hash["SHA-256 of each PNG"]
    Hash --> Allow["packages/shared/src/synthetic-allowlist.json"]
    Allow --> Test["synthetic.test.ts verifies 40/40 hashes match disk"]
```

### 4. Key Files & Functions
- `eval/src/generate-synthetic.ts`: `EXTENDED_SYNTHETIC_SPECS`, `ALL_SYNTHETIC_SPECS`, `generateSyntheticBills()`
- `packages/shared/src/allowlist.ts`: `SYNTHETIC_ALLOWLIST`, `isAllowlistedSyntheticHash()`, `getAllowlistedFixtureId()`
- `packages/shared/src/synthetic-allowlist.json`

### 5. Why This Approach & Alternatives
- **SHA-256 allowlist over filename/metadata flags:** Filenames and client flags can be spoofed; a SHA-256 digest computed from the actual file bytes cannot be forged.

### 6. Errors We Hit and How We Fixed Them
- `eval/src/score.ts` had `style: "printed" | "handwritten"` hardcoded; updated it to `GroundTruthBill["meta"]["style"]` to include `"handwriting-style"`.
- `eval/tests/run-eval.test.ts` asserted `totalBills === 10`; updated it to `40`.

### 7. Security & Scaling Points
- `001`–`010` were never overwritten, preserving their original SHA-256 hashes.
- `"handwriting-style"` is labelled distinctly and will not be reported as true handwriting accuracy.

### 8. Full-Stack Concepts Used
- Cryptographic content addressing (SHA-256 allowlisting), SVG-to-PNG synthetic rendering with automated bounding-box overlap detection, and supplier-stratified `dev`/`test` splits.

### 9. Interview Questions with Answers
1. **Why use a committed SHA-256 allowlist instead of a database flag like `is_synthetic = true`?**
   A database flag or filename can be accidentally set on a real bill. Checking the SHA-256 of the actual file bytes against a committed allowlist guarantees only known synthetic fixtures can ever reach the external free-tier API.
2. **Why keep `001`–`010` unchanged when adding `011`–`040`?**
   Modifying baseline fixtures invalidates earlier evaluation comparisons. Keeping `001`–`010` untouched preserves our Phase 2 baseline.

### 10. Questions for You to Answer Yourself
1. Why should `"handwriting-style"` bills not be quoted as handwriting recognition accuracy?
2. Why are deliberate bill errors (like `015` and `022`) useful in the synthetic dataset?
3. What happens if someone edits 1 pixel of a synthetic PNG and uploads it?

### 11. Step 7(a) Generator Fixes (`011`–`040` Per-Line Tax, Item Variety & Consistency Tests)
- **Per-line tax calculation:** Every bill in `011`–`040` computes `taxable`, `cgst`/`sgst`, `round_off`, and `total` from each line item's own `tax_rate` (e.g. mixed 5% and 18% on `020`, `030`, `035` gives CGST `18.05` and SGST `18.05`; `036` with two 0% items charges `0.00` tax; Hindi milk `ताज़ा दूध 500 मिली` has `tax_rate: "0.00"` with `0` tax).
- **2–6 items per bill & spelling variants:** Repeated products across bills from the same supplier use realistic spelling variants (`AMUL TAAZA 500ML` / `Amul Taza 500 ml`, `Tata Salt 1kg` / `TATA SALT 1 KG`, etc.).
- **Hindi bills:** Always `style: "printed"` (never `"handwriting-style"`).
- **Planted errors (`PLANTED_BILL_ERRORS`):** Listed in one place (`015` `LINE_AMOUNT`, `022` `BILL_TOTAL`, `028` `TAX_SPLIT`, `033` `GSTIN_FORMAT`, `036` `BILL_DATE`) and verified via `runBillConsistencyChecks` in `eval/tests/synthetic.test.ts` (all normal bills have 0 failures; each planted bill flags its intended check; `015` is not misread as `tax-inclusive`).

---

## Step 7(b): Synthetic-Allowlist Gemini Worker Gate

1. **What was built and why:**
   - Moved `EXTRACTION_PROMPT`, `PROMPT_VERSION`, `PARSER_VERSION`, and `parseExtractionOutput` into `packages/shared/src/extraction.ts` so `eval/` and `apps/worker/` share one contract and parser.
   - Created `apps/worker/src/gemini-gate.ts` with `isLiveGeminiPermitted`, `verifyAllowlistedBillBytes`, `RedisDailyCallLimiter` / `InMemoryDailyCallLimiter`, `redactApiKey`, and `callGeminiOnRenderedPages`.
   - Updated `apps/worker/src/processor.ts` and `apps/worker/src/index.ts` so allowlisted synthetic bills (where **every** file's downloaded-byte SHA-256 is in `SYNTHETIC_ALLOWLIST` and `NODE_ENV !== "production"`) can run Gemini extraction, reuse saved `extraction_runs` for the same `(fileHashes, model, prompt_version, parser_version)`, enforce the daily call cap, and mark failures (`429`, cap exceeded, invalid output) as `failed` via BullMQ `UnrecoverableError` (zero mock fallback, zero automatic retries, zero stuck-job recovery).
2. **Security & failure-mode points:**
   - `NODE_ENV=production` makes live Gemini impossible both at startup (`loadWorkerConfig`) and inside the gate (`isLiveGeminiPermitted` + `callGeminiOnRenderedPages`).
   - Only PNG pages rendered from the verified downloaded bytes are ever sent to Gemini; non-allowlisted or mixed bills stay on the local mock path.
   - `redactApiKey` scrubs `GEMINI_API_KEY` from any thrown error before saving `bills.error_message` or `extraction_runs.error`.

---

## Step 7(b) Follow-up: Blur Fix, Full Bill Display & Item/ZIP Exports

1. **Blur check fix (`apps/api/src/modules/bills/file-validation.ts`):**
   - Root cause of false "Blurry photo" on sharp `syn-kirana-017.png`: `sharp(...).grayscale().resize(...).convolve(...)` returned all `0` bytes (`curVar = 0.00`) on 4-channel RGBA PNGs (`premultiplied: true`), plus `convolve` clamped negative edges to `[0, 255]` and whole-image variance penalized wide margins.
   - Fixed by flattening alpha onto `#ffffff`, resizing up to `1200x1200` (`withoutEnlargement`), computing the **signed** 3×3 Laplacian in `Float64`, and averaging the variance of the top 12.5% (`8` of `64`) sharpest tiles (`BLUR_LAPLACIAN_VARIANCE_THRESHOLD = 1500` tuned on `dev` bills only).
   - Verified on `dev` (`26/26`: `blurred` `384.58..955.06` vs `rotated` `3674.02..3824.94`, `clean` `7664.11..12032.90`) and held-out `test` (`14/14`: `blurred` `427.47..1181.53` vs `rotated` `2905.22..3876.30`, `clean` `9734.34..12339.35`), plus wide-margin and RGBA tests. **Note:** threshold `1500` is calibrated on synthetic bills only and remains **untested on real smartphone photos**.
2. **Full bill display & item count:**
   - Added `item_count` and `is_synthetic_demo` to `GET /v1/bills` and `BillsListPage.tsx`.
   - Updated `BillReviewPage.tsx` so both editable (`needs_review`) and read-only (`approved`) bills display every stored header field, all 13 item fields (`raw_name`, `quantity`, `free_quantity`, `unit`, `rate`, `discount`, `tax_rate`, `tax_amount`, `amount`, `batch`, `expiry`, `product`, `category`), all totals, and checks, showing `"-"` for missing values and readable item cards on phones.
3. **Owner-only CSV & ZIP exports (`apps/api/src/modules/reports/exports.ts` & `routes.ts`, `bills/routes.ts`):**
   - `GET /v1/bills/:id/export.csv`: single bill details, item table, and totals.
   - `GET /v1/exports/items.csv`: one row per item across all filtered bills (no repeated bill totals, so Excel `SUM()` stays accurate).
   - `GET /v1/exports/bills.zip`: one CSV per filtered bill inside a Deflate ZIP archive with sanitized unique filenames and a `100`-bill cap.
   - All exports stay owner-only (`403` for `staff`), shop-isolated by RLS, UTF-8 BOM prefixed for Excel Hindi text, and formula-guarded on text cells only.
4. **Pending-migration startup guard (`009_schema_migrations_read_grant.sql`, `packages/shared/src/migrations.ts`, `server.ts`, `worker/src/index.ts`):**
   - Added migration `009` granting read-only `SELECT` on `schema_migrations` to `pramaan_app`.
   - Shared `assertNoPendingMigrations(pool, migrationsDir, serviceName)` runs at API and worker startup: if any `.sql` file in `apps/api/migrations` is unapplied (or `schema_migrations` is missing/unreadable), startup refuses with exit code `1` and prints `node --env-file=.env --import tsx apps/api/src/db/migrate.ts` without auto-applying anything.
5. **Isolated test queue names (`apps/api/src/modules/bills/queue.ts`, `apps/worker/src/config.ts` & `index.ts`, `worker-sweeper.test.ts`):**
   - Parameterized `BullMqBillJobQueue(redisUrl, queueName)` and added `EXTRACT_BILL_QUEUE_NAME` env config on the worker (default `"extract-bill"`).
   - Worker integration tests now use unique `extract-bill-test-<uuid>` queue names and obliterate their temporary queue on cleanup, so a running dev worker on `"extract-bill"` cannot consume test jobs.

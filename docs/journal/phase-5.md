# Phase 5 — Product Matching, Categories & Aliases

---

## Step 5(a): Phase 4 Follow-ups & Catalogue Schema (Migration 007)

### 1. What Was Built and Why
- **Numeric comparison in `corrections` ([review-service.ts](../../apps/api/src/modules/bills/review-service.ts), [routes.ts](../../apps/api/src/modules/bills/routes.ts)):** `sameFieldValue()` compares numeric fields by exact decimal value (stripping leading/trailing zeros), so `"2"` vs `"2.0000"` or `"105"` vs `"105.00"` is not logged as a false correction.
- **Stable `line_items.id` & clearing `product_id` on `raw_name` change:** `PatchLineItemSchema` now accepts an optional `id` (`uuid`). `PATCH /v1/bills/:id` matches rows by `id` first, shifts kept `row_index` values out of `0..499` (`+ 1000000`) to avoid unique-index collisions during reordering, updates kept rows in place, and clears `product_id` (plus resets `matchStatus: "needs_rematch"`) whenever `raw_name` changes.
- **Migration `007_products_categories_aliases.sql`:** Enables `pg_trgm`, creates `categories`, `brands`, `products` (enforcing `base_unit IN ('g', 'ml', 'pcs', 'm')`), `product_aliases` (keeping `pack_size` and `base_unit` as part of the unique alias key), links `line_items.product_id` with `ON DELETE SET NULL (product_id)`, enforces RLS + least-privilege grants for `pramaan_app`, and seeds default categories per sector (`seed_default_categories`).
- **Signup seeding ([auth/routes.ts](../../apps/api/src/modules/auth/routes.ts)):** Calls `seed_default_categories(shopId, sector)` inside `withShopTransaction` when a new shop signs up.
- **Tests:** Added Phase 4 follow-up tests in `bills-review.test.ts` (observed failing first) and `phase5-catalogue-rls.test.ts` covering `pg_trgm`, default categories, RLS, composite FKs, `base_unit` check, `ON DELETE SET NULL (product_id)`, and `raw_name`-change match reset.

### 2. The Intuition
Before matching line items to products, each line item needs a **stable ID** that survives row edits and reordering, and `corrections` must not treat `"2"` vs `"2.0000"` as an edit. On the database side, every product, brand, category, and supplier alias must be strictly isolated by `shop_id` with composite foreign keys so no shop can ever link to another shop's catalogue.

### 3. How Data and Code Flow
```mermaid
flowchart LR
    Signup["POST /v1/auth/signup"] --> Seed["seed_default_categories(shop_id, sector)"]
    Patch["PATCH /v1/bills/:id"] --> MatchId["Match line_items by id (or rowIndex)"]
    MatchId --> NameCheck{"raw_name changed?"}
    NameCheck -- Yes --> ClearProd["Clear product_id + set needs_rematch"]
    NameCheck -- No --> KeepProd["Preserve product_id & base_quantity"]
    ClearProd --> UpdateRow["Shift row_index + UPDATE in place"]
    KeepProd --> UpdateRow
```

### 4. Key Files & Functions
- `sameFieldValue()` & `resolveLineItemForPatch()` in `apps/api/src/modules/bills/review-service.ts`
- `PATCH /v1/bills/:id` in `apps/api/src/modules/bills/routes.ts`
- `apps/api/migrations/007_products_categories_aliases.sql` (`categories`, `brands`, `products`, `product_aliases`, `seed_default_categories`)
- `apps/api/tests/phase5-catalogue-rls.test.ts`

### 5. Why This Approach & Alternatives
- **In-place `UPDATE` with temporary `+ 1000000` `row_index` shift** vs `DELETE + INSERT`: `DELETE + INSERT` generates new UUIDs every save, breaking any future UI selection, comment, or match reference tied to `line_items.id`. Shifting `row_index` temporarily keeps `UNIQUE (bill_id, row_index)` enforced without failing when two rows swap positions.
- **`ON DELETE SET NULL (product_id)`** vs `ON DELETE SET NULL`: A multi-column FK `(shop_id, product_id)` with plain `ON DELETE SET NULL` tries to set `shop_id = NULL` too, which fails `NOT NULL`. Column-targeted `ON DELETE SET NULL (product_id)` is required in PostgreSQL.

### 6. Errors We Hit and How We Fixed Them
- `BillDetailResponse` in `apps/web/src/pages/BillReviewPage.tsx` needed `id: string` on its `lineItems` type after `LineItemForm` started preserving `id`.
- `apps/api/tests/members-account.test.ts` asserts the exact list of applied migrations; updated it to include `007_products_categories_aliases.sql`.
- Running all 17 DB-heavy test files in parallel caused intermittent 5s timeouts on `pramaan_test`; running Vitest with `--no-file-parallelism` runs them cleanly without `pramaan_test` schema-reset contention.

### 7. Security & Scaling Points
- `categories`, `brands`, `products`, and `product_aliases` all enforce `FORCE ROW LEVEL SECURITY` (`shop_id = app_current_shop_id()`), `REVOKE ALL FROM PUBLIC`, and composite `(shop_id, ...)` foreign keys.
- `seed_default_categories` is `SECURITY INVOKER`, so it executes strictly under the caller's shop context.

### 8. Full-Stack Concepts Used
- Composite foreign keys with column-targeted `ON DELETE SET NULL`, `pg_trgm` GIN indexing, in-place row reordering under unique constraints, and canonical decimal string comparison.

### 9. Interview Questions with Answers
1. **Why must `product_aliases` include `pack_size` and `base_unit` in its unique key?**
   A supplier might sell both `"Amul Taaza 500ml"` and `"Amul Taaza 1L"` under similar names; keeping `pack_size` and `base_unit` as part of the alias prevents merging two different pack sizes into one product.
2. **Why compare `"2"` and `"2.0000"` by decimal value instead of string equality in `corrections`?**
   PostgreSQL `NUMERIC(14, 4)` returns `"2.0000"` while a user or UI form often sends `"2"`. Without value comparison, `corrections` fills with false edits, polluting future ML training data.

### 10. Questions for You to Answer Yourself
1. Why is `product_id` cleared when `raw_name` changes on a line item during `PATCH /v1/bills/:id`?
2. Why does `products.base_unit` allow only `g`, `ml`, `pcs`, and `m` (and not `kg` or `l`)?
3. Why does `seed_default_categories` use `SECURITY INVOKER` instead of `SECURITY DEFINER`?

---

## Step 5(b): Normalisation, Matching Engine, Mock Suggestions & Catalogue APIs

### 1. What Was Built and Why
- **5(a) Loose Ends Fixed:**
  - Added `vitest.config.ts` with `fileParallelism: false` so plain `npx vitest run` runs cleanly without `pramaan_test` schema-reset contention.
  - Added migration `008_atomic_signup_categories.sql` so `auth_signup_shop` calls `seed_default_categories(v_shop_id, p_sector)` inside the same transaction (atomic signup + category seeding).
  - Updated `PATCH /v1/bills/:id` to reject any `lineItems[].id` that does not belong to that bill with `400 INVALID_LINE_ITEM_ID`.
- **Unit & Unicode-Aware Text Normalisation (`packages/shared/src/units.ts`):**
  - `normalizeItemText()` preserves Unicode letters (`\p{L}`) and combining marks (`\p{M}`, keeping Hindi vowel marks/matras).
  - `normalizeUnitAndSize()` converts weights, volumes, lengths, and counts to canonical base units (`g`, `ml`, `pcs`, `m`) using exact scaled-BigInt decimal math. Box units are never assumed to be pieces.
  - `computeBaseQuantity()` includes `free_quantity` (`(quantity + free_quantity) * pack_size`) and applies `box_to_piece` only when user-confirmed.
- **Matching Engine & Mock Suggester (`apps/api/src/modules/catalogue/matching.ts`):**
  - Exact saved alias + matching `pack_size` & `base_unit` auto-matches (`matchedBy: "alias"`). Missing pack size never auto-matches.
  - `pg_trgm` matches are **suggestions only** (`needs_confirmation`) requiring matching pack size/unit when present; hard negatives like `"Amul Gold 500ml"` vs `"Amul Taaza 500ml"` never auto-match. (Suggestion threshold `0.30` is provisional and untested until real kirana item names are collected.)
  - `buildMockSuggestion()` is disabled in `NODE_ENV=production` and never saved without user confirmation.
- **Catalogue & Match Confirmation Endpoints (`apps/api/src/modules/catalogue/routes.ts`, `apps/api/src/modules/bills/routes.ts`):**
  - `GET/POST/PATCH /v1/categories`, `GET/POST /v1/brands`, `GET/POST/PATCH /v1/products`, `GET/DELETE /v1/aliases`.
  - `POST /v1/bills/:id/match` and `POST /v1/bills/:id/items/:itemId/confirm-match` work on both `needs_review` and `approved` bills without changing any bill values or status; confirming again replaces the alias (`ON CONFLICT ... DO UPDATE`).
  - Unmatched items return `category_name: "Uncategorised"` in `GET /v1/bills/:id`.

### 2. Earlier 5(a) Test Failures Explained
- During 5(a) development, earlier runs hit: (1) missing `id` on `BillDetailResponse` in `BillReviewPage.tsx` (typecheck error), (2) `members-account.test.ts` expecting `001..006` before `007` was added to its expected list, and (3) `worker-sweeper.test.ts` / `auth.test.ts` hitting the 5s default timeout when Vitest ran all DB-resetting test files concurrently against `pramaan_test` (fixed by `fileParallelism: false` in `vitest.config.ts`).

### 3. Step 5(b) Review Fixes (`bag`, `dozen`, Loose Goods, Total vs Count `base_quantity`)
- **Added `bag` (`1 pcs`) and `dozen` (`12 pcs` / `दर्जन`)** in `packages/shared/src/units.ts`. Unrecognised or missing units leave `base_quantity` as `null` (never guessed).
- **Updated `computeBaseQuantity()`:** Count units (`bag`, `pkt`, `pcs`, `dozen`) multiply `(quantity + free_quantity)` by `pack_size`; weight/volume/length units (`kg`, `g`, `l`, `ml`, `m`, `cm`) treat `(quantity + free_quantity)` as already the total in that unit (converted to canonical `g`/`ml`/`m`), returning `null` if unit types conflict.
- **Loose goods alias matching (`matching.ts`):** When `pack_size` is missing in the item name, an exact saved alias still auto-matches **only if** `supplier_id` and unit type (`base_unit` derived from `line.unit`) both match.
- **Verified `1.5L`, `15L`, and `1L`** never share an alias (`1500 ml` vs `15000 ml` vs `1000 ml`).

---

## Step 5(c): Match Confirmation UI, Products/Categories Screen & Pre-5(c) Fixes

### 1. Pre-5(c) Fixes (with Failing Tests First)
- **Skip already-matched items (`apps/api/src/modules/catalogue/matching.ts`):** `matchBillLineItems()` now skips any line item where `line.product_id` is already set, preserving its `product_id`, `base_quantity`, and `metadata`.
- **Loose counted items (`packages/shared/src/units.ts`):** For products counted in `pcs` with no `pack_size` in the item name, `dozen` multiplies `(quantity + free_quantity)` by `12`, plain `pcs` uses `(quantity + free_quantity) * 1`, and `bag`/`pkt` with no `pack_size` still return `null`.

### 2. Web Screens Added/Updated
- **`apps/web/src/pages/BillReviewPage.tsx`:** Added `"Match products"` action (works on both `needs_review` and `approved` bills), clear per-line status badges (`✅ Matched`, `⚠️ Needs confirmation`, `❔ Unmatched`), one-tap candidate confirmation, clearly labelled mock suggestions (`"Mock suggestion — confirm before saving"`), and inline product picker / new product creator.
- **`apps/web/src/pages/ProductsPage.tsx`**, **`App.tsx`**, **`AppShell.tsx`:** Added `/products` mobile-first screen with tabs for **Products** (search, add, edit category & box-to-piece conversion), **Categories** (add, rename), and **Saved aliases** (list, remove).

### 3. Step 5(c) Review Fixes (ID-Only Lookup, Unsaved-Edits Guard & `base_unit`)
- **ID-only row lookup (`apps/web/src/lib/review-helpers.ts`, `BillReviewPage.tsx`):** Replaced index fallback (`data.lineItems[idx]`) with `findLineDetailById(data.lineItems, it.id)`. Unsaved rows display `"Save first to match"`.
- **Unsaved-edits guard (`hasUnsavedBillChanges`):** Disables `"Match products"` and match-confirmation buttons until changes are saved, preventing matching from discarding unsaved edits.
- **`base_unit` display:** `GET /v1/bills/:id`, `POST /v1/bills/:id/match`, and `POST /v1/bills/:id/items/:itemId/confirm-match` return `base_unit`, and `formatBaseQuantityWithUnit()` renders e.g. `25000 g`, `3000 ml`, `24 pcs`.

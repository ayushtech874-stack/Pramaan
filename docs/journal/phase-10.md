# Phase 10 — UI Number Display, Security Plan & Demo Prep (Step 10a)

## 1. What Was Built and Why
PostgreSQL stores quantities and rates as `NUMERIC(12, 4)` so fractions like `0.2500` kg or `12.3750` stay exact. However, sending those raw strings straight to the browser made everyday numbers look cluttered: `4.0000` bags, `4000.0000 g`, `25.0000` rate, and `1000.0000 g` pack size.

In Step 10(a), we cleaned up how numbers are formatted in the web UI while keeping full decimal precision in PostgreSQL and the API:
- Quantities now drop extra trailing zeros (`"4.0000"` displays as `"4"`, `"4000.0000"` displays as `"4000"`, while `"4.5000"` stays `"4.5"`).
- Line items show quantity and unit together cleanly (`"4 bag"`), and matched product badges show **`4000 g`**.
- Rates and amounts format with at least 2 decimal places (`"25.0000"` displays as `"25.00"`).
- Crucially, the UI's unsaved-changes detector (`hasUnsavedBillChanges`) now compares decimals **by numeric value** rather than raw text, so loading `"4.0000"` into an edit box as `"4"` does not mark the form dirty or block product matching.

## 2. The Intuition
Never change how a database stores numbers just to make a screen look prettier. Keeping `NUMERIC(12, 4)` in Postgres guarantees exact arithmetic with zero floating-point rounding bugs, while formatting happens only at the edge where humans read it. Both sides then agree on value: `"4"` and `"4.0000"` mean the exact same number.

## 3. How Data and Code Flow
```mermaid
flowchart LR
  DB["PostgreSQL NUMERIC(12,4)<br/>qty='4.0000', base_qty='4000.0000', rate='25.0000'"]
  API["GET /v1/bills/:id<br/>Exact string JSON"]
  Fmt["review-helpers.ts<br/>formatQuantityDisplay / formatQuantityWithUnit / formatDecimalMin2"]
  UI["BillReviewPage & ProductsPage<br/>Shows '4 bag', '4000 g', '25.00'"]
  Dirty["hasUnsavedBillChanges<br/>normalizeDecimalForCompare('4' == '4.0000') -> clean"]
  Patch["PATCH /v1/bills/:id<br/>review-service.ts sameFieldValue -> 0 false corrections"]

  DB --> API --> Fmt --> UI
  API --> Dirty
  UI --> Dirty
  UI -->|"User edits & saves"| Patch
```

## 4. New and Updated Files & Key Code Explained
- `apps/web/src/lib/review-helpers.ts`:
  - `normalizeDecimalForCompare(raw)`: Strips leading zeros and trailing zeros after `.` using `/^(-?)(\d+)(?:\.(\d+))?$/` so `"4.0000"` and `"4"` normalize to `"4"`.
  - `formatQuantityDisplay(val)`: Uses `normalizeDecimalForCompare` so `"4.0000"` -> `"4"`, `"4000.0000"` -> `"4000"`, `"0.2500"` -> `"0.25"`. Notice `formatQuantityDisplay("1000")` stays `"1000"` because we only trim zeros after a decimal point.
  - `formatQuantityWithUnit(qty, unit)`: Combines formatted quantity and trimmed unit (`"4 bag"`).
  - `formatBaseQuantityWithUnit(baseQuantity, baseUnit)`: Now formats `baseQuantity` first (`"4000 g"` instead of `"4000.0000 g"`).
  - `formatDecimalMin2(val)`: Trims extra decimals beyond 2 digits while keeping at least 2 decimal places (`"25.0000"` -> `"25.00"`, `"25.1250"` -> `"25.125"`).
  - `hasUnsavedBillChanges(...)`: Switched numeric header and line comparisons (`taxable`..`total`, `quantity`, `free_quantity`, `rate`, `discount`, `tax_rate`, `tax_amount`, `amount`) from exact string matching to `sameOptionalDecimal`.
- `apps/web/src/pages/BillReviewPage.tsx`:
  - Hydrates editable inputs using `formatQuantityDisplay` for quantities and `formatDecimalMin2` for rates/money.
  - Shows a `"4 bag"` unit summary pill in item cards and formatted read-only values when approved.
- `apps/web/src/pages/ProductsPage.tsx`:
  - Formats `pack_size`, `box_to_piece`, and alias pack sizes cleanly (`"1000 g"`, `"1 box = 12 pcs"`).
- `apps/web/tests/review-helpers.test.ts`:
  - Added tests for trailing-zero trimming, `"4 bag"`, `"4000 g"`, `"25.00"`, `"25.125"`, and `hasUnsavedBillChanges` staying `false` when DB `"4.0000"` / `"25.0000"` loads as `"4"` / `"25.00"`.

## 5. Why This Approach vs. Alternatives
- **Alternative 1 — Change DB schema to fewer decimals (`NUMERIC(12, 2)`):** Would break valid fractional weights like `0.125` kg (`125 g`) or small unit rates.
- **Alternative 2 — Convert to JS `Number(x).toString()`:** Dangerous for money and big decimals (`0.1 + 0.2`, scientific notation on large/tiny numbers, or losing `.00` on `25.00`). String-based decimal normalization avoids IEEE-754 floating-point issues completely.

## 6. Errors / Pitfalls Caught and Fixed
- **Hidden dirty-state trap caught before testing:** When `BillReviewPage` hydrates `"4.0000"` as `"4"`, the existing string check in `hasUnsavedBillChanges` would have thought `"4" !== "4.0000"`, locking out the **Match product** button on page load with *"Save changes before matching"*. Updating `hasUnsavedBillChanges` to compare decimals by value prevented this bug.
- **Regex trap:** Never strip trailing `"0"` blindly without ensuring it happens strictly after a decimal point; otherwise `"1000"` would turn into `"1"`.

## 7. Security & Scaling Points
- Display formatting lives strictly in `apps/web`; backend `PATCH` validation and `corrections` auditing ([review-service.ts](file:///d:/Pramaan/apps/api/src/modules/bills/review-service.ts)) already normalize decimals server-side, so neither trusting client strings nor corrupting DB precision occurs.
- Option A deployment keeps local/demo separation strict: live public deployment, production SPA static serving, managed Postgres `BYPASSRLS` role adaptation, and production worker support are intentionally deferred until Step 10(b) and later deployment work.

## 8. Full-Stack Concepts Used
- **Separation of storage representation vs. presentation formatting** (`NUMERIC(12,4)` in PostgreSQL vs. human-friendly decimal strings in React).
- **Idempotent client/server equivalence** (both browser dirty-checking and server `corrections` auditing treat `"4"` and `"4.0000"` as equal values).

## 9. Interview Questions with Answers
1. **Why did PostgreSQL return `"4.0000"` instead of `4`?**
   Because `node-postgres` returns `NUMERIC` columns as exact strings rather than JS `number` floats, and `NUMERIC(12,4)` pads to its declared 4-decimal scale (`"4.0000"`). Converting `NUMERIC` to JS floats risks precision errors on money and arithmetic.
2. **If the frontend formats `"4.0000"` to `"4"` in an edit box, what breaks if you aren't careful?**
   Two things: (a) a naive dirty check thinks `"4" !== "4.0000"` and marks an untouched form as modified, and (b) clicking Save without changing anything could write fake audit rows (`"4.0000" -> "4"`) into `corrections`. Both client dirty checks and server diff checks must compare decimals numerically.
3. **Why use regex string trimming instead of `Number(val).toFixed(2)`?**
   `toFixed(2)` uses IEEE-754 binary floats and would round/truncate 3-decimal quantities like `0.125 kg` to `0.13`. String-based normalization preserves every non-zero digit.

## 10. 3 Questions for You to Answer Yourself
1. Suppose an API response sends `pack_size = "1000"` (no decimal point). Why would `.replace(/0+$/, "")` break that value, and how does `normalizeDecimalForCompare` avoid it?
2. If you edit a bill's `quantity` from `4.0000` (loaded as `"4"`) to `"5"` and click Save, what happens to the `corrections` rows for the *other* untouched fields like `rate` (`"25.00"` vs `"25.0000"`)?
3. Before recording the 3-minute demo video, why is it important to test auto-matching on a second uploaded Mahalaxmi bill?

---

# Step 10(b) — Security Headers, Refresh & Export Rate Limits, Safe Downloads, CI & Playwright E2E

## 1. What Was Built and Why
Before sharing code on GitHub or recording a demo, we hardened four real security & reliability gaps found during code review:
1. **HTTP Security Headers (`helmet` + Vite `headers`):** Express previously left `x-powered-by: Express` on every response and sent no `Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, or `Referrer-Policy`.
2. **Missing Route Rate Limits:** Login, signup, password change, and uploads had rate limits, while `POST /v1/auth/refresh` and heavy export endpoints (`GET /v1/exports/bills.csv`, `/exports/items.csv`, `/exports/bills.zip`, `/bills/:id/export.csv`) could be flooded without throttling.
3. **Presigned S3 & Export Download Headers:** Presigned RustFS/S3 URLs did not pin `ResponseContentType` or `ResponseContentDisposition`, and CSV/ZIP downloads lacked `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
4. **Automated CI + Cross-Shop E2E Proof:** Added a GitHub Actions workflow (`.github/workflows/ci.yml`) and one real Chromium Playwright E2E test (`e2e/login-and-cross-shop.spec.ts`) verifying Shop A login/signup -> upload -> bill image render (`naturalWidth > 0`) -> CSV download -> Shop B login -> blocked cross-shop URL access.

## 2. The Intuition
Think of security headers and safe download headers like locking both the front door and the delivery chute:
- **CSP + `X-Frame-Options: DENY`** stop attackers from embedding Pramaan inside a hidden iframe (clickjacking) or loading scripts from unexpected servers — while **explicitly allowing** our S3 origin (`S3_ENDPOINT`) in `img-src` and `connect-src`, plus `data:`/`blob:` previews and local `Noto Sans` fonts so legitimate bill images and downloads never break.
- **Pinning `ResponseContentType` and `ResponseContentDisposition` on presigned S3 URLs** tells RustFS/S3 to force safe file MIME types (`image/jpeg`, `image/png`, `application/pdf`, falling back to `application/octet-stream` for anything else) and safe `inline; filename="..."` headers so an uploaded file can never trick a browser into running HTML/JS.

## 3. How Request Hardening Flows
```mermaid
flowchart TD
  Browser["Browser (:3000 preview / :3100 E2E)"]
  Vite["Vite Proxy + Security Headers<br/>(nosniff, DENY, CSP)"]
  Helmet["Express helmet()<br/>(CSP + no-referrer + CORP same-site)"]
  RL["Route Rate Limiters<br/>(/auth/refresh, /exports/*, /bills/:id/export.csv)"]
  S3Sign["S3StorageProvider.getSignedReadUrl<br/>ResponseContentType + ResponseContentDisposition"]
  Export["CSV/ZIP Responses<br/>(nosniff + Cache-Control: no-store + attachment)"]

  Browser --> Vite --> Helmet --> RL
  RL --> Export
  RL --> S3Sign
```

## 4. Files Added/Changed & Key Blocks
- [app.ts](file:///d:/Pramaan/apps/api/src/app.ts): Disabled `x-powered-by`, mounted `helmet` with dynamic `s3Origin` allowlist for `imgSrc`/`connectSrc`, `frameguard: deny`, `referrerPolicy: no-referrer`, `crossOriginEmbedderPolicy: false` (so RustFS signed `<img>` loads cleanly without extra bucket CORS headers), and conditional HSTS (`cookieSecure` only so `http://localhost` works cleanly).
- [vite.config.ts](file:///d:/Pramaan/apps/web/vite.config.ts): Added matching security headers for `server` (keeping `'unsafe-inline'` scripts only in dev for Vite React HMR) and strict `preview` CSP (`script-src 'self'`).
- [auth/routes.ts](file:///d:/Pramaan/apps/api/src/modules/auth/routes.ts): Added `refreshRateLimiter` on `POST /v1/auth/refresh`.
- [reports/routes.ts](file:///d:/Pramaan/apps/api/src/modules/reports/routes.ts) & [bills/routes.ts](file:///d:/Pramaan/apps/api/src/modules/bills/routes.ts): Added `exportLimiter` on all 4 CSV/ZIP export endpoints + `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` headers.
- [provider.ts](file:///d:/Pramaan/apps/api/src/storage/provider.ts): Added `SignedReadUrlOptions` with allowlisted `SAFE_SIGNED_MIME_TYPES` (`image/jpeg`, `image/png`, `application/pdf`, fallback `application/octet-stream`) and sanitized filenames.
- [security-hardening.test.ts](file:///d:/Pramaan/apps/api/tests/security-hardening.test.ts): Tests headers, `/auth/refresh` 429 limit, export 429 + headers, and live RustFS signed URL MIME/disposition pinning.
- [playwright.config.ts](file:///d:/Pramaan/playwright.config.ts), [global-setup.ts](file:///d:/Pramaan/e2e/global-setup.ts), [login-and-cross-shop.spec.ts](file:///d:/Pramaan/e2e/login-and-cross-shop.spec.ts): Launches API (`:4100`, isolated queue `extract-bill-e2e`, `pramaan_test` DB) + Vite `preview` (`:3100`) and verifies login, synthetic bill upload, image display, CSV downloads, and Shop B failing to view Shop A's bill URL.
- [.github/workflows/ci.yml](file:///d:/Pramaan/.github/workflows/ci.yml): Runs `typecheck`, `npx vitest run`, `build`, and `npm run test:e2e` against Postgres, Redis, and RustFS service containers using throwaway test credentials and zero Gemini calls.

## 5. `npm audit` Findings & Why We Did Not Run `--force`
Running `npm audit` (without `--force`) reported:
- **Full workspace:** `8 vulnerabilities (4 moderate, 2 high, 2 critical)` — `vitest` (`@vitest/mocker`, `tinypool`, test-runner/dev only), `apps/worker`'s `bullmq` (`cron-parser`, `semver`), `sharp`, and `zod`.
- **Production dependencies only (`npm audit --omit=dev`):** `5 vulnerabilities (3 moderate, 2 high)` (`cron-parser`, `semver` via `bullmq`, `sharp`, and `zod`; plus `0` vulnerabilities from adding `helmet`).
- Every suggested fix requires a breaking major version upgrade (`vitest@5`, `bullmq@6.9+`, `sharp@0.35`, `zod@4`). Running `npm audit fix --force` would break our Zod/BullMQ/Vitest APIs silently, so we documented these findings honestly and kept `AGENTS.md` bounds (`sharp` 40 MP image limit, `zod` validated schemas, isolated test runner) instead of breaking packages before review.

## 6. Errors Hit and Fixed During 10(b)
1. **ESM `import.meta.url` inside Playwright `globalSetup`:** Root `package.json` uses CommonJS by default while `@pramaan/api` is ESM, so importing `migrate.ts` directly threw `SyntaxError: Cannot use 'import.meta' outside a module`. Fixed by invoking `node --import tsx apps/api/src/db/migrate.ts` cleanly from `global-setup.ts`.
2. **Playwright login/signup redirect URL:** The E2E test initially expected `/bills`, whereas authenticated landing renders `BillsListPage` at `/`. Updated the test assertion and added `TRUST_PROXY=1` on the Playwright API server so Vite's `xfwd` proxy headers don't trigger `express-rate-limit`'s `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` warning.

## 7. Full-Stack Concepts Used
- **Content Security Policy (CSP)**, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `ResponseContentDisposition` on S3 presigned URLs, **cross-origin isolation (`CORP` / `COEP`)**, and **end-to-end vs integration test isolation** (separate port + Redis queue + `_test` database).

## 8. 3 Questions for You to Answer Yourself
1. Why did we set `crossOriginEmbedderPolicy: false` and add `S3_ENDPOINT` to `img-src` in `helmet`? What would break on the review page without those two settings?
2. Why is `ResponseContentType` fallback to `application/octet-stream` important when generating signed S3 read URLs, even though upload already validates magic bytes?
3. Look at the two `critical` vulnerabilities in `npm audit` (`tinypool`): why did they disappear when we ran `npm audit --omit=dev`?

---

# Step 10(b) Follow-Up — GitHub Actions CI Green & `sharp@^0.35.6` Patch Upgrade

- **GitHub Actions CI Run `#1` (`53046108147`, commit `cbe4baf`):** Passed all steps (`Initialize containers`, `Typecheck`, `Vitest`, `Vite build`, `Playwright Chromium E2E`).
- **`sharp` Upgrade (`^0.33.5` → `^0.35.6`, `libvips 8.18.8`, `heif 1.23.7`, `rsvg 2.63.4`):**
  - Release notes (`0.34`–`0.35`): Requires Node `>= 20.9.0` (we run Node `24.18.1` locally and `22` in CI), removes postinstall source-build script, drops deprecated `failOnError` constructor option / `paletteBitDepth` / `sharpen` options, adds `limitInputChannels: 5`, and patches upstream `libvips`/`libheif`/`librsvg` CVEs (`GHSA-f88m-g3jw-g9cj`, `GHSA-rgj7-g3m4-5g8c`, `GHSA-wq5f-xc86-pv6w`).
  - None of Pramaan's `sharp` call sites (`file-validation.ts`, `media.ts`, `generate-synthetic.ts`) use any removed option. All `27` Vitest files (`126` tests), `typecheck`, Vite build, and Playwright E2E pass after upgrading `sharp` only.
  - `npm audit` dropped from `8` total (`5` prod) to **`7` total (`4` moderate, `1` high, `2` critical)** and **`4` prod (`3` moderate, `1` high)**.
- **Worker `bullmq` Upgrade (`^5.78.0` → `^6.9.13`):**
  - `@pramaan/worker` previously lagged on BullMQ v5 (bringing in vulnerable `cron-parser` and `semver`), while `@pramaan/api` already used `6.9.6`.
  - None of the worker modules use removed v5 methods (`waitUntilReady`, `blockingClient`, `repeat`, or `debounce`). Typecheck, `27` Vitest files (`126` tests), Vite build, and Playwright E2E all passed; `npm audit --omit=dev` dropped to **`1 high severity vulnerability` (`zod` only)**; CI run `53048364006` passed.
- **`zod` Upgrade (`^3.24.1` → `^4.6.7`):**
  - Upgraded across `@pramaan/shared`, `@pramaan/api`, `@pramaan/worker`, and `@pramaan/eval`. Replaced `.flatten().fieldErrors` in `auth/routes.ts`, `account/routes.ts`, and `members/routes.ts` with `z.flattenError(parsed.error).fieldErrors`.
  - Verified exact `{ error: "Validation failed", details: { ...fieldErrors } }` `400` responses in `auth.test.ts` and `members-account.test.ts` (`email`, `password`, `shopName`, `sector`, `temporaryPassword`, `confirm`). All `27` Vitest files (`126` tests), typecheck, Vite build, and Playwright E2E passed, and `npm audit --omit=dev` dropped to **`0 vulnerabilities`**; CI run `53050025211` passed.
- **`vitest` Upgrade (`^3.0.5` → `^5.1.2`, dev-only):**
  - Replaced Vitest v3 (which depended on vulnerable `@vitest/mocker` and `tinypool`) with `vitest@^5.1.2`.
  - No timeouts were raised and no assertions were loosened. Typecheck, `27` Vitest files (`126` tests), Vite build, and Playwright E2E all passed cleanly, bringing both `npm audit` and `npm audit --omit=dev` down to **`found 0 vulnerabilities`**.

---

# Step 10(c) [Offline] — `dev`/`test` Split Reporting, `--dry-run` & Prompt/Parser Parity

## 1. What Was Built and Why
Before spending any more Gemini free-tier quota on bills `011`–`040`, we updated [eval/src/run-eval.ts](file:///d:/Pramaan/eval/src/run-eval.ts) offline so:
1. `--split dev|test|all` filters target bills and reports **`bySplit.dev`** (`26` bills) and **`bySplit.test`** (`14` bills) separately alongside `hindi`, `blurred`, and `rotated` slices.
2. **`--dry-run`** inspects `eval/results/<modelId>` against image SHA-256 and `promptHash` (`617b4a057a0de8ef`, `PROMPT_VERSION="v1"`, `PARSER_VERSION="v2"`) without requiring an API key, writing files, or calling any network API.
3. **`failedBillIds`**, **`notRunBillIds`**, and `previouslySeenTestBills` (`syn-kirana-007`, `syn-kirana-010`) are explicitly reported so held-out test metrics stay honest.
4. Verified that both eval ([extract.ts](file:///d:/Pramaan/eval/src/extract.ts)) and app worker ([gemini-gate.ts](file:///d:/Pramaan/apps/worker/src/gemini-gate.ts)) import the exact same `EXTRACTION_PROMPT`, `PROMPT_VERSION`, `PARSER_VERSION`, and `parseExtractionOutput` from `@pramaan/shared` ([extraction.ts](file:///d:/Pramaan/packages/shared/src/extraction.ts)), and that re-scoring cached raw outputs uses `parseExtractionOutput` too.

## 2. Dry-Run Result (`gemini-3.5-flash-lite`)
- `all` (`40` bills): **`10` cached** (`001`–`010`, promptHash `617b4a057a0de8ef` and all 10 image hashes matched), **`30` new calls needed** (`011`–`040`).
- `dev` (`26` bills): `6` cached (`001`–`006`), `20` new calls needed.
- `test` (`14` bills): `4` cached (`007`–`010`), `10` new calls needed (`007` and `010` flagged as previously inspected during v1/v2).

## 3. 3 Questions for You to Answer Yourself
1. Why must `--dry-run` check both `imageSha256` and `promptHash` before declaring a cached result reusable?
2. Why does the Phase 10 report separate `bySplit.dev` (`26`) from `bySplit.test` (`14`) and note `syn-kirana-007` & `syn-kirana-010`?
3. If the eval runner and worker did not share `parseExtractionOutput` from `@pramaan/shared`, how could an offline benchmark mislead you about app behavior?

---

# Step 10(c) [Live] — 40-Bill `gemini-3.5-flash-lite` Results & Second-Bill Auto-Match

## 1. Measured 40-Bill Synthetic Results (`PROMPT_VERSION="v1"`, `PARSER_VERSION="v2"`)
- **Execution:** `40/40` bills completed (`10` cached `001`–`010`, `30` newly run `011`–`040`), `0` failed, `0` not run. Note: `syn-kirana-007` and `syn-kirana-010` (`test`) had earlier v1 `%` failures inspected before parser `v2`.
- **`dev` (`26` bills):** `100%` schema valid, `100%` key header accuracy, **`98.59%`** non-null field accuracy, **`87.91%`** full-row accuracy, `0` invented-null errors, `lineF1 = 1.00`.
- **`test` (`14` bills):** `100%` schema valid, `100%` key header accuracy, **`98.25%`** non-null field accuracy, **`83.33%`** full-row accuracy, `1` invented-null error (`syn-kirana-040`), `lineF1 = 1.00`.
- **Condition Slices:**
  - `hindi` (`14`): `100%` key headers, `95.43%` non-null fields, `60.42%` full-row accuracy (`1` invented-null).
  - `blurred` (`11`): `100%` key headers, `99.01%` non-null fields, `88.24%` full-row accuracy (`1` invented-null).
  - `rotated` (`10`): `100%` across every metric (`0` wrong fields).
- **Exact Wrong Fields Inspected (19 total across 5 bills; prompt/labels/scorer NOT changed):**
  - `18` `items[*].raw_name` errors on `4` Hindi thermal-layout bills (`013`, `016`, `019`, `022`): Gemini read all prices/taxes accurately, but appended line 2 of the thermal stack (`\n2 bag x 260.00 (5.00% tax)`) inside `raw_name` (plus Unicode nukta normalization difference on `ताज़ा` in `016`/`022`).
  - `1` invented-null error on `syn-kirana-040` (`test`, `blurred`): `items[0].tax_amount` returned `"0.00"` where unprinted (`null`).

## 2. Live Second-Bill Auto-Match Verified
- Uploaded `syn-kirana-011.png` (`Bill #SYN-11`, `Mahalaxmi Provision Mart`) via local synthetic-demo worker, then clicked **Match products**.
- Even with casing and spacing differences (`TATA SALT 1 KG` on `#SYN-17` vs `Tata Salt 1kg` on `#SYN-11`), `extractPackFromName` normalized both to `normalized_alias = "tata salt"`, `pack_size = 1000`, `base_unit = "g"`.
- `#SYN-11` item #2 automatically resolved via `matchedBy: "alias"` without prompting: **`✅ Matched: Tata Salt 1kg (Staples & Grains) · 5000 g`** (`5 pkt`), while `AMUL TAAZA 500ML` and `Fortune Oil 1L` stayed unmatched. Worker restored to `MOCK mode` afterward.






---

# Step 10(e) — Parser `v3` Polish, Backward-Compatible Worker Reuse, `README.md` & Demo Script

## 1. What Was Built and Why
- **Parser `v3` in [extraction.ts](file:///d:/Pramaan/packages/shared/src/extraction.ts):** Bumped `PARSER_VERSION` from `"v2"` to `"v3"` and updated `parseExtractionOutput` so `items[].raw_name` keeps only the first non-empty trimmed line normalized to Unicode `NFC`. In the `v2` 40-bill run, `18` of `19` errors came from 2-line Hindi thermal item cells (plus Devanagari `NFD` vs. `NFC` nukta encoding) copying `qty x rate` onto line 2 of `raw_name`, which breaks product alias matching.
- **Zero-Call Worker Reuse in [processor.ts](file:///d:/Pramaan/apps/worker/src/processor.ts):** Relaxed the `extraction_runs` reuse query to match `(model, prompt_version, isMock='false', fileHashes)` prioritizing `(parser_version = $3) DESC, created_at DESC`, and re-parsed the cached `rawText ?? JSON.stringify(extracted)` through `parseExtractionOutput`. That way, upgrading to `PARSER_VERSION = "v3"` re-uses prior `v2` Gemini results cleanly without calling the API again, while storing `rawText` on live runs going forward.
- **Offline Re-Score (`0` API calls) in [rescore.ts](file:///d:/Pramaan/eval/src/rescore.ts):** Extended the offline re-score script to score all `40` saved synthetic bills across `dev` (`26`), `test` (`14`), `hindi` (`14`), `blurred` (`11`), and `rotated` (`10`) without altering `EXTRACTION_PROMPT`, labels, `score.ts`, or the `v2` `summary.json` baseline.
- **Documentation & Demo Materials:** Copied synthetic screenshots (`Bill #SYN-17` review and `Bill #SYN-11` auto-match) to `docs/screenshots/` and wrote root [README.md](file:///d:/Pramaan/README.md) and [docs/demo-script.md](file:///d:/Pramaan/docs/demo-script.md) framed honestly (assumed workflow problem, synthetic bills only, no shop pilot, untested blur/matching thresholds on real data, `syn-kirana-033` flagged as `GSTIN_FORMAT:warning` rather than an arithmetic error).

## 2. The Intuition
Instead of spending more free-tier vision calls or twisting prompts after inspecting results, normalising the text boundary (`raw_name` first non-empty line + `NFC`) in one shared parser fixes both offline evaluation and the worker app in lockstep. Keeping worker cache reuse decoupled from `parser_version` (and re-parsing cached outputs) prevents silent quota waste whenever deterministic parsing improves.

## 3. How Data and Code Flow
```mermaid
flowchart LR
  Cached["Saved extraction_runs Row (v2 rawText or extracted)"] --> Query["Worker Reuse Query (model + prompt_version + fileHashes)"]
  Query -->|"Re-parse Locally (0 API calls)"| Parser["parseExtractionOutput() [PARSER_VERSION = v3]"]
  Parser -->|"First non-empty line + NFC"| Clean["Clean Line Items + extraction_runs (v3)"]
```

## 4. Key Code Explained
- **Parser change ([extraction.ts](file:///d:/Pramaan/packages/shared/src/extraction.ts#L136-L163)):** Splits `raw_name` on `/\r?\n/`, trims each line, selects the first non-empty line, and applies `.normalize("NFC")`. Whitespace-only names collapse to `""` and still fail `z.string().min(1)`.
- **Offline `v3` Result vs `v2` Baseline:**
  - `v2` held-out `test` (`14` bills, with `007`/`010` previously seen in `v1`): `98.25%` non-null fields, `83.33%` full line-item accuracy.
  - `v3` offline re-score (`0` API calls; test bills already seen under `v2`, so NOT blind): `dev` (`26`): `100.00%` across every metric (`0` wrong fields); `test` (`14`): `100.00%` non-null, `97.92%` full line-item accuracy (`1` invented-null error on `syn-kirana-040` `items[0].tax_amount = "0.00"` vs. `null`).

## 5. Alternatives & Why This Approach
- **Why not filter cache by `parser_version` in SQL?** Filtering out older `parser_version` rows would invalidate every previously cached bill and trigger real Gemini API calls on restart. Filtering by `(model, prompt_version, fileHashes)` and re-parsing locally gives safe deterministic upgrades at zero API cost.
- **Why keep `v2` baseline separate?** Post-inspection rule changes on a test split improve apparent accuracy unfairly if the baseline disappears. Presenting `v2` (`98.25%` test) alongside `v3` (`97.92%` non-blind test full-row) keeps benchmarking trustworthy.

## 6. Security & Scaling Points
- `README.md` only embeds locally generated synthetic screenshots (`bill-review.png`, `bill-auto-match.png`), excludes `eval/private/` and `eval/results/`, and documents why `apps/worker` still blocks `NODE_ENV=production`.
- Unit tests cover multiline `\r\n`, NFD Devanagari (`ताज़ा` -> `ताज़ा`), whitespace-only rejection, and `0`-call worker upgrade from `v2` rows to `v3`.

## 7. Full-Stack Concepts Used
- Unicode Canonical Composition (`NFC`), deterministic parser versioning decoupled from model prompt caching, offline benchmark baseline preservation, and technical portfolio documentation.

## 8. Interview Questions & Answers
1. **Why is `NFC` normalization important for Hindi search and matching?** Two identical visual Hindi strings can have different UTF-16 code-point sequences (`ज़` vs `ज + ़`). Normalizing to `NFC` makes string equality, database indexes, and alias hashes agree.
2. **Why shouldn't you throw away your `v2` score after fixing `raw_name` parsing?** Because inspecting failures across the whole dataset—including `test` bills—makes `v3` non-blind on `test`. Showing both numbers demonstrates engineering discipline.
3. **Why did re-parsing in the worker avoid extra Gemini calls?** The worker looks up cached `extraction_runs` by prompt/model/file hashes rather than discarding older parser versions, and runs the current `parseExtractionOutput()` locally on saved outputs.

## 9. 3 Questions for You to Answer Yourself
1. Look at `syn-kirana-040` (`tax_amount: "0.00"` where unprinted): should we "fix" that in the parser too, or leave it alone and why?
2. Suppose we later edit `EXTRACTION_PROMPT` itself (bumping `PROMPT_VERSION` to `"v2"`). Why *should* that invalidate cached `extraction_runs` rows when a `PARSER_VERSION` bump does not?
3. When presenting Pramaan in an interview, how do you frame both the `98.25%` (`v2`) synthetic score and the limits of synthetic benchmarks in two concise sentences?

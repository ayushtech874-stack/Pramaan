# Phase 2: Extraction Script & Evaluation

## Step 2(a): Evaluation Structure, Extraction Schemas, Scorer & Synthetic Tests

### 1. What Was Built and Why
Before making any paid AI API calls, we verified the current vision model lineup and built an offline evaluation harness (`eval/`):
- `.gitignore` updated to ignore `eval/private/` (real masked bills) and `eval/results/`.
- `packages/shared/src/extraction.ts`: Strict Zod schemas for the Extraction Contract (`supplier`, `bill`, `items`, `totals`), decimal strings, 0–1000 normalised `BoundingBoxSchema`, and `GroundTruthBillSchema` (with `supplier_key` and `split: "dev" | "test"`).
- `eval/src/score.ts`: Evaluates predicted JSON against ground truth—reporting header accuracy, **invented-null errors**, **line-item precision/recall/F1**, full-row accuracy, **bounding-box IoU**, and enforcing **supplier-level dev/test split**.
- `eval/synthetic/syn-kirana-001.json` & `eval/tests/score.test.ts`: Synthetic fixture and 6 unit tests (zero API calls).

**Why build the scorer before calling any AI?**  
If you don't measure precision/recall, null-invention, and bounding-box IoU first, it's easy to fool yourself into thinking a prompt is "working" when it is actually dropping rows or hallucinating missing fields.

---

### 2. The Intuition
- **Why match line items instead of comparing `items[0]` to `items[0]`?** If the AI skips row 2 on a 10-row bill, index-by-index comparison marks rows 2–10 *all* wrong even if rows 3–10 were extracted accurately. Bipartite matching pairs each predicted row with its closest true row, then reports **precision** (did it invent fake rows?) and **recall** (did it miss real rows?).
- **Why split by supplier, not randomly?** Every supplier has a distinct bill template. If Supplier X is in both `dev` and `test`, prompt tuning memorizes Supplier X's layout instead of testing generalization to unseen bills.
- **Why penalize invented `null`s?** If a bill doesn't print `tax_amount` (`null`), we want the model to output `null`—never guess a number.

---

### 3. How Data and Code Flow
```mermaid
flowchart LR
    GT["GroundTruthBill JSON<br/>(synthetic or private/{dev,test})"] --> S["scoreExtraction()"]
    Pred["Predicted ExtractionResult<br/>(from AI in Step 2b)"] --> S
    S --> H["Header Accuracy<br/>+ Invented-Null Count"]
    S --> L["Bipartite Item Match<br/>Precision / Recall / F1"]
    S --> B["Bounding-Box IoU<br/>(0-1000 normalised)"]
```

---

### 4. New Files and Functions Explained
- **`packages/shared/src/extraction.ts`**:
  - `DecimalStringSchema`: Regex `/^-?\d+(\.\d+)?$/` ensuring money/quantities stay exact decimal strings.
  - `BoundingBoxSchema`: `{ page, box: [ymin, xmin, ymax, xmax] }` on a `0–1000` scale.
  - `ExtractionResultSchema` & `GroundTruthBillSchema`: Shared across `eval`, `apps/api`, and future `apps/worker`.
- **`eval/src/score.ts`**:
  - `validateSupplierSplit(bills)`: Ensures zero overlap in `supplier_key` between `dev` and `test`.
  - `normalizeDecimalString(val)`: Compares `"270.00"` and `"270"` as equal without JS `Number` floating-point drift.
  - `computeIoU(a, b)`: Computes Intersection-over-Union on `[ymin, xmin, ymax, xmax]` boxes on the same page.
  - `scoreExtraction(truth, predicted, runMetrics)`: Computes all header, line-item, null-error, and bbox metrics.

---

### 5. Why These Models & Tools (Official Pricing & Terms Checked Dec 27, 2026)
- **`gpt-6-luna`** ($0.10 / $0.50 per 1M tokens, <272K context): **Active** OpenAI model (listed as the recommended replacement for `gpt-5.4-nano`, which was deprecated Oct 1, 2026 and shuts down Apr 1, 2027). Supports image inputs, structured outputs, and no training on API data by default.
- **`gemini-3.5-flash-lite`** ($0.30 / $2.50 per 1M tokens): Active low-cost multimodal model (legacy `gemini-2.5-flash` routes here).
- **`gemini-3.8-flash`** ($0.75 / $3.75 per 1M tokens through Dec 31, 2026; **doubles Jan 1, 2027 to $1.50 / $7.50**): Active stronger multimodal model (legacy `gemini-2.5-pro` routes here).
- **Gemini Data Terms & Free-Tier Rate Limits (checked Dec 27, 2026):**
  - Paid Tier does **not** train on inputs; Free Tier **does** train and allows human review—never send real bills on the Free Tier (`assertSyntheticOnly` enforces this in code).
  - **`gemini-3.5-flash-lite` Free Tier:** **15 RPM**, **500 RPD**, **250,000 TPM**.
  - **`gemini-3.8-flash` Free Tier:** **5 RPM**, **20 RPD**, **250,000 TPM**.
  - HTTP `429` (`RESOURCE_EXHAUSTED`) throws `RateLimitError` and stops immediately.

---

## Step 2(b): Free-Tier Guardrails, 10 Synthetic Bills & Provider Adapters

### 1. What Was Built and Why
- Updated `AGENTS.md` with strict no-billing / synthetic-only free-tier rules and disabled `gpt-6-luna` in `createVisionProvider` (keeping `OpenAIVisionProvider` in code).
- Upgraded `eval/src/score.ts` to score all 11 header/total fields (including `totals.other`), report key header fields separately, count `null`-to-`null` matches separately from non-null accuracy, match rows using Levenshtein character similarity + quantity + amount, and aggregate failed extractions as `0` in `aggregateReport()`.
- Built `eval/src/generate-synthetic.ts` with `sharp` to generate 10 synthetic kirana bill PNGs + ground-truth JSONs (`syn-kirana-001`..`010`) with varied layouts, blur, rotation, and Hindi/Devanagari items, split by `supplier_key`.
- **Synthetic generator v2 (layout, dates & arithmetic fixes):** Rebuilt `eval/src/generate-synthetic.ts` with 3 visibly distinct layouts (`gst-table`, 2-line `thermal` receipt, and two-column `wholesale` invoice — note: the `thermal` SVG puts `'Nirmala UI'` before `Consolas, monospace` so Hindi renders cleanly, meaning Windows renders thermal text in proportional Nirmala UI rather than monospace), mixed Indian date formats (`18/12/2026`, `19-Dec-26`, `22 Dec 2026`) while keeping `YYYY-MM-DD` in labels, `CGST = SGST` with `round_off: "-0.01"` on `007`/`008`, renamed `"folded"` to `"rotated"`, and added automated overlap/clipping tests in `eval/tests/synthetic.test.ts` (46/46 tests passing, zero Gemini calls).
- **Synthetic baseline run (`gemini-3.5-flash-lite` & `gemini-3.8-flash`, Dec 29, 2026):**
  - `gemini-3.5-flash-lite` (v1 baseline) ran all 10 synthetic bills (`0` not run, `4` failed schema validation). All 6 passing bills (`002`, `003`, `005`, `006`, `008`, `009`) had 100% accuracy; all 4 failures (`001`, `004`, `007`, `010`, all `gst-table` layout) failed solely because the model output `"5.00%"` / `"0.00%"` / `"18.00%"` with a `%` sign in `tax_rate` against `DecimalStringSchema`. (Note: `syn-kirana-005` is both blurred and rotated, though `meta.quality` is `"blurred"`.)
  - **Parser v2 (offline re-score, zero API calls):** Added `parseExtractionOutput()` (`PARSER_VERSION = "v2"`) in `eval/src/extract.ts` to strip **one trailing `%`** from `items[].tax_rate` only (any other invalid value still fails). Re-parsing the saved raw responses offline brought `gemini-3.5-flash-lite` to **10/10 schema valid, 100% across all fields and slices** (`0` wrong fields). *(Note: `007` and `010` are `test` split bills whose `%` failures were already observed in v1, so v2 is reported separately from the v1 60% baseline.)*
  - `gemini-3.8-flash` returned `HTTP 503` on the first bill (`syn-kirana-001`) and stopped cleanly (`10` not run).

---

### 6. Errors Hit and Fixed
None in Step 2(a); all 6 scorer tests and `tsc --noEmit` across all 5 workspaces passed on the first run.

---

### 7. Security and Scaling Points
- `eval/private/` and `eval/results/` are gitignored so real supplier bills and raw model outputs are never pushed to GitHub.
- Personal details (names, phone numbers, addresses) must be masked before saving real bills locally.

---

### 8. Full-Stack Concepts Used
- **Precision vs Recall & F1** for list extraction
- **Intersection over Union (IoU)** for visual grounding / bounding boxes
- **Supplier-grouped train/dev/test splitting** to prevent data leakage

---

### 9. Interview Questions & Answers
**Q1: Why is `lineItemFullAccuracy` alone not enough without `linePrecision` and `lineRecall`?**  
*Answer:* If you only measure accuracy on matched rows, a model that outputs 20 hallucinated extra rows or skips 5 hard rows isn't properly penalized. Precision catches invented rows; recall catches missed rows.

**Q2: Why normalize decimal strings (`"270.00"` → `"270"`) instead of `parseFloat()`?**  
*Answer:* `parseFloat` introduces binary floating-point rounding and loses precision on large numbers; string normalization compares exact decimal values.

---

### 10. Three Questions for You to Answer Yourself
1. Why is it dangerous to create ground-truth labels by running the AI model first and just editing its output?
2. If `gemini-3.8-flash` doubles in price on January 1, 2027, how does Pramaan's `VisionModelProvider` interface protect the rest of the app?
3. What does a low `bboxMeanIoU` (e.g. `< 0.50`) tell us we need to add in Phase 3/4?

# Pramaan — 3-Minute Demo Script

**Tone & Ground Rules:** Keep every claim accurate. Say clearly that this demo uses **synthetic bills**, that the workflow problem is an **assumption**, and that no real shop pilot has taken place yet.

---

### [0:00 – 0:30] Problem Assumption & Fail-Closed Architecture
- **Show:** Repo overview or architecture slide, plus `.env` running locally in `Synthetic demo` / `MOCK` safety setup.
- **Say:**
  > "Hi, I'm demonstrating **Pramaan**, a full-stack GST purchase-bill verification and spend-tracking web app built with React, Express 5, PostgreSQL Row-Level Security, Redis/BullMQ, RustFS private storage, and Gemini Vision.
  > Wait—before jumping into the screens, one honest note: this project explores the assumption that small kirana shops lose money or time to unverified supplier bills and uncategorised monthly spend. Everything you'll see runs on synthetic bills, without a live shop pilot yet, and the worker strictly refuses to send any non-allowlisted or production upload to the Gemini free tier."

---

### [0:30 – 1:15] Upload, Checks & Synthetic Bill Review (`#SYN-17` + Error Bills)
- **Show:** Open `Bills` in the browser (`http://localhost:3000`), click **`Bill #SYN-17`** (`Mahalaxmi Provision Mart`), scroll from the bill image down to the 4 line items and checks card.
- **Point out:**
  - Clear `Synthetic demo bill` banner and side-by-side / mobile-stacked bill image with zoom.
  - Clean domain formatting (`4 bag`, `25.00`, CGST `20.45`, SGST `20.45`, total `₹600.90`) computed with exact string decimal math.
  - Explain how consistency checks work on error cases (mentioning `syn-kirana-015`/`022`/`028` arithmetic mismatches and `syn-kirana-033` triggering a `GSTIN_FORMAT` warning rather than an arithmetic error — and why Pramaan reports numbers and warnings rather than calling a bill `"genuine"` or `"fake"`).
  - Show optimistic concurrency / approval lock (`If-Unmodified-Since` / `updatedAt` guard) by approving `Bill #SYN-17`.

---

### [1:15 – 2:00] Product Normalisation & Second-Bill Auto-Match (`#SYN-11`)
- **Show:** Click **`Match product`** on `TATA SALT 1 KG` on one bill -> link to `Tata Salt 1kg` (`Staples & Grains`, pack `1000 g`), showing converted base quantity `4000 g`. Then open **`Bill #SYN-11`** from the same supplier and click **Match products**.
- **Point out:**
  - Unicode-aware normalisation (`\p{L}\p{M}\p{N}`) keeps Hindi vowel marks intact and turns `"TATA SALT 1 KG"` and `"Tata Salt 1kg"` into the same normalised key + `1000 g` pack.
  - Only confirmed exact supplier aliases auto-match (`✅ Matched: Tata Salt 1kg (Staples & Grains) · 5000 g`); `pg_trgm` fuzzy candidates always stop as suggestions so different variants like Gold vs. Taaza milk never merge silently.

---

### [2:00 – 2:35] Monthly Spend Drill-Down & Excel-Safe Exports
- **Show:** Open **`Spend`** tab (owner-only; staff receive `403` on the API and don't see it in navigation), click into `Staples & Grains` -> `Tata Salt 1kg`, then click **Download CSV** / **All items CSV**.
- **Point out:**
  - Exact reconciliation (`Total = Item Spend + Tax + Other + Round-Off + Unexplained difference`) works even when suppliers don't print a taxable subtotal.
  - Exports stream with a UTF-8 BOM (for Devanagari in Excel) and apply spreadsheet formula-injection guards (`=`, `+`, `-`, `@`, `\t`, `\r`) to text cells without mangling negative round-off numbers like `-0.01`.

---

### [2:35 – 3:00] Engineering Depth, Benchmark Results & Honest Limits
- **Show:** Terminal running `npx vitest run` / GitHub Actions green run, and evaluation table.
- **Say:**
  > "Under the hood, tenant isolation doesn't trust application code alone: PostgreSQL enforces RLS plus composite `(shop_id, bill_id)` foreign keys and separate least-privilege roles for runtime vs. file cleanup.
  > On a 40-bill synthetic benchmark with `gemini-3.5-flash-lite`, baseline `v2` reached `98.25%` non-null field accuracy on the held-out `test` split and `100%` key headers (`0` failed parses). An offline `v3` first-line/NFC parser fix later brought `dev` to `100%` and `test` to `97.92%` full-row accuracy on those already-seen responses. Next steps before any real deployment are a local shop pilot with consent and validating blur and fuzzy-matching thresholds on real camera photos. Thank you!"

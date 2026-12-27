# Phase 0: Project Rules, Architecture Overview & Tech Choices

## 1. What Was Built and Why
In Phase 0, we wrote **zero application code**. Instead, we set up the guardrails and documentation that will keep the project clean, secure, and understandable across all 10 build phases:

- `AGENTS.md`: Permanent rules for AI assistants working on Pramaan (naming, spec adherence, shop isolation, testing, and mandatory journaling).
- `CLAUDE.md`: A tiny pointer file (`@AGENTS.md`) so tools like Claude Code automatically load `AGENTS.md`.
- `docs/PROGRESS.md`: A live status board tracking our current phase, completed work, pending phases, key decisions, and known problems.
- `docs/journal/index.md` & `docs/journal/phase-0.md`: The start of this learning journal.

**Why start without code?**  
When building a real product, jumping straight into coding leads to messy schemas, leaked data between users, and forgotten requirements. Setting rules and understanding the architecture first prevents costly rewrites later.

---

## 2. The Intuition Behind Pramaan
Small retail shops (kiranas, pharmacies, hardware stores) receive supplier bills on paper, as WhatsApp photos, or as PDFs. Typing every line item into a register or spreadsheet takes time, causes typos, and makes it hard to answer simple questions like:
- *"How much did I spend on dairy or painkillers this month?"*
- *"Did this supplier quietly raise the rate on this item?"*

**Pramaan** solves this by acting as a careful, verifiable assistant:
1. **Traceable:** Every extracted number can be traced back to where it appears on the bill image.
2. **Math-checked in code:** We never trust an AI model to do arithmetic. Our own code checks whether `quantity × rate - discount` equals the line amount and whether taxes and line items add up to the bill total.
3. **Supplier memory:** Suppliers abbreviate product names differently on bills (e.g., `"AMUL TAZA 500ML"` vs `"Amul Taaza 0.5L"`). Once a shop confirms what an alias means, Pramaan remembers it for that shop and supplier so future bills need minimal effort.
4. **Honest:** A passed math check means the numbers on the bill agree—it does *not* claim a bill is legally genuine.

---

## 3. How Data and Code Flow

### High-Level System Architecture & Bill Pipeline
```mermaid
flowchart LR
    U["Owner / Staff<br/>(Phone or Desktop Browser)"] --> W["apps/web<br/>(Next.js + Tailwind)"]
    W -->|REST /v1 API| A["apps/api<br/>(Express 5 + Zod)"]
    A -->|Auth, RLS-scoped Queries| DB[("PostgreSQL + pg_trgm")]
    A -->|Private Bill Images| S3[("S3-Compatible Storage")]
    A -->|Enqueue Job| R[("Redis / BullMQ")]
    R --> WK["apps/worker<br/>(Background Worker)"]
    WK -->|Fetch & Resize/Rotate| S3
    WK -->|sharp| WK
    WK -->|1 Call per Page| AI["Vision Model<br/>(Provider Interface)"]
    WK -->|Checks + Alias Match| DB
    WK -->|Batch Unknown Items| AI
    A -->|Expiring Signed URL| S3
    W -->|Side-by-Side Review| A
```

### End-to-End Bill Lifecycle
1. **Upload:** User uploads JPG, PNG, or PDF (max 10 MB, 5 pages). The API hashes the file (`sha256`), checks for duplicates, stores it privately in S3-compatible storage, creates a `bills` record (`status = uploaded`), and pushes a job to BullMQ.
2. **Process (Worker):** `apps/worker` picks up the job, sets `status = processing`, uses `sharp` to rotate/resize images, and sends each page to the vision model.
3. **Validate & Check:** The worker validates the JSON against a strict Zod schema, merges pages, and runs deterministic arithmetic/format checks (line totals, CGST=SGST, GSTIN format, dates). If schema validation or key checks fail, it retries once with a stronger model.
4. **Match Products:** Normalizes text/units (`500 g = 0.5 kg`), checks exact shop+supplier aliases, tries `pg_trgm` trigram similarity (requiring matching pack size), and sends remaining unknown items to the AI in **one** batch call.
5. **Review & Approve:** Bill moves to `needs_review`. The user sees problems first, compares fields beside the original image, fixes any errors (logged in `corrections`), confirms product aliases, and approves (`status = approved`).
6. **Reports & Export:** Only `approved` bills feed monthly spend reports (Category → Brand → Product) and CSV exports.

---

## 4. Files Created in Phase 0
No application code or functions exist yet. Here are the files created:

| File | Purpose |
| :--- | :--- |
| `AGENTS.md` | Permanent rules for AI assistants: naming, spec-first rule, shop isolation, testing discipline, journal format, and phase list. |
| `CLAUDE.md` | Contains `@AGENTS.md` so compatible CLI/IDE agents automatically read `AGENTS.md`. |
| `docs/spec.md` | The single source of truth for Pramaan's PRD, SRS, tech spec, schema, API, and build order (exported from the PDF and updated with Phase 0 decisions). |
| `docs/PROGRESS.md` | Tracks current phase, completed items, pending phases, architectural decisions, and open issues. |
| `docs/journal/index.md` | Table of contents linking to each phase's journal entry. |
| `docs/journal/phase-0.md` | This document: explains the project, flow, technology choices, and Phase 0 spec decisions. |

### Key Spec Decisions Recorded in Phase 0
1. **`docs/spec.md` is the source of truth** (PDF kept for reference).
2. **One shop per user in v1** (`UNIQUE (user_id)` in `memberships`); `shop_id` always comes from the server-side membership lookup, never the client.
3. **Atomic signup & instant staff revocation:** Signup creates user, shop, and owner membership in one DB transaction. Staff get a temporary password (`must_change_password = true`) and must change it on first login. Every authenticated request checks membership in the DB; removing staff deletes their membership and revokes their hashed `refresh_tokens`.
4. **Owner-only shop deletion (`DELETE /account`):** Requires password re-entry + confirmation and removes the entire shop, staff accounts, records, and stored files.
5. **Smart duplicate handling:** `(shop_id, sha256)` is a non-unique index on `bill_files`. Identical uploads warn before processing (default cancel); if kept, the earlier extraction is reused without calling the AI again.
6. **Exact `NUMERIC` money columns:** `bills` splits totals into `taxable, cgst, sgst, igst, other, round_off, total` (`NUMERIC`), and code never converts money to JS floating point.
7. **Both `tax_rate` and `tax_amount`:** Stored on `line_items` (`null` if not printed on the bill, and code-calculated values are marked).
8. **Model choice deferred to Phase 2:** Compare current low-cost vs stronger vision models on real bills for accuracy, cost, speed, and data terms.

---

## 5. Why Each Technology Was Chosen (and Alternatives)

| Layer | Choice | Why Chosen | Alternatives & When They're Better |
| :--- | :--- | :--- | :--- |
| **Web** | Next.js, TypeScript, Tailwind | Fast UI development, mobile-friendly responsive layouts, type safety shared with backend via `packages/shared`, great ecosystem. | **Vite + React SPA:** Lighter if you don't need SSR/routing conventions. **Plain HTML/HTMX:** Simpler for tiny apps, harder for complex side-by-side bill review UIs. |
| **API** | Node.js, Express 5, Zod | Simple, explicit REST routing; shares TypeScript + Zod schemas with `apps/web` and `apps/worker` so request/response contracts never drift. | **Fastify / NestJS:** Fastify is faster under extreme RPS; NestJS adds structure for very large teams. **FastAPI (Python):** Better if heavy ML runs in-process, but splits the language stack. |
| **Database** | PostgreSQL + `pg_trgm` + RLS | Relational integrity for bills/line items; `NUMERIC` type avoids floating-point money bugs; `pg_trgm` gives fast fuzzy text matching in SQL; **Row-Level Security (RLS)** enforces shop isolation at the DB engine level. | **MySQL:** Lacks RLS and `pg_trgm`. **MongoDB:** Poor fit for strict financial/relational reporting and multi-table joins. |
| **Jobs** | BullMQ + Redis | AI extraction takes 5–30s; HTTP requests shouldn't block. BullMQ provides retries, backoff, job states, and concurrency control out of the box. | **pg-boss:** Good if you want zero extra infra (uses Postgres), though BullMQ is faster and standard for high-throughput queues. **In-memory queue:** Loses jobs on crash. |
| **Images** | `sharp` + S3-compatible private storage | `sharp` is super fast (C++/libvips) for resizing/rotating phone photos before sending to AI. Private S3 keeps bills off the app server disk and serves them via expiring signed URLs. | **Local disk:** Fails when scaling to multiple servers or containers. **Cloudinary:** Great managed transforms, but adds vendor lock-in and higher cost at scale. |
| **AI** | One low-cost vision model behind a provider interface | Bills are messy images/PDFs; a vision LLM handles layout variety without brittle OCR templates. Wrapping it behind an interface lets us swap providers or retry with a stronger model without rewriting business logic. | **Pure OCR (Tesseract/Textract) + rules:** Cheaper per page for uniform layouts, but breaks easily on varied Indian supplier bills. |
| **Quality** | Vitest, Playwright, Docker, GitHub Actions | Vitest for fast unit/integration tests; Playwright for real browser E2E tests (including mobile viewport); Docker for reproducible Postgres/Redis/S3 locally; GitHub Actions for CI. | **Jest:** Older, slower with modern ESM/TypeScript than Vitest. **Cypress:** Good E2E alternative, though Playwright has better multi-tab/API testing ergonomics. |

---

## 6. Errors Hit and Fixed
None in Phase 0 (documentation and rules setup only).

---

## 7. Security and Scaling Points
- **Multi-tenant Shop Isolation:** Every table has `shop_id`. Every query filters by `shop_id`, *and* PostgreSQL Row-Level Security (RLS) acts as a second lock so a bug in API code still cannot leak another shop's bills.
- **Passwords & Sessions:** `argon2id` for password hashing (resistant to GPU cracking); short-lived access tokens + rotating refresh tokens so stolen tokens expire quickly and removed staff lose access immediately.
- **Money & Quantities:** Always stored as PostgreSQL `NUMERIC`, never `FLOAT`/`DOUBLE`, to prevent rounding errors like `0.1 + 0.2 = 0.30000000000000004`.
- **Prompt Injection Defence:** Text printed on a bill is untrusted user input—it must be treated strictly as data, never as instructions to the AI model.
- **Privacy:** Never log bill contents or raw model outputs in application logs, and never commit real bills or secrets to Git.
- **Idempotency:** Retried background jobs must never create duplicate `bills` or `line_items` records.

---

## 8. Full-Stack Concepts Used (Overview)
- **Monorepo:** Keeping `web`, `api`, `worker`, and `shared` in one repo so types and validation schemas are shared.
- **REST API Versioning (`/v1`):** Keeping a clean API contract that both the Next.js web app and a future React Native mobile app can use.
- **Asynchronous Processing:** Offloading slow work (image processing + AI calls) to a background queue so the UI stays snappy.
- **Row-Level Security (RLS):** Database-enforced tenant isolation.
- **Object Storage + Signed URLs:** Keeping sensitive files private while letting authorized browsers view them temporarily.

---

## 9. Interview Questions & Answers

**Q1: Why use `NUMERIC` instead of `FLOAT` for prices and quantities in PostgreSQL?**  
*Answer:* Binary floating-point numbers (`FLOAT`/`DOUBLE`) cannot represent many base-10 fractions (like `0.10`) exactly, causing small rounding drift when summing hundreds of line items. `NUMERIC` stores exact decimal digits, so `₹100.10 + ₹200.20` is always exact.

**Q2: Why put AI bill extraction in a BullMQ background worker instead of inside the `POST /bills` Express route?**  
*Answer:* Vision model calls and PDF/image processing can take 10–30 seconds. Running them in the HTTP request risks browser/proxy timeouts, ties up API server threads, and makes retries hard. A queue lets the API respond immediately with `202 Accepted` and gives us automatic retries and status tracking.

**Q3: What is PostgreSQL Row-Level Security (RLS), and why use it if our API already adds `WHERE shop_id = $1`?**  
*Answer:* RLS enforces access rules inside the database itself based on a session variable (like `app.current_shop_id`). It is *defense in depth*: if a developer forgets a `WHERE shop_id = ...` clause in one query, the database still blocks cross-shop data access.

**Q4: Why wrap the vision AI model behind a provider interface?**  
*Answer:* Models improve and prices change fast. A provider interface decouples our extraction pipeline from any specific vendor SDK, makes it easy to unit-test with mock responses, and lets us route failed extractions to a stronger fallback model cleanly.

---

## 10. Three Questions for You to Answer Yourself
1. Suppose a shop uploads the exact same bill photo twice by accident. At what two stages in Pramaan's pipeline can we catch this, and how are those two checks different?
2. Why does the spec say *"A passed check means the numbers agree, not that the bill is genuine"*? What could go wrong if the UI showed a green "Verified Genuine" badge?
3. If `apps/api` and `apps/worker` are two separate Node.js processes, how does `apps/web` know when a bill's status changes from `processing` to `needs_review`?

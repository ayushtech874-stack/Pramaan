# Pramaan: PRD, SRS, Tech Spec and Build Plan

*Ayush Kumar · 23 December 2026 · Version 1.0 (updated with Phase 0 decisions). This document (`docs/spec.md`) is the source of truth. The original PDF (`docs/Pramaan PRD, SRS, tech spec and build plan.pdf`) is kept for reference only.*

---

## Part 1. Product Requirements (PRD)

### Problem
Shops receive supplier bills on paper, as photos or as PDFs. Typing them takes time and invites mistakes, and owners cannot easily see what they spent, on which brands, or when a price changed. These are assumptions to confirm through shop visits.

### Solution and Purpose
A web app that reads a bill, checks it for consistency, lets the user correct it, and turns approved bills into history, spend reports and product records.

### Users
| User | Needs | Access |
| :--- | :--- | :--- |
| Owner | See spend, prices and history | Everything in their shop, including staff and deletion |
| Staff | Enter bills quickly | Upload, review, approve |
| Accountant (later) | Export records | Read and export |

Tailored sectors: **kirana**, then **pharmacy**, then **hardware**. Any other shop gets common fields and its own categories.

### What Should Set It Apart
These are aims to prove by testing, not claims of being unique:
- Every extracted value can be traced to the bill image.
- Code checks the arithmetic instead of trusting the model.
- It remembers how each shop's suppliers name products.
- Spend drills down from category to brand to product.
- Accuracy and cost per bill are measured and published.

### Success Measures (Targets to Revisit After the First Test)
| Measure | Target |
| :--- | :--- |
| Key header fields correct before review | 90% or more on printed bills |
| Line items fully correct before review | 80% or more on printed bills |
| Time to review a 10-item bill | Under 2 minutes |
| Repeat items matched without AI after confirmation | 80% or more |
| AI cost per page | Measured from week 3, then capped |

Handwritten bills are reported separately.

### Not in Version 1
Sales, stock levels, profit, payments, GST filing, Tally sync, mobile app, fine-tuning and any judgment of whether a bill is genuine.

---

## Part 2. Requirements (SRS)

### Version 1 Functional Requirements
| ID | Requirement | Done when |
| :--- | :--- | :--- |
| FR1 | Sign up, log in, choose sector | A user sees only their shop's data. Signup creates the user, shop and owner membership in one transaction. |
| FR2 | Owner adds and removes staff | No email invites in v1: owner sets a temporary password (enforcing minimum password length) and staff must change it at first login. Removing staff deletes their `users` row (cascading to `memberships` and `refresh_tokens`), so the email can be reused; future tables referencing `users` use `ON DELETE SET NULL`. `role` and `must_change_password` are read from DB on every request, so removed staff lose access at once. |
| FR3 | Upload JPG, PNG or PDF, up to 10 MB and 5 pages | Other files are rejected with a clear message |
| FR4 | Warn about blurred photos | User can retake or continue |
| FR5 | Extract header and line items in the background | Status is visible; failures can be retried |
| FR6 | Run consistency checks | Each failed check names the field |
| FR7 | Warn about possible duplicates | For an identical file (`sha256` match within shop), warn before processing and default to cancel. If the user keeps it, reuse the earlier extraction instead of calling the AI again. |
| FR8 | Review beside the image and approve | Only approved bills enter reports |
| FR9 | Match products and suggest category and brand | Confirmed choices are reused |
| FR10 | Edit categories | Reports reflect the change |
| FR11 | Browse history by date and supplier | Original image opens from each bill |
| FR12 | Show monthly spend by category, brand and product | Totals equal the sum of approved bill lines; tax and adjustments are shown separately |
| FR13 | Export CSV | Matches the filtered view |
| FR14 | Delete a bill or account | Image and records are removed. `DELETE /account` is owner-only, requires re-entering the password plus confirmation, and deletes the whole shop (staff accounts, records and stored files). |

### Sector Fields
- **Common:** supplier, GSTIN, bill number, date, item, quantity, unit, rate, discount, tax, amount, total.
- **Kirana:** brand, pack size, free quantity.
- **Pharmacy:** batch, expiry, MRP, pack, free quantity.
- **Hardware:** size or specification, units such as metre, kg and piece.

### Consistency Checks
- Quantity × rate, less discount, matches the line amount. Detect whether rates include tax.
- Lines, tax, charges and round-off match the total, within ₹1.
- CGST equals SGST where used; IGST does not appear with them on the same line.
- GSTIN has a valid format. This does not prove it is registered.
- Dates are not in the future; pharmacy expiry earlier than the bill date is flagged.

A passed check means the numbers agree, not that the bill is genuine.

### Non-Functional Requirements
- **Security:** HTTPS, `argon2id` password hashing (never holding a DB transaction open during hashing/verification), minimum password length (8 chars), short-lived access tokens kept in memory on web, rotating refresh tokens stored **only** in `HttpOnly`, `Secure`, `SameSite` cookies (not JSON body) for web with CSRF checks, atomic refresh rotation, role & `must_change_password` read from DB on every request, rate limits on signup and login, private storage with expiring links. Server derives `shop_id` from the logged-in user's membership, never from the client.
- **Isolation:** Every query is scoped by shop, backed by PostgreSQL Row-Level Security (RLS) enforced under a non-superuser database role (`pramaan_app`). `users` also has RLS enabled (only members of the current shop are visible), `pramaan_app` has no `SELECT` on `users.password_hash`, and `refresh_tokens` is accessed only via narrow `SECURITY DEFINER` auth functions owned by a dedicated `NOLOGIN` `BYPASSRLS` role (`pramaan_auth_definer`, safe `search_path`, `EXECUTE` granted only to `pramaan_app`). Automated tests try cross-shop access and direct table/column leaks. In v1, a user belongs to one shop only (`UNIQUE (user_id)` in `memberships`).
- **Reliability:** Retried jobs never create duplicate records.
- **Performance:** Most single-page bills processed within 30 seconds (target).
- **Privacy:** No bill contents in logs; consent before collecting test bills; check the model provider's data terms. Most duties under India's DPDP Rules start on 13 May 2027, so get a proper review before claiming compliance.
- **Usability:** Works on a phone browser.

---

## Part 3. Technical Specification

### Stack
| Layer | Choice |
| :--- | :--- |
| Web | React, Vite, React Router, TypeScript, Tailwind |
| API | Node.js, Express 5, Zod |
| Database | PostgreSQL, `pg_trgm` |
| Jobs | BullMQ, Redis |
| Images | `sharp`; S3-compatible private storage |
| AI | Vision model behind a provider interface (model choice left open; in Phase 2, compare current low-cost and stronger vision models on the same bills and record accuracy, cost, speed and data terms) |
| Quality | Vitest, Playwright, Docker, GitHub Actions |

No agent framework. Keep one repository with `apps/web`, `apps/api`, `apps/worker`, `packages/shared` (schemas and types), `eval` and `docs`.

### Pipeline
`Upload → hash and store → duplicate check → queue → rotate and resize → extract (one call per page) → validate schema → merge pages → run checks → match products → one batched call for unknown items → review → approve → reports.`

Bill states: `uploaded`, `processing`, `needs_review`, `approved`, `failed`.  
If schema validation or key checks fail, retry once with a stronger model. A bill that is wrong on paper must stay flagged, never "fixed" by the model.

### Extraction Contract
The response holds:
- `supplier`: `{ name, gstin }`
- `bill`: `{ number, date }`
- `items`: `[{ raw_name, quantity, free_quantity, unit, rate, discount, tax_rate, tax_amount, amount, batch, expiry }]`
- `totals`: `{ taxable, cgst, sgst, igst, other, round_off, total }`

Missing values are `null`, never guessed (including `tax_amount`: `null` if not printed). Mark any value calculated by code rather than printed on the bill. Text on the bill is treated as data, never as instructions.

To trace values to the image, request a page number and bounding box per value and test how accurate they are. If the model's boxes are unreliable, add an OCR step that supplies positions.

### Product Matching
1. Normalise text and units (`500 g = 0.5 kg`).
2. Exact match on this shop's saved aliases, per supplier.
3. Trigram similarity, requiring the same pack size. Accept only above a threshold chosen from test data.
4. Send the remaining items to the model in one batch.
5. The user confirms; save the alias.

Box-to-piece conversions are stored per product and confirmed by the user, never assumed.

### Database
| Table | Main columns |
| :--- | :--- |
| `shops` | `id, name, sector` |
| `users` | `id, email, password_hash, must_change_password` |
| `memberships` | `user_id (UNIQUE in v1), shop_id, role` |
| `refresh_tokens` | `id, user_id, token_hash, expires_at, revoked_at` |
| `suppliers` | `id, shop_id, name, gstin, delivery_days` |
| `bills` | `id, shop_id, supplier_id, number, bill_date, taxable, cgst, sgst, igst, other, round_off, total, status` |
| `bill_files` | `id, shop_id, bill_id, page, storage_key, sha256` |
| `line_items` | `id, shop_id, bill_id, product_id, raw_name, quantity, free_quantity, unit, base_quantity, rate, discount, tax_rate, tax_amount, amount, batch, expiry, boxes` (with flags/metadata for code-calculated values) |
| `categories` | `id, shop_id, parent_id, name` |
| `brands` | `id, shop_id, name` |
| `products` | `id, shop_id, category_id, brand_id, name, pack_size, base_unit` |
| `product_aliases` | `id, shop_id, supplier_id, product_id, alias` |
| `corrections` | `id, shop_id, bill_id, field, old_value, new_value, user_id (ON DELETE SET NULL)` |
| `extraction_runs` | `id, shop_id, bill_id, model, prompt_version, tokens, cost, latency, raw_output` |
| `stock_signals` *(v1.1)* | `id, shop_id, product_id, type, created_at` |

- Use `NUMERIC` for money and quantities, never floating point. Do not convert money to JavaScript floating point (`number`); handle money as exact decimal strings or integer paise/arbitrary-precision decimals.
- Make `(shop_id, sha256)` a non-unique index on `bill_files`.
- Raw model output is sensitive and follows the same deletion rules as bills.

### API (under `/v1`)
| Endpoint | Purpose |
| :--- | :--- |
| `POST /auth/signup`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/change-password` | Sessions & first-login password change |
| `GET`, `POST`, `DELETE /members` | Staff |
| `POST /bills`; `GET /bills`, `/bills/:id` | Upload and history |
| `PATCH /bills/:id`; `POST /bills/:id/approve`, `/retry` | Review |
| `DELETE /bills/:id`; `DELETE /account` | Deletion |
| `GET`, `POST`, `PATCH /categories`, `/products` | Catalogue |
| `GET /reports/spend?month=&group_by=` | Spend |
| `GET /exports/bills.csv` | Summary CSV export (filtered bills, owner only) |
| `GET /bills/:id/export.csv` | Per-bill CSV export (details, items, totals, owner only) |
| `GET /exports/items.csv` | All-items CSV export (filtered bills, no repeated bill totals, owner only) |
| `GET /exports/bills.zip` | Separate per-bill CSVs in a ZIP archive (max 100 bills, owner only) |

The web app uses only this API, so the mobile app can reuse it.

---

## Part 4. Design

| Screen | Contents |
| :--- | :--- |
| Sign up and setup | Shop name, sector |
| Home | Month's spend, comparison, bills waiting for review |
| Upload | Camera or file, blur warning, duplicate warning (default cancel), progress |
| Review | Image on one side, all stored fields & totals (`"-"` if missing; read-only when approved; readable item cards on phones), checks, per-bill CSV |
| Bills | Search, date and supplier filters, item count, Summary / All-items / ZIP exports (owner only) |
| Spend | Category → brand → product drill-down |
| Products | Aliases, categories, unit conversions |
| Settings | Staff, export, delete account |

Principles: large touch targets, plain words, colour always paired with an icon or label, clear empty and error states, and no "genuine" or "fake" labels. Suggested style: white background, dark text, one deep green accent, amber for warnings, a font that also covers Devanagari such as Noto Sans.

---

## Part 5. Build Order

About 11 weeks at 15 to 20 hours a week.

| Week | Build | Exit check |
| :--- | :--- | :--- |
| 1 | Shop visits, sample bills, labelling rules | Kirana samples collected |
| 2 | Repo, database, auth, shop isolation | Cross-shop tests pass |
| 3 | Extraction script and evaluation | Baseline accuracy and cost recorded |
| 4 | Upload, storage, queue | A bill is processed end to end |
| 5 | Checks, duplicates, review screen | A user can approve a bill |
| 6 | Product matching and categories | A confirmed alias is reused |
| 7 | History, spend reports, CSV | Totals reconcile |
| 8 | Kirana pilot and fixes | One shop has tried it |
| 9 | Pharmacy | Batch and expiry tested |
| 10 | Hardware | Unit handling tested |
| 11 | Security review, deploy, demo, README | Public demo with sample data only |

If you fall behind, finish kirana well and postpone hardware.

### Working with Claude Code or Antigravity
- Keep `docs/spec.md` as the source of truth.
- Ask for one week's work at a time, with tests, and review each change.
- Keep project rules in the agent's instruction file (`AGENTS.md`): follow the spec, scope every query by shop, never commit secrets or real bills, ask before changing the schema.
- Be able to explain every module yourself. Interviewers will ask.

---

## Part 6. After Version 1

### Product Features
| Release | Adds |
| :--- | :--- |
| 1.1 | Price change alerts, unusual entry warnings |
| 1.2 | Reorder reminders from purchase gaps and quantities, with a "running low" button; needs 3 to 4 purchases |
| 1.3 | Supplier price comparison, expiry reminders |
| 2.0 | Mobile app in React Native with Expo |
| Later | Sales and stock, Tally export, e-invoice QR and GSTR-2B matching, forecasting |

### AI and Engineering Depth for Placements
Pick two or three and do them well:

| Work | What you show | Measure |
| :--- | :--- | :--- |
| Fine-tune a small vision model with LoRA | Training and serving | Accuracy and cost against the baseline |
| Embedding match with `pgvector` | Retrieval | Match accuracy against trigram |
| Model routing | Cost engineering | Cost saved at equal accuracy |
| Calibrated confidence | Statistics | Error rate among auto-accepted fields |
| Learning from corrections | Data pipeline | Improvement on a held-out set, using consented data |
| Regression evaluation in CI | AI quality control | Bad prompt changes caught |
| Ask-your-spend assistant | Tool calling with fixed, read-only, shop-scoped queries | Answer accuracy on a test set |
| Load testing and tracing | Backend scaling | Bills per minute, slowest step |

Suggested first three: regression evaluation, embedding match, then fine-tuning.

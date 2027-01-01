import crypto from "node:crypto";
import {
  PARSER_VERSION,
  PROMPT_VERSION,
  parseExtractionOutput,
  type ExtractionResult,
} from "@pramaan/shared";
import { UnrecoverableError } from "bullmq";
import type pg from "pg";
import { withShopTransaction } from "./db.js";
import {
  GeminiCapExceededError,
  GeminiExtractionError,
  GeminiRateLimitError,
  callGeminiOnRenderedPages,
  isLiveGeminiPermitted,
  redactApiKey,
  verifyAllowlistedBillBytes,
  type SyntheticGeminiGateConfig,
} from "./gemini-gate.js";
import { renderBillFilesToPngPages } from "./media.js";
import type { WorkerStorageProvider } from "./storage.js";

export interface ExtractBillJobData {
  shopId: string;
  billId: string;
}

export interface ProcessResult {
  outcome: "processed" | "reused_duplicate" | "skipped";
  reason?: string;
}

interface BillRow {
  id: string;
  status: string;
  duplicate_of_bill_id: string | null;
}

interface SourceBillTotals {
  supplier_id: string | null;
  number: string | null;
  bill_date: string | null;
  taxable: string | null;
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
  other: string | null;
  round_off: string | null;
  total: string | null;
}

interface SourceLineItem {
  row_index: number;
  raw_name: string;
  quantity: string | null;
  free_quantity: string | null;
  unit: string | null;
  base_quantity: string | null;
  rate: string | null;
  discount: string | null;
  tax_rate: string | null;
  tax_amount: string | null;
  amount: string | null;
  batch: string | null;
  expiry: string | null;
  boxes: unknown;
  metadata: Record<string, unknown>;
}

/**
 * Processes a single bill extraction job in Phase 3 (MOCK ONLY — zero live AI calls).
 * - Never overwrites `needs_review` or `approved` bills.
 * - Handles bills deleted before or during processing.
 * - Reuses earlier extraction when `duplicate_of_bill_id` points to a processed bill.
 * - Replaces `line_items` atomically so retries never create duplicates.
 */
export async function processExtractBillJob(deps: {
  pool: pg.Pool;
  storage: WorkerStorageProvider;
  data: ExtractBillJobData;
  geminiGate?: SyntheticGeminiGateConfig;
}): Promise<ProcessResult> {
  const { pool, storage, data, geminiGate } = deps;
  const { shopId, billId } = data;
  const startedAt = Date.now();
  let activeModel = "mock-phase3";
  let liveModeEntered = false;
  let uploadedRenderedKeys: string[] = [];

  // 1. Claim bill if it is in uploaded/failed/processing
  const claim = await withShopTransaction(pool, shopId, async (client) => {
    const res = await client.query<BillRow>(
      "SELECT id, status, duplicate_of_bill_id FROM bills WHERE id = $1 FOR UPDATE",
      [billId]
    );
    if (res.rowCount === 0) {
      return { kind: "deleted" as const };
    }
    const bill = res.rows[0];
    if (bill.status === "needs_review" || bill.status === "approved") {
      return { kind: "protected" as const, status: bill.status };
    }
    await client.query(
      `UPDATE bills
       SET status = 'processing',
           error_code = NULL,
           error_message = NULL,
           updated_at = now()
       WHERE id = $1`,
      [billId]
    );
    return {
      kind: "claimed" as const,
      duplicateOfBillId: bill.duplicate_of_bill_id,
    };
  });

  if (claim.kind === "deleted") {
    return { outcome: "skipped", reason: "deleted" };
  }
  if (claim.kind === "protected") {
    return { outcome: "skipped", reason: `already_${claim.status}` };
  }

  try {
    // 2. Check duplicate extraction reuse
    if (claim.duplicateOfBillId) {
      const reused = await withShopTransaction(pool, shopId, async (client) => {
        const origRes = await client.query<SourceBillTotals & { status: string }>(
          `SELECT status, supplier_id, number, bill_date::text,
                  taxable::text, cgst::text, sgst::text, igst::text,
                  other::text, round_off::text, total::text
           FROM bills
           WHERE id = $1`,
          [claim.duplicateOfBillId]
        );
        if (
          origRes.rowCount === 0 ||
          (origRes.rows[0].status !== "needs_review" &&
            origRes.rows[0].status !== "approved")
        ) {
          return null;
        }
        const itemsRes = await client.query<SourceLineItem>(
          `SELECT row_index, raw_name, quantity::text, free_quantity::text,
                  unit, base_quantity::text, rate::text, discount::text,
                  tax_rate::text, tax_amount::text, amount::text,
                  batch, expiry::text, boxes, metadata
           FROM line_items
           WHERE bill_id = $1
           ORDER BY row_index ASC`,
          [claim.duplicateOfBillId]
        );
        const runRes = await client.query<{
          model: string;
          raw_output: { isMock?: boolean } | null;
        }>(
          `SELECT model, raw_output
           FROM extraction_runs
           WHERE bill_id = $1 AND status = 'ok'
           ORDER BY created_at DESC
           LIMIT 1`,
          [claim.duplicateOfBillId]
        );
        const sourceRun = runRes.rows[0];
        const sourceIsMock =
          !sourceRun ||
          sourceRun.model === "mock-phase3" ||
          sourceRun.raw_output?.isMock === true;
        return {
          totals: origRes.rows[0],
          items: itemsRes.rows,
          sourceIsMock,
        };
      });

      if (reused) {
        const dupFiles = await withShopTransaction(pool, shopId, async (client) => {
          const res = await client.query<{
            page: number;
            storage_key: string;
            mime_type: string;
          }>(
            "SELECT page, storage_key, mime_type FROM bill_files WHERE bill_id = $1 ORDER BY page ASC",
            [billId]
          );
          return res.rows;
        });

        const dupRendered: Array<{
          page: number;
          storageKey: string;
          width: number;
          height: number;
          sizeBytes: number;
        }> = [];
        if (dupFiles.length > 0) {
          const downloaded: Array<{ mimeType: string; bytes: Buffer }> = [];
          for (const f of dupFiles) {
            downloaded.push({
              mimeType: f.mime_type,
              bytes: await storage.getObject(f.storage_key),
            });
          }
          const pages = await renderBillFilesToPngPages(downloaded);
          const runId = crypto.randomUUID();
          for (const rp of pages) {
            const storageKey = `shops/${shopId}/bills/${billId}/runs/${runId}/rendered-page-${rp.page}.png`;
            await storage.putObject(storageKey, rp.buffer, "image/png");
            dupRendered.push({
              page: rp.page,
              storageKey,
              width: rp.width,
              height: rp.height,
              sizeBytes: rp.sizeBytes,
            });
          }
        }

        const commitReuse = await withShopTransaction(pool, shopId, async (client) => {
          const guard = await client.query<{ status: string }>(
            "SELECT status FROM bills WHERE id = $1 FOR UPDATE",
            [billId]
          );
          if (guard.rowCount === 0) return "deleted_mid_job" as const;
          if (
            guard.rows[0].status !== "uploaded" &&
            guard.rows[0].status !== "processing"
          ) {
            return "protected" as const;
          }

          await client.query("DELETE FROM line_items WHERE bill_id = $1", [billId]);
          await client.query(
            `INSERT INTO pending_file_deletions (shop_id, storage_key)
             SELECT $1, storage_key FROM bill_rendered_pages WHERE bill_id = $2
             ON CONFLICT (storage_key) DO NOTHING`,
            [shopId, billId]
          );
          await client.query("DELETE FROM bill_rendered_pages WHERE bill_id = $1", [
            billId,
          ]);

          for (const ur of dupRendered) {
            await client.query(
              `INSERT INTO bill_rendered_pages (
                 shop_id, bill_id, page, storage_key, mime_type, width, height, size_bytes
               ) VALUES ($1, $2, $3, $4, 'image/png', $5, $6, $7)`,
              [
                shopId,
                billId,
                ur.page,
                ur.storageKey,
                ur.width,
                ur.height,
                ur.sizeBytes,
              ]
            );
          }

          for (const item of reused.items) {
            await client.query(
              `INSERT INTO line_items (
                 shop_id, bill_id, row_index, raw_name, quantity, free_quantity,
                 unit, base_quantity, rate, discount, tax_rate, tax_amount,
                 amount, batch, expiry, boxes, metadata
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10, $11, $12,
                 $13, $14, $15, $16, $17
               )`,
              [
                shopId,
                billId,
                item.row_index,
                item.raw_name,
                item.quantity,
                item.free_quantity,
                item.unit,
                item.base_quantity,
                item.rate,
                item.discount,
                item.tax_rate,
                item.tax_amount,
                item.amount,
                item.batch,
                item.expiry,
                item.boxes ? JSON.stringify(item.boxes) : null,
                JSON.stringify({
                  ...item.metadata,
                  reusedFromBillId: claim.duplicateOfBillId,
                }),
              ]
            );
          }

          await client.query(
            `UPDATE bills
             SET supplier_id = $2,
                 number = $3,
                 bill_date = $4,
                 taxable = $5,
                 cgst = $6,
                 sgst = $7,
                 igst = $8,
                 other = $9,
                 round_off = $10,
                 total = $11,
                 status = 'needs_review',
                 updated_at = now()
             WHERE id = $1 AND status IN ('uploaded', 'processing')`,
            [
              billId,
              reused.totals.supplier_id,
              reused.totals.number,
              reused.totals.bill_date,
              reused.totals.taxable,
              reused.totals.cgst,
              reused.totals.sgst,
              reused.totals.igst,
              reused.totals.other,
              reused.totals.round_off,
              reused.totals.total,
            ]
          );

          await client.query(
            `INSERT INTO extraction_runs (
               shop_id, bill_id, model, prompt_version, parser_version,
               latency_ms, raw_output, status
             ) VALUES ($1, $2, 'reuse-duplicate', 'none', 'none', $3, $4, 'ok')`,
            [
              shopId,
              billId,
              Date.now() - startedAt,
              JSON.stringify({
                isMock: reused.sourceIsMock,
                reusedFromBillId: claim.duplicateOfBillId,
              }),
            ]
          );

          return "ok" as const;
        });

        if (commitReuse !== "ok") {
          await storage
            .deleteObjects(dupRendered.map((r) => r.storageKey))
            .catch(() => undefined);
          return { outcome: "skipped", reason: commitReuse };
        }
        return { outcome: "reused_duplicate" };
      }
    }

    // 3. Load bill_files and verify stored objects (Phase 3 MOCK ONLY extraction)
    const files = await withShopTransaction(pool, shopId, async (client) => {
      const res = await client.query<{
        page: number;
        storage_key: string;
        mime_type: string;
      }>(
        "SELECT page, storage_key, mime_type FROM bill_files WHERE bill_id = $1 ORDER BY page ASC",
        [billId]
      );
      return res.rows;
    });

    if (files.length === 0) {
      // Bill may have been deleted mid-job before commit
      const stillExists = await withShopTransaction(pool, shopId, async (client) => {
        const res = await client.query("SELECT 1 FROM bills WHERE id = $1", [billId]);
        return (res.rowCount ?? 0) > 0;
      });
      if (!stillExists) {
        return { outcome: "skipped", reason: "deleted_mid_job" };
      }
      throw new Error("No bill_files found for bill");
    }

    const downloadedFiles: Array<{ mimeType: string; bytes: Buffer }> = [];
    for (const file of files) {
      const bytes = await storage.getObject(file.storage_key);
      downloadedFiles.push({ mimeType: file.mime_type, bytes });
    }

    const renderedPages = await renderBillFilesToPngPages(downloadedFiles);
    const uploadedRendered: Array<{
      page: number;
      storageKey: string;
      width: number;
      height: number;
      sizeBytes: number;
    }> = [];

    const runId = crypto.randomUUID();
    for (const rp of renderedPages) {
      const storageKey = `shops/${shopId}/bills/${billId}/runs/${runId}/rendered-page-${rp.page}.png`;
      await storage.putObject(storageKey, rp.buffer, "image/png");
      uploadedRendered.push({
        page: rp.page,
        storageKey,
        width: rp.width,
        height: rp.height,
        sizeBytes: rp.sizeBytes,
      });
    }
    uploadedRenderedKeys = uploadedRendered.map((r) => r.storageKey);

    // 4. Synthetic-only Gemini gate:
    //    - NODE_ENV=production NEVER allows live calls.
    //    - EVERY downloaded file's SHA-256 must match SYNTHETIC_ALLOWLIST.
    //    - Only PNG pages rendered from those verified bytes are sent.
    //    - Failures / 429 / cap exceeded mark the bill failed (no mock fallback, no auto-retry).
    const allowCheck = verifyAllowlistedBillBytes(downloadedFiles);
    if (allowCheck.allAllowlisted && isLiveGeminiPermitted(geminiGate)) {
      activeModel = geminiGate.model;
      liveModeEntered = true;

      const fileHashesJson = JSON.stringify(allowCheck.fileHashes);
      const cachedRun = await withShopTransaction(pool, shopId, async (client) => {
        const res = await client.query<{
          id: string;
          raw_output: { extracted?: ExtractionResult; rawText?: string } | null;
        }>(
          `SELECT id, raw_output
           FROM extraction_runs
           WHERE status = 'ok'
             AND model = $1
             AND prompt_version = $2
             AND raw_output->>'isMock' = 'false'
             AND raw_output->'fileHashes' = $4::jsonb
           ORDER BY (parser_version = $3) DESC, created_at DESC
           LIMIT 1`,
          [geminiGate.model, PROMPT_VERSION, PARSER_VERSION, fileHashesJson]
        );
        return res.rows[0] ?? null;
      });

      let extracted: ExtractionResult | null = null;
      let rawTextToSave: string | null = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let costUsd = 0;
      let reusedFromRunId: string | null = null;

      if (cachedRun?.raw_output) {
        const candidateRawText =
          typeof cachedRun.raw_output.rawText === "string"
            ? cachedRun.raw_output.rawText
            : cachedRun.raw_output.extracted
              ? JSON.stringify(cachedRun.raw_output.extracted)
              : null;

        if (candidateRawText !== null) {
          const reparsed = parseExtractionOutput(candidateRawText);
          if (reparsed.ok) {
            extracted = reparsed.data;
            rawTextToSave =
              typeof cachedRun.raw_output.rawText === "string"
                ? cachedRun.raw_output.rawText
                : null;
            reusedFromRunId = cachedRun.id;
          }
        }
      }

      if (!extracted) {
        const capCheck = await geminiGate.limiter.tryConsume(
          geminiGate.dailyCallCap
        );
        if (!capCheck.allowed) {
          throw new GeminiCapExceededError(capCheck.used, capCheck.cap);
        }

        const liveResult = await callGeminiOnRenderedPages({
          nodeEnv: geminiGate.nodeEnv,
          apiKey: geminiGate.apiKey,
          model: geminiGate.model,
          renderedPages,
          timeoutMs: geminiGate.timeoutMs,
          fetchFn: geminiGate.fetchFn,
        });
        extracted = liveResult.data;
        rawTextToSave = liveResult.rawText;
        inputTokens = liveResult.inputTokens;
        outputTokens = liveResult.outputTokens;
        costUsd = liveResult.costUsd;
      }

      const commitLive = await withShopTransaction(pool, shopId, async (client) => {
        const guard = await client.query<{ status: string }>(
          "SELECT status FROM bills WHERE id = $1 FOR UPDATE",
          [billId]
        );
        if (guard.rowCount === 0) return "deleted_mid_job" as const;
        if (
          guard.rows[0].status !== "uploaded" &&
          guard.rows[0].status !== "processing"
        ) {
          return "protected" as const;
        }

        await client.query("DELETE FROM line_items WHERE bill_id = $1", [billId]);
        await client.query(
          `INSERT INTO pending_file_deletions (shop_id, storage_key)
           SELECT $1, storage_key FROM bill_rendered_pages WHERE bill_id = $2
           ON CONFLICT (storage_key) DO NOTHING`,
          [shopId, billId]
        );
        await client.query("DELETE FROM bill_rendered_pages WHERE bill_id = $1", [
          billId,
        ]);

        for (const ur of uploadedRendered) {
          await client.query(
            `INSERT INTO bill_rendered_pages (
               shop_id, bill_id, page, storage_key, mime_type, width, height, size_bytes
             ) VALUES ($1, $2, $3, $4, 'image/png', $5, $6, $7)`,
            [
              shopId,
              billId,
              ur.page,
              ur.storageKey,
              ur.width,
              ur.height,
              ur.sizeBytes,
            ]
          );
        }

        let supplierId: string | null = null;
        const supName = extracted.supplier.name?.trim();
        if (supName) {
          const existingSup = await client.query<{ id: string }>(
            `SELECT id FROM suppliers
             WHERE LOWER(TRIM(name)) = LOWER($1)
             LIMIT 1`,
            [supName]
          );
          if (existingSup.rows[0]) {
            supplierId = existingSup.rows[0].id;
          } else {
            const insSup = await client.query<{ id: string }>(
              `INSERT INTO suppliers (shop_id, name, gstin)
               VALUES ($1, $2, $3)
               RETURNING id`,
              [shopId, supName, extracted.supplier.gstin ?? null]
            );
            supplierId = insSup.rows[0].id;
          }
        }

        for (let idx = 0; idx < extracted.items.length; idx++) {
          const item = extracted.items[idx];
          await client.query(
            `INSERT INTO line_items (
               shop_id, bill_id, row_index, raw_name, quantity, free_quantity,
               unit, rate, discount, tax_rate, tax_amount, amount,
               batch, expiry, boxes, metadata
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10, $11, $12,
               $13, $14, $15, $16
             )`,
            [
              shopId,
              billId,
              idx,
              item.raw_name,
              item.quantity,
              item.free_quantity,
              item.unit,
              item.rate,
              item.discount,
              item.tax_rate,
              item.tax_amount,
              item.amount,
              item.batch,
              item.expiry,
              item.bbox ? JSON.stringify(item.bbox) : null,
              JSON.stringify({
                isMock: false,
                isSyntheticAllowlisted: true,
                fixtureIds: allowCheck.fixtureIds,
                reusedFromRunId,
              }),
            ]
          );
        }

        await client.query(
          `UPDATE bills
           SET supplier_id = $2,
               number = $3,
               bill_date = $4,
               taxable = $5,
               cgst = $6,
               sgst = $7,
               igst = $8,
               other = $9,
               round_off = $10,
               total = $11,
               status = 'needs_review',
               updated_at = now()
           WHERE id = $1 AND status IN ('uploaded', 'processing')`,
          [
            billId,
            supplierId,
            extracted.bill.number,
            extracted.bill.date,
            extracted.totals.taxable,
            extracted.totals.cgst,
            extracted.totals.sgst,
            extracted.totals.igst,
            extracted.totals.other,
            extracted.totals.round_off,
            extracted.totals.total,
          ]
        );

        await client.query(
          `INSERT INTO extraction_runs (
             shop_id, bill_id, model, prompt_version, parser_version,
             input_tokens, output_tokens, cost_usd, latency_ms, raw_output, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'ok')`,
          [
            shopId,
            billId,
            geminiGate.model,
            PROMPT_VERSION,
            PARSER_VERSION,
            inputTokens,
            outputTokens,
            costUsd.toFixed(6),
            Date.now() - startedAt,
            JSON.stringify({
              isMock: false,
              isSyntheticAllowlisted: true,
              fileHashes: allowCheck.fileHashes,
              fixtureIds: allowCheck.fixtureIds,
              reusedFromRunId,
              ...(rawTextToSave !== null ? { rawText: rawTextToSave } : {}),
              extracted,
            }),
          ]
        );

        return "ok" as const;
      });

      if (commitLive !== "ok") {
        await storage.deleteObjects(uploadedRenderedKeys).catch(() => undefined);
        return { outcome: "skipped", reason: commitLive };
      }
      return { outcome: "processed" };
    }

    // 5. Commit MOCK extraction + derived pages atomically with status guard + delete guard
    const mockRawOutput = {
      isMock: true,
      warning: "MOCK EXTRACTION (Phase 3/4) — do not treat as real bill data",
      pageCount: files.length,
      renderedPageCount: uploadedRendered.length,
    };

    const commitMock = await withShopTransaction(pool, shopId, async (client) => {
      const guard = await client.query<{ status: string }>(
        "SELECT status FROM bills WHERE id = $1 FOR UPDATE",
        [billId]
      );
      if (guard.rowCount === 0) {
        return "deleted_mid_job" as const;
      }
      if (
        guard.rows[0].status !== "uploaded" &&
        guard.rows[0].status !== "processing"
      ) {
        return "protected" as const;
      }

      // Replace line_items and bill_rendered_pages so retries never create duplicates
      await client.query("DELETE FROM line_items WHERE bill_id = $1", [billId]);
      await client.query(
        `INSERT INTO pending_file_deletions (shop_id, storage_key)
         SELECT $1, storage_key FROM bill_rendered_pages WHERE bill_id = $2
         ON CONFLICT (storage_key) DO NOTHING`,
        [shopId, billId]
      );
      await client.query("DELETE FROM bill_rendered_pages WHERE bill_id = $1", [
        billId,
      ]);

      for (const ur of uploadedRendered) {
        await client.query(
          `INSERT INTO bill_rendered_pages (
             shop_id, bill_id, page, storage_key, mime_type, width, height, size_bytes
           ) VALUES ($1, $2, $3, $4, 'image/png', $5, $6, $7)`,
          [
            shopId,
            billId,
            ur.page,
            ur.storageKey,
            ur.width,
            ur.height,
            ur.sizeBytes,
          ]
        );
      }

      await client.query(
        `INSERT INTO line_items (
           shop_id, bill_id, row_index, raw_name, quantity, unit,
           rate, tax_rate, tax_amount, amount, boxes, metadata
         ) VALUES (
           $1, $2, 0, '[MOCK] Sample Kirana Item', 1, 'pcs',
           100.00, 5.00, 5.00, 105.00, $3, $4
         )`,
        [
          shopId,
          billId,
          JSON.stringify({ page: 1, box: [100, 200, 500, 250] }),
          JSON.stringify({
            isMock: true,
            warning: "MOCK EXTRACTION (Phase 3) — never show as real data",
          }),
        ]
      );

      await client.query(
        `UPDATE bills
         SET number = COALESCE(number, 'MOCK-001'),
             taxable = 100.00,
             cgst = 2.50,
             sgst = 2.50,
             igst = 0.00,
             other = 0.00,
             round_off = 0.00,
             total = 105.00,
             status = 'needs_review',
             updated_at = now()
         WHERE id = $1 AND status IN ('uploaded', 'processing')`,
        [billId]
      );

      await client.query(
        `INSERT INTO extraction_runs (
           shop_id, bill_id, model, prompt_version, parser_version,
           latency_ms, raw_output, status
         ) VALUES ($1, $2, 'mock-phase3', 'mock-v1', 'mock-v1', $3, $4, 'ok')`,
        [shopId, billId, Date.now() - startedAt, JSON.stringify(mockRawOutput)]
      );

      return "ok" as const;
    });

    if (commitMock !== "ok") {
      await storage
        .deleteObjects(uploadedRendered.map((r) => r.storageKey))
        .catch(() => undefined);
      return { outcome: "skipped", reason: commitMock };
    }
    return { outcome: "processed" };
  } catch (err) {
    if (uploadedRenderedKeys.length > 0) {
      await storage.deleteObjects(uploadedRenderedKeys).catch(() => undefined);
    }

    const rawMessage = err instanceof Error ? err.message : String(err);
    const safeMessage = redactApiKey(rawMessage, geminiGate?.apiKey).slice(0, 500);
    const errorCode =
      err instanceof GeminiRateLimitError
        ? err.errorCode
        : err instanceof GeminiCapExceededError
          ? err.errorCode
          : "EXTRACTION_FAILED";

    await withShopTransaction(pool, shopId, async (client) => {
      const upd = await client.query(
        `UPDATE bills
         SET status = 'failed',
             error_code = $2,
             error_message = $3,
             updated_at = now()
         WHERE id = $1 AND status IN ('uploaded', 'processing')`,
        [billId, errorCode, safeMessage]
      );
      if ((upd.rowCount ?? 0) > 0) {
        await client.query(
          `INSERT INTO extraction_runs (
             shop_id, bill_id, model, prompt_version, parser_version,
             latency_ms, status, error
           ) VALUES ($1, $2, $3, $4, $5, $6, 'failed', $7)`,
          [
            shopId,
            billId,
            activeModel,
            activeModel === "mock-phase3" ? "mock-v1" : PROMPT_VERSION,
            activeModel === "mock-phase3" ? "mock-v1" : PARSER_VERSION,
            Date.now() - startedAt,
            safeMessage,
          ]
        );
      }
    }).catch(() => undefined);

    if (
      liveModeEntered ||
      err instanceof GeminiRateLimitError ||
      err instanceof GeminiCapExceededError ||
      err instanceof GeminiExtractionError
    ) {
      throw new UnrecoverableError(safeMessage);
    }
    throw err;
  }
}

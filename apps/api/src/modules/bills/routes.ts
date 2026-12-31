import crypto from "node:crypto";
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import type pg from "pg";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import { withShopTransaction } from "../../db/pool.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import type { StorageProvider } from "../../storage/provider.js";
import {
  buildSingleBillCsv,
  makeSafeBillCsvFilename,
  type ExportBillRow,
  type ExportLineItemRow,
} from "../reports/exports.js";
import type { ExportRateLimitOptions } from "../reports/routes.js";
import {
  FileValidationError,
  MAX_BILL_BYTES,
  MAX_BILL_PAGES,
  validateBillUpload,
  type DetectedMimeType,
} from "./file-validation.js";
import type { BillJobQueue } from "./queue.js";
import {
  ApproveBillSchema,
  PatchBillSchema,
  collectLineItemCorrections,
  computeChecksForBill,
  isBillMockFromRuns,
  isSyntheticDemoFromRuns,
  loadPossibleDuplicates,
  resolveLineItemForPatch,
  resolveOrCreateSupplier,
  sameFieldValue,
  sameTimestamp,
  type BillDetailRow,
  type ExtractionRunRow,
  type LineItemRow,
} from "./review-service.js";
import type { Sector } from "@pramaan/shared";
import {
  computeBaseQuantity,
  extractPackFromName,
  normalizeItemText,
  normalizeUnitAndSize,
} from "@pramaan/shared";
import { matchBillLineItems } from "../catalogue/matching.js";
import { BillFilterQuerySchema, buildBillFilterWhere } from "./filters.js";

const UuidParamSchema = z.string().uuid();

const ListBillsQuerySchema = BillFilterQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export interface BillsRateLimitOptions {
  windowMs?: number;
  maxAttempts?: number;
}

export interface BillsRouterDeps {
  pool: pg.Pool;
  config: AppConfig;
  storage: StorageProvider;
  jobQueue: BillJobQueue;
  uploadRateLimit?: BillsRateLimitOptions;
  exportRateLimit?: ExportRateLimitOptions;
}

function extensionForMime(mime: DetectedMimeType): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  return "pdf";
}

class TotalUploadLimitError extends Error {
  readonly statusCode = 413;
  readonly code = "FILE_TOO_LARGE";
  constructor() {
    super(`Total upload size exceeds ${MAX_BILL_BYTES / (1024 * 1024)} MB limit`);
  }
}

/**
 * Custom multer storage engine that tracks total bytes across all files in a request
 * while chunks arrive, aborting immediately when the 10 MB total limit is exceeded.
 */
function createTotalLimitMemoryStorage(): multer.StorageEngine {
  const totals = new WeakMap<Request, number>();
  return {
    _handleFile(req, file, cb) {
      const chunks: Buffer[] = [];
      let failed = false;

      file.stream.on("data", (chunk: Buffer) => {
        if (failed) return;
        const nextTotal = (totals.get(req) ?? 0) + chunk.length;
        if (nextTotal > MAX_BILL_BYTES) {
          failed = true;
          chunks.length = 0;
          file.stream.destroy();
          cb(new TotalUploadLimitError());
          return;
        }
        totals.set(req, nextTotal);
        chunks.push(chunk);
      });

      file.stream.on("end", () => {
        if (failed) return;
        const buffer = Buffer.concat(chunks);
        cb(null, { buffer, size: buffer.length });
      });

      file.stream.on("error", (err) => {
        if (failed) return;
        failed = true;
        chunks.length = 0;
        cb(err);
      });
    },
    _removeFile(_req, file, cb) {
      (file as { buffer?: Buffer }).buffer = undefined;
      cb(null);
    },
  };
}

/**
 * Router for bill upload, listing, detail (with signed URLs), and deletion.
 * All queries run inside `withShopTransaction` so PostgreSQL RLS scopes every row by shop.
 */
export function createBillsRouter(deps: BillsRouterDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.pool, deps.config.jwtAccessSecret);
  const ownerOnly = requireRole("owner");

  const uploadLimiter = rateLimit({
    windowMs: deps.uploadRateLimit?.windowMs ?? 15 * 60 * 1000,
    max: deps.uploadRateLimit?.maxAttempts ?? 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.auth?.userId ?? req.ip ?? "unknown",
    message: { error: "Too many uploads, please try again later" },
  });

  const exportLimiter = rateLimit({
    windowMs: deps.exportRateLimit?.windowMs ?? 15 * 60 * 1000,
    max: deps.exportRateLimit?.maxAttempts ?? 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => req.auth?.userId ?? req.ip ?? "unknown",
    message: { error: "Too many export requests, please try again later" },
  });

  const uploadMiddleware = multer({
    storage: createTotalLimitMemoryStorage(),
    limits: {
      fileSize: MAX_BILL_BYTES,
      files: MAX_BILL_PAGES,
      fields: 5,
      parts: MAX_BILL_PAGES + 5,
      fieldSize: 64 * 1024,
    },
  }).array("files", MAX_BILL_PAGES);

  function handleUploadMulter(req: Request, res: Response, next: NextFunction): void {
    const contentLength = Number(req.headers["content-length"]);
    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_BILL_BYTES + 128 * 1024
    ) {
      res.status(413).json({
        error: "FILE_TOO_LARGE",
        message: "Total upload size exceeds 10 MB limit",
      });
      return;
    }

    uploadMiddleware(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof TotalUploadLimitError) {
        res.status(413).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          res.status(413).json({
            error: "FILE_TOO_LARGE",
            message: "Uploaded file exceeds 10 MB limit",
          });
          return;
        }
        res.status(400).json({
          error: "UPLOAD_ERROR",
          message: err.message,
        });
        return;
      }
      next(err);
    });
  }

  /**
   * POST /v1/bills
   * Validates files by magic bytes, dimensions, PDF integrity, and blur,
   * checks for duplicate sha256 within the shop, stores files privately,
   * records the bill atomically, and enqueues an extraction job.
   */
  router.post(
    "/",
    auth,
    uploadLimiter,
    handleUploadMulter,
    async (req: Request, res: Response) => {
      const { shopId, userId } = req.auth!;
      const rawFiles = (req.files as Express.Multer.File[] | undefined) ?? [];

      let validated;
      try {
        validated = await validateBillUpload(rawFiles);
      } catch (err) {
        if (err instanceof FileValidationError) {
          res.status(err.statusCode).json({ error: err.code, message: err.message });
          return;
        }
        throw err;
      }

      const confirmDuplicate =
        req.body?.confirmDuplicate === "true" ||
        req.query?.confirmDuplicate === "true";

      const hashes = validated.files.map((f) => f.sha256);
      const existingDupId = await withShopTransaction(
        deps.pool,
        shopId,
        async (client) => {
          const dup = await client.query<{ bill_id: string }>(
            `SELECT bill_id
             FROM bill_files
             WHERE shop_id = $1 AND sha256 = ANY($2::text[])
             ORDER BY created_at DESC
             LIMIT 1`,
            [shopId, hashes]
          );
          return dup.rows[0]?.bill_id ?? null;
        }
      );

      if (existingDupId && !confirmDuplicate) {
        res.status(409).json({
          error: "DUPLICATE_FILE",
          message:
            "An identical file has already been uploaded for this shop. Confirm to keep it.",
          existingBillId: existingDupId,
          blurWarning: validated.blurWarning,
        });
        return;
      }

      const billId = crypto.randomUUID();
      const plannedFiles = validated.files.map((f) => ({
        ...f,
        storageKey: `shops/${shopId}/bills/${billId}/page-${f.page}.${extensionForMime(f.mimeType)}`,
      }));

      const uploadedKeys: string[] = [];
      try {
        for (const f of plannedFiles) {
          await deps.storage.putObject(f.storageKey, f.buffer, f.mimeType);
          uploadedKeys.push(f.storageKey);
        }

        await withShopTransaction(deps.pool, shopId, async (client) => {
          await client.query(
            `INSERT INTO bills (id, shop_id, status, blur_warning, duplicate_of_bill_id, created_by)
             VALUES ($1, $2, 'uploaded', $3, $4, $5)`,
            [billId, shopId, validated.blurWarning, existingDupId, userId]
          );
          for (const f of plannedFiles) {
            await client.query(
              `INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [
                shopId,
                billId,
                f.page,
                f.storageKey,
                f.mimeType,
                f.sizeBytes,
                f.sha256,
              ]
            );
          }
        });

        await deps.jobQueue.enqueueExtractBill({ shopId, billId });
      } catch (err) {
        // Compensate so a failed upload leaves zero orphaned S3 objects or DB records
        await withShopTransaction(deps.pool, shopId, async (client) => {
          await client.query("DELETE FROM bills WHERE id = $1", [billId]);
        }).catch((dbErr) => {
          console.error(
            "Failed to delete bill record during upload rollback:",
            dbErr instanceof Error ? dbErr.message : dbErr
          );
        });

        if (uploadedKeys.length > 0) {
          try {
            await deps.storage.deleteObjects(uploadedKeys);
          } catch (cleanupErr) {
            console.error(
              "Failed to delete S3 objects during upload rollback; queueing in pending_file_deletions:",
              cleanupErr instanceof Error ? cleanupErr.message : cleanupErr
            );
            await withShopTransaction(deps.pool, shopId, async (client) => {
              for (const key of uploadedKeys) {
                await client.query(
                  `INSERT INTO pending_file_deletions (shop_id, storage_key)
                   VALUES ($1, $2)
                   ON CONFLICT (storage_key) DO NOTHING`,
                  [shopId, key]
                );
              }
            }).catch((queueErr) => {
              console.error(
                "Failed to queue pending_file_deletions during rollback:",
                queueErr instanceof Error ? queueErr.message : queueErr
              );
            });
          }
        }

        console.error(
          "Bill upload failed and was rolled back:",
          err instanceof Error ? err.message : err
        );
        res.status(500).json({ error: "Failed to store or queue bill upload" });
        return;
      }

      res.status(201).json({
        bill: {
          id: billId,
          status: "uploaded",
          blurWarning: validated.blurWarning,
          duplicateOfBillId: existingDupId,
          pages: validated.totalPages,
          totalBytes: validated.totalBytes,
        },
      });
    }
  );

  /**
   * GET /v1/bills
   * Lists paginated bills for the authenticated user's shop with search, date,
   * supplier, and status filters plus signed original image URLs.
   */
  router.get("/", auth, async (req: Request, res: Response) => {
    const parsed = ListBillsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query parameters" });
      return;
    }

    const { shopId } = req.auth!;
    const { limit, offset, ...filters } = parsed.data;
    const { whereSql, values } = buildBillFilterWhere(filters);

    const { rows, total } = await withShopTransaction(deps.pool, shopId, async (client) => {
      const countRes = await client.query<{ total: string }>(
        `SELECT count(*)::text AS total
         FROM bills b
         LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
         ${whereSql}`,
        values
      );
      const totalCount = Number(countRes.rows[0]?.total ?? "0");

      const limitIdx = values.length + 1;
      const offsetIdx = values.length + 2;
      const result = await client.query<{
        id: string;
        supplier_id: string | null;
        supplier_name: string | null;
        number: string | null;
        bill_date: string | null;
        taxable: string | null;
        cgst: string | null;
        sgst: string | null;
        igst: string | null;
        other: string | null;
        round_off: string | null;
        total: string | null;
        status: string;
        blur_warning: boolean;
        duplicate_of_bill_id: string | null;
        error_code: string | null;
        error_message: string | null;
        created_at: string;
        updated_at: string;
        is_mock: boolean;
        is_synthetic_demo: boolean;
        item_count: number;
        first_storage_key: string | null;
        first_mime_type: string | null;
      }>(
        `SELECT b.id, b.supplier_id, s.name AS supplier_name,
                b.number, b.bill_date::text,
                b.taxable::text, b.cgst::text, b.sgst::text, b.igst::text,
                b.other::text, b.round_off::text, b.total::text,
                b.status, b.blur_warning,
                b.duplicate_of_bill_id, b.error_code, b.error_message,
                b.created_at::text, b.updated_at::text,
                EXISTS (
                  SELECT 1 FROM extraction_runs er
                  WHERE er.bill_id = b.id
                    AND er.status = 'ok'
                    AND (er.model = 'mock-phase3' OR (er.raw_output->>'isMock')::boolean = true)
                ) AS is_mock,
                EXISTS (
                  SELECT 1 FROM extraction_runs er
                  WHERE er.bill_id = b.id
                    AND er.status = 'ok'
                    AND COALESCE((er.raw_output->>'isMock')::boolean, false) = false
                    AND (er.raw_output->>'isSyntheticAllowlisted')::boolean = true
                ) AS is_synthetic_demo,
                (
                  SELECT count(*)::int
                  FROM line_items li
                  WHERE li.bill_id = b.id
                ) AS item_count,
                (
                  SELECT bf.storage_key
                  FROM bill_files bf
                  WHERE bf.bill_id = b.id
                  ORDER BY bf.page ASC
                  LIMIT 1
                ) AS first_storage_key,
                (
                  SELECT bf.mime_type
                  FROM bill_files bf
                  WHERE bf.bill_id = b.id
                  ORDER BY bf.page ASC
                  LIMIT 1
                ) AS first_mime_type
         FROM bills b
         LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
         ${whereSql}
         ORDER BY b.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...values, limit, offset]
      );
      return { rows: result.rows, total: totalCount };
    });

    const bills = await Promise.all(
      rows.map(async ({ first_storage_key, first_mime_type, ...rest }) => ({
        ...rest,
        original_image_url: first_storage_key
          ? await deps.storage.getSignedReadUrl(first_storage_key, 300, {
              contentType: first_mime_type ?? undefined,
              disposition: "inline",
            })
          : null,
      }))
    );

    res.json({
      bills,
      pagination: { total, limit, offset },
    });
  });

  /**
   * GET /v1/bills/:id
   * Returns a single bill, its files (with short-lived signed URLs), line items, and extraction runs.
   */
  router.get("/:id", auth, async (req: Request, res: Response) => {
    const idParsed = UuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: "Invalid bill id" });
      return;
    }

    const billId = idParsed.data;
    const { shopId } = req.auth!;

    const detail = await withShopTransaction(deps.pool, shopId, async (client) => {
      const shopRes = await client.query<{ sector: Sector }>(
        "SELECT sector FROM shops WHERE id = $1",
        [shopId]
      );
      const sector = shopRes.rows[0]?.sector ?? "kirana";

      const billRes = await client.query<BillDetailRow>(
        `SELECT b.id, b.shop_id, b.supplier_id,
                s.name AS supplier_name, s.gstin AS supplier_gstin,
                b.number, b.bill_date::text,
                b.taxable::text, b.cgst::text, b.sgst::text, b.igst::text,
                b.other::text, b.round_off::text, b.total::text,
                b.status, b.blur_warning, b.duplicate_of_bill_id,
                b.error_code, b.error_message, b.created_by,
                b.approved_by, b.approved_at::text,
                b.created_at::text, b.updated_at::text
         FROM bills b
         LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
         WHERE b.id = $1`,
        [billId]
      );
      if (billRes.rowCount === 0) return null;
      const bill = billRes.rows[0];

      const filesRes = await client.query<{
        id: string;
        page: number;
        storage_key: string;
        mime_type: string;
        size_bytes: number;
        sha256: string;
        created_at: string;
      }>(
        `SELECT id, page, storage_key, mime_type, size_bytes, sha256, created_at
         FROM bill_files
         WHERE bill_id = $1
         ORDER BY page ASC`,
        [billId]
      );

      const itemsRes = await client.query<
        LineItemRow & {
          product_name: string | null;
          category_id: string | null;
          category_name: string;
          brand_name: string | null;
        }
      >(
        `SELECT li.id, li.row_index, li.product_id, li.raw_name,
                li.quantity::text, li.free_quantity::text, li.unit, li.base_quantity::text,
                li.rate::text, li.discount::text, li.tax_rate::text, li.tax_amount::text,
                li.amount::text, li.batch, li.expiry::text, li.boxes, li.metadata,
                p.name AS product_name,
                p.category_id,
                COALESCE(c.name, 'Uncategorised') AS category_name,
                b.name AS brand_name,
                COALESCE(p.base_unit, li.metadata->>'normalizedBaseUnit') AS base_unit
         FROM line_items li
         LEFT JOIN products p ON p.id = li.product_id AND p.shop_id = li.shop_id
         LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
         LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
         WHERE li.bill_id = $1
         ORDER BY li.row_index ASC`,
        [billId]
      );

      const runsRes = await client.query<ExtractionRunRow>(
        `SELECT id, model, prompt_version, parser_version, input_tokens,
                output_tokens, cost_usd::text, latency_ms, raw_output, status, error, created_at::text
         FROM extraction_runs
         WHERE bill_id = $1
         ORDER BY created_at DESC`,
        [billId]
      );

      const renderedRes = await client.query<{
        id: string;
        page: number;
        storage_key: string;
        mime_type: string;
        width: number;
        height: number;
        size_bytes: number;
        created_at: string;
      }>(
        `SELECT id, page, storage_key, mime_type, width, height, size_bytes, created_at
         FROM bill_rendered_pages
         WHERE bill_id = $1
         ORDER BY page ASC`,
        [billId]
      );

      const checksSummary = computeChecksForBill(sector, bill, itemsRes.rows);
      const possibleDuplicates = await loadPossibleDuplicates(client, bill);
      const isMock = isBillMockFromRuns(runsRes.rows);
      const isSyntheticDemo = isSyntheticDemoFromRuns(runsRes.rows);

      return {
        bill,
        files: filesRes.rows,
        renderedPages: renderedRes.rows,
        lineItems: itemsRes.rows,
        extractionRuns: runsRes.rows,
        checksSummary,
        possibleDuplicates,
        isMock,
        isSyntheticDemo,
      };
    });

    if (!detail) {
      res.status(404).json({ error: "Bill not found" });
      return;
    }

    const filesWithUrls = await Promise.all(
      detail.files.map(async (f) => ({
        id: f.id,
        page: f.page,
        mimeType: f.mime_type,
        sizeBytes: f.size_bytes,
        sha256: f.sha256,
        createdAt: f.created_at,
        signedUrl: await deps.storage.getSignedReadUrl(f.storage_key, 300, {
          contentType: f.mime_type,
          disposition: "inline",
          filename: `bill-file-${f.page}.${extensionForMime(f.mime_type as DetectedMimeType)}`,
        }),
      }))
    );

    const renderedPagesWithUrls = await Promise.all(
      detail.renderedPages.map(async (rp) => ({
        id: rp.id,
        page: rp.page,
        mimeType: rp.mime_type,
        width: rp.width,
        height: rp.height,
        sizeBytes: rp.size_bytes,
        createdAt: rp.created_at,
        signedUrl: await deps.storage.getSignedReadUrl(rp.storage_key, 300, {
          contentType: rp.mime_type,
          disposition: "inline",
          filename: `bill-page-${rp.page}.png`,
        }),
      }))
    );

    res.json({
      bill: detail.bill,
      files: filesWithUrls,
      renderedPages: renderedPagesWithUrls,
      lineItems: detail.lineItems,
      extractionRuns: detail.extractionRuns,
      checksSummary: detail.checksSummary,
      possibleDuplicates: detail.possibleDuplicates,
      isMock: detail.isMock,
      isSyntheticDemo: detail.isSyntheticDemo,
    });
  });

  /**
   * GET /v1/bills/:id/export.csv
   * Owner only. Downloads one CSV containing bill details, line items table, and totals.
   */
  router.get(
    "/:id/export.csv",
    auth,
    ownerOnly,
    exportLimiter,
    async (req: Request, res: Response) => {
      const idParsed = UuidParamSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        res.status(400).json({ error: "Invalid bill id" });
        return;
      }

      const billId = idParsed.data;
      const { shopId } = req.auth!;

      const result = await withShopTransaction(deps.pool, shopId, async (client) => {
        const billRes = await client.query<ExportBillRow>(
          `SELECT b.id,
                  b.number,
                  b.bill_date::text,
                  s.name AS supplier_name,
                  s.gstin AS supplier_gstin,
                  b.status,
                  b.taxable::text,
                  b.cgst::text,
                  b.sgst::text,
                  b.igst::text,
                  b.other::text,
                  b.round_off::text,
                  b.total::text,
                  EXISTS (
                    SELECT 1 FROM extraction_runs er
                    WHERE er.bill_id = b.id
                      AND er.status = 'ok'
                      AND (er.model = 'mock-phase3' OR (er.raw_output->>'isMock')::boolean = true)
                  ) AS is_mock,
                  EXISTS (
                    SELECT 1 FROM extraction_runs er
                    WHERE er.bill_id = b.id
                      AND er.status = 'ok'
                      AND COALESCE((er.raw_output->>'isMock')::boolean, false) = false
                      AND (er.raw_output->>'isSyntheticAllowlisted')::boolean = true
                  ) AS is_synthetic_demo
           FROM bills b
           LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
           WHERE b.id = $1`,
          [billId]
        );
        if (billRes.rowCount === 0) return null;

        const itemsRes = await client.query<ExportLineItemRow>(
          `SELECT li.bill_id,
                  li.row_index,
                  li.raw_name,
                  li.quantity::text,
                  li.free_quantity::text,
                  li.unit,
                  li.base_quantity::text,
                  li.rate::text,
                  li.discount::text,
                  li.tax_rate::text,
                  li.tax_amount::text,
                  li.amount::text,
                  li.batch,
                  li.expiry::text,
                  p.name AS product_name,
                  COALESCE(c.name, 'Uncategorised') AS category_name
           FROM line_items li
           LEFT JOIN products p ON p.id = li.product_id AND p.shop_id = li.shop_id
           LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
           WHERE li.bill_id = $1
           ORDER BY li.row_index ASC`,
          [billId]
        );

        return { bill: billRes.rows[0], items: itemsRes.rows };
      });

      if (!result) {
        res.status(404).json({ error: "Bill not found" });
        return;
      }

      const csv = buildSingleBillCsv(result.bill, result.items);
      const filename = makeSafeBillCsvFilename(result.bill, new Set());
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(csv);
    }
  );

  /**
   * DELETE /v1/bills/:id
   * Deletes the bill record and queues its storage_keys in `pending_file_deletions`
   * within the same database transaction.
   */
  router.delete("/:id", auth, ownerOnly, async (req: Request, res: Response) => {
    const idParsed = UuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: "Invalid bill id" });
      return;
    }

    const billId = idParsed.data;
    const { shopId } = req.auth!;

    const deleted = await withShopTransaction(deps.pool, shopId, async (client) => {
      const filesRes = await client.query<{ storage_key: string }>(
        `SELECT storage_key FROM bill_files WHERE bill_id = $1
         UNION ALL
         SELECT storage_key FROM bill_rendered_pages WHERE bill_id = $1`,
        [billId]
      );
      const delRes = await client.query<{ id: string }>(
        "DELETE FROM bills WHERE id = $1 RETURNING id",
        [billId]
      );
      if (delRes.rowCount === 0) return null;

      const keys = filesRes.rows.map((r) => r.storage_key);
      for (const key of keys) {
        await client.query(
          `INSERT INTO pending_file_deletions (shop_id, storage_key)
           VALUES ($1, $2)
           ON CONFLICT (storage_key) DO NOTHING`,
          [shopId, key]
        );
      }
      return keys;
    });

    if (!deleted) {
      res.status(404).json({ error: "Bill not found" });
      return;
    }

    res.json({ deleted: true, queuedFileDeletions: deleted.length });
  });

  /**
   * POST /v1/bills/:id/retry
   * Re-queues a failed or stuck-uploaded bill for extraction.
   * Never overwrites `needs_review` or `approved` bills.
   */
  router.post("/:id/retry", auth, async (req: Request, res: Response) => {
    const idParsed = UuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: "Invalid bill id" });
      return;
    }

    const billId = idParsed.data;
    const { shopId } = req.auth!;

    const state = await withShopTransaction(deps.pool, shopId, async (client) => {
      const row = await client.query<{ status: string }>(
        "SELECT status FROM bills WHERE id = $1 FOR UPDATE",
        [billId]
      );
      if (row.rowCount === 0) return { kind: "not_found" as const };
      const status = row.rows[0].status;
      if (status !== "failed" && status !== "uploaded") {
        return { kind: "conflict" as const, status };
      }
      await client.query(
        `UPDATE bills
         SET status = 'uploaded',
             error_code = NULL,
             error_message = NULL,
             updated_at = now()
         WHERE id = $1`,
        [billId]
      );
      return { kind: "ok" as const };
    });

    if (state.kind === "not_found") {
      res.status(404).json({ error: "Bill not found" });
      return;
    }
    if (state.kind === "conflict") {
      res.status(409).json({
        error: "INVALID_BILL_STATUS",
        message: `Bill in status '${state.status}' cannot be retried`,
      });
      return;
    }

    await deps.jobQueue.enqueueExtractBill({ shopId, billId });
    res.status(202).json({ queued: true, billId });
  });

  /**
   * PATCH /v1/bills/:id
   * Edits header/totals/supplier/lineItems on a `needs_review` bill,
   * enforces optimistic concurrency (`expectedUpdatedAt`), logs `corrections`,
   * links/creates supplier, and recomputes server-side consistency checks.
   */
  router.patch("/:id", auth, async (req: Request, res: Response) => {
    const idParsed = UuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: "Invalid bill id" });
      return;
    }

    const bodyParsed = PatchBillSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(400).json({
        error: "INVALID_PAYLOAD",
        message: bodyParsed.error.issues[0]?.message ?? "Invalid update payload",
      });
      return;
    }

    const billId = idParsed.data;
    const input = bodyParsed.data;
    const { shopId, userId } = req.auth!;

    const outcome = await withShopTransaction(deps.pool, shopId, async (client) => {
      const shopRes = await client.query<{ sector: Sector }>(
        "SELECT sector FROM shops WHERE id = $1",
        [shopId]
      );
      const sector = shopRes.rows[0]?.sector ?? "kirana";

      const billRes = await client.query<BillDetailRow>(
        `SELECT b.id, b.shop_id, b.supplier_id,
                s.name AS supplier_name, s.gstin AS supplier_gstin,
                b.number, b.bill_date::text,
                b.taxable::text, b.cgst::text, b.sgst::text, b.igst::text,
                b.other::text, b.round_off::text, b.total::text,
                b.status, b.blur_warning, b.duplicate_of_bill_id,
                b.error_code, b.error_message, b.created_by,
                b.approved_by, b.approved_at::text,
                b.created_at::text, b.updated_at::text
         FROM bills b
         LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
         WHERE b.id = $1
         FOR UPDATE OF b`,
        [billId]
      );
      if (billRes.rowCount === 0) return { kind: "not_found" as const };
      const current = billRes.rows[0];

      if (current.status !== "needs_review") {
        return { kind: "invalid_status" as const, status: current.status };
      }

      if (!sameTimestamp(current.updated_at, input.expectedUpdatedAt)) {
        return { kind: "stale" as const };
      }

      const nextSupplierName =
        input.supplierName !== undefined ? input.supplierName : current.supplier_name;
      const nextSupplierGstin =
        input.supplierGstin !== undefined
          ? input.supplierGstin?.trim().toUpperCase() || null
          : current.supplier_gstin;

      let nextSupplierId = current.supplier_id;
      if (input.supplierName !== undefined || input.supplierGstin !== undefined) {
        nextSupplierId = await resolveOrCreateSupplier(
          client,
          shopId,
          nextSupplierName,
          nextSupplierGstin
        );
      }

      const nextHeader = {
        number: input.number !== undefined ? input.number : current.number,
        bill_date: input.billDate !== undefined ? input.billDate : current.bill_date,
        taxable: input.taxable !== undefined ? input.taxable : current.taxable,
        cgst: input.cgst !== undefined ? input.cgst : current.cgst,
        sgst: input.sgst !== undefined ? input.sgst : current.sgst,
        igst: input.igst !== undefined ? input.igst : current.igst,
        other: input.other !== undefined ? input.other : current.other,
        round_off: input.roundOff !== undefined ? input.roundOff : current.round_off,
        total: input.total !== undefined ? input.total : current.total,
      };

      const correctionPairs: Array<[string, string | null, string | null]> = [
        ["supplier_name", current.supplier_name, nextSupplierName ?? null],
        ["supplier_gstin", current.supplier_gstin, nextSupplierGstin ?? null],
        ["number", current.number, nextHeader.number],
        ["bill_date", current.bill_date, nextHeader.bill_date],
        ["taxable", current.taxable, nextHeader.taxable],
        ["cgst", current.cgst, nextHeader.cgst],
        ["sgst", current.sgst, nextHeader.sgst],
        ["igst", current.igst, nextHeader.igst],
        ["other", current.other, nextHeader.other],
        ["round_off", current.round_off, nextHeader.round_off],
        ["total", current.total, nextHeader.total],
      ];

      for (const [field, oldVal, newVal] of correctionPairs) {
        if (!sameFieldValue(field, oldVal, newVal)) {
          await client.query(
            `INSERT INTO corrections (shop_id, bill_id, field, old_value, new_value, user_id)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [shopId, billId, field, oldVal ?? null, newVal ?? null, userId]
          );
        }
      }

      const existingItemsRes = await client.query<LineItemRow>(
        `SELECT id, row_index, product_id, raw_name,
                quantity::text, free_quantity::text, unit, base_quantity::text,
                rate::text, discount::text, tax_rate::text, tax_amount::text,
                amount::text, batch, expiry::text, boxes, metadata
         FROM line_items
         WHERE bill_id = $1
         ORDER BY row_index ASC`,
        [billId]
      );

      let finalItems = existingItemsRes.rows;
      if (input.lineItems !== undefined) {
        const oldById = new Map(existingItemsRes.rows.map((r) => [r.id, r]));
        const oldByIdx = new Map(
          existingItemsRes.rows.map((r) => [r.row_index, r])
        );
        for (const item of input.lineItems) {
          if (item.id && !oldById.has(item.id)) {
            return { kind: "invalid_line_item_id" as const, lineItemId: item.id };
          }
        }
        const resolvedItems = input.lineItems.map((item) =>
          resolveLineItemForPatch(
            item,
            item.id ? oldById.get(item.id) : oldByIdx.get(item.rowIndex)
          )
        );
        const itemCorrections = collectLineItemCorrections(
          existingItemsRes.rows,
          resolvedItems
        );

        for (const corr of itemCorrections) {
          await client.query(
            `INSERT INTO corrections (shop_id, bill_id, field, old_value, new_value, user_id)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [shopId, billId, corr.field, corr.oldValue, corr.newValue, userId]
          );
        }

        const keptIds = resolvedItems
          .map((item) => item.id)
          .filter((id): id is string => id !== null);

        if (keptIds.length === 0) {
          await client.query("DELETE FROM line_items WHERE bill_id = $1", [billId]);
        } else {
          await client.query(
            "DELETE FROM line_items WHERE bill_id = $1 AND NOT (id = ANY($2::uuid[]))",
            [billId, keptIds]
          );
          // Shift kept rows out of 0..499 so reordering rows never hits (bill_id, row_index) unique conflict
          await client.query(
            "UPDATE line_items SET row_index = row_index + 1000000 WHERE bill_id = $1",
            [billId]
          );
        }

        for (const item of resolvedItems) {
          if (item.id) {
            await client.query(
              `UPDATE line_items
               SET row_index = $2,
                   product_id = $3,
                   raw_name = $4,
                   quantity = $5,
                   free_quantity = $6,
                   unit = $7,
                   base_quantity = $8,
                   rate = $9,
                   discount = $10,
                   tax_rate = $11,
                   tax_amount = $12,
                   amount = $13,
                   batch = $14,
                   expiry = $15,
                   boxes = $16,
                   metadata = $17
               WHERE id = $1 AND bill_id = $18`,
              [
                item.id,
                item.row_index,
                item.product_id,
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
                JSON.stringify(item.metadata),
                billId,
              ]
            );
          } else {
            await client.query(
              `INSERT INTO line_items (
                 shop_id, bill_id, row_index, product_id, raw_name,
                 quantity, free_quantity, unit, base_quantity, rate, discount,
                 tax_rate, tax_amount, amount, batch, expiry, boxes, metadata
               ) VALUES (
                 $1, $2, $3, $4, $5,
                 $6, $7, $8, $9, $10, $11,
                 $12, $13, $14, $15, $16, $17, $18
               )`,
              [
                shopId,
                billId,
                item.row_index,
                item.product_id,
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
                JSON.stringify(item.metadata),
              ]
            );
          }
        }

        const reloadedItems = await client.query<LineItemRow>(
          `SELECT id, row_index, product_id, raw_name,
                  quantity::text, free_quantity::text, unit, base_quantity::text,
                  rate::text, discount::text, tax_rate::text, tax_amount::text,
                  amount::text, batch, expiry::text, boxes, metadata
           FROM line_items
           WHERE bill_id = $1
           ORDER BY row_index ASC`,
          [billId]
        );
        finalItems = reloadedItems.rows;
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
             updated_at = now()
         WHERE id = $1`,
        [
          billId,
          nextSupplierId,
          nextHeader.number,
          nextHeader.bill_date,
          nextHeader.taxable,
          nextHeader.cgst,
          nextHeader.sgst,
          nextHeader.igst,
          nextHeader.other,
          nextHeader.round_off,
          nextHeader.total,
        ]
      );

      const updatedBillRes = await client.query<BillDetailRow>(
        `SELECT b.id, b.shop_id, b.supplier_id,
                s.name AS supplier_name, s.gstin AS supplier_gstin,
                b.number, b.bill_date::text,
                b.taxable::text, b.cgst::text, b.sgst::text, b.igst::text,
                b.other::text, b.round_off::text, b.total::text,
                b.status, b.blur_warning, b.duplicate_of_bill_id,
                b.error_code, b.error_message, b.created_by,
                b.approved_by, b.approved_at::text,
                b.created_at::text, b.updated_at::text
         FROM bills b
         LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
         WHERE b.id = $1`,
        [billId]
      );
      const updatedBill = updatedBillRes.rows[0];
      const checksSummary = computeChecksForBill(sector, updatedBill, finalItems);
      const possibleDuplicates = await loadPossibleDuplicates(client, updatedBill);

      return {
        kind: "ok" as const,
        bill: updatedBill,
        lineItems: finalItems,
        checksSummary,
        possibleDuplicates,
      };
    });

    if (outcome.kind === "not_found") {
      res.status(404).json({ error: "Bill not found" });
      return;
    }
    if (outcome.kind === "invalid_status") {
      res.status(409).json({
        error: "INVALID_BILL_STATUS",
        message: `Bill in status '${outcome.status}' cannot be edited`,
      });
      return;
    }
    if (outcome.kind === "stale") {
      res.status(409).json({
        error: "STALE_EDIT",
        message: "This bill was updated by someone else. Reload before saving.",
      });
      return;
    }
    if (outcome.kind === "invalid_line_item_id") {
      res.status(400).json({
        error: "INVALID_LINE_ITEM_ID",
        message: `Line item ${outcome.lineItemId} does not belong to this bill.`,
      });
      return;
    }

    res.json({
      bill: outcome.bill,
      lineItems: outcome.lineItems,
      checksSummary: outcome.checksSummary,
      possibleDuplicates: outcome.possibleDuplicates,
    });
  });

  /**
   * POST /v1/bills/:id/approve
   * Approves a `needs_review` bill after recomputing consistency checks on the server.
   * - Blocks overwriting newer edits (`expectedUpdatedAt` + `FOR UPDATE`).
   * - In production, blocks mock results using `extraction_runs`.
   * - Requires `confirmWarnings: true` if any check is fail, warning, or cannot_check.
   */
  router.post("/:id/approve", auth, async (req: Request, res: Response) => {
    const idParsed = UuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: "Invalid bill id" });
      return;
    }

    const bodyParsed = ApproveBillSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(400).json({
        error: "INVALID_PAYLOAD",
        message: bodyParsed.error.issues[0]?.message ?? "expectedUpdatedAt is required",
      });
      return;
    }

    const billId = idParsed.data;
    const { expectedUpdatedAt, confirmWarnings } = bodyParsed.data;
    const { shopId, userId } = req.auth!;

    const outcome = await withShopTransaction(deps.pool, shopId, async (client) => {
      const shopRes = await client.query<{ sector: Sector }>(
        "SELECT sector FROM shops WHERE id = $1",
        [shopId]
      );
      const sector = shopRes.rows[0]?.sector ?? "kirana";

      const billRes = await client.query<BillDetailRow>(
        `SELECT b.id, b.shop_id, b.supplier_id,
                s.name AS supplier_name, s.gstin AS supplier_gstin,
                b.number, b.bill_date::text,
                b.taxable::text, b.cgst::text, b.sgst::text, b.igst::text,
                b.other::text, b.round_off::text, b.total::text,
                b.status, b.blur_warning, b.duplicate_of_bill_id,
                b.error_code, b.error_message, b.created_by,
                b.approved_by, b.approved_at::text,
                b.created_at::text, b.updated_at::text
         FROM bills b
         LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
         WHERE b.id = $1
         FOR UPDATE OF b`,
        [billId]
      );
      if (billRes.rowCount === 0) return { kind: "not_found" as const };
      const current = billRes.rows[0];

      if (current.status !== "needs_review") {
        return { kind: "invalid_status" as const, status: current.status };
      }

      if (!sameTimestamp(current.updated_at, expectedUpdatedAt)) {
        return { kind: "stale" as const };
      }

      const runsRes = await client.query<{
        model: string;
        status: string;
        raw_output: { isMock?: boolean } | null;
      }>(
        "SELECT model, status, raw_output FROM extraction_runs WHERE bill_id = $1",
        [billId]
      );
      const isMock = isBillMockFromRuns(runsRes.rows);
      if (deps.config.nodeEnv === "production" && isMock) {
        return { kind: "mock_blocked" as const };
      }

      const itemsRes = await client.query<
        LineItemRow & {
          product_name: string | null;
          category_id: string | null;
          category_name: string;
          brand_name: string | null;
        }
      >(
        `SELECT li.id, li.row_index, li.product_id, li.raw_name,
                li.quantity::text, li.free_quantity::text, li.unit, li.base_quantity::text,
                li.rate::text, li.discount::text, li.tax_rate::text, li.tax_amount::text,
                li.amount::text, li.batch, li.expiry::text, li.boxes, li.metadata,
                p.name AS product_name,
                p.category_id,
                COALESCE(c.name, 'Uncategorised') AS category_name,
                b.name AS brand_name,
                COALESCE(p.base_unit, li.metadata->>'normalizedBaseUnit') AS base_unit
         FROM line_items li
         LEFT JOIN products p ON p.id = li.product_id AND p.shop_id = li.shop_id
         LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
         LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
         WHERE li.bill_id = $1
         ORDER BY li.row_index ASC`,
        [billId]
      );

      const checksSummary = computeChecksForBill(sector, current, itemsRes.rows);
      const needsConfirmation = checksSummary.checks.some(
        (c) =>
          c.status === "fail" ||
          c.status === "warning" ||
          c.status === "cannot_check"
      );
      if (needsConfirmation && !confirmWarnings) {
        return { kind: "confirm_required" as const, checksSummary };
      }

      const approvedRes = await client.query<BillDetailRow>(
        `UPDATE bills
         SET status = 'approved',
             approved_by = $2,
             approved_at = now(),
             updated_at = now()
         WHERE id = $1
         RETURNING id, shop_id, supplier_id,
                   NULL::text AS supplier_name, NULL::text AS supplier_gstin,
                   number, bill_date::text,
                   taxable::text, cgst::text, sgst::text, igst::text,
                   other::text, round_off::text, total::text,
                   status, blur_warning, duplicate_of_bill_id,
                   error_code, error_message, created_by,
                   approved_by, approved_at::text,
                   created_at::text, updated_at::text`,
        [billId, userId]
      );

      return {
        kind: "ok" as const,
        bill: {
          ...approvedRes.rows[0],
          supplier_name: current.supplier_name,
          supplier_gstin: current.supplier_gstin,
        },
        checksSummary,
      };
    });

    if (outcome.kind === "not_found") {
      res.status(404).json({ error: "Bill not found" });
      return;
    }
    if (outcome.kind === "invalid_status") {
      res.status(409).json({
        error: "INVALID_BILL_STATUS",
        message: `Bill in status '${outcome.status}' cannot be approved`,
      });
      return;
    }
    if (outcome.kind === "stale") {
      res.status(409).json({
        error: "STALE_EDIT",
        message: "This bill was updated by someone else. Reload before approving.",
      });
      return;
    }
    if (outcome.kind === "mock_blocked") {
      res.status(409).json({
        error: "MOCK_APPROVAL_BLOCKED",
        message: "Mock extraction results cannot be approved in production.",
      });
      return;
    }
    if (outcome.kind === "confirm_required") {
      res.status(409).json({
        error: "CONFIRMATION_REQUIRED",
        message:
          "This bill has check failures, warnings, or unchecked fields. Confirm to approve anyway.",
        checksSummary: outcome.checksSummary,
      });
      return;
    }

    res.json({
      bill: outcome.bill,
      checksSummary: outcome.checksSummary,
    });
  });

  /**
   * POST /v1/bills/:id/match
   * Runs exact-alias auto-matching + pg_trgm suggestions (+ mock suggestions in non-prod)
   * on `needs_review` or `approved` bills without modifying any bill values or status.
   */
  router.post("/:id/match", auth, async (req: Request, res: Response) => {
    const idParsed = UuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: "Invalid bill id" });
      return;
    }

    const billId = idParsed.data;
    const { shopId } = req.auth!;

    const outcome = await withShopTransaction(deps.pool, shopId, async (client) => {
      const billRes = await client.query<{
        id: string;
        supplier_id: string | null;
        status: string;
      }>("SELECT id, supplier_id, status FROM bills WHERE id = $1 FOR UPDATE", [
        billId,
      ]);
      if (billRes.rowCount === 0) return { kind: "not_found" as const };
      const bill = billRes.rows[0];
      if (bill.status !== "needs_review" && bill.status !== "approved") {
        return { kind: "invalid_status" as const, status: bill.status };
      }

      const outcomes = await matchBillLineItems(client, {
        shopId,
        billId,
        supplierId: bill.supplier_id,
        nodeEnv: deps.config.nodeEnv,
      });

      const itemsRes = await client.query(
        `SELECT li.id, li.row_index, li.product_id, li.raw_name,
                li.quantity::text, li.free_quantity::text, li.unit, li.base_quantity::text,
                li.rate::text, li.discount::text, li.tax_rate::text, li.tax_amount::text,
                li.amount::text, li.batch, li.expiry::text, li.boxes, li.metadata,
                p.name AS product_name,
                p.category_id,
                COALESCE(c.name, 'Uncategorised') AS category_name,
                b.name AS brand_name,
                COALESCE(p.base_unit, li.metadata->>'normalizedBaseUnit') AS base_unit
         FROM line_items li
         LEFT JOIN products p ON p.id = li.product_id AND p.shop_id = li.shop_id
         LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
         LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
         WHERE li.bill_id = $1
         ORDER BY li.row_index ASC`,
        [billId]
      );

      return { kind: "ok" as const, outcomes, lineItems: itemsRes.rows };
    });

    if (outcome.kind === "not_found") {
      res.status(404).json({ error: "Bill not found" });
      return;
    }
    if (outcome.kind === "invalid_status") {
      res.status(409).json({
        error: "INVALID_BILL_STATUS",
        message: `Bill in status '${outcome.status}' cannot be matched`,
      });
      return;
    }

    res.json({ outcomes: outcome.outcomes, lineItems: outcome.lineItems });
  });

  const ConfirmMatchSchema = z
    .object({
      productId: z.string().uuid().optional(),
      newProduct: z
        .object({
          name: z.string().trim().min(1).max(200),
          categoryId: z.string().uuid().nullable().optional(),
          brandName: z.string().trim().min(1).max(120).nullable().optional(),
          packSize: z
            .string()
            .trim()
            .regex(/^\d+(?:\.\d{1,4})?$/)
            .refine((v) => Number(v) > 0)
            .nullable()
            .optional(),
          baseUnit: z.enum(["g", "ml", "pcs", "m"]).nullable().optional(),
          boxToPiece: z
            .string()
            .trim()
            .regex(/^\d+(?:\.\d{1,4})?$/)
            .refine((v) => Number(v) > 0)
            .nullable()
            .optional(),
        })
        .optional(),
      boxToPiece: z
        .string()
        .trim()
        .regex(/^\d+(?:\.\d{1,4})?$/)
        .refine((v) => Number(v) > 0)
        .nullable()
        .optional(),
      saveAlias: z.boolean().optional().default(true),
    })
    .refine((d) => Boolean(d.productId) !== Boolean(d.newProduct), {
      message: "Provide either productId or newProduct",
    });

  /**
   * POST /v1/bills/:id/items/:itemId/confirm-match
   * Confirms a product match (or creates a new product) on `needs_review` or `approved`
   * bills without changing any bill values or status. Saves/replaces the supplier alias.
   */
  router.post(
    "/:id/items/:itemId/confirm-match",
    auth,
    async (req: Request, res: Response) => {
      const idOk = UuidParamSchema.safeParse(req.params.id);
      const itemIdOk = UuidParamSchema.safeParse(req.params.itemId);
      if (!idOk.success || !itemIdOk.success) {
        res.status(400).json({ error: "Invalid bill or line item id" });
        return;
      }

      const parsed = ConfirmMatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "INVALID_PAYLOAD",
          message: parsed.error.issues[0]?.message ?? "Invalid payload",
        });
        return;
      }

      const billId = idOk.data;
      const itemId = itemIdOk.data;
      const { shopId, userId } = req.auth!;
      const body = parsed.data;

      try {
        const outcome = await withShopTransaction(
          deps.pool,
          shopId,
          async (client) => {
            const billRes = await client.query<{
              id: string;
              supplier_id: string | null;
              status: string;
            }>("SELECT id, supplier_id, status FROM bills WHERE id = $1", [
              billId,
            ]);
            if (billRes.rowCount === 0) return { kind: "not_found" as const };
            const bill = billRes.rows[0];
            if (bill.status !== "needs_review" && bill.status !== "approved") {
              return { kind: "invalid_status" as const, status: bill.status };
            }

            const lineRes = await client.query<{
              id: string;
              raw_name: string;
              quantity: string | null;
              free_quantity: string | null;
              unit: string | null;
              metadata: Record<string, unknown>;
            }>(
              `SELECT id, raw_name, quantity::text, free_quantity::text, unit, metadata
               FROM line_items
               WHERE id = $1 AND bill_id = $2
               FOR UPDATE`,
              [itemId, billId]
            );
            if (lineRes.rowCount === 0) return { kind: "not_found" as const };
            const line = lineRes.rows[0];

            let productId = body.productId ?? null;
            let productPackSize: string | null = null;
            let productBaseUnit: "g" | "ml" | "pcs" | "m" | null = null;
            let productBoxToPiece: string | null = null;

            if (body.newProduct) {
              const np = body.newProduct;
              const extracted = extractPackFromName(np.name);
              const normName =
                extracted.normalizedName || normalizeItemText(np.name);
              const pSize =
                np.packSize !== undefined ? np.packSize : extracted.packSize;
              const bUnit =
                np.baseUnit !== undefined ? np.baseUnit : extracted.baseUnit;
              let brandId: string | null = null;
              if (np.brandName) {
                const brandNorm = normalizeItemText(np.brandName);
                const bExisting = await client.query<{ id: string }>(
                  "SELECT id FROM brands WHERE shop_id = $1 AND normalized_name = $2 LIMIT 1",
                  [shopId, brandNorm]
                );
                if (bExisting.rowCount && bExisting.rowCount > 0) {
                  brandId = bExisting.rows[0].id;
                } else {
                  const bIns = await client.query<{ id: string }>(
                    "INSERT INTO brands (shop_id, name, normalized_name) VALUES ($1, $2, $3) RETURNING id",
                    [shopId, np.brandName.trim(), brandNorm]
                  );
                  brandId = bIns.rows[0].id;
                }
              }

              const createdProd = await client.query<{
                id: string;
                pack_size: string | null;
                base_unit: "g" | "ml" | "pcs" | "m" | null;
                box_to_piece: string | null;
              }>(
                `INSERT INTO products (
                   shop_id, category_id, brand_id, name, normalized_name,
                   pack_size, base_unit, box_to_piece
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 RETURNING id, pack_size::text, base_unit, box_to_piece::text`,
                [
                  shopId,
                  np.categoryId ?? null,
                  brandId,
                  np.name,
                  normName,
                  pSize ?? null,
                  bUnit ?? null,
                  body.boxToPiece ?? np.boxToPiece ?? null,
                ]
              );
              productId = createdProd.rows[0].id;
              productPackSize = createdProd.rows[0].pack_size;
              productBaseUnit = createdProd.rows[0].base_unit;
              productBoxToPiece = createdProd.rows[0].box_to_piece;
            } else if (productId) {
              const pRes = await client.query<{
                id: string;
                pack_size: string | null;
                base_unit: "g" | "ml" | "pcs" | "m" | null;
                box_to_piece: string | null;
              }>(
                "SELECT id, pack_size::text, base_unit, box_to_piece::text FROM products WHERE id = $1",
                [productId]
              );
              if (pRes.rowCount === 0) {
                return { kind: "product_not_found" as const };
              }
              productPackSize = pRes.rows[0].pack_size;
              productBaseUnit = pRes.rows[0].base_unit;
              productBoxToPiece = pRes.rows[0].box_to_piece;

              if (body.boxToPiece !== undefined && body.boxToPiece !== null) {
                await client.query(
                  "UPDATE products SET box_to_piece = $2, updated_at = now() WHERE id = $1",
                  [productId, body.boxToPiece]
                );
                productBoxToPiece = body.boxToPiece;
              }
            }

            const lineExtracted = extractPackFromName(line.raw_name);
            const effectivePack = lineExtracted.packSize ?? productPackSize;
            const effectiveUnit =
              lineExtracted.baseUnit ??
              productBaseUnit ??
              (line.unit ? (normalizeUnitAndSize(1, line.unit)?.baseUnit ?? null) : null);

            const baseQuantity = computeBaseQuantity({
              quantity: line.quantity,
              freeQuantity: line.free_quantity,
              unit: line.unit,
              packSize: effectivePack,
              baseUnit: effectiveUnit,
              boxToPiece: productBoxToPiece,
            });

            if (body.saveAlias && lineExtracted.normalizedName) {
              await client.query(
                `INSERT INTO product_aliases (
                   shop_id, supplier_id, product_id, alias, normalized_alias,
                   pack_size, base_unit, created_by
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (
                   shop_id,
                   COALESCE(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid),
                   normalized_alias,
                   COALESCE(pack_size, -1),
                   COALESCE(base_unit, '')
                 ) DO UPDATE SET
                   product_id = EXCLUDED.product_id,
                   alias = EXCLUDED.alias,
                   updated_at = now()`,
                [
                  shopId,
                  bill.supplier_id,
                  productId,
                  line.raw_name,
                  lineExtracted.normalizedName,
                  effectivePack,
                  effectiveUnit,
                  userId,
                ]
              );
            }

            const nextMeta = {
              ...line.metadata,
              matchStatus: "matched",
              matchedBy: "user",
              matchConfidence: 1,
              suggestions: [],
              mockSuggestion: null,
            };

            await client.query(
              `UPDATE line_items
               SET product_id = $2,
                   base_quantity = $3,
                   metadata = $4
               WHERE id = $1`,
              [line.id, productId, baseQuantity, JSON.stringify(nextMeta)]
            );

            const updatedLineRes = await client.query(
              `SELECT li.id, li.row_index, li.product_id, li.raw_name,
                      li.quantity::text, li.free_quantity::text, li.unit, li.base_quantity::text,
                      li.rate::text, li.discount::text, li.tax_rate::text, li.tax_amount::text,
                      li.amount::text, li.batch, li.expiry::text, li.boxes, li.metadata,
                      p.name AS product_name,
                      p.category_id,
                      COALESCE(c.name, 'Uncategorised') AS category_name,
                      b.name AS brand_name,
                      COALESCE(p.base_unit, li.metadata->>'normalizedBaseUnit') AS base_unit
               FROM line_items li
               LEFT JOIN products p ON p.id = li.product_id AND p.shop_id = li.shop_id
               LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
               LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
               WHERE li.id = $1`,
              [line.id]
            );

            return { kind: "ok" as const, lineItem: updatedLineRes.rows[0] };
          }
        );

        if (outcome.kind === "not_found") {
          res.status(404).json({ error: "Bill or line item not found" });
          return;
        }
        if (outcome.kind === "product_not_found") {
          res.status(404).json({ error: "Product not found" });
          return;
        }
        if (outcome.kind === "invalid_status") {
          res.status(409).json({
            error: "INVALID_BILL_STATUS",
            message: `Bill in status '${outcome.status}' cannot be matched`,
          });
          return;
        }

        res.json({ lineItem: outcome.lineItem });
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === "23503") {
          res.status(400).json({ error: "INVALID_REFERENCE", message: "Invalid category or brand" });
          return;
        }
        throw err;
      }
    }
  );

  return router;
}

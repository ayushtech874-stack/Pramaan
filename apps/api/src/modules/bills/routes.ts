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
  FileValidationError,
  MAX_BILL_BYTES,
  MAX_BILL_PAGES,
  validateBillUpload,
  type DetectedMimeType,
} from "./file-validation.js";
import type { BillJobQueue } from "./queue.js";

const UuidParamSchema = z.string().uuid();

const ListBillsQuerySchema = z.object({
  status: z
    .enum(["uploaded", "processing", "needs_review", "approved", "failed"])
    .optional(),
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
   * Lists bills for the authenticated user's shop only.
   */
  router.get("/", auth, async (req: Request, res: Response) => {
    const parsed = ListBillsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query parameters" });
      return;
    }

    const { shopId } = req.auth!;
    const { status, limit, offset } = parsed.data;

    const bills = await withShopTransaction(deps.pool, shopId, async (client) => {
      const result = await client.query(
        `SELECT id, supplier_id, number, bill_date, taxable, cgst, sgst, igst,
                other, round_off, total, status, blur_warning,
                duplicate_of_bill_id, error_code, error_message,
                created_at, updated_at
         FROM bills
         WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [status ?? null, limit, offset]
      );
      return result.rows;
    });

    res.json({ bills });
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
      const billRes = await client.query(
        `SELECT id, supplier_id, number, bill_date, taxable, cgst, sgst, igst,
                other, round_off, total, status, blur_warning,
                duplicate_of_bill_id, error_code, error_message,
                created_by, created_at, updated_at
         FROM bills
         WHERE id = $1`,
        [billId]
      );
      if (billRes.rowCount === 0) return null;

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

      const itemsRes = await client.query(
        `SELECT id, row_index, product_id, raw_name, quantity, free_quantity,
                unit, base_quantity, rate, discount, tax_rate, tax_amount,
                amount, batch, expiry, boxes, metadata
         FROM line_items
         WHERE bill_id = $1
         ORDER BY row_index ASC`,
        [billId]
      );

      const runsRes = await client.query(
        `SELECT id, model, prompt_version, parser_version, input_tokens,
                output_tokens, cost_usd, latency_ms, status, error, created_at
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

      return {
        bill: billRes.rows[0],
        files: filesRes.rows,
        renderedPages: renderedRes.rows,
        lineItems: itemsRes.rows,
        extractionRuns: runsRes.rows,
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
        signedUrl: await deps.storage.getSignedReadUrl(f.storage_key, 300),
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
        signedUrl: await deps.storage.getSignedReadUrl(rp.storage_key, 300),
      }))
    );

    res.json({
      bill: detail.bill,
      files: filesWithUrls,
      renderedPages: renderedPagesWithUrls,
      lineItems: detail.lineItems,
      extractionRuns: detail.extractionRuns,
    });
  });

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

  return router;
}

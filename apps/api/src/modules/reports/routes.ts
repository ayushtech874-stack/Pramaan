import {
  computeMonthlySpendReport,
  getPreviousMonth,
  type ReportBillInput,
  type ReportLineInput,
  type Sector,
} from "@pramaan/shared";
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import type pg from "pg";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import { withShopTransaction } from "../../db/pool.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { BillFilterQuerySchema, buildBillFilterWhere } from "../bills/filters.js";
import {
  MAX_ZIP_EXPORT_BILLS,
  buildAllItemsCsv,
  buildSingleBillCsv,
  buildZipArchive,
  formatCsvNumericCell,
  formatCsvTextCell,
  makeSafeBillCsvFilename,
  sanitizeCsvText,
  type ExportBillRow,
  type ExportLineItemRow,
} from "./exports.js";

export { formatCsvNumericCell, formatCsvTextCell, sanitizeCsvText };

const SpendQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  group_by: z.enum(["category", "brand", "product"]).optional().default("category"),
  categoryId: z.string().uuid().optional(),
  brandId: z.string().uuid().optional(),
});

function currentKolkataMonth(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value ?? "2026";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${y}-${m}`;
}

function monthRange(month: string): { start: string; end: string } {
  const [yStr, mStr] = month.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return {
    start: `${y}-${String(m).padStart(2, "0")}-01`,
    end: `${nextY}-${String(nextM).padStart(2, "0")}-01`,
  };
}

async function loadFilteredBillsAndItems(
  client: pg.PoolClient,
  whereSql: string,
  values: unknown[]
): Promise<{
  bills: ExportBillRow[];
  items: ExportLineItemRow[];
}> {
  const billsRes = await client.query<ExportBillRow>(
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
     ${whereSql}
     ORDER BY b.bill_date DESC NULLS LAST, b.created_at DESC`,
    values
  );

  if (billsRes.rows.length === 0) {
    return { bills: [], items: [] };
  }

  const billIds = billsRes.rows.map((b) => b.id);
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
     WHERE li.bill_id = ANY($1::uuid[])
     ORDER BY li.bill_id ASC, li.row_index ASC`,
    [billIds]
  );

  return { bills: billsRes.rows, items: itemsRes.rows };
}

async function loadApprovedBillsForRange(
  client: pg.PoolClient,
  shopSector: Sector,
  startInclusive: string,
  endExclusive: string,
  excludeMock: boolean
): Promise<ReportBillInput[]> {
  const billsRes = await client.query<{
    id: string;
    supplier_id: string | null;
    supplier_gstin: string | null;
    number: string | null;
    bill_date: string | null;
    taxable: string | null;
    cgst: string | null;
    sgst: string | null;
    igst: string | null;
    other: string | null;
    round_off: string | null;
    total: string | null;
    duplicate_of_bill_id: string | null;
    is_mock: boolean;
  }>(
    `SELECT b.id, b.supplier_id, s.gstin AS supplier_gstin,
            b.number, b.bill_date::text,
            b.taxable::text, b.cgst::text, b.sgst::text, b.igst::text,
            b.other::text, b.round_off::text, b.total::text,
            b.duplicate_of_bill_id,
            EXISTS (
              SELECT 1 FROM extraction_runs er
              WHERE er.bill_id = b.id
                AND er.status = 'ok'
                AND (er.model = 'mock-phase3' OR (er.raw_output->>'isMock')::boolean = true)
            ) AS is_mock
     FROM bills b
     LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
     WHERE b.status = 'approved'
       AND b.bill_date >= $1::date
       AND b.bill_date < $2::date
     ORDER BY b.bill_date ASC, b.created_at ASC`,
    [startInclusive, endExclusive]
  );

  const filteredBills = excludeMock
    ? billsRes.rows.filter((b) => !b.is_mock)
    : billsRes.rows;

  if (filteredBills.length === 0) return [];

  const billIds = filteredBills.map((b) => b.id);
  const linesRes = await client.query<
    ReportLineInput & { bill_id: string }
  >(
    `SELECT li.bill_id, li.id, li.raw_name AS "rawName",
            li.product_id AS "productId", p.name AS "productName",
            p.category_id AS "categoryId", c.name AS "categoryName",
            p.brand_id AS "brandId", br.name AS "brandName",
            li.quantity::text, li.free_quantity::text AS "freeQuantity",
            li.rate::text, li.discount::text,
            li.tax_rate::text AS "taxRate", li.tax_amount::text AS "taxAmount",
            li.amount::text, li.expiry::text
     FROM line_items li
     LEFT JOIN products p ON p.id = li.product_id AND p.shop_id = li.shop_id
     LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
     LEFT JOIN brands br ON br.id = p.brand_id AND br.shop_id = p.shop_id
     WHERE li.bill_id = ANY($1::uuid[])
     ORDER BY li.row_index ASC`,
    [billIds]
  );

  const linesByBill = new Map<string, ReportLineInput[]>();
  for (const li of linesRes.rows) {
    const arr = linesByBill.get(li.bill_id) ?? [];
    arr.push(li);
    linesByBill.set(li.bill_id, arr);
  }

  return filteredBills.map((b) => ({
    id: b.id,
    sector: shopSector,
    supplierId: b.supplier_id,
    supplierGstin: b.supplier_gstin,
    number: b.number,
    billDate: b.bill_date,
    taxable: b.taxable,
    cgst: b.cgst,
    sgst: b.sgst,
    igst: b.igst,
    other: b.other,
    roundOff: b.round_off,
    total: b.total,
    duplicateOfBillId: b.duplicate_of_bill_id,
    isMock: b.is_mock,
    lineItems: linesByBill.get(b.id) ?? [],
  }));
}

export interface ExportRateLimitOptions {
  windowMs?: number;
  maxAttempts?: number;
}

export function createReportsRouter(deps: {
  pool: pg.Pool;
  config: AppConfig;
  exportRateLimit?: ExportRateLimitOptions;
}): Router {
  const router = Router();
  const auth = requireAuth(deps.pool, deps.config.jwtAccessSecret);
  const ownerOnly = requireRole("owner");
  const exportLimiter = rateLimit({
    windowMs: deps.exportRateLimit?.windowMs ?? 15 * 60 * 1000,
    max: deps.exportRateLimit?.maxAttempts ?? 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => req.auth?.userId ?? req.ip ?? "anonymous",
    message: { error: "Too many export requests, please try again later" },
  });

  /**
   * GET /v1/reports/spend?month=YYYY-MM&group_by=category|brand|product
   * Owner only. Reconciles approved bills for the selected month.
   */
  router.get(
    "/reports/spend",
    auth,
    ownerOnly,
    async (req: Request, res: Response) => {
      const parsed = SpendQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid spend query parameters" });
        return;
      }

      const month = parsed.data.month ?? currentKolkataMonth();
      const prevMonth = getPreviousMonth(month);
      const curRange = monthRange(month);
      const prevRange = monthRange(prevMonth);
      const excludeMock = deps.config.nodeEnv === "production";
      const { shopId } = req.auth!;

      const report = await withShopTransaction(deps.pool, shopId, async (client) => {
        const shopRes = await client.query<{ sector: Sector }>(
          "SELECT sector FROM shops WHERE id = $1",
          [shopId]
        );
        const sector = shopRes.rows[0]?.sector ?? "kirana";

        const [currentMonthBills, prevMonthBills, warningsRes] = await Promise.all([
          loadApprovedBillsForRange(
            client,
            sector,
            curRange.start,
            curRange.end,
            excludeMock
          ),
          loadApprovedBillsForRange(
            client,
            sector,
            prevRange.start,
            prevRange.end,
            excludeMock
          ),
          client.query<{
            undated_count: string;
            missing_total_count: string;
          }>(
            `SELECT
               count(*) FILTER (WHERE b.bill_date IS NULL)::text AS undated_count,
               count(*) FILTER (
                 WHERE b.bill_date >= $1::date AND b.bill_date < $2::date AND b.total IS NULL
               )::text AS missing_total_count
             FROM bills b
             WHERE b.status = 'approved'
               AND (
                 $3::boolean = false
                 OR NOT EXISTS (
                   SELECT 1 FROM extraction_runs er
                   WHERE er.bill_id = b.id
                     AND er.status = 'ok'
                     AND (er.model = 'mock-phase3' OR (er.raw_output->>'isMock')::boolean = true)
                 )
               )`,
            [curRange.start, curRange.end, excludeMock]
          ),
        ]);

        const undatedApprovedCount = Number(
          warningsRes.rows[0]?.undated_count ?? "0"
        );
        const missingTotalApprovedCount = Number(
          warningsRes.rows[0]?.missing_total_count ?? "0"
        );

        return computeMonthlySpendReport({
          month,
          groupBy: parsed.data.group_by,
          currentMonthBills,
          prevMonthBills,
          undatedApprovedCount,
          missingTotalApprovedCount,
          categoryId: parsed.data.categoryId,
          brandId: parsed.data.brandId,
        });
      });

      res.json(report);
    }
  );

  /**
   * GET /v1/exports/bills.csv
   * Owner only. Exports ALL bills matching the filtered view (never paginated),
   * with UTF-8 BOM for Excel Hindi support, `is_mock` column, and formula guard on text cells only.
   */
  router.get(
    "/exports/bills.csv",
    auth,
    ownerOnly,
    exportLimiter,
    async (req: Request, res: Response) => {
      const parsed = BillFilterQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid export query parameters" });
        return;
      }

      const { shopId } = req.auth!;
      const { whereSql, values } = buildBillFilterWhere(parsed.data);

      const rows = await withShopTransaction(deps.pool, shopId, async (client) => {
        const result = await client.query<{
          id: string;
          bill_date: string | null;
          number: string | null;
          supplier_name: string | null;
          supplier_gstin: string | null;
          status: string;
          taxable: string | null;
          cgst: string | null;
          sgst: string | null;
          igst: string | null;
          other: string | null;
          round_off: string | null;
          total: string | null;
          is_mock: boolean;
        }>(
          `SELECT b.id,
                  b.bill_date::text,
                  b.number,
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
                  ) AS is_mock
           FROM bills b
           LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.shop_id = b.shop_id
           ${whereSql}
           ORDER BY b.bill_date DESC NULLS LAST, b.created_at DESC`,
          values
        );
        return result.rows;
      });

      const header = [
        "bill_id",
        "bill_date",
        "number",
        "supplier_name",
        "supplier_gstin",
        "status",
        "taxable",
        "cgst",
        "sgst",
        "igst",
        "other",
        "round_off",
        "total",
        "is_mock",
      ].join(",");

      const lines = rows.map((r) =>
        [
          formatCsvTextCell(r.id),
          formatCsvTextCell(r.bill_date),
          formatCsvTextCell(r.number),
          formatCsvTextCell(r.supplier_name),
          formatCsvTextCell(r.supplier_gstin),
          formatCsvTextCell(r.status),
          formatCsvNumericCell(r.taxable),
          formatCsvNumericCell(r.cgst),
          formatCsvNumericCell(r.sgst),
          formatCsvNumericCell(r.igst),
          formatCsvNumericCell(r.other),
          formatCsvNumericCell(r.round_off),
          formatCsvNumericCell(r.total),
          formatCsvTextCell(r.is_mock ? "true" : "false"),
        ].join(",")
      );

      const csv = `\uFEFF${[header, ...lines].join("\r\n")}\r\n`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="pramaan-bills.csv"'
      );
      res.send(csv);
    }
  );

  /**
   * GET /v1/exports/items.csv
   * Owner only. Exports one row per item across all filtered bills (no repeated bill totals).
   */
  router.get(
    "/exports/items.csv",
    auth,
    ownerOnly,
    exportLimiter,
    async (req: Request, res: Response) => {
      const parsed = BillFilterQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid export query parameters" });
        return;
      }

      const { shopId } = req.auth!;
      const { whereSql, values } = buildBillFilterWhere(parsed.data);

      const { bills, items } = await withShopTransaction(
        deps.pool,
        shopId,
        async (client) => loadFilteredBillsAndItems(client, whereSql, values)
      );

      const billsById = new Map(bills.map((b) => [b.id, b]));
      // Keep items ordered by filtered bill order, then row_index
      const orderedItems: ExportLineItemRow[] = [];
      const itemsByBill = new Map<string, ExportLineItemRow[]>();
      for (const it of items) {
        const arr = itemsByBill.get(it.bill_id) ?? [];
        arr.push(it);
        itemsByBill.set(it.bill_id, arr);
      }
      for (const b of bills) {
        const billItems = itemsByBill.get(b.id) ?? [];
        orderedItems.push(...billItems);
      }

      const csv = buildAllItemsCsv(billsById, orderedItems);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="pramaan-items.csv"'
      );
      res.send(csv);
    }
  );

  /**
   * GET /v1/exports/bills.zip
   * Owner only. Exports one CSV file per filtered bill in a ZIP archive (capped at 100 bills).
   */
  router.get(
    "/exports/bills.zip",
    auth,
    ownerOnly,
    exportLimiter,
    async (req: Request, res: Response) => {
      const parsed = BillFilterQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid export query parameters" });
        return;
      }

      const { shopId } = req.auth!;
      const { whereSql, values } = buildBillFilterWhere(parsed.data);

      const { bills, items } = await withShopTransaction(
        deps.pool,
        shopId,
        async (client) => loadFilteredBillsAndItems(client, whereSql, values)
      );

      if (bills.length > MAX_ZIP_EXPORT_BILLS) {
        res.status(400).json({
          error: "TOO_MANY_BILLS_FOR_ZIP",
          message: `ZIP export supports at most ${MAX_ZIP_EXPORT_BILLS} bills at once (${bills.length} matched). Narrow your filters.`,
        });
        return;
      }

      const itemsByBill = new Map<string, ExportLineItemRow[]>();
      for (const it of items) {
        const arr = itemsByBill.get(it.bill_id) ?? [];
        arr.push(it);
        itemsByBill.set(it.bill_id, arr);
      }

      const usedNames = new Set<string>();
      const zipEntries = bills.map((bill) => {
        const csvText = buildSingleBillCsv(bill, itemsByBill.get(bill.id) ?? []);
        const filename = makeSafeBillCsvFilename(bill, usedNames);
        return { filename, content: Buffer.from(csvText, "utf8") };
      });

      const zipBuf = buildZipArchive(zipEntries);
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="pramaan-bills.zip"'
      );
      res.send(zipBuf);
    }
  );

  return router;
}

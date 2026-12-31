import {
  runBillConsistencyChecks,
  type BillChecksSummary,
  type Sector,
} from "@pramaan/shared";
import type pg from "pg";
import { z } from "zod";

const DecimalStringSchema = z
  .string()
  .trim()
  .regex(/^-?\d+(?:\.\d{1,4})?$/, "Invalid decimal number");

const IsoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

export const PatchLineItemSchema = z.object({
  id: z.string().uuid().optional(),
  rowIndex: z.number().int().min(0),
  rawName: z.string().trim().min(1).max(300),
  quantity: DecimalStringSchema.nullable().optional(),
  freeQuantity: DecimalStringSchema.nullable().optional(),
  unit: z.string().trim().max(40).nullable().optional(),
  rate: DecimalStringSchema.nullable().optional(),
  discount: DecimalStringSchema.nullable().optional(),
  taxRate: DecimalStringSchema.nullable().optional(),
  taxAmount: DecimalStringSchema.nullable().optional(),
  amount: DecimalStringSchema.nullable().optional(),
  batch: z.string().trim().max(80).nullable().optional(),
  expiry: IsoDateSchema.nullable().optional(),
});

export const PatchBillSchema = z.object({
  expectedUpdatedAt: z.string().min(1),
  supplierName: z.string().trim().max(200).nullable().optional(),
  supplierGstin: z.string().trim().max(20).nullable().optional(),
  number: z.string().trim().max(100).nullable().optional(),
  billDate: IsoDateSchema.nullable().optional(),
  taxable: DecimalStringSchema.nullable().optional(),
  cgst: DecimalStringSchema.nullable().optional(),
  sgst: DecimalStringSchema.nullable().optional(),
  igst: DecimalStringSchema.nullable().optional(),
  other: DecimalStringSchema.nullable().optional(),
  roundOff: DecimalStringSchema.nullable().optional(),
  total: DecimalStringSchema.nullable().optional(),
  lineItems: z
    .array(PatchLineItemSchema)
    .max(500)
    .superRefine((items, ctx) => {
      const seenRows = new Set<number>();
      const seenIds = new Set<string>();
      items.forEach((item, idx) => {
        if (seenRows.has(item.rowIndex)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [idx, "rowIndex"],
            message: `Duplicate rowIndex ${item.rowIndex}`,
          });
        }
        seenRows.add(item.rowIndex);
        if (item.id) {
          if (seenIds.has(item.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [idx, "id"],
              message: `Duplicate line item id ${item.id}`,
            });
          }
          seenIds.add(item.id);
        }
      });
    })
    .optional(),
});

export type PatchBillInput = z.infer<typeof PatchBillSchema>;
export type PatchLineItemInput = z.infer<typeof PatchLineItemSchema>;

export const ApproveBillSchema = z.object({
  expectedUpdatedAt: z.string().min(1),
  confirmWarnings: z.boolean().optional().default(false),
});

export interface BillDetailRow {
  id: string;
  shop_id: string;
  supplier_id: string | null;
  supplier_name: string | null;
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
  status: string;
  blur_warning: boolean;
  duplicate_of_bill_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface LineItemRow {
  id: string;
  row_index: number;
  product_id: string | null;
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

export interface ExtractionRunRow {
  id: string;
  model: string;
  prompt_version: string;
  parser_version: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: string;
  latency_ms: number;
  raw_output: { isMock?: boolean; isSyntheticAllowlisted?: boolean } | null;
  status: string;
  error: string | null;
  created_at: string;
}

export function isBillMockFromRuns(
  runs: Array<{ model: string; status: string; raw_output: { isMock?: boolean } | null }>
): boolean {
  return runs.some(
    (r) =>
      r.status === "ok" &&
      (r.model === "mock-phase3" || r.raw_output?.isMock === true)
  );
}

export function isSyntheticDemoFromRuns(
  runs: Array<{
    model: string;
    status: string;
    raw_output: { isMock?: boolean; isSyntheticAllowlisted?: boolean } | null;
  }>
): boolean {
  if (isBillMockFromRuns(runs)) return false;
  return runs.some(
    (r) =>
      r.status === "ok" &&
      r.raw_output?.isMock === false &&
      r.raw_output?.isSyntheticAllowlisted === true
  );
}

export function computeChecksForBill(
  sector: Sector,
  bill: BillDetailRow,
  lineItems: LineItemRow[]
): BillChecksSummary {
  return runBillConsistencyChecks({
    sector,
    supplierGstin: bill.supplier_gstin,
    billDate: bill.bill_date,
    taxable: bill.taxable,
    cgst: bill.cgst,
    sgst: bill.sgst,
    igst: bill.igst,
    other: bill.other,
    roundOff: bill.round_off,
    total: bill.total,
    lineItems: lineItems.map((item) => ({
      rowIndex: item.row_index,
      rawName: item.raw_name,
      quantity: item.quantity,
      freeQuantity: item.free_quantity,
      rate: item.rate,
      discount: item.discount,
      taxRate: item.tax_rate,
      taxAmount: item.tax_amount,
      amount: item.amount,
      expiry: item.expiry,
    })),
  });
}

export async function loadPossibleDuplicates(
  client: pg.PoolClient,
  bill: BillDetailRow
) {
  if (!bill.number) return [];
  const res = await client.query<{
    id: string;
    number: string | null;
    bill_date: string | null;
    total: string | null;
    status: string;
  }>(
    `SELECT id, number, bill_date::text, total::text, status
     FROM bills
     WHERE id <> $1
       AND number = $2
       AND (
         ($3::date IS NOT NULL AND bill_date = $3::date)
         OR ($4::uuid IS NOT NULL AND supplier_id = $4::uuid)
       )
     ORDER BY created_at DESC
     LIMIT 5`,
    [bill.id, bill.number, bill.bill_date, bill.supplier_id]
  );
  return res.rows;
}

export async function resolveOrCreateSupplier(
  client: pg.PoolClient,
  shopId: string,
  supplierName: string | null | undefined,
  supplierGstin: string | null | undefined
): Promise<string | null> {
  const cleanName = supplierName?.trim() || null;
  const cleanGstin = supplierGstin?.trim().toUpperCase() || null;

  if (!cleanName && !cleanGstin) {
    return null;
  }

  if (cleanGstin) {
    const existingByGstin = await client.query<{ id: string; name: string }>(
      `SELECT id, name
       FROM suppliers
       WHERE shop_id = $1 AND upper(gstin) = $2
       LIMIT 1`,
      [shopId, cleanGstin]
    );
    if (existingByGstin.rowCount && existingByGstin.rowCount > 0) {
      if (cleanName && cleanName !== existingByGstin.rows[0].name) {
        await client.query(
          "UPDATE suppliers SET name = $2, updated_at = now() WHERE id = $1",
          [existingByGstin.rows[0].id, cleanName]
        );
      }
      return existingByGstin.rows[0].id;
    }
  }

  if (cleanName) {
    const existingByName = await client.query<{ id: string; gstin: string | null }>(
      `SELECT id, gstin
       FROM suppliers
       WHERE shop_id = $1 AND lower(name) = lower($2)
       LIMIT 1`,
      [shopId, cleanName]
    );
    if (existingByName.rowCount && existingByName.rowCount > 0) {
      if (cleanGstin && !existingByName.rows[0].gstin) {
        await client.query(
          "UPDATE suppliers SET gstin = $2, updated_at = now() WHERE id = $1",
          [existingByName.rows[0].id, cleanGstin]
        );
      }
      return existingByName.rows[0].id;
    }
  }

  const created = await client.query<{ id: string }>(
    `INSERT INTO suppliers (shop_id, name, gstin)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [shopId, cleanName ?? cleanGstin ?? "Unnamed Supplier", cleanGstin]
  );
  return created.rows[0].id;
}

export function sameTimestamp(dbUpdatedAt: string, expectedUpdatedAt: string): boolean {
  const a = new Date(dbUpdatedAt).getTime();
  const b = new Date(expectedUpdatedAt).getTime();
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

const NUMERIC_FIELDS = new Set([
  "taxable",
  "cgst",
  "sgst",
  "igst",
  "other",
  "round_off",
  "total",
  "quantity",
  "free_quantity",
  "rate",
  "discount",
  "tax_rate",
  "tax_amount",
  "amount",
]);

function normalizeDecimalForCompare(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1];
  const intPart = match[2].replace(/^0+(?=\d)/, "");
  const fracPart = (match[3] ?? "").replace(/0+$/, "");
  if (intPart === "0" && fracPart === "") return "0";
  return fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}

/**
 * Compares two field values for `corrections` logging, comparing numeric fields
 * by exact decimal value so `"2"` and `"2.0000"` do not count as an edit.
 */
export function sameFieldValue(
  field: string,
  oldVal: string | null | undefined,
  newVal: string | null | undefined
): boolean {
  const a = oldVal ?? null;
  const b = newVal ?? null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (!NUMERIC_FIELDS.has(field)) return false;
  const normA = normalizeDecimalForCompare(a);
  const normB = normalizeDecimalForCompare(b);
  return normA !== null && normB !== null && normA === normB;
}

const AUDITED_LINE_FIELDS = [
  "raw_name",
  "quantity",
  "free_quantity",
  "unit",
  "rate",
  "discount",
  "tax_rate",
  "tax_amount",
  "amount",
  "batch",
  "expiry",
] as const;

export interface ResolvedPatchLineItem {
  id: string | null;
  row_index: number;
  product_id: string | null;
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
 * Resolves a patched line item against any existing row matched by `id` or `rowIndex`,
 * preserving `id`, `base_quantity`, `boxes`, `metadata`, and omitted optional fields.
 * If `raw_name` changed on an existing row, `product_id` is cleared for re-matching.
 */
export function resolveLineItemForPatch(
  item: PatchLineItemInput,
  prev: LineItemRow | undefined
): ResolvedPatchLineItem {
  const nameChanged =
    prev !== undefined && prev.raw_name.trim() !== item.rawName.trim();
  const prevMeta = prev?.metadata ?? {};
  const nextMeta = nameChanged
    ? {
        ...prevMeta,
        matchStatus: "needs_rematch",
        matchedBy: null,
        matchConfidence: null,
      }
    : prevMeta;

  return {
    id: prev?.id ?? null,
    row_index: item.rowIndex,
    product_id: nameChanged ? null : (prev?.product_id ?? null),
    raw_name: item.rawName,
    quantity: item.quantity !== undefined ? item.quantity : (prev?.quantity ?? null),
    free_quantity:
      item.freeQuantity !== undefined ? item.freeQuantity : (prev?.free_quantity ?? null),
    unit: item.unit !== undefined ? item.unit : (prev?.unit ?? null),
    base_quantity: prev?.base_quantity ?? null,
    rate: item.rate !== undefined ? item.rate : (prev?.rate ?? null),
    discount: item.discount !== undefined ? item.discount : (prev?.discount ?? null),
    tax_rate: item.taxRate !== undefined ? item.taxRate : (prev?.tax_rate ?? null),
    tax_amount:
      item.taxAmount !== undefined ? item.taxAmount : (prev?.tax_amount ?? null),
    amount: item.amount !== undefined ? item.amount : (prev?.amount ?? null),
    batch: item.batch !== undefined ? item.batch : (prev?.batch ?? null),
    expiry: item.expiry !== undefined ? item.expiry : (prev?.expiry ?? null),
    boxes: prev?.boxes ?? null,
    metadata: nextMeta,
  };
}

export interface LineCorrectionEntry {
  field: string;
  oldValue: string | null;
  newValue: string | null;
}

/**
 * Collects field-level `corrections` entries for all edited fields (comparing numbers
 * by exact value), added rows, and removed rows when `lineItems` is updated.
 */
export function collectLineItemCorrections(
  existingRows: LineItemRow[],
  resolvedRows: ResolvedPatchLineItem[]
): LineCorrectionEntry[] {
  const oldById = new Map(existingRows.map((r) => [r.id, r]));
  const oldByIdx = new Map(existingRows.map((r) => [r.row_index, r]));
  const keptIds = new Set(
    resolvedRows.map((r) => r.id).filter((id): id is string => id !== null)
  );
  const entries: LineCorrectionEntry[] = [];

  for (const next of resolvedRows) {
    const prev = next.id ? oldById.get(next.id) : oldByIdx.get(next.row_index);
    for (const field of AUDITED_LINE_FIELDS) {
      const oldVal = prev?.[field] ?? null;
      const newVal = next[field] ?? null;
      if (!sameFieldValue(field, oldVal, newVal)) {
        entries.push({
          field: `lineItems[${next.row_index}].${field}`,
          oldValue: oldVal,
          newValue: newVal,
        });
      }
    }
  }

  for (const prev of existingRows) {
    if (keptIds.has(prev.id)) continue;
    for (const field of AUDITED_LINE_FIELDS) {
      const oldVal = prev[field] ?? null;
      if (oldVal !== null) {
        entries.push({
          field: `lineItems[${prev.row_index}].${field}`,
          oldValue: oldVal,
          newValue: null,
        });
      }
    }
  }

  return entries;
}

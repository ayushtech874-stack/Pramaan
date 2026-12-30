import { z } from "zod";

export const BillFilterQuerySchema = z.object({
  status: z
    .enum(["uploaded", "processing", "needs_review", "approved", "failed"])
    .optional(),
  q: z.string().trim().max(200).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  supplierId: z.string().uuid().optional(),
  undated: z.enum(["true", "false"]).optional(),
});

export type BillFilterQuery = z.infer<typeof BillFilterQuerySchema>;

export function buildBillFilterWhere(filters: BillFilterQuery): {
  whereSql: string;
  values: unknown[];
} {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (filters.status) {
    values.push(filters.status);
    conditions.push(`b.status = $${values.length}`);
  }
  if (filters.q) {
    values.push(`%${filters.q}%`);
    conditions.push(
      `(COALESCE(b.number, '') ILIKE $${values.length} OR COALESCE(s.name, '') ILIKE $${values.length})`
    );
  }
  if (filters.from) {
    values.push(filters.from);
    conditions.push(`b.bill_date >= $${values.length}::date`);
  }
  if (filters.to) {
    values.push(filters.to);
    conditions.push(`b.bill_date <= $${values.length}::date`);
  }
  if (filters.supplierId) {
    values.push(filters.supplierId);
    conditions.push(`b.supplier_id = $${values.length}::uuid`);
  }
  if (filters.undated === "true") {
    conditions.push("b.bill_date IS NULL");
  }

  return {
    whereSql: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    values,
  };
}

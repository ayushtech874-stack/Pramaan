import { z } from "zod";

export const DecimalStringSchema = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/, "Expected a decimal string without currency symbols");

/**
 * Normalised [ymin, xmin, ymax, xmax] bounding box on a 0-1000 scale, plus 1-based page number.
 */
export const BoundingBoxSchema = z.object({
  page: z.number().int().positive(),
  box: z.tuple([
    z.number().min(0).max(1000),
    z.number().min(0).max(1000),
    z.number().min(0).max(1000),
    z.number().min(0).max(1000),
  ]),
});
export type BoundingBox = z.infer<typeof BoundingBoxSchema>;

export const ExtractedItemSchema = z.object({
  raw_name: z.string().min(1),
  quantity: DecimalStringSchema.nullable(),
  free_quantity: DecimalStringSchema.nullable(),
  unit: z.string().nullable(),
  rate: DecimalStringSchema.nullable(),
  discount: DecimalStringSchema.nullable(),
  tax_rate: DecimalStringSchema.nullable(),
  tax_amount: DecimalStringSchema.nullable(),
  amount: DecimalStringSchema.nullable(),
  batch: z.string().nullable(),
  expiry: z.string().nullable(),
  bbox: BoundingBoxSchema.optional(),
});
export type ExtractedItem = z.infer<typeof ExtractedItemSchema>;

export const ExtractionResultSchema = z.object({
  supplier: z.object({
    name: z.string().nullable(),
    gstin: z.string().nullable(),
  }),
  bill: z.object({
    number: z.string().nullable(),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
      .nullable(),
  }),
  items: z.array(ExtractedItemSchema),
  totals: z.object({
    taxable: DecimalStringSchema.nullable(),
    cgst: DecimalStringSchema.nullable(),
    sgst: DecimalStringSchema.nullable(),
    igst: DecimalStringSchema.nullable(),
    other: DecimalStringSchema.nullable(),
    round_off: DecimalStringSchema.nullable(),
    total: DecimalStringSchema.nullable(),
  }),
  bboxes: z.record(z.string(), BoundingBoxSchema).optional(),
});
export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;

export const GroundTruthMetaSchema = z.object({
  bill_id: z.string().min(1),
  supplier_key: z.string().min(1),
  split: z.enum(["dev", "test"]),
  source: z.enum(["synthetic", "real"]),
  style: z.enum(["printed", "handwritten", "handwriting-style"]),
  quality: z.enum(["clean", "blurred", "rotated"]),
  pages: z.number().int().positive(),
});

export const GroundTruthBillSchema = ExtractionResultSchema.extend({
  meta: GroundTruthMetaSchema,
});
export type GroundTruthBill = z.infer<typeof GroundTruthBillSchema>;

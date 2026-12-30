import {
  computeBaseQuantity,
  extractPackFromName,
  normalizeUnitAndSize,
  type BaseUnit,
} from "@pramaan/shared";
import type pg from "pg";

export interface ProductSuggestion {
  productId: string;
  productName: string;
  categoryName: string;
  brandName: string | null;
  packSize: string | null;
  baseUnit: BaseUnit | null;
  similarity: number;
  source: "pg_trgm";
}

export interface MockItemSuggestion {
  isMock: true;
  model: "mock-phase5";
  label: "Mock suggestion — confirm before saving";
  suggestedProductName: string;
  suggestedCategory: string;
  suggestedBrand: string | null;
  packSize: string | null;
  baseUnit: BaseUnit | null;
}

export interface LineMatchOutcome {
  lineItemId: string;
  matchStatus: "matched" | "needs_confirmation" | "unmatched";
  matchedBy: "alias" | null;
  productId: string | null;
  baseQuantity: string | null;
  suggestions: ProductSuggestion[];
  mockSuggestion: MockItemSuggestion | null;
}

interface AliasRow {
  product_id: string;
  pack_size: string | null;
  base_unit: BaseUnit | null;
  box_to_piece: string | null;
  supplier_id: string | null;
}

interface TrgmCandidateRow {
  id: string;
  name: string;
  category_name: string | null;
  brand_name: string | null;
  pack_size: string | null;
  base_unit: BaseUnit | null;
  sim: number;
}

/**
 * Provisional trigram threshold used ONLY for ranking user-confirmed suggestions
 * (never for auto-matching). Untested on real kirana item names until collected.
 */
export const PROVISIONAL_SUGGESTION_THRESHOLD = 0.3;

/**
 * Generates clearly labelled mock suggestions for unknown items in non-production
 * environments. Disabled completely when `nodeEnv === "production"`.
 * Never persisted to products, aliases, or line_items without user confirmation.
 */
export function buildMockSuggestion(
  rawName: string,
  nodeEnv: string
): MockItemSuggestion | null {
  if (nodeEnv === "production") return null;
  const extracted = extractPackFromName(rawName);
  const words = rawName.trim().split(/\s+/);
  return {
    isMock: true,
    model: "mock-phase5",
    label: "Mock suggestion — confirm before saving",
    suggestedProductName: rawName.trim(),
    suggestedCategory: "Uncategorised",
    suggestedBrand: words.length > 1 ? words[0] : null,
    packSize: extracted.packSize,
    baseUnit: extracted.baseUnit,
  };
}

/**
 * Runs v1 product matching on all line items of a bill (works on `needs_review` and `approved`
 * bills without altering any bill totals, dates, status, or line amounts):
 * 1. Exact saved alias + matching pack_size & base_unit -> auto-match.
 *    If pack_size is missing (loose goods), auto-matches ONLY when supplier_id and
 *    unit type (`base_unit` derived from `line.unit`) both match the saved alias.
 * 2. pg_trgm similarity (requiring matching pack_size & base_unit when present) -> suggestions only.
 * 3. Mock batch suggestion for unknown items (non-production only, never auto-saved).
 */
export async function matchBillLineItems(
  client: pg.PoolClient,
  params: {
    shopId: string;
    billId: string;
    supplierId: string | null;
    nodeEnv: string;
  }
): Promise<LineMatchOutcome[]> {
  const linesRes = await client.query<{
    id: string;
    raw_name: string;
    quantity: string | null;
    free_quantity: string | null;
    unit: string | null;
    base_quantity: string | null;
    product_id: string | null;
    metadata: Record<string, unknown>;
  }>(
    `SELECT id, raw_name, quantity::text, free_quantity::text, unit, base_quantity::text, product_id, metadata
     FROM line_items
     WHERE bill_id = $1
     ORDER BY row_index ASC`,
    [params.billId]
  );

  const outcomes: LineMatchOutcome[] = [];

  for (const line of linesRes.rows) {
    // Skip line items that already have a product_id, preserving link, quantity, and status
    if (line.product_id) {
      outcomes.push({
        lineItemId: line.id,
        matchStatus: "matched",
        matchedBy: (line.metadata?.matchedBy as "alias" | null) ?? null,
        productId: line.product_id,
        baseQuantity: line.base_quantity,
        suggestions: [],
        mockSuggestion: null,
      });
      continue;
    }
    const extracted = extractPackFromName(line.raw_name);
    const lineUnitType = line.unit
      ? (normalizeUnitAndSize(1, line.unit)?.baseUnit ?? null)
      : null;

    // 1. Exact saved alias auto-match:
    //    (a) With packSize & baseUnit: exact normalized_alias + pack_size + base_unit
    //    (b) Loose goods (no packSize): exact normalized_alias + same supplier_id + same unit type
    let aliasMatch: AliasRow | null = null;
    if (extracted.normalizedName && extracted.packSize && extracted.baseUnit) {
      const aliasRes = await client.query<AliasRow>(
        `SELECT pa.product_id,
                p.pack_size::text,
                p.base_unit,
                p.box_to_piece::text,
                pa.supplier_id
         FROM product_aliases pa
         JOIN products p ON p.id = pa.product_id AND p.shop_id = pa.shop_id
         WHERE pa.shop_id = $1
           AND pa.normalized_alias = $2
           AND pa.pack_size = $3::numeric
           AND pa.base_unit = $4
           AND (pa.supplier_id = $5::uuid OR pa.supplier_id IS NULL)
         ORDER BY (pa.supplier_id IS NOT NULL) DESC
         LIMIT 1`,
        [
          params.shopId,
          extracted.normalizedName,
          extracted.packSize,
          extracted.baseUnit,
          params.supplierId,
        ]
      );
      if (aliasRes.rowCount && aliasRes.rowCount > 0) {
        aliasMatch = aliasRes.rows[0];
      }
    } else if (
      extracted.normalizedName &&
      !extracted.packSize &&
      params.supplierId &&
      lineUnitType
    ) {
      const looseAliasRes = await client.query<AliasRow>(
        `SELECT pa.product_id,
                p.pack_size::text,
                p.base_unit,
                p.box_to_piece::text,
                pa.supplier_id
         FROM product_aliases pa
         JOIN products p ON p.id = pa.product_id AND p.shop_id = pa.shop_id
         WHERE pa.shop_id = $1
           AND pa.supplier_id = $2::uuid
           AND pa.normalized_alias = $3
           AND pa.pack_size IS NULL
           AND pa.base_unit = $4
         LIMIT 1`,
        [
          params.shopId,
          params.supplierId,
          extracted.normalizedName,
          lineUnitType,
        ]
      );
      if (looseAliasRes.rowCount && looseAliasRes.rowCount > 0) {
        aliasMatch = looseAliasRes.rows[0];
      }
    }

    if (aliasMatch) {
      const effectivePack = aliasMatch.pack_size ?? extracted.packSize;
      const effectiveUnit =
        aliasMatch.base_unit ?? extracted.baseUnit ?? lineUnitType;
      const baseQuantity = computeBaseQuantity({
        quantity: line.quantity,
        freeQuantity: line.free_quantity,
        unit: line.unit,
        packSize: effectivePack,
        baseUnit: effectiveUnit,
        boxToPiece: aliasMatch.box_to_piece,
      });

      const nextMeta = {
        ...line.metadata,
        matchStatus: "matched",
        matchedBy: "alias",
        matchConfidence: 1,
        normalizedName: extracted.normalizedName,
        normalizedPackSize: extracted.packSize,
        normalizedBaseUnit: effectiveUnit,
        suggestions: [],
        mockSuggestion: null,
      };

      await client.query(
        `UPDATE line_items
         SET product_id = $2,
             base_quantity = $3,
             metadata = $4
         WHERE id = $1`,
        [line.id, aliasMatch.product_id, baseQuantity, JSON.stringify(nextMeta)]
      );

      outcomes.push({
        lineItemId: line.id,
        matchStatus: "matched",
        matchedBy: "alias",
        productId: aliasMatch.product_id,
        baseQuantity,
        suggestions: [],
        mockSuggestion: null,
      });
      continue;
    }

    // 2. Fuzzy pg_trgm suggestions ONLY (never auto-matched in v1)
    let suggestions: ProductSuggestion[] = [];
    if (extracted.normalizedName) {
      const trgmRes = await client.query<TrgmCandidateRow>(
        `SELECT p.id,
                p.name,
                c.name AS category_name,
                b.name AS brand_name,
                p.pack_size::text,
                p.base_unit,
                similarity(p.normalized_name, $2)::float8 AS sim
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
         LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
         WHERE p.shop_id = $1
           AND similarity(p.normalized_name, $2) >= $3
           AND (
             ($4::numeric IS NULL AND $5::text IS NULL)
             OR (p.pack_size = $4::numeric AND p.base_unit = $5::text)
           )
         ORDER BY sim DESC, p.name ASC
         LIMIT 5`,
        [
          params.shopId,
          extracted.normalizedName,
          PROVISIONAL_SUGGESTION_THRESHOLD,
          extracted.packSize,
          extracted.baseUnit,
        ]
      );

      suggestions = trgmRes.rows.map((r) => ({
        productId: r.id,
        productName: r.name,
        categoryName: r.category_name ?? "Uncategorised",
        brandName: r.brand_name,
        packSize: r.pack_size,
        baseUnit: r.base_unit,
        similarity: Number(r.sim.toFixed(4)),
        source: "pg_trgm" as const,
      }));
    }

    // 3. Mock suggestion for unknown items (non-production only, never saved automatically)
    const mockSuggestion =
      suggestions.length === 0
        ? buildMockSuggestion(line.raw_name, params.nodeEnv)
        : null;

    const matchStatus =
      suggestions.length > 0 ? "needs_confirmation" : "unmatched";

    const nextMeta = {
      ...line.metadata,
      matchStatus,
      matchedBy: null,
      matchConfidence: suggestions[0]?.similarity ?? null,
      normalizedName: extracted.normalizedName,
      normalizedPackSize: extracted.packSize,
      normalizedBaseUnit: extracted.baseUnit ?? lineUnitType,
      suggestions,
      mockSuggestion,
    };

    await client.query(
      `UPDATE line_items
       SET metadata = $2
       WHERE id = $1`,
      [line.id, JSON.stringify(nextMeta)]
    );

    outcomes.push({
      lineItemId: line.id,
      matchStatus,
      matchedBy: null,
      productId: line.product_id,
      baseQuantity: null,
      suggestions,
      mockSuggestion,
    });
  }

  return outcomes;
}

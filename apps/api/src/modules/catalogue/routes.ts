import { Router, type Request, type Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { extractPackFromName, normalizeItemText } from "@pramaan/shared";
import type { AppConfig } from "../../config/env.js";
import { withShopTransaction } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";

const UuidSchema = z.string().uuid();
const BaseUnitSchema = z.enum(["g", "ml", "pcs", "m"]);
const PositiveDecimalStringSchema = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d{1,4})?$/, "Must be a positive decimal")
  .refine((v) => Number(v) > 0, "Must be greater than 0");

const CreateCategorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  parentId: UuidSchema.nullable().optional(),
});

const PatchCategorySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  parentId: UuidSchema.nullable().optional(),
});

const CreateBrandSchema = z.object({
  name: z.string().trim().min(1).max(120),
});

const CreateProductSchema = z.object({
  name: z.string().trim().min(1).max(200),
  categoryId: UuidSchema.nullable().optional(),
  brandId: UuidSchema.nullable().optional(),
  brandName: z.string().trim().min(1).max(120).nullable().optional(),
  packSize: PositiveDecimalStringSchema.nullable().optional(),
  baseUnit: BaseUnitSchema.nullable().optional(),
  boxToPiece: PositiveDecimalStringSchema.nullable().optional(),
});

const PatchProductSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  categoryId: UuidSchema.nullable().optional(),
  brandId: UuidSchema.nullable().optional(),
  brandName: z.string().trim().min(1).max(120).nullable().optional(),
  packSize: PositiveDecimalStringSchema.nullable().optional(),
  baseUnit: BaseUnitSchema.nullable().optional(),
  boxToPiece: PositiveDecimalStringSchema.nullable().optional(),
});

function toSlug(name: string): string {
  const slug = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `cat-${Date.now()}`;
}

async function resolveOrCreateBrand(
  client: pg.PoolClient,
  shopId: string,
  brandName: string
): Promise<string> {
  const norm = normalizeItemText(brandName);
  const existing = await client.query<{ id: string }>(
    "SELECT id FROM brands WHERE shop_id = $1 AND normalized_name = $2 LIMIT 1",
    [shopId, norm]
  );
  if (existing.rowCount && existing.rowCount > 0) {
    return existing.rows[0].id;
  }
  const inserted = await client.query<{ id: string }>(
    "INSERT INTO brands (shop_id, name, normalized_name) VALUES ($1, $2, $3) RETURNING id",
    [shopId, brandName.trim(), norm]
  );
  return inserted.rows[0].id;
}

export function createCatalogueRouter(deps: {
  pool: pg.Pool;
  config: AppConfig;
}): Router {
  const router = Router();
  const auth = requireAuth(deps.pool, deps.config.jwtAccessSecret);

  // ---- Categories ----
  router.get("/categories", auth, async (req: Request, res: Response) => {
    const { shopId } = req.auth!;
    const rows = await withShopTransaction(deps.pool, shopId, async (client) => {
      const r = await client.query(
        `SELECT id, parent_id, name, slug, is_default, created_at, updated_at
         FROM categories
         ORDER BY is_default DESC, name ASC`
      );
      return r.rows;
    });
    res.json({ categories: rows });
  });

  router.post("/categories", auth, async (req: Request, res: Response) => {
    const parsed = CreateCategorySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD", message: parsed.error.issues[0]?.message });
      return;
    }
    const { shopId } = req.auth!;
    const { name, parentId } = parsed.data;
    try {
      const created = await withShopTransaction(deps.pool, shopId, async (client) => {
        const r = await client.query(
          `INSERT INTO categories (shop_id, parent_id, name, slug, is_default)
           VALUES ($1, $2, $3, $4, false)
           RETURNING id, parent_id, name, slug, is_default, created_at, updated_at`,
          [shopId, parentId ?? null, name, toSlug(name)]
        );
        return r.rows[0];
      });
      res.status(201).json({ category: created });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === "23505") {
        res.status(409).json({ error: "CATEGORY_EXISTS", message: "Category already exists" });
        return;
      }
      if (pgErr?.code === "23503") {
        res.status(400).json({ error: "INVALID_PARENT", message: "Parent category not found" });
        return;
      }
      throw err;
    }
  });

  router.patch("/categories/:id", auth, async (req: Request, res: Response) => {
    const idOk = UuidSchema.safeParse(req.params.id);
    if (!idOk.success) {
      res.status(400).json({ error: "Invalid category id" });
      return;
    }
    const parsed = PatchCategorySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD", message: parsed.error.issues[0]?.message });
      return;
    }
    if (parsed.data.parentId === idOk.data) {
      res.status(400).json({ error: "INVALID_PARENT", message: "Category cannot be its own parent" });
      return;
    }
    const { shopId } = req.auth!;
    try {
      const updated = await withShopTransaction(deps.pool, shopId, async (client) => {
        const cur = await client.query<{ name: string; slug: string; parent_id: string | null }>(
          "SELECT name, slug, parent_id FROM categories WHERE id = $1",
          [idOk.data]
        );
        if (cur.rowCount === 0) return null;
        const nextName = parsed.data.name ?? cur.rows[0].name;
        const nextSlug = parsed.data.name ? toSlug(parsed.data.name) : cur.rows[0].slug;
        const nextParent =
          parsed.data.parentId !== undefined ? parsed.data.parentId : cur.rows[0].parent_id;
        const r = await client.query(
          `UPDATE categories
           SET name = $2, slug = $3, parent_id = $4, updated_at = now()
           WHERE id = $1
           RETURNING id, parent_id, name, slug, is_default, created_at, updated_at`,
          [idOk.data, nextName, nextSlug, nextParent]
        );
        return r.rows[0];
      });
      if (!updated) {
        res.status(404).json({ error: "Category not found" });
        return;
      }
      res.json({ category: updated });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === "23505") {
        res.status(409).json({ error: "CATEGORY_EXISTS", message: "Category already exists" });
        return;
      }
      throw err;
    }
  });

  // ---- Brands ----
  router.get("/brands", auth, async (req: Request, res: Response) => {
    const { shopId } = req.auth!;
    const rows = await withShopTransaction(deps.pool, shopId, async (client) => {
      const r = await client.query(
        "SELECT id, name, normalized_name, created_at FROM brands ORDER BY name ASC"
      );
      return r.rows;
    });
    res.json({ brands: rows });
  });

  router.post("/brands", auth, async (req: Request, res: Response) => {
    const parsed = CreateBrandSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }
    const { shopId } = req.auth!;
    const norm = normalizeItemText(parsed.data.name);
    if (!norm) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }
    const brand = await withShopTransaction(deps.pool, shopId, async (client) => {
      const existing = await client.query(
        "SELECT id, name, normalized_name, created_at FROM brands WHERE shop_id = $1 AND normalized_name = $2 LIMIT 1",
        [shopId, norm]
      );
      if (existing.rowCount && existing.rowCount > 0) return existing.rows[0];
      const ins = await client.query(
        "INSERT INTO brands (shop_id, name, normalized_name) VALUES ($1, $2, $3) RETURNING id, name, normalized_name, created_at",
        [shopId, parsed.data.name, norm]
      );
      return ins.rows[0];
    });
    res.status(201).json({ brand });
  });

  // ---- Products ----
  router.get("/products", auth, async (req: Request, res: Response) => {
    const { shopId } = req.auth!;
    const q = typeof req.query.q === "string" ? normalizeItemText(req.query.q) : "";
    const rows = await withShopTransaction(deps.pool, shopId, async (client) => {
      const r = await client.query(
        `SELECT p.id, p.name, p.normalized_name, p.category_id,
                COALESCE(c.name, 'Uncategorised') AS category_name,
                p.brand_id, b.name AS brand_name,
                p.pack_size::text, p.base_unit, p.box_to_piece::text,
                p.created_at, p.updated_at
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
         LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
         WHERE ($1 = '' OR p.normalized_name LIKE '%' || $1 || '%' OR lower(p.name) LIKE '%' || $1 || '%')
         ORDER BY p.name ASC
         LIMIT 200`,
        [q]
      );
      return r.rows;
    });
    res.json({ products: rows });
  });

  router.post("/products", auth, async (req: Request, res: Response) => {
    const parsed = CreateProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD", message: parsed.error.issues[0]?.message });
      return;
    }
    const { shopId } = req.auth!;
    const input = parsed.data;
    const extracted = extractPackFromName(input.name);
    const normName = extracted.normalizedName || normalizeItemText(input.name);
    const packSize = input.packSize !== undefined ? input.packSize : extracted.packSize;
    const baseUnit = input.baseUnit !== undefined ? input.baseUnit : extracted.baseUnit;

    try {
      const created = await withShopTransaction(deps.pool, shopId, async (client) => {
        let brandId = input.brandId ?? null;
        if (!brandId && input.brandName) {
          brandId = await resolveOrCreateBrand(client, shopId, input.brandName);
        }
        const ins = await client.query<{ id: string }>(
          `INSERT INTO products (shop_id, category_id, brand_id, name, normalized_name, pack_size, base_unit, box_to_piece)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id`,
          [
            shopId,
            input.categoryId ?? null,
            brandId,
            input.name,
            normName,
            packSize ?? null,
            baseUnit ?? null,
            input.boxToPiece ?? null,
          ]
        );
        const full = await client.query(
          `SELECT p.id, p.name, p.normalized_name, p.category_id,
                  COALESCE(c.name, 'Uncategorised') AS category_name,
                  p.brand_id, b.name AS brand_name,
                  p.pack_size::text, p.base_unit, p.box_to_piece::text,
                  p.created_at, p.updated_at
           FROM products p
           LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
           LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
           WHERE p.id = $1`,
          [ins.rows[0].id]
        );
        return full.rows[0];
      });
      res.status(201).json({ product: created });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === "23503") {
        res.status(400).json({ error: "INVALID_REFERENCE", message: "Category or brand not found" });
        return;
      }
      throw err;
    }
  });

  router.patch("/products/:id", auth, async (req: Request, res: Response) => {
    const idOk = UuidSchema.safeParse(req.params.id);
    if (!idOk.success) {
      res.status(400).json({ error: "Invalid product id" });
      return;
    }
    const parsed = PatchProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD", message: parsed.error.issues[0]?.message });
      return;
    }
    const { shopId } = req.auth!;
    const input = parsed.data;

    try {
      const updated = await withShopTransaction(deps.pool, shopId, async (client) => {
        const cur = await client.query<{
          name: string;
          normalized_name: string;
          category_id: string | null;
          brand_id: string | null;
          pack_size: string | null;
          base_unit: string | null;
          box_to_piece: string | null;
        }>(
          "SELECT name, normalized_name, category_id, brand_id, pack_size::text, base_unit, box_to_piece::text FROM products WHERE id = $1",
          [idOk.data]
        );
        if (cur.rowCount === 0) return null;
        const row = cur.rows[0];

        const nextName = input.name ?? row.name;
        const nextNorm = input.name ? (extractPackFromName(input.name).normalizedName || normalizeItemText(input.name)) : row.normalized_name;
        const nextCat = input.categoryId !== undefined ? input.categoryId : row.category_id;
        let nextBrand = input.brandId !== undefined ? input.brandId : row.brand_id;
        if (input.brandName !== undefined) {
          nextBrand = input.brandName ? await resolveOrCreateBrand(client, shopId, input.brandName) : null;
        }
        const nextPack = input.packSize !== undefined ? input.packSize : row.pack_size;
        const nextUnit = input.baseUnit !== undefined ? input.baseUnit : row.base_unit;
        const nextBox = input.boxToPiece !== undefined ? input.boxToPiece : row.box_to_piece;

        await client.query(
          `UPDATE products
           SET name = $2, normalized_name = $3, category_id = $4, brand_id = $5,
               pack_size = $6, base_unit = $7, box_to_piece = $8, updated_at = now()
           WHERE id = $1`,
          [idOk.data, nextName, nextNorm, nextCat, nextBrand, nextPack, nextUnit, nextBox]
        );

        const full = await client.query(
          `SELECT p.id, p.name, p.normalized_name, p.category_id,
                  COALESCE(c.name, 'Uncategorised') AS category_name,
                  p.brand_id, b.name AS brand_name,
                  p.pack_size::text, p.base_unit, p.box_to_piece::text,
                  p.created_at, p.updated_at
           FROM products p
           LEFT JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
           LEFT JOIN brands b ON b.id = p.brand_id AND b.shop_id = p.shop_id
           WHERE p.id = $1`,
          [idOk.data]
        );
        return full.rows[0];
      });
      if (!updated) {
        res.status(404).json({ error: "Product not found" });
        return;
      }
      res.json({ product: updated });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === "23503") {
        res.status(400).json({ error: "INVALID_REFERENCE", message: "Category or brand not found" });
        return;
      }
      throw err;
    }
  });

  // ---- Aliases ----
  router.get("/aliases", auth, async (req: Request, res: Response) => {
    const { shopId } = req.auth!;
    const rows = await withShopTransaction(deps.pool, shopId, async (client) => {
      const r = await client.query(
        `SELECT pa.id, pa.supplier_id, s.name AS supplier_name,
                pa.product_id, p.name AS product_name,
                pa.alias, pa.normalized_alias, pa.pack_size::text, pa.base_unit,
                pa.created_at, pa.updated_at
         FROM product_aliases pa
         JOIN products p ON p.id = pa.product_id AND p.shop_id = pa.shop_id
         LEFT JOIN suppliers s ON s.id = pa.supplier_id AND s.shop_id = pa.shop_id
         ORDER BY pa.updated_at DESC
         LIMIT 200`
      );
      return r.rows;
    });
    res.json({ aliases: rows });
  });

  router.delete("/aliases/:id", auth, async (req: Request, res: Response) => {
    const idOk = UuidSchema.safeParse(req.params.id);
    if (!idOk.success) {
      res.status(400).json({ error: "Invalid alias id" });
      return;
    }
    const { shopId } = req.auth!;
    const deleted = await withShopTransaction(deps.pool, shopId, async (client) => {
      const r = await client.query(
        "DELETE FROM product_aliases WHERE id = $1 RETURNING id",
        [idOk.data]
      );
      return (r.rowCount ?? 0) > 0;
    });
    if (!deleted) {
      res.status(404).json({ error: "Alias not found" });
      return;
    }
    res.status(204).send();
  });

  return router;
}

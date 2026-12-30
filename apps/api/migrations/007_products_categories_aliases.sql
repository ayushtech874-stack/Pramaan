-- Migration 007: Product Matching, Categories, Brands, Aliases & Default Sector Categories
-- Enforces composite (shop_id, ...) foreign keys, pg_trgm indexing,
-- one base unit per type (g, ml, pcs, m), and strict RLS for pramaan_app.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Categories
CREATE TABLE categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  parent_id UUID,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  slug TEXT NOT NULL CHECK (length(trim(slug)) > 0),
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_id, id),
  FOREIGN KEY (shop_id, parent_id) REFERENCES categories(shop_id, id) ON DELETE SET NULL (parent_id)
);

CREATE UNIQUE INDEX idx_categories_shop_parent_name
  ON categories (
    shop_id,
    COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(name)
  );

-- 2. Brands
CREATE TABLE brands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  normalized_name TEXT NOT NULL CHECK (length(trim(normalized_name)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_id, id),
  UNIQUE (shop_id, normalized_name)
);

-- 3. Products (one base unit per type: g, ml, pcs, m)
CREATE TABLE products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  category_id UUID,
  brand_id UUID,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  normalized_name TEXT NOT NULL CHECK (length(trim(normalized_name)) > 0),
  pack_size NUMERIC(12, 4) CHECK (pack_size IS NULL OR pack_size > 0),
  base_unit TEXT CHECK (base_unit IS NULL OR base_unit IN ('g', 'ml', 'pcs', 'm')),
  box_to_piece NUMERIC(12, 4) CHECK (box_to_piece IS NULL OR box_to_piece > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_id, id),
  FOREIGN KEY (shop_id, category_id) REFERENCES categories(shop_id, id) ON DELETE SET NULL (category_id),
  FOREIGN KEY (shop_id, brand_id) REFERENCES brands(shop_id, id) ON DELETE SET NULL (brand_id)
);

CREATE INDEX idx_products_shop_norm_trgm
  ON products USING gin (normalized_name gin_trgm_ops);

CREATE INDEX idx_products_shop_pack
  ON products (shop_id, base_unit, pack_size);

-- 4. Product Aliases (pack size and unit stay part of the alias)
CREATE TABLE product_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  supplier_id UUID,
  product_id UUID NOT NULL,
  alias TEXT NOT NULL CHECK (length(trim(alias)) > 0),
  normalized_alias TEXT NOT NULL CHECK (length(trim(normalized_alias)) > 0),
  pack_size NUMERIC(12, 4) CHECK (pack_size IS NULL OR pack_size > 0),
  base_unit TEXT CHECK (base_unit IS NULL OR base_unit IN ('g', 'ml', 'pcs', 'm')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (shop_id, supplier_id) REFERENCES suppliers(shop_id, id) ON DELETE CASCADE,
  FOREIGN KEY (shop_id, product_id) REFERENCES products(shop_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_product_aliases_unique
  ON product_aliases (
    shop_id,
    COALESCE(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid),
    normalized_alias,
    COALESCE(pack_size, -1),
    COALESCE(base_unit, '')
  );

-- 5. Link line_items.product_id with composite FK (never clears shop_id on delete)
ALTER TABLE line_items
  ADD CONSTRAINT line_items_shop_product_fk
  FOREIGN KEY (shop_id, product_id)
  REFERENCES products(shop_id, id)
  ON DELETE SET NULL (product_id);

CREATE INDEX idx_line_items_shop_product
  ON line_items (shop_id, product_id)
  WHERE product_id IS NOT NULL;

-- 6. Least-Privilege Grants
REVOKE ALL ON TABLE
  categories,
  brands,
  products,
  product_aliases
FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  categories,
  brands,
  products,
  product_aliases
TO pramaan_app;

-- 7. Row-Level Security (RLS) on every new table
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY categories_shop_isolation ON categories
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
ALTER TABLE brands FORCE ROW LEVEL SECURITY;
CREATE POLICY brands_shop_isolation ON brands
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY products_shop_isolation ON products
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE product_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_aliases FORCE ROW LEVEL SECURITY;
CREATE POLICY product_aliases_shop_isolation ON product_aliases
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

-- 8. Default categories per sector (SECURITY INVOKER — runs within caller's shop context)
CREATE OR REPLACE FUNCTION seed_default_categories(p_shop_id UUID, p_sector TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_sector = 'kirana' THEN
    INSERT INTO categories (shop_id, name, slug, is_default) VALUES
      (p_shop_id, 'Staples & Grains', 'staples-grains', true),
      (p_shop_id, 'Oil & Ghee', 'oil-ghee', true),
      (p_shop_id, 'Dairy & Bakery', 'dairy-bakery', true),
      (p_shop_id, 'Beverages', 'beverages', true),
      (p_shop_id, 'Snacks & Biscuits', 'snacks-biscuits', true),
      (p_shop_id, 'Masala & Spices', 'masala-spices', true),
      (p_shop_id, 'Personal Care', 'personal-care', true),
      (p_shop_id, 'Household & Cleaning', 'household-cleaning', true)
    ON CONFLICT DO NOTHING;
  ELSIF p_sector = 'pharmacy' THEN
    INSERT INTO categories (shop_id, name, slug, is_default) VALUES
      (p_shop_id, 'Tablets & Capsules', 'tablets-capsules', true),
      (p_shop_id, 'Syrups & Liquids', 'syrups-liquids', true),
      (p_shop_id, 'Injections', 'injections', true),
      (p_shop_id, 'Ointments & Drops', 'ointments-drops', true),
      (p_shop_id, 'Surgical & Devices', 'surgical-devices', true),
      (p_shop_id, 'Baby & Nutrition', 'baby-nutrition', true)
    ON CONFLICT DO NOTHING;
  ELSIF p_sector = 'hardware' THEN
    INSERT INTO categories (shop_id, name, slug, is_default) VALUES
      (p_shop_id, 'Fasteners & Nails', 'fasteners-nails', true),
      (p_shop_id, 'Pipes & Fittings', 'pipes-fittings', true),
      (p_shop_id, 'Electrical', 'electrical', true),
      (p_shop_id, 'Paint & Adhesives', 'paint-adhesives', true),
      (p_shop_id, 'Hand Tools', 'hand-tools', true),
      (p_shop_id, 'Cement & Building', 'cement-building', true)
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO categories (shop_id, name, slug, is_default) VALUES
      (p_shop_id, 'General Merchandise', 'general-merchandise', true),
      (p_shop_id, 'Packaging', 'packaging', true),
      (p_shop_id, 'Consumables', 'consumables', true)
    ON CONFLICT DO NOTHING;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION seed_default_categories(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seed_default_categories(UUID, TEXT) TO pramaan_app;

-- Backfill default categories for any existing shops
DO $$
DECLARE
  s RECORD;
BEGIN
  FOR s IN SELECT id, sector FROM shops LOOP
    PERFORM seed_default_categories(s.id, s.sector);
  END LOOP;
END;
$$;

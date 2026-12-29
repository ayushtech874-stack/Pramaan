-- Phase 3(a): Suppliers, Bills, Bill Files, Line Items, Extraction Runs,
-- Pending File Deletions (RLS + Sweeper Role), Composite Foreign Keys, and Grants

-- 1. Least-Privilege File Sweeper Role (password set via env in migrate.ts)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pramaan_file_sweeper') THEN
    CREATE ROLE pramaan_file_sweeper LOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO pramaan_file_sweeper;

-- 2. Tables
CREATE TABLE suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  gstin TEXT,
  delivery_days INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_id, id)
);

CREATE INDEX idx_suppliers_shop_id ON suppliers(shop_id);

CREATE TABLE bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  supplier_id UUID,
  number TEXT,
  bill_date DATE,
  taxable NUMERIC(14, 2),
  cgst NUMERIC(14, 2),
  sgst NUMERIC(14, 2),
  igst NUMERIC(14, 2),
  other NUMERIC(14, 2),
  round_off NUMERIC(14, 2),
  total NUMERIC(14, 2),
  status TEXT NOT NULL CHECK (status IN ('uploaded', 'processing', 'needs_review', 'approved', 'failed')),
  blur_warning BOOLEAN NOT NULL DEFAULT false,
  duplicate_of_bill_id UUID,
  error_code TEXT,
  error_message TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_id, id),
  FOREIGN KEY (shop_id, supplier_id) REFERENCES suppliers(shop_id, id) ON DELETE SET NULL (supplier_id),
  FOREIGN KEY (shop_id, duplicate_of_bill_id) REFERENCES bills(shop_id, id) ON DELETE SET NULL (duplicate_of_bill_id)
);

CREATE INDEX idx_bills_shop_status ON bills(shop_id, status, created_at DESC);

CREATE TABLE bill_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  page INT NOT NULL CHECK (page >= 1 AND page <= 5),
  storage_key TEXT NOT NULL UNIQUE CHECK (storage_key LIKE ('shops/' || shop_id::text || '/%')),
  mime_type TEXT NOT NULL,
  size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  sha256 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (bill_id, page),
  UNIQUE (shop_id, id),
  FOREIGN KEY (shop_id, bill_id) REFERENCES bills(shop_id, id) ON DELETE CASCADE
);

-- Non-unique index for duplicate file warning within a shop
CREATE INDEX idx_bill_files_shop_sha256 ON bill_files(shop_id, sha256);

CREATE TABLE line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  row_index INT NOT NULL CHECK (row_index >= 0),
  product_id UUID,
  raw_name TEXT NOT NULL,
  quantity NUMERIC(14, 4),
  free_quantity NUMERIC(14, 4),
  unit TEXT,
  base_quantity NUMERIC(14, 4),
  rate NUMERIC(14, 4),
  discount NUMERIC(14, 2),
  tax_rate NUMERIC(6, 2),
  tax_amount NUMERIC(14, 2),
  amount NUMERIC(14, 2),
  batch TEXT,
  expiry DATE,
  boxes JSONB,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (bill_id, row_index),
  FOREIGN KEY (shop_id, bill_id) REFERENCES bills(shop_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_line_items_shop_bill ON line_items(shop_id, bill_id);

CREATE TABLE extraction_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INT NOT NULL DEFAULT 0,
  raw_output JSONB,
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (shop_id, bill_id) REFERENCES bills(shop_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_extraction_runs_shop_bill ON extraction_runs(shop_id, bill_id);

-- Outbox table for reliable S3 file deletion:
-- shop_id has NO foreign key so entries survive shop account deletion until S3 confirms.
CREATE TABLE pending_file_deletions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL,
  storage_key TEXT NOT NULL UNIQUE CHECK (storage_key LIKE ('shops/' || shop_id::text || '/%')),
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Least-Privilege Grants
REVOKE ALL ON TABLE
  suppliers,
  bills,
  bill_files,
  line_items,
  extraction_runs,
  pending_file_deletions
FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE suppliers TO pramaan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE bills TO pramaan_app;
GRANT SELECT, INSERT, DELETE ON TABLE bill_files TO pramaan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE line_items TO pramaan_app;
GRANT SELECT, INSERT, DELETE ON TABLE extraction_runs TO pramaan_app;

-- pramaan_app can only queue and read its own shop's pending_file_deletions (cannot UPDATE or DELETE)
GRANT SELECT, INSERT ON TABLE pending_file_deletions TO pramaan_app;

-- pramaan_file_sweeper can only read, increment attempts, and delete from pending_file_deletions
GRANT SELECT, UPDATE, DELETE ON TABLE pending_file_deletions TO pramaan_file_sweeper;

-- Allow pramaan_auth_definer to queue bill_files into pending_file_deletions during account deletion
-- (SELECT is required by PostgreSQL for ON CONFLICT (storage_key) arbiter checks)
GRANT SELECT ON TABLE bill_files TO pramaan_auth_definer;
GRANT SELECT, INSERT ON TABLE pending_file_deletions TO pramaan_auth_definer;

-- 4. Row-Level Security (RLS) on every new table
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY suppliers_shop_isolation ON suppliers
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE bills FORCE ROW LEVEL SECURITY;
CREATE POLICY bills_shop_isolation ON bills
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE bill_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_files FORCE ROW LEVEL SECURITY;
CREATE POLICY bill_files_shop_isolation ON bill_files
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE line_items FORCE ROW LEVEL SECURITY;
CREATE POLICY line_items_shop_isolation ON line_items
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE extraction_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE extraction_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY extraction_runs_shop_isolation ON extraction_runs
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE pending_file_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_file_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY pending_deletions_app_isolation ON pending_file_deletions
  FOR ALL TO pramaan_app
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

CREATE POLICY pending_deletions_sweeper_all ON pending_file_deletions
  FOR ALL TO pramaan_file_sweeper
  USING (true)
  WITH CHECK (true);

-- 5. Update auth_delete_shop_account() to queue stored bill_files into pending_file_deletions
-- atomically before cascading deletes remove the shop's rows.
CREATE OR REPLACE FUNCTION auth_delete_shop_account()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shop_id UUID := app_current_shop_id();
  v_acting_user_id UUID := app_current_user_id();
  v_is_owner BOOLEAN;
  v_user_ids UUID[];
  v_deleted_shop UUID;
BEGIN
  IF v_shop_id IS NULL OR v_acting_user_id IS NULL THEN
    RAISE EXCEPTION 'shop and user context required' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM shops WHERE id = v_shop_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM memberships m
    WHERE m.user_id = v_acting_user_id
      AND m.shop_id = v_shop_id
      AND m.role = 'owner'
  ) INTO v_is_owner;

  IF NOT v_is_owner THEN
    RAISE EXCEPTION 'owner role required for this shop' USING ERRCODE = '42501';
  END IF;

  INSERT INTO pending_file_deletions (shop_id, storage_key)
  SELECT v_shop_id, bf.storage_key
  FROM bill_files bf
  WHERE bf.shop_id = v_shop_id
  ON CONFLICT (storage_key) DO NOTHING;

  SELECT COALESCE(array_agg(user_id), ARRAY[]::UUID[])
  INTO v_user_ids
  FROM memberships
  WHERE shop_id = v_shop_id;

  IF array_length(v_user_ids, 1) IS NOT NULL THEN
    DELETE FROM users
    WHERE id = ANY(v_user_ids);
  END IF;

  DELETE FROM shops
  WHERE id = v_shop_id
  RETURNING id INTO v_deleted_shop;

  RETURN v_deleted_shop IS NOT NULL;
END;
$$;

ALTER FUNCTION auth_delete_shop_account() OWNER TO pramaan_auth_definer;
REVOKE ALL ON FUNCTION auth_delete_shop_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_delete_shop_account() TO pramaan_app;

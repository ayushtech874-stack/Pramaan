-- Phase 4(b): Derived/Rendered Page Images, Corrections Audit Log,
-- Approval Metadata, Orphan-Sweep Protection & Account Deletion Updates

-- 1. Derived / rendered page images (PDF pages -> PNG, rotated/resized images)
CREATE TABLE bill_rendered_pages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  page INT NOT NULL CHECK (page >= 1 AND page <= 5),
  storage_key TEXT NOT NULL UNIQUE CHECK (storage_key LIKE ('shops/' || shop_id::text || '/%')),
  mime_type TEXT NOT NULL DEFAULT 'image/png',
  width INT NOT NULL CHECK (width > 0),
  height INT NOT NULL CHECK (height > 0),
  size_bytes INT NOT NULL CHECK (size_bytes > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (bill_id, page),
  FOREIGN KEY (shop_id, bill_id) REFERENCES bills(shop_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_bill_rendered_pages_shop_bill ON bill_rendered_pages(shop_id, bill_id);

REVOKE ALL ON TABLE bill_rendered_pages FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON TABLE bill_rendered_pages TO pramaan_app;
GRANT SELECT ON TABLE bill_rendered_pages TO pramaan_auth_definer;

ALTER TABLE bill_rendered_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_rendered_pages FORCE ROW LEVEL SECURITY;
CREATE POLICY bill_rendered_pages_shop_isolation ON bill_rendered_pages
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

-- 2. Approval metadata on bills & Corrections audit log (used in Phase 4c)
ALTER TABLE bills
  ADD COLUMN approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN approved_at TIMESTAMPTZ;

CREATE TABLE corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id UUID NOT NULL,
  bill_id UUID NOT NULL,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (shop_id, bill_id) REFERENCES bills(shop_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_corrections_shop_bill ON corrections(shop_id, bill_id);

REVOKE ALL ON TABLE corrections FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE corrections TO pramaan_app;

ALTER TABLE corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE corrections FORCE ROW LEVEL SECURITY;
CREATE POLICY corrections_shop_isolation ON corrections
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

-- 3. Protect derived page images from the orphan sweep while their bill exists
CREATE OR REPLACE FUNCTION sweeper_find_unreferenced_keys(p_keys TEXT[])
RETURNS TABLE (storage_key TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_keys IS NULL OR array_length(p_keys, 1) IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT k
  FROM unnest(p_keys) AS k
  WHERE NOT EXISTS (
    SELECT 1 FROM bill_files bf WHERE bf.storage_key = k
  )
  AND NOT EXISTS (
    SELECT 1 FROM bill_rendered_pages brp WHERE brp.storage_key = k
  );
END;
$$;

-- 4. Queue both original bill_files AND derived bill_rendered_pages on shop account deletion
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

  INSERT INTO pending_file_deletions (shop_id, storage_key)
  SELECT v_shop_id, brp.storage_key
  FROM bill_rendered_pages brp
  WHERE brp.shop_id = v_shop_id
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

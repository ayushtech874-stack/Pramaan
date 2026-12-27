-- Phase 1(d): Lock the shops row during staff creation and shop account deletion
-- so concurrent add-staff + delete-account cannot leave an orphaned user.

GRANT UPDATE ON TABLE shops TO pramaan_auth_definer;

CREATE OR REPLACE FUNCTION auth_create_staff_member(
  p_email TEXT,
  p_password_hash TEXT
)
RETURNS TABLE (
  user_id UUID,
  email TEXT,
  role TEXT,
  must_change_password BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shop_id UUID := app_current_shop_id();
  v_acting_user_id UUID := app_current_user_id();
  v_is_owner BOOLEAN;
  v_new_user_id UUID;
  v_email TEXT;
BEGIN
  IF v_shop_id IS NULL OR v_acting_user_id IS NULL THEN
    RAISE EXCEPTION 'shop and user context required' USING ERRCODE = '42501';
  END IF;

  -- Lock the shop row so concurrent account deletion serializes
  PERFORM 1 FROM shops WHERE id = v_shop_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shop not found' USING ERRCODE = '42501';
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

  INSERT INTO users (email, password_hash, must_change_password)
  VALUES (lower(trim(p_email)), p_password_hash, true)
  RETURNING id, users.email INTO v_new_user_id, v_email;

  INSERT INTO memberships (user_id, shop_id, role)
  VALUES (v_new_user_id, v_shop_id, 'staff');

  RETURN QUERY SELECT v_new_user_id, v_email, 'staff'::text, true;
END;
$$;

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

  -- Lock the shop row so concurrent staff creation serializes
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

ALTER FUNCTION auth_create_staff_member(TEXT, TEXT) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_delete_shop_account() OWNER TO pramaan_auth_definer;

REVOKE ALL ON FUNCTION auth_create_staff_member(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_delete_shop_account() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_create_staff_member(TEXT, TEXT) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_delete_shop_account() TO pramaan_app;

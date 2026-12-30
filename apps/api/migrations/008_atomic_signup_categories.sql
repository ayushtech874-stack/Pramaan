-- Migration 008: Atomic Signup + Default Category Seeding
-- Ensures user, shop, owner membership, and default sector categories
-- succeed or fail together inside auth_signup_shop.

GRANT INSERT ON TABLE categories TO pramaan_auth_definer;
GRANT EXECUTE ON FUNCTION seed_default_categories(UUID, TEXT) TO pramaan_auth_definer;

CREATE OR REPLACE FUNCTION auth_signup_shop(
  p_email TEXT,
  p_password_hash TEXT,
  p_shop_name TEXT,
  p_sector TEXT
)
RETURNS TABLE (
  user_id UUID,
  shop_id UUID,
  role TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_shop_id UUID;
BEGIN
  INSERT INTO users (email, password_hash, must_change_password)
  VALUES (lower(trim(p_email)), p_password_hash, false)
  RETURNING id INTO v_user_id;

  INSERT INTO shops (name, sector)
  VALUES (trim(p_shop_name), p_sector)
  RETURNING id INTO v_shop_id;

  INSERT INTO memberships (user_id, shop_id, role)
  VALUES (v_user_id, v_shop_id, 'owner');

  PERFORM seed_default_categories(v_shop_id, p_sector);

  RETURN QUERY SELECT v_user_id, v_shop_id, 'owner'::text;
END;
$$;

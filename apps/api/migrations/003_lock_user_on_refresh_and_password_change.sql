-- Phase 1 review fix: Lock the users row before touching refresh_tokens in both
-- auth_rotate_refresh_token and auth_change_password so concurrent refresh + password
-- change serialize without deadlock and no token from a concurrent refresh survives.

CREATE OR REPLACE FUNCTION auth_rotate_refresh_token(
  p_old_token_hash TEXT,
  p_new_token_hash TEXT,
  p_new_expires_at TIMESTAMPTZ
)
RETURNS TABLE (
  status TEXT,
  user_id UUID,
  shop_id UUID,
  role TEXT,
  must_change_password BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_lookup_user_id UUID;
  v_token RECORD;
  v_member RECORD;
BEGIN
  -- 1. Find user_id without locking first, so we always lock users BEFORE refresh_tokens
  SELECT rt.user_id
  INTO v_lookup_user_id
  FROM refresh_tokens rt
  WHERE rt.token_hash = p_old_token_hash;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;

  -- 2. Lock the user row first (same lock order as auth_change_password)
  SELECT u.id AS user_id, u.must_change_password, m.shop_id, m.role
  INTO v_member
  FROM users u
  JOIN memberships m ON m.user_id = u.id
  WHERE u.id = v_lookup_user_id
  FOR UPDATE OF u;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;

  -- 3. Now lock and re-read the refresh_tokens row after any concurrent password change
  SELECT rt.id, rt.user_id, rt.expires_at, rt.revoked_at
  INTO v_token
  FROM refresh_tokens rt
  WHERE rt.token_hash = p_old_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;

  IF v_token.revoked_at IS NOT NULL THEN
    UPDATE refresh_tokens
    SET revoked_at = now()
    WHERE refresh_tokens.user_id = v_token.user_id
      AND revoked_at IS NULL;

    RETURN QUERY SELECT 'reused'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;

  IF v_token.expires_at <= now() THEN
    RETURN QUERY SELECT 'expired'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;

  UPDATE refresh_tokens
  SET revoked_at = now()
  WHERE id = v_token.id;

  INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
  VALUES (v_token.user_id, p_new_token_hash, p_new_expires_at);

  RETURN QUERY SELECT
    'ok'::text,
    v_member.user_id,
    v_member.shop_id,
    v_member.role,
    v_member.must_change_password;
END;
$$;

ALTER FUNCTION auth_rotate_refresh_token(TEXT, TEXT, TIMESTAMPTZ) OWNER TO pramaan_auth_definer;
REVOKE ALL ON FUNCTION auth_rotate_refresh_token(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_rotate_refresh_token(TEXT, TEXT, TIMESTAMPTZ) TO pramaan_app;

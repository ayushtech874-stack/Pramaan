-- Phase 1(b): Extensions, Roles, Core Auth/Shop Tables, RLS, and Narrow Auth Functions

-- 1. Extensions
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Roles
-- Runtime app role: non-superuser, no BYPASSRLS.
-- Password is set from an environment variable by the migration setup step, never hardcoded here.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pramaan_app') THEN
    CREATE ROLE pramaan_app LOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Dedicated NOLOGIN role that owns SECURITY DEFINER auth functions (not postgres superuser)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pramaan_auth_definer') THEN
    CREATE ROLE pramaan_auth_definer NOLOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO pramaan_app;
GRANT USAGE ON SCHEMA public TO pramaan_auth_definer;

-- 3. Core Tables
CREATE TABLE shops (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  sector TEXT NOT NULL CHECK (sector IN ('kirana', 'pharmacy', 'hardware', 'other')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  must_change_password BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_memberships_shop_id ON memberships(shop_id);

CREATE TABLE refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_refresh_tokens_user_id ON refresh_tokens(user_id);

-- 4. Least-Privilege Grants
REVOKE ALL ON TABLE shops, users, memberships, refresh_tokens FROM PUBLIC;

-- pramaan_app: scoped read/update on shops, scoped read on memberships,
-- and column-restricted read on users (NEVER password_hash, NEVER refresh_tokens)
GRANT SELECT, UPDATE (name, sector, updated_at) ON TABLE shops TO pramaan_app;
GRANT SELECT (id, email, must_change_password, created_at, updated_at) ON TABLE users TO pramaan_app;
GRANT SELECT ON TABLE memberships TO pramaan_app;

-- pramaan_auth_definer: only the grants needed for narrow auth/account functions
GRANT SELECT, INSERT, DELETE ON TABLE shops TO pramaan_auth_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE users TO pramaan_auth_definer;
GRANT SELECT, INSERT, DELETE ON TABLE memberships TO pramaan_auth_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE refresh_tokens TO pramaan_auth_definer;

-- 5. Row-Level Security (RLS)
CREATE OR REPLACE FUNCTION app_current_shop_id()
RETURNS UUID
LANGUAGE SQL
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_shop_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app_current_user_id()
RETURNS UUID
LANGUAGE SQL
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$;

ALTER TABLE shops ENABLE ROW LEVEL SECURITY;
ALTER TABLE shops FORCE ROW LEVEL SECURITY;
CREATE POLICY shops_shop_isolation ON shops
  USING (id = app_current_shop_id())
  WITH CHECK (id = app_current_shop_id());

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_shop_isolation ON memberships
  USING (shop_id = app_current_shop_id())
  WITH CHECK (shop_id = app_current_shop_id());

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_shop_isolation ON users
  USING (
    EXISTS (
      SELECT 1
      FROM memberships m
      WHERE m.user_id = users.id
        AND m.shop_id = app_current_shop_id()
    )
  );

ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens FORCE ROW LEVEL SECURITY;
-- No permissive policies on refresh_tokens for pramaan_app; accessed only via SECURITY DEFINER functions.

-- 6. Narrow SECURITY DEFINER Auth & Account Functions (owned by pramaan_auth_definer)

-- Pre-login functions (called before app.current_shop_id is known)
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

  RETURN QUERY SELECT v_user_id, v_shop_id, 'owner'::text;
END;
$$;

CREATE OR REPLACE FUNCTION auth_get_login_context(p_email TEXT)
RETURNS TABLE (
  user_id UUID,
  password_hash TEXT,
  must_change_password BOOLEAN,
  shop_id UUID,
  role TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.password_hash, u.must_change_password, m.shop_id, m.role
  FROM users u
  JOIN memberships m ON m.user_id = u.id
  WHERE u.email = lower(trim(p_email));
$$;

CREATE OR REPLACE FUNCTION auth_issue_refresh_token(
  p_user_id UUID,
  p_token_hash TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
  VALUES (p_user_id, p_token_hash, p_expires_at);
$$;

-- Atomic refresh rotation: locks the token row with FOR UPDATE so parallel requests serialize.
-- If an already-revoked token is presented, revokes all active tokens for that user (reuse detection).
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
  v_token RECORD;
  v_member RECORD;
BEGIN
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

  SELECT u.id AS user_id, u.must_change_password, m.shop_id, m.role
  INTO v_member
  FROM users u
  JOIN memberships m ON m.user_id = u.id
  WHERE u.id = v_token.user_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::boolean;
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

CREATE OR REPLACE FUNCTION auth_revoke_refresh_token(p_token_hash TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE refresh_tokens
  SET revoked_at = now()
  WHERE token_hash = p_token_hash
    AND revoked_at IS NULL;
$$;

-- Shop-scoped authenticated functions:
-- All of these read app_current_shop_id() and app_current_user_id() from transaction-local settings
-- instead of accepting shop_id or acting_user_id parameters.

CREATE OR REPLACE FUNCTION auth_get_user_password_hash()
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shop_id UUID := app_current_shop_id();
  v_user_id UUID := app_current_user_id();
  v_hash TEXT;
BEGIN
  IF v_shop_id IS NULL OR v_user_id IS NULL THEN
    RAISE EXCEPTION 'shop and user context required' USING ERRCODE = '42501';
  END IF;

  SELECT u.password_hash
  INTO v_hash
  FROM users u
  JOIN memberships m ON m.user_id = u.id
  WHERE u.id = v_user_id
    AND m.shop_id = v_shop_id;

  RETURN v_hash;
END;
$$;

CREATE OR REPLACE FUNCTION auth_change_password(p_new_password_hash TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shop_id UUID := app_current_shop_id();
  v_user_id UUID := app_current_user_id();
  v_updated UUID;
BEGIN
  IF v_shop_id IS NULL OR v_user_id IS NULL THEN
    RAISE EXCEPTION 'shop and user context required' USING ERRCODE = '42501';
  END IF;

  UPDATE users u
  SET password_hash = p_new_password_hash,
      must_change_password = false,
      updated_at = now()
  FROM memberships m
  WHERE u.id = m.user_id
    AND u.id = v_user_id
    AND m.shop_id = v_shop_id
  RETURNING u.id INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN false;
  END IF;

  UPDATE refresh_tokens
  SET revoked_at = now()
  WHERE user_id = v_user_id
    AND revoked_at IS NULL;

  RETURN true;
END;
$$;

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

CREATE OR REPLACE FUNCTION auth_delete_staff_member(p_target_user_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shop_id UUID := app_current_shop_id();
  v_acting_user_id UUID := app_current_user_id();
  v_is_owner BOOLEAN;
  v_deleted_id UUID;
BEGIN
  IF v_shop_id IS NULL OR v_acting_user_id IS NULL THEN
    RAISE EXCEPTION 'shop and user context required' USING ERRCODE = '42501';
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

  -- Only delete if the target is a 'staff' member of v_shop_id
  DELETE FROM users u
  USING memberships m
  WHERE u.id = m.user_id
    AND m.shop_id = v_shop_id
    AND m.user_id = p_target_user_id
    AND m.role = 'staff'
  RETURNING u.id INTO v_deleted_id;

  RETURN v_deleted_id IS NOT NULL;
END;
$$;

-- Deletes all users belonging to the current shop first (cascading memberships & refresh_tokens),
-- then deletes the shop row, leaving zero orphaned users.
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

-- Set ownership to pramaan_auth_definer, revoke PUBLIC execute, grant only to pramaan_app
ALTER FUNCTION auth_signup_shop(TEXT, TEXT, TEXT, TEXT) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_get_login_context(TEXT) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_issue_refresh_token(UUID, TEXT, TIMESTAMPTZ) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_rotate_refresh_token(TEXT, TEXT, TIMESTAMPTZ) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_revoke_refresh_token(TEXT) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_get_user_password_hash() OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_change_password(TEXT) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_create_staff_member(TEXT, TEXT) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_delete_staff_member(UUID) OWNER TO pramaan_auth_definer;
ALTER FUNCTION auth_delete_shop_account() OWNER TO pramaan_auth_definer;

REVOKE ALL ON FUNCTION auth_signup_shop(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_get_login_context(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_issue_refresh_token(UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_rotate_refresh_token(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_revoke_refresh_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_get_user_password_hash() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_change_password(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_create_staff_member(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_delete_staff_member(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_delete_shop_account() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_signup_shop(TEXT, TEXT, TEXT, TEXT) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_get_login_context(TEXT) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_issue_refresh_token(UUID, TEXT, TIMESTAMPTZ) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_rotate_refresh_token(TEXT, TEXT, TIMESTAMPTZ) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_revoke_refresh_token(TEXT) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_get_user_password_hash() TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_change_password(TEXT) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_create_staff_member(TEXT, TEXT) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_delete_staff_member(UUID) TO pramaan_app;
GRANT EXECUTE ON FUNCTION auth_delete_shop_account() TO pramaan_app;

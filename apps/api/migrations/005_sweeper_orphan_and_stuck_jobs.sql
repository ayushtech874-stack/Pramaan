-- Phase 3(c): Least-privilege orphan S3 key lookup for pramaan_file_sweeper
-- and stuck-job discovery for pramaan_app worker.

GRANT SELECT ON TABLE bills TO pramaan_auth_definer;

-- Returns ONLY those keys from p_keys that have no matching row in bill_files.
-- Executable ONLY by pramaan_file_sweeper.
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
    SELECT 1
    FROM bill_files bf
    WHERE bf.storage_key = k
  );
END;
$$;

ALTER FUNCTION sweeper_find_unreferenced_keys(TEXT[]) OWNER TO pramaan_auth_definer;
REVOKE ALL ON FUNCTION sweeper_find_unreferenced_keys(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sweeper_find_unreferenced_keys(TEXT[]) TO pramaan_file_sweeper;

-- Returns ONLY (shop_id, bill_id) for bills stuck in uploaded/processing longer than p_stale_seconds.
-- Lets the worker re-enqueue stuck jobs without exposing bill contents across shops.
CREATE OR REPLACE FUNCTION worker_list_stuck_bills(p_stale_seconds INT DEFAULT 300)
RETURNS TABLE (shop_id UUID, bill_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT b.shop_id, b.id AS bill_id
  FROM bills b
  WHERE b.status IN ('uploaded', 'processing')
    AND b.updated_at < now() - make_interval(secs => GREATEST(p_stale_seconds, 1))
  ORDER BY b.updated_at ASC
  LIMIT 100;
END;
$$;

ALTER FUNCTION worker_list_stuck_bills(INT) OWNER TO pramaan_auth_definer;
REVOKE ALL ON FUNCTION worker_list_stuck_bills(INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_list_stuck_bills(INT) TO pramaan_app;

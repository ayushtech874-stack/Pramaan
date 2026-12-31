-- Migration 009: Allow pramaan_app (API and worker) to read schema_migrations at startup
-- so pending migrations are detected cleanly without granting write privileges.
REVOKE ALL ON TABLE schema_migrations FROM PUBLIC;
GRANT SELECT ON TABLE schema_migrations TO pramaan_app;

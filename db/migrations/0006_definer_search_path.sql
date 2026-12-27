-- 0006_definer_search_path (M3 gate finding G-11). The SECURITY DEFINER functions from 0001 and 0003 set
-- search_path to public only. PostgreSQL then still searches the temporary schema first, so a session could
-- create a temporary table named tenants and make these functions read it. The PostgreSQL 17 documentation,
-- "Writing SECURITY DEFINER Functions Safely" (https://www.postgresql.org/docs/17/sql-createfunction.html,
-- read 2026-12-26), says to write pg_temp as the last entry in search_path. The T-044 functions already do.
-- Behavior is otherwise unchanged.
ALTER FUNCTION resolve_tenant_by_account_sid(text) SET search_path = public, pg_temp;
ALTER FUNCTION list_tenants() SET search_path = public, pg_temp;

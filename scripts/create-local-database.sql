-- Prepares a PostgreSQL server installed on this machine for local development (not needed with
-- docker compose). Creates the "platform" role and gives it a database. Safe to run again.
--
--   psql -h localhost -U postgres -d postgres -v db=plantilla -f scripts/create-local-database.sql
--
-- `db` is the database to use (default: platform). If it does not exist it is created; if it
-- exists, the role only receives the privileges it needs: its owner, its data and the privileges
-- of other roles are left untouched.
--
-- psql asks for different passwords:
--   1. the one of the "postgres" superuser, to connect;
--   2. the new one for "platform" (hidden input, typed twice). It must match DATABASE_URL in .env.

\set ON_ERROR_STOP on
\if :{?db}
\else
  \set db platform
\endif

-- Least privilege: not a superuser, cannot create databases or roles.
SELECT 'CREATE ROLE platform LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'platform')
\gexec

\echo 'New password for the platform role (must match DATABASE_URL in .env):'
\password platform

SELECT EXISTS (SELECT FROM pg_database WHERE datname = :'db') AS db_exists
\gset

\if :db_exists
  \echo 'Using existing database' :db
  -- CREATE on the database lets migrations create their own schemas.
  GRANT CONNECT, CREATE, TEMPORARY ON DATABASE :"db" TO platform;
  \connect :"db"
  GRANT USAGE, CREATE ON SCHEMA public TO platform;
  -- Schemas created beforehand from alexia_postgresql_core.sql (owned by another role): the API
  -- gets data access only. Audit tables are append-only for it.
  SELECT format('GRANT USAGE ON SCHEMA %I TO platform', nspname)
  FROM pg_namespace WHERE nspname IN ('auth', 'iam', 'config', 'audit')
  \gexec
  SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO platform', nspname)
  FROM pg_namespace WHERE nspname IN ('auth', 'iam', 'config')
  \gexec
  SELECT 'GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA audit TO platform'
  WHERE EXISTS (SELECT FROM pg_namespace WHERE nspname = 'audit')
  \gexec
  SELECT format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO platform', nspname)
  FROM pg_namespace WHERE nspname IN ('iam', 'config')
  \gexec
\else
  \echo 'Creating database' :db
  CREATE DATABASE :"db" OWNER platform;
  REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
\endif

\echo 'Done. Next: pnpm db:migrate (new database) or pnpm db:baseline (created from alexia_postgresql_core.sql)'

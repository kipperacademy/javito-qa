-- Idempotent even when the first boot was interrupted. Never reset a password.
-- initdb creates postgres before the image entrypoint creates our database.
SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname='sentinela') AS missing_db \gset
\if :missing_db
CREATE DATABASE sentinela;
\endif
\connect sentinela

BEGIN;
SELECT pg_advisory_xact_lock(7137251);
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname='sentinela_app') AS missing \gset
\if :missing
\getenv app_password APP_PASSWORD
CREATE ROLE sentinela_app LOGIN PASSWORD :'app_password';
\endif
REVOKE ALL ON DATABASE sentinela FROM PUBLIC;
GRANT CONNECT ON DATABASE sentinela TO sentinela_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
COMMIT;

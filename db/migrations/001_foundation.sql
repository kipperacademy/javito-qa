CREATE EXTENSION vector;
CREATE SCHEMA "index";
CREATE SCHEMA knowledge;
CREATE SCHEMA review;
CREATE SCHEMA evaluation;
CREATE SCHEMA telemetry;

-- Only the runtime's current contract is accessible. Future migrations opt in.
GRANT USAGE ON SCHEMA telemetry TO sentinela_app;

-- The default PostgreSQL parser skips HTML script and style bodies entirely.
-- Treat angle brackets as code punctuation for FTS, keeping cited text untouched.
ALTER TABLE "index".chunks ALTER COLUMN terms SET EXPRESSION AS
  (to_tsvector('simple', symbol || ' ' || translate(body, '<>', '  ')));

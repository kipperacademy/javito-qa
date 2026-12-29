-- A transaction can append a new snapshot, never extend a committed one.
-- Existing rows have NULL stamps and are therefore already sealed. Use the
-- top-level, epoch-aware xid8 (including when writing inside a savepoint).
ALTER TABLE "index".revisions ADD COLUMN writer xid8;
ALTER TABLE "index".files ADD COLUMN writer xid8;

CREATE FUNCTION "index".stamp_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.writer := pg_current_xact_id();
  RETURN NEW;
END
$$;

CREATE TRIGGER stamp_revision BEFORE INSERT ON "index".revisions
  FOR EACH ROW EXECUTE FUNCTION "index".stamp_writer();
CREATE TRIGGER stamp_file BEFORE INSERT ON "index".files
  FOR EACH ROW EXECUTE FUNCTION "index".stamp_writer();

-- Check only actual inserts, not ON CONFLICT cache hits from another head.
CREATE FUNCTION "index".check_revision_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (
    SELECT FROM inserted i WHERE NOT EXISTS (
      SELECT FROM "index".revisions r
      WHERE r.revision = i.revision AND r.writer = pg_current_xact_id()
    )
  ) THEN
    RAISE EXCEPTION 'Cannot extend a sealed revision' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION "index".check_file_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (
    SELECT FROM inserted i WHERE NOT EXISTS (
      SELECT FROM "index".files f
      WHERE f.id = i.file_id AND f.writer = pg_current_xact_id()
    )
  ) THEN
    RAISE EXCEPTION 'Cannot extend a sealed file' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER seal_manifest AFTER INSERT ON "index".manifest
  REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT
  EXECUTE FUNCTION "index".check_revision_writer();
CREATE TRIGGER seal_edges AFTER INSERT ON "index".edges
  REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT
  EXECUTE FUNCTION "index".check_revision_writer();
CREATE TRIGGER seal_chunks AFTER INSERT ON "index".chunks
  REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT
  EXECUTE FUNCTION "index".check_file_writer();

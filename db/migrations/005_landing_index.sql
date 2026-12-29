-- One repository. The revision key includes the parser/privacy generation.
CREATE TABLE "index".revisions (
  revision text PRIMARY KEY,
  sha text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}$'),
  parser text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(sha, parser)
);

-- Path participates in parsing (notably tests and published data).
CREATE TABLE "index".files (
  id text PRIMARY KEY,
  path text NOT NULL,
  blob text NOT NULL CHECK (blob ~ '^[0-9a-f]{40}$'),
  imports text[] NOT NULL,
  skipped boolean NOT NULL
);

CREATE TABLE "index".manifest (
  revision text NOT NULL REFERENCES "index".revisions,
  file_id text NOT NULL REFERENCES "index".files,
  PRIMARY KEY(revision, file_id)
);

CREATE TABLE "index".chunks (
  file_id text NOT NULL REFERENCES "index".files,
  ordinal integer NOT NULL,
  kind text NOT NULL,
  symbol text NOT NULL,
  first_line integer NOT NULL CHECK (first_line > 0),
  last_line integer NOT NULL CHECK (last_line >= first_line),
  body text NOT NULL,
  digest text NOT NULL,
  terms tsvector GENERATED ALWAYS AS
    (to_tsvector('simple', symbol || ' ' || body)) STORED,
  PRIMARY KEY(file_id, ordinal)
);
CREATE INDEX chunk_terms ON "index".chunks USING gin(terms);
CREATE INDEX chunk_symbol ON "index".chunks(lower(symbol));

-- Re-resolve even unchanged importers against each manifest.
CREATE TABLE "index".edges (
  revision text NOT NULL,
  importer text NOT NULL,
  dependency text NOT NULL,
  PRIMARY KEY(revision, importer, dependency),
  FOREIGN KEY(revision, importer) REFERENCES "index".manifest,
  FOREIGN KEY(revision, dependency) REFERENCES "index".manifest
);
CREATE INDEX edge_reverse ON "index".edges(revision, dependency);

CREATE TABLE "index".vectors (
  digest text NOT NULL,
  model text NOT NULL,
  embedding vector(1536) NOT NULL,
  PRIMARY KEY(digest, model)
);

GRANT USAGE ON SCHEMA "index" TO sentinela_app;
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA "index" TO sentinela_app;

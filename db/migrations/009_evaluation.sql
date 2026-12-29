-- Only the application can submit results through normal scoring; acceptance
-- is an explicit admin decision. Neither path edits an existing observation.
CREATE TABLE evaluation.runs (
  id uuid PRIMARY KEY REFERENCES telemetry.runs(id),
  ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  series text NOT NULL CHECK (series ~ '^[0-9a-f]{64}$'),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  complete boolean NOT NULL,
  baseline bigint NOT NULL CHECK (baseline >= 0),
  supplied jsonb NOT NULL CHECK (jsonb_typeof(supplied) = 'object')
);
CREATE INDEX evaluation_first_run ON evaluation.runs(series, version, ordinal) WHERE complete;

CREATE TABLE evaluation.accepted (
  id uuid PRIMARY KEY REFERENCES evaluation.runs(id),
  series text NOT NULL,
  version text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  score double precision NOT NULL CHECK (score BETWEEN 0 AND 1),
  cases jsonb NOT NULL CHECK (jsonb_typeof(cases) = 'array'),
  UNIQUE (series, version),
  UNIQUE (series, position)
);
GRANT USAGE ON SCHEMA evaluation TO sentinela_app;
GRANT SELECT, INSERT ON evaluation.runs TO sentinela_app;
GRANT SELECT ON evaluation.accepted TO sentinela_app;

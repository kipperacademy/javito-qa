-- Commit a reservation before crossing the network boundary. If the process
-- dies, the next invocation must not silently repeat a possibly billed call.
CREATE TABLE review.jobs (
  id uuid PRIMARY KEY REFERENCES telemetry.runs(id),
  ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object')
);
CREATE INDEX latest_review ON review.jobs(fingerprint, ordinal DESC);

CREATE TABLE review.reports (
  id uuid PRIMARY KEY REFERENCES review.jobs(id),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object')
);

GRANT USAGE ON SCHEMA review TO sentinela_app;
GRANT SELECT, INSERT (id, fingerprint, scope) ON review.jobs TO sentinela_app;
GRANT SELECT, INSERT ON review.reports TO sentinela_app;

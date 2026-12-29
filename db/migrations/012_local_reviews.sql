-- Local model and QA runs share a head but never enter the PR rollup in 004.
ALTER TABLE telemetry.runs
  DROP CONSTRAINT runs_kind_check,
  DROP CONSTRAINT runs_check,
  ADD CONSTRAINT runs_kind_check CHECK (kind IN ('review', 'local_review', 'indexing', 'snapshot', 'evaluation')),
  ADD CONSTRAINT runs_scope_check CHECK (
    CASE kind
      WHEN 'review' THEN pr IS NOT NULL AND head_sha IS NOT NULL
      WHEN 'local_review' THEN pr IS NULL AND head_sha IS NOT NULL
      ELSE pr IS NULL AND head_sha IS NULL
    END
  );

-- Reserve Sandbox work independently, before the model fingerprint exists.
CREATE TABLE review.qa_jobs (
  id uuid PRIMARY KEY REFERENCES telemetry.runs(id),
  ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object')
);
CREATE INDEX latest_qa_review ON review.qa_jobs(fingerprint, ordinal DESC);

CREATE TABLE review.qa_reports (
  id uuid PRIMARY KEY REFERENCES review.qa_jobs(id),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object')
);

GRANT SELECT, INSERT (id, fingerprint, scope) ON review.qa_jobs TO sentinela_app;
GRANT SELECT, INSERT ON review.qa_reports TO sentinela_app;

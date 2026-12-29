-- A run groups attempts for one revision or one shared expense.
CREATE TABLE telemetry.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('review', 'indexing', 'snapshot', 'evaluation')),
  pr integer CHECK (pr > 0),
  head_sha text CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  CHECK (CASE WHEN kind = 'review' THEN pr IS NOT NULL AND head_sha IS NOT NULL
              ELSE pr IS NULL AND head_sha IS NULL END)
);

CREATE INDEX runs_pr_head ON telemetry.runs(pr, head_sha) WHERE kind = 'review';

-- One immutable row per operation, including retries and unsuccessful attempts.
CREATE TABLE telemetry.attempts (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES telemetry.runs(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  stage text NOT NULL CHECK (stage ~ '^[a-z][a-z0-9_-]{0,63}$'),
  outcome text NOT NULL CHECK (outcome IN ('succeeded','failed','cancelled','superseded')),
  elapsed_ms bigint NOT NULL CHECK (elapsed_ms >= 0),
  model text CHECK (length(trim(model)) BETWEEN 1 AND 128),
  uncached_input_tokens bigint CHECK (uncached_input_tokens >= 0),
  cached_input_tokens bigint CHECK (cached_input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  embedding_tokens bigint CHECK (embedding_tokens >= 0),
  cpu_ms bigint CHECK (cpu_ms >= 0),
  memory_mb_ms bigint CHECK (memory_mb_ms >= 0),
  sandbox_ms bigint CHECK (sandbox_ms >= 0),
  pricing_version text CHECK (length(trim(pricing_version)) BETWEEN 1 AND 128),
  estimated_usd numeric CHECK (estimated_usd >= 0 AND estimated_usd < 'Infinity'),
  CHECK (estimated_usd IS NULL OR pricing_version IS NOT NULL),
  CHECK (model IS NOT NULL OR num_nonnulls(uncached_input_tokens, cached_input_tokens,
                                           output_tokens, embedding_tokens) = 0)
);

CREATE INDEX attempts_run ON telemetry.attempts(run_id);

CREATE TABLE telemetry.receipts (
  attempt_id uuid PRIMARY KEY REFERENCES telemetry.attempts(id),
  reconciled_usd numeric NOT NULL CHECK (reconciled_usd >= 0 AND reconciled_usd < 'Infinity'),
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Reconciliation replaces an estimate in totals; partial sums are not totals.
CREATE VIEW telemetry.costs AS
SELECT kind, pr, head_sha,
       count(*) AS attempts,
       count(reconciled_usd) AS reconciled,
       count(*) FILTER (WHERE reconciled_usd IS NULL AND estimated_usd IS NOT NULL) AS estimated,
       count(*) FILTER (WHERE reconciled_usd IS NULL AND estimated_usd IS NULL) AS unknown,
       CASE WHEN count(*) = count(coalesce(reconciled_usd, estimated_usd))
            THEN sum(coalesce(reconciled_usd, estimated_usd)) END AS total_usd
FROM telemetry.runs r JOIN telemetry.attempts a ON a.run_id = r.id
LEFT JOIN telemetry.receipts b ON b.attempt_id = a.id
GROUP BY GROUPING SETS ((kind, pr, head_sha), (kind, pr))
HAVING kind = 'review' OR grouping(head_sha) = 1;

GRANT SELECT, INSERT ON telemetry.runs, telemetry.attempts, telemetry.receipts TO sentinela_app;
GRANT SELECT ON telemetry.costs TO sentinela_app;

-- GROUPING SETS prevented PR predicates from reaching runs before aggregation.
DROP INDEX telemetry.runs_pr_head;
CREATE INDEX runs_pr_head ON telemetry.runs(pr, head_sha) WHERE pr IS NOT NULL;

CREATE OR REPLACE VIEW telemetry.costs AS
SELECT kind, pr, bucket.head_sha,
       count(*) AS attempts,
       count(reconciled_usd) AS reconciled,
       count(*) FILTER (WHERE reconciled_usd IS NULL AND estimated_usd IS NOT NULL) AS estimated,
       count(*) FILTER (WHERE reconciled_usd IS NULL AND estimated_usd IS NULL) AS unknown,
       CASE WHEN count(*) = count(coalesce(reconciled_usd, estimated_usd))
            THEN sum(coalesce(reconciled_usd, estimated_usd)) END AS total_usd
FROM telemetry.runs r JOIN telemetry.attempts a ON a.run_id = r.id
LEFT JOIN telemetry.receipts b ON b.attempt_id = a.id
CROSS JOIN LATERAL (
  SELECT r.head_sha
  UNION ALL SELECT NULL::text WHERE r.kind = 'review'
) bucket
GROUP BY kind, pr, bucket.head_sha;

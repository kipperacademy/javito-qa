-- Retain the identifier even when the installed scorer changes.
ALTER TABLE evaluation.runs ADD COLUMN metric text;
UPDATE evaluation.runs SET metric = CASE supplied->>'suite'
  WHEN 'martian' THEN 'core-f1-v1' WHEN 'crab' THEN 'validated-pass-rate-v1'
  ELSE 'unknown' END;
ALTER TABLE evaluation.runs ALTER COLUMN metric SET NOT NULL,
  ADD CHECK (metric ~ '^[a-z0-9][a-z0-9-]{0,63}$');

-- The app cannot choose an earlier ordinal via OVERRIDING SYSTEM VALUE.
REVOKE INSERT ON evaluation.runs FROM sentinela_app;
GRANT INSERT (id, series, version, complete, baseline, supplied, metric)
  ON evaluation.runs TO sentinela_app;

-- Keep current reviewer lookups independent of the number/size of past protocols.
ALTER TABLE evaluation.accepted ADD COLUMN suite text, ADD COLUMN reviewer jsonb;
UPDATE evaluation.accepted a SET suite = r.supplied->>'suite', reviewer = r.supplied->'reviewer'
  FROM evaluation.runs r WHERE a.id = r.id;
ALTER TABLE evaluation.accepted ALTER COLUMN suite SET NOT NULL,
  ALTER COLUMN reviewer SET NOT NULL, ADD CHECK (suite IN ('martian', 'crab'));
CREATE INDEX evaluation_suite_latest ON evaluation.accepted (suite, position DESC);

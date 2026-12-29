-- Preserve provider-specific meters without collecting arbitrary provider payloads.
CREATE FUNCTION telemetry.valid_usage(usage jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN jsonb_typeof(usage) = 'object' THEN
    NOT EXISTS (
      SELECT FROM jsonb_each(usage) m
      WHERE (m.key ~ '^[a-z][a-z0-9_]{0,63}$'
        AND jsonb_typeof(m.value) = 'object'
        AND jsonb_typeof(m.value->'quantity') = 'number'
        AND m.value->'quantity' >= '0'::jsonb
        AND jsonb_typeof(m.value->'unit') = 'string'
        AND m.value->>'unit' ~ '^[a-z][a-z0-9_]{0,31}$'
        AND m.value = jsonb_build_object('quantity',m.value->'quantity','unit',m.value->'unit')
      ) IS NOT TRUE
    )
    ELSE false END
$$;

ALTER TABLE telemetry.attempts
  ADD COLUMN other_usage jsonb CHECK (telemetry.valid_usage(other_usage)),
  ADD CONSTRAINT model_nonblank CHECK (model ~ '[^[:space:]]'),
  ADD CONSTRAINT pricing_nonblank CHECK (pricing_version ~ '[^[:space:]]');

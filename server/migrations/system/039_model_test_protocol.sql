ALTER TABLE platform_model_tests ADD COLUMN probe_protocol TEXT
  CHECK (probe_protocol IN ('openai_chat','openai_responses','anthropic','gemini'));
CREATE INDEX platform_model_tests_protocol ON platform_model_tests
  (provider_id, raw_model, provider_revision, endpoint_id, endpoint_revision, probe_protocol, created_at DESC)
  WHERE probe_protocol IS NOT NULL;

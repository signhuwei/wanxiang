ALTER TABLE platform_model_tests ADD COLUMN probe_profile TEXT
  CHECK (probe_profile IS NULL OR (probe_profile = 'agent' AND probe_protocol IS NOT NULL AND probe_protocol IN ('openai_chat', 'openai_responses', 'anthropic')));

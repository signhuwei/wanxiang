ALTER TABLE platform_model_tests ADD COLUMN probe_adaptive_thinking INTEGER NOT NULL DEFAULT 0
  CHECK (probe_adaptive_thinking IN (0, 1) AND (probe_adaptive_thinking = 0 OR
    (probe_profile IS NOT NULL AND probe_profile = 'agent' AND probe_protocol IS NOT NULL AND probe_protocol = 'anthropic')));

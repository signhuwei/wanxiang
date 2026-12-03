ALTER TABLE platform_model_tests ADD COLUMN probe_auth TEXT CHECK (probe_auth IN ('bearer', 'x_api_key'));

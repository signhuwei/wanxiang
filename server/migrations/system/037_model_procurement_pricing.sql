CREATE TABLE official_model_prices (
  model_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), model_identity_revision INTEGER NOT NULL,
  model_reference TEXT NOT NULL, source_url TEXT NOT NULL, pricing_url TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  prices_json TEXT NOT NULL CHECK (json_valid(prices_json)),
  valid_from TEXT NOT NULL, valid_until TEXT CHECK (valid_until > valid_from),
  published_by TEXT NOT NULL, published_at TEXT NOT NULL,
  PRIMARY KEY (model_id, revision),
  UNIQUE (model_id, model_identity_revision, valid_from),
  FOREIGN KEY (model_id, model_identity_revision) REFERENCES model_identity_revisions(model_id, identity_revision)
) STRICT;

CREATE TABLE procurement_channel_defaults (
  provider_id TEXT NOT NULL, account_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
  currency TEXT CHECK (currency GLOB '[A-Z][A-Z][A-Z]'), multiplier_ppm_json TEXT NOT NULL CHECK (json_valid(multiplier_ppm_json)),
  published_by TEXT NOT NULL, published_at TEXT NOT NULL,
  PRIMARY KEY (provider_id, account_id, revision),
  FOREIGN KEY (provider_id, account_id) REFERENCES provider_accounts(provider_id, account_id)
) STRICT;

CREATE TABLE procurement_deployment_overrides (
  deployment_id TEXT NOT NULL, deployment_revision INTEGER NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
  overrides_json TEXT NOT NULL CHECK (json_valid(overrides_json)), published_by TEXT NOT NULL, published_at TEXT NOT NULL,
  PRIMARY KEY (deployment_id, revision),
  FOREIGN KEY (deployment_id, deployment_revision) REFERENCES model_deployment_revisions(deployment_id, deployment_revision)
) STRICT;

-- Preserve the existing absolute-rate quote rows and record how each derived version was calculated.
CREATE TABLE procurement_quote_derivations (
  quote_id TEXT NOT NULL, quote_revision INTEGER NOT NULL,
  derivation_json TEXT NOT NULL CHECK (json_valid(derivation_json)),
  PRIMARY KEY (quote_id, quote_revision),
  FOREIGN KEY (quote_id, quote_revision) REFERENCES procurement_quotes(quote_id, quote_revision)
) STRICT;

CREATE TRIGGER official_model_prices_no_update BEFORE UPDATE ON official_model_prices
BEGIN SELECT RAISE(ABORT, 'official model price is immutable'); END;
CREATE TRIGGER official_model_prices_no_delete BEFORE DELETE ON official_model_prices
BEGIN SELECT RAISE(ABORT, 'official model price is immutable'); END;
CREATE TRIGGER procurement_channel_defaults_no_update BEFORE UPDATE ON procurement_channel_defaults
BEGIN SELECT RAISE(ABORT, 'procurement channel default revision is immutable'); END;
CREATE TRIGGER procurement_channel_defaults_no_delete BEFORE DELETE ON procurement_channel_defaults
BEGIN SELECT RAISE(ABORT, 'procurement channel default revision is immutable'); END;
CREATE TRIGGER procurement_deployment_overrides_no_update BEFORE UPDATE ON procurement_deployment_overrides
BEGIN SELECT RAISE(ABORT, 'procurement override revision is immutable'); END;
CREATE TRIGGER procurement_deployment_overrides_no_delete BEFORE DELETE ON procurement_deployment_overrides
BEGIN SELECT RAISE(ABORT, 'procurement override revision is immutable'); END;
CREATE TRIGGER procurement_quote_derivations_no_update BEFORE UPDATE ON procurement_quote_derivations
BEGIN SELECT RAISE(ABORT, 'procurement quote derivation is immutable'); END;
CREATE TRIGGER procurement_quote_derivations_no_delete BEFORE DELETE ON procurement_quote_derivations
BEGIN SELECT RAISE(ABORT, 'procurement quote derivation is immutable'); END;

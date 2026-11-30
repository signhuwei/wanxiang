CREATE TABLE commerce_repricing_batches (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL UNIQUE CHECK (revision > 0), through TEXT NOT NULL,
  reason TEXT NOT NULL, rules_json TEXT NOT NULL CHECK (json_valid(rules_json)),
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)), published_by TEXT NOT NULL, published_at TEXT NOT NULL,
  request_key TEXT NOT NULL, request_digest TEXT NOT NULL,
  UNIQUE (published_by, request_key)
) STRICT;

CREATE TABLE commerce_repricing_rows (
  batch_revision INTEGER NOT NULL REFERENCES commerce_repricing_batches(revision) DEFERRABLE INITIALLY DEFERRED,
  device_id TEXT NOT NULL, seq INTEGER NOT NULL,
  request_id TEXT NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('recomputed','estimated','pending')), reason_code TEXT,
  original_charged_milli INTEGER CHECK (original_charged_milli >= 0), recomputed_milli INTEGER CHECK (recomputed_milli >= 0),
  rates_json TEXT CHECK (json_valid(rates_json)), sale_basis_json TEXT CHECK (json_valid(sale_basis_json)),
  PRIMARY KEY (batch_revision, device_id, seq),
  CHECK ((status = 'pending') = (recomputed_milli IS NULL)),
  CHECK ((rates_json IS NULL) = (recomputed_milli IS NULL)),
  CHECK ((sale_basis_json IS NULL) = (recomputed_milli IS NULL))
) STRICT;
CREATE INDEX commerce_repricing_rows_by_usage ON commerce_repricing_rows(device_id,seq,batch_revision DESC);
CREATE INDEX ledger_settle_by_lease ON ledger(lease_id,at,id) WHERE kind='settle';

CREATE TRIGGER commerce_repricing_batch_no_update BEFORE UPDATE ON commerce_repricing_batches
BEGIN SELECT RAISE(ABORT, 'historical repricing batches are immutable'); END;
CREATE TRIGGER commerce_repricing_batch_no_delete BEFORE DELETE ON commerce_repricing_batches
BEGIN SELECT RAISE(ABORT, 'historical repricing batches are immutable'); END;
CREATE TRIGGER commerce_repricing_row_publish_once BEFORE INSERT ON commerce_repricing_rows
WHEN EXISTS(SELECT 1 FROM commerce_repricing_batches WHERE revision=NEW.batch_revision)
BEGIN SELECT RAISE(ABORT, 'historical repricing rows are already published'); END;
CREATE TRIGGER commerce_repricing_row_no_update BEFORE UPDATE ON commerce_repricing_rows
BEGIN SELECT RAISE(ABORT, 'historical repricing rows are immutable'); END;
CREATE TRIGGER commerce_repricing_row_no_delete BEFORE DELETE ON commerce_repricing_rows
BEGIN SELECT RAISE(ABORT, 'historical repricing rows are immutable'); END;

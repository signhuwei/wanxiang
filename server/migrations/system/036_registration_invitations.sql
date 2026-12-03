CREATE TABLE tenant_registration_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  login_id TEXT NOT NULL,
  login_key TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  registration_id TEXT UNIQUE REFERENCES tenant_registrations(id),
  claim_fingerprint TEXT,
  CHECK ((registration_id IS NULL) = (claim_fingerprint IS NULL))
) STRICT;

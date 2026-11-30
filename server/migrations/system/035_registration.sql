CREATE TABLE tenant_registrations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  organization_name TEXT NOT NULL,
  login_id TEXT NOT NULL,
  organization_json TEXT NOT NULL,
  owner_json TEXT NOT NULL,
  password_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT
) STRICT;

CREATE INDEX tenant_registrations_by_status ON tenant_registrations(status, id);
CREATE TABLE tenant_registration_names (
  login_key TEXT PRIMARY KEY,
  registration_id TEXT NOT NULL REFERENCES tenant_registrations(id)
) STRICT;

CREATE TABLE tenant_member_registrations (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_key TEXT NOT NULL,
  occupation TEXT,
  age INTEGER,
  gender TEXT,
  command_key TEXT,
  command_fingerprint TEXT,
  UNIQUE (tenant_id, command_key),
  UNIQUE (tenant_id, display_key),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_login_accounts(tenant_id, user_id)
) STRICT;

CREATE TABLE tenant_member_login_names (
  tenant_id TEXT NOT NULL,
  login_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, login_key),
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_member_registrations(tenant_id, user_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE tenant_organization_profiles (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
  profile_json TEXT NOT NULL,
  revision INTEGER NOT NULL
) STRICT;

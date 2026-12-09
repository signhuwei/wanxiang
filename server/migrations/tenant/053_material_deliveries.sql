-- P1 C-Si-Bus: immutable material deliveries and per-recipient claims (csi-bus-v0 §11).
-- A delivery (del_) is an immutable manifest; each recipient gets a claim row.
-- UNIQUE(material_id, revision) ensures one delivery per material version.
--
-- Rollback: drop tables and restore from matching tenant backup.
CREATE TABLE material_deliveries (
  id TEXT PRIMARY KEY,                   -- del_
  material_id TEXT NOT NULL REFERENCES materials(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  manifest_json TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  available_until TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES members(user_id),
  created_at TEXT NOT NULL,
  UNIQUE (material_id, revision)
) STRICT;
CREATE INDEX material_deliveries_by_material ON material_deliveries(material_id, created_at DESC);

CREATE TABLE material_claims (
  delivery_id TEXT NOT NULL REFERENCES material_deliveries(id),
  user_id TEXT NOT NULL REFERENCES members(user_id),
  state TEXT NOT NULL CHECK (state IN
    ('notified','claimed','verified','failed','expired')),
  claimed_at TEXT,
  verified_at TEXT,
  detail_json TEXT,
  PRIMARY KEY (delivery_id, user_id)
) STRICT;
CREATE INDEX material_claims_by_user ON material_claims(user_id, state);

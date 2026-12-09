-- C-Si-Bus §2.2 / §15: persist C3 queries across Server and Edge reconnects.
-- Rollback: DROP TABLE bus_instance_recoveries.
CREATE TABLE bus_instance_recoveries (
  delivery_id TEXT NOT NULL REFERENCES bus_deliveries(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  status TEXT NOT NULL CHECK (status IN ('pending','starting','running','uncertain')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (delivery_id, generation)
) STRICT;

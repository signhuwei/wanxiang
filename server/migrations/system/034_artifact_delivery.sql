CREATE TABLE artifact_cloud_objects (
  sha256 TEXT PRIMARY KEY NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
  size INTEGER NOT NULL CHECK (size > 0),
  verified_at TEXT NOT NULL
) STRICT;

CREATE TABLE artifact_delivery_defaults (
  kind TEXT PRIMARY KEY NOT NULL CHECK (kind IN ('agent', 'agent_runtime', 'tool', 'desktop', 'desktop_update')),
  mode TEXT NOT NULL CHECK (mode IN ('local', 'cloud') OR (kind = 'desktop' AND mode = 'redirect')),
  revision INTEGER NOT NULL CHECK (revision > 0)
) STRICT;

INSERT INTO artifact_delivery_defaults (kind, mode, revision) VALUES
  ('agent', 'local', 1), ('agent_runtime', 'local', 1), ('tool', 'local', 1),
  ('desktop', 'local', 1), ('desktop_update', 'local', 1);

CREATE TABLE artifact_delivery_overrides (
  kind TEXT NOT NULL REFERENCES artifact_delivery_defaults(kind),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
  mode TEXT CHECK (mode IS NULL OR mode IN ('local', 'cloud') OR (kind = 'desktop' AND mode = 'redirect')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (kind, sha256)
) STRICT;

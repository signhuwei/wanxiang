-- Tenant-local identity is independent of any path and of the Agent that reported it.
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  user_id TEXT NOT NULL REFERENCES members(user_id),
  display_name TEXT,
  UNIQUE(id, device_id, user_id)
) STRICT;

CREATE TABLE workspace_locations (
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  root_hash TEXT NOT NULL CHECK(length(root_hash)=64 AND root_hash NOT GLOB '*[^0-9a-f]*'),
  workspace_id TEXT NOT NULL,
  PRIMARY KEY(device_id, user_id, root_hash),
  FOREIGN KEY(workspace_id, device_id, user_id) REFERENCES workspaces(id, device_id, user_id)
) STRICT;

ALTER TABLE agent_sessions ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
ALTER TABLE agent_sessions ADD COLUMN workspace_source TEXT;
CREATE INDEX agent_sessions_by_workspace ON agent_sessions(workspace_id, started_at DESC, id);

-- Materialize only session_start metadata. Never infer a root from message bodies,
-- tool cwd, filenames or Agent names. Ambiguous historical starts remain unassigned.
CREATE TEMP TABLE workspace_backfill AS
WITH starts AS (
  SELECT s.id, s.device_id, s.user_id, lower(json_extract(e.payload_json,'$.cwd_hash')) AS digest
  FROM session_events e JOIN agent_sessions s ON s.id=e.session_id AND s.device_id=e.device_id
  WHERE e.kind='session_start' AND s.content_purged_at IS NULL
    AND json_valid(e.payload_json) AND json_type(e.payload_json,'$.cwd_hash')='text'
    AND json_type(e.payload_json,'$.workspace') IS NULL
)
SELECT id,device_id,user_id,min(digest) AS digest FROM starts
WHERE length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'
  AND digest NOT IN ('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
                     '0000000000000000000000000000000000000000000000000000000000000000')
GROUP BY id,device_id,user_id HAVING count(DISTINCT digest)=1;

CREATE TEMP TABLE workspace_backfill_ids AS
SELECT 'wsp_' || lower(hex(randomblob(16))) AS workspace_id, device_id,user_id,digest
FROM workspace_backfill GROUP BY device_id,user_id,digest;

INSERT INTO workspaces(id,device_id,user_id) SELECT workspace_id,device_id,user_id FROM workspace_backfill_ids;
INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id)
SELECT device_id,user_id,digest,workspace_id FROM workspace_backfill_ids;
UPDATE agent_sessions AS s SET workspace_id=l.workspace_id, workspace_source='legacy_cwd_hash'
FROM workspace_backfill b JOIN workspace_locations l ON l.device_id=b.device_id AND l.user_id=b.user_id AND l.root_hash=b.digest
WHERE s.id=b.id;
DROP TABLE workspace_backfill;
DROP TABLE workspace_backfill_ids;

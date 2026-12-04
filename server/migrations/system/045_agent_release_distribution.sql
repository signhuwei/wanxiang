-- Active releases on older installations retain their existing distribution.
CREATE TABLE manual_agent_releases (
  release_id TEXT PRIMARY KEY REFERENCES agent_releases(id)
) STRICT;
INSERT INTO manual_agent_releases SELECT id FROM agent_releases WHERE status = 'disabled';

-- For grants without an explicit version list, or legacy single-version pins.
CREATE TABLE agent_release_offers (
  member_id TEXT NOT NULL REFERENCES members(user_id),
  release_id TEXT NOT NULL,
  source_pin TEXT NOT NULL,
  PRIMARY KEY (member_id, release_id, source_pin)
) STRICT;

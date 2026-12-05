CREATE TABLE lntn_self_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES members(user_id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision>0),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  cave_id TEXT NOT NULL REFERENCES caves(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  target_json TEXT NOT NULL,
  context_json TEXT NOT NULL,
  bind_if_missing INTEGER NOT NULL CHECK (bind_if_missing IN (0,1)),
  budget_milli INTEGER NOT NULL CHECK (budget_milli>0),
  confirmed_revision INTEGER,
  launch_attempt TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  create_key_hash TEXT,
  create_fingerprint TEXT,
  UNIQUE(owner_id,create_key_hash)
) STRICT;
CREATE INDEX self_requests_by_owner ON lntn_self_requests(owner_id,updated_at DESC,id);

-- Retain the primary keys referenced by results, holds and cancellation tombstones.
-- Replace only the parent link so the existing grants and their accounting remain in place.
DROP TRIGGER task_stop_after_work;
DROP TRIGGER task_stop_on_member_removal;
DROP INDEX task_delegations_by_task;
DROP INDEX task_delegations_active;
ALTER TABLE task_delegations ADD COLUMN member_task_id TEXT REFERENCES member_tasks(id);
UPDATE task_delegations SET member_task_id=task_id;
ALTER TABLE task_delegations DROP COLUMN task_id;
ALTER TABLE task_delegations RENAME COLUMN member_task_id TO task_id;
ALTER TABLE task_delegations ADD COLUMN self_request_id TEXT REFERENCES lntn_self_requests(id)
  CHECK ((task_id IS NULL) <> (self_request_id IS NULL));
CREATE INDEX task_delegations_by_task ON task_delegations(task_id,id DESC);
CREATE UNIQUE INDEX task_delegations_active ON task_delegations(task_id) WHERE stopped_at IS NULL;
CREATE UNIQUE INDEX self_grant_by_request ON task_delegations(self_request_id);

CREATE TRIGGER task_stop_after_work AFTER UPDATE OF status ON member_tasks
WHEN OLD.status='working' AND NEW.status<>'working'
BEGIN
  UPDATE task_delegations SET stopped_at=NEW.updated_at WHERE task_id=NEW.id AND stopped_at IS NULL;
END;
CREATE TRIGGER task_stop_on_member_removal AFTER UPDATE OF status ON members
WHEN OLD.status='active' AND NEW.status<>'active'
BEGIN
  UPDATE task_delegations SET stopped_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE stopped_at IS NULL AND (task_id IN (SELECT id FROM member_tasks WHERE issuer_id=NEW.user_id OR assignee_id=NEW.user_id)
    OR self_request_id IN (SELECT id FROM lntn_self_requests WHERE owner_id=NEW.user_id));
END;
CREATE TRIGGER self_stop_on_device_removal AFTER UPDATE OF status ON devices
WHEN OLD.status='active' AND NEW.status<>'active'
BEGIN
  UPDATE task_delegations SET stopped_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE stopped_at IS NULL
    AND self_request_id IN (SELECT id FROM lntn_self_requests WHERE device_id=NEW.id);
END;

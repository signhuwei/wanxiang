-- P2: work_items becomes the first-class entity (contracts/work-item.md §2.2).
--
-- The legacy tables stay in place for this release: the migration copies them
-- and the old paths keep reading them until the work-item API takes over.
-- Migration id ranges and the version header stay sequential, so a rollback
-- only needs the matching tenant backup.
CREATE TABLE work_items (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES members(user_id),
  executor_kind TEXT NOT NULL CHECK (executor_kind IN ('member','member_agent','open')),
  executor_id   TEXT REFERENCES members(user_id),
  agent_role    TEXT,
  cave_id       TEXT REFERENCES caves(id),
  parent_id     TEXT REFERENCES work_items(id),
  workspace_id  TEXT REFERENCES workspaces(id),
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                  ('draft','submitted','claimed','running','returned','accepted','blocked','cancelled')),
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  create_key_hash    TEXT,
  create_fingerprint TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK (executor_kind = 'open' OR executor_id IS NOT NULL),
  CHECK (executor_kind <> 'member_agent' OR agent_role IS NOT NULL),
  UNIQUE(owner_id, create_key_hash)
) STRICT;
CREATE INDEX work_items_by_owner ON work_items(owner_id, updated_at DESC, id DESC);
CREATE INDEX work_items_by_executor ON work_items(executor_id, updated_at DESC, id DESC) WHERE executor_id IS NOT NULL;
CREATE INDEX work_items_by_cave ON work_items(cave_id, updated_at DESC, id DESC) WHERE cave_id IS NOT NULL;
CREATE INDEX work_items_by_parent ON work_items(parent_id, id) WHERE parent_id IS NOT NULL;

CREATE TABLE work_item_deliveries (
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  version INTEGER NOT NULL CHECK (version > 0),
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  created_at TEXT NOT NULL,
  return_reason TEXT,
  PRIMARY KEY (work_item_id, version)
) STRICT;

CREATE TABLE work_item_receipts (
  work_item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  version INTEGER NOT NULL,
  accepted_by TEXT NOT NULL REFERENCES members(user_id),
  accepted_at TEXT NOT NULL,
  FOREIGN KEY (work_item_id, version) REFERENCES work_item_deliveries(work_item_id, version)
) STRICT;

-- member_tasks states map one-to-one onto the work-item machine: assigned is
-- submitted and waiting for a claim, working is the claimed/running phase,
-- submitted is a delivered result waiting for acceptance.
INSERT INTO work_items (id,owner_id,executor_kind,executor_id,cave_id,title,body,status,revision,created_at,updated_at)
SELECT t.id,t.issuer_id,'member',t.assignee_id,t.cave_id,t.title,t.description,
  CASE t.status WHEN 'assigned' THEN 'submitted' WHEN 'working' THEN 'running'
    WHEN 'submitted' THEN 'returned' ELSE 'accepted' END,
  t.revision,t.created_at,t.updated_at
FROM member_tasks t;

-- Drafts that were already submitted share the member_task record (contract
-- §6: task_id becomes the same record). Only unsubmitted drafts become rows.
INSERT INTO work_items (id,owner_id,executor_kind,executor_id,cave_id,title,body,status,revision,
  create_key_hash,create_fingerprint,created_at,updated_at)
SELECT d.id,d.owner_id,'member',d.assignee_id,d.cave_id,d.title,d.description,'draft',d.revision,
  d.create_key_hash,d.create_fingerprint,d.created_at,d.updated_at
FROM lntn_drafts d WHERE d.task_id IS NULL;

-- Keep the submitted draft's idempotency material on the merged record so a
-- retried create with the same key still resolves to the same work item.
UPDATE work_items SET
  create_key_hash = coalesce(create_key_hash,(SELECT d.create_key_hash FROM lntn_drafts d WHERE d.task_id = work_items.id)),
  create_fingerprint = coalesce(create_fingerprint,(SELECT d.create_fingerprint FROM lntn_drafts d WHERE d.task_id = work_items.id))
WHERE id IN (SELECT task_id FROM lntn_drafts WHERE task_id IS NOT NULL);

INSERT INTO work_item_deliveries (work_item_id,version,content,sha256,created_at,return_reason)
SELECT task_id,version,content,sha256,created_at,return_reason FROM member_task_deliveries;

INSERT INTO work_item_receipts (work_item_id,version,accepted_by,accepted_at)
SELECT task_id,version,accepted_by,accepted_at FROM member_task_receipts;

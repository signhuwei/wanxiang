CREATE TABLE task_delegations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES member_tasks(id),
  agent TEXT NOT NULL CHECK (agent='codex'),
  budget_milli INTEGER NOT NULL CHECK (budget_milli > 0),
  device_id TEXT REFERENCES devices(id),
  session_id TEXT,
  native_session_id TEXT,
  created_at TEXT NOT NULL,
  stopped_at TEXT,
  CHECK ((device_id IS NULL) = (session_id IS NULL)),
  UNIQUE (device_id,session_id),
  UNIQUE (device_id,native_session_id)
) STRICT;
CREATE INDEX task_delegations_by_task ON task_delegations(task_id,id DESC);
CREATE UNIQUE INDEX task_delegations_active ON task_delegations(task_id) WHERE stopped_at IS NULL;

CREATE TABLE task_delegation_results (
  delegation_id TEXT PRIMARY KEY REFERENCES task_delegations(id),
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256)=64),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE task_request_holds (
  device_id TEXT NOT NULL REFERENCES devices(id),
  request_id TEXT NOT NULL,
  delegation_id TEXT NOT NULL REFERENCES task_delegations(id),
  native_session_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  lease_id TEXT NOT NULL REFERENCES leases(id),
  reserved_milli INTEGER NOT NULL CHECK (reserved_milli > 0),
  reservation_nonce TEXT NOT NULL,
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0,1)),
  actual_milli INTEGER CHECK (actual_milli >= 0),
  usage_seq INTEGER,
  CHECK ((usage_seq IS NULL) = (actual_milli IS NULL)),
  PRIMARY KEY (device_id,request_id),
  FOREIGN KEY (device_id,usage_seq) REFERENCES usage(device_id,seq)
) STRICT;
CREATE INDEX task_holds_by_delegation ON task_request_holds(delegation_id);

-- Cancellation may arrive before the original reserve reaches the server.
CREATE TABLE task_unstarted_requests (
  device_id TEXT NOT NULL REFERENCES devices(id),
  request_id TEXT NOT NULL,
  delegation_id TEXT NOT NULL REFERENCES task_delegations(id),
  reservation_nonce TEXT NOT NULL,
  PRIMARY KEY (device_id,request_id)
) STRICT;

-- Both usage ingestion paths append to this table after their ordinary validation.
-- An incomplete or unrelated receipt never releases the outstanding reservation.
CREATE TRIGGER task_settle_usage AFTER INSERT ON usage
WHEN NEW.lease_id IS NOT NULL
BEGIN
  UPDATE task_request_holds SET cancelled=0,
    actual_milli=CASE WHEN NEW.complete=1 THEN NEW.cost_milli END,
    usage_seq=CASE WHEN NEW.complete=1 AND NEW.cost_milli IS NOT NULL THEN NEW.seq END
    WHERE device_id=NEW.device_id AND request_id=NEW.request_id AND actual_milli IS NULL
    AND native_session_id=NEW.session_id AND model_id=NEW.model_id AND lease_id=NEW.lease_id;
END;

CREATE TRIGGER task_stop_after_work AFTER UPDATE OF status ON member_tasks
WHEN OLD.status='working' AND NEW.status<>'working'
BEGIN
  UPDATE task_delegations SET stopped_at=NEW.updated_at WHERE task_id=NEW.id AND stopped_at IS NULL;
END;

CREATE TRIGGER task_stop_on_member_removal AFTER UPDATE OF status ON members
WHEN OLD.status='active' AND NEW.status<>'active'
BEGIN
  UPDATE task_delegations SET stopped_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE stopped_at IS NULL AND task_id IN (SELECT id FROM member_tasks WHERE issuer_id=NEW.user_id OR assignee_id=NEW.user_id);
END;

CREATE TRIGGER task_stop_on_device_removal AFTER UPDATE OF status ON devices
WHEN OLD.status='active' AND NEW.status<>'active'
BEGIN
  UPDATE task_delegations SET stopped_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE device_id=NEW.id AND stopped_at IS NULL;
END;

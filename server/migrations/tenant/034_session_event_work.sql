-- Sparse, immutable provenance. Removing expired source events removes their attribution.
CREATE TABLE session_event_work (
  device_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  work_id TEXT NOT NULL REFERENCES caves(id),
  binding_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  PRIMARY KEY (device_id, seq),
  FOREIGN KEY (device_id, seq) REFERENCES session_events(device_id, seq) ON DELETE CASCADE
) STRICT;
CREATE INDEX session_event_work_by_work ON session_event_work(work_id, device_id, seq);
CREATE INDEX session_events_work_boundary ON session_events(session_id, seq DESC)
  WHERE kind IN ('session_start','session_resume','session_end','gap');

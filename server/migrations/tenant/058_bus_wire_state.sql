-- C-Si-Bus §6, §7, §15: durable delivery attempts, inbox ACKs and execution identity.
-- Rollback: restore a matching tenant backup before re-enabling the old dispatcher.
ALTER TABLE bus_streams ADD COLUMN acked_seq INTEGER NOT NULL DEFAULT 0
  CHECK (acked_seq >= 0 AND acked_seq <= last_assigned_seq);
ALTER TABLE bus_deliveries ADD COLUMN sent_at TEXT;
ALTER TABLE bus_deliveries ADD COLUMN acked_at TEXT;
ALTER TABLE bus_deliveries ADD COLUMN cancel_reason TEXT;
ALTER TABLE bus_deliveries ADD COLUMN cancel_outcome TEXT
  CHECK (cancel_outcome IN ('cancelled','already_started','unknown'));
ALTER TABLE bus_deliveries ADD COLUMN execution_session_id TEXT REFERENCES agent_sessions(id);
ALTER TABLE bus_deliveries ADD COLUMN execution_generation INTEGER CHECK (execution_generation > 0);
ALTER TABLE bus_deliveries ADD COLUMN execution_instance_id TEXT;
-- Legacy helper-only ACKs were not wire ACKs. Do not initialize the inbox cursor from them.
UPDATE bus_deliveries SET sent_at=updated_at
  WHERE stage IN ('edge_received','session_received') OR evidence_source IS NOT NULL OR attempt_outcome != 'none';
UPDATE bus_deliveries SET attempt_outcome='none'
  WHERE stage='edge_received' AND evidence_source='device' AND attempt_outcome='ok';
-- Repair cursors advanced by the pre-wire attempt_outcome predicate.
UPDATE bus_streams AS s SET last_resolved_seq=COALESCE((
  SELECT MIN(d.stream_seq)-1 FROM bus_deliveries d
  WHERE d.device_id=s.device_id AND d.stream_gen=s.gen AND d.stream_seq<=s.last_resolved_seq
    AND NOT COALESCE((d.stage='skipped' AND d.skip_reason='expired')
      OR (d.stage='cancelled' AND d.skip_reason='cancelled')
      OR (d.stage='session_received' AND d.evidence_source IN ('hook','native_record','host_ack')), 0)
), s.last_resolved_seq);
CREATE UNIQUE INDEX bus_deliveries_execution_identity ON bus_deliveries(command_id, device_id, execution_session_id, execution_generation)
  WHERE execution_session_id IS NOT NULL AND execution_generation IS NOT NULL;
CREATE INDEX bus_deliveries_wire_pending ON bus_deliveries(device_id,stream_gen,stream_seq) WHERE acked_at IS NULL;

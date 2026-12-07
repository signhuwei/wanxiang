-- The task budget folds into the lease's per-model reservation
-- (contracts/work-item.md §6). A request's own claim lives on its
-- idempotency key, so the two hold tables and the settle trigger go away.
--
-- In-flight reservations are carried over instead of being released on
-- upgrade: a request that was reserved before this migration is still
-- unsent, and forgetting it would let the same grant overspend.
INSERT INTO idempotency(scope,key,fingerprint,status,payload_json,nonce,credential,expires_at)
SELECT 'task.reserve:'||h.device_id, h.request_id, 'held', 200,
  json_object('delegation_id',h.delegation_id,'device_id',h.device_id,'native_session_id',h.native_session_id,
    'model_id',h.model_id,'lease_id',h.lease_id,'reserved_milli',h.reserved_milli,'nonce',h.reservation_nonce,
    'state',CASE WHEN h.cancelled=1 THEN 'cancelled' ELSE 'held' END),
  NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days')
FROM task_request_holds h;

INSERT INTO idempotency(scope,key,fingerprint,status,payload_json,nonce,credential,expires_at)
SELECT 'task.reserve:'||t.device_id, t.request_id, 'cancelled', 200,
  json_object('delegation_id',t.delegation_id,'device_id',t.device_id,'native_session_id','',
    'model_id','','lease_id','','reserved_milli',0,'nonce',t.reservation_nonce,'state','cancelled'),
  NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days')
FROM task_unstarted_requests t WHERE 1
ON CONFLICT(scope,key) DO NOTHING;

DROP TRIGGER IF EXISTS task_settle_usage;
DROP TABLE IF EXISTS task_request_holds;
DROP TABLE IF EXISTS task_unstarted_requests;

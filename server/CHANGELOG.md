# Changelog

## 0.2.0 — 2026-12-10

### Added

- Added P2 `work_items` dual writes alongside legacy task writes, including transactional outbox commands and replay-safe compatibility handling.
- Added work-item outbox delivery and retry state, with persisted command payloads and delivery status.
- Added position backfill from legacy cave workspace bindings into `work_item_locations`, including the subcave parent migration boundary.
- Added material audience projections for `private`, `cave_members`, and `explicit` materials, including audience-aware responses and read auditing.
- Added P3 `POST /v1/edge/work-items`, `/submit`, and `/start` V2 managed work-item integration with dual-write compatibility (S4).
- Added P4 `POST /v1/approvals/:id/decision` for idempotent approval decisions and race-safe already-decided conflicts.
- Added P4 `POST /v1/edge/sessions/:id/stop` and the corresponding ended-session state transition with audit records.

### Verification

- Server migration, work-item dual-write, outbox, edge work-action, material-audience, and mobile bus-route tests cover the v0.2.0 changes.
- Approval decision and session-stop tests verify authenticated ownership, idempotency, conflict handling, audit writes, and persisted state transitions.

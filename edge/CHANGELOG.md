# Changelog

## 0.2.0 — 2026-12-10

### Added

- Completed the managed work-item loop for Create, Submit, and Start.
- Added stable `Idempotency-Key` handling and replay-aware responses for managed work actions.
- Added managed Start workspace and device binding checks against the persisted location.
- Added HTTP replay fixtures covering first-create and replay responses.

### E3 / E6 changes

- **E3 — Idempotent action keys:** Create derives its key from the managed session and normalized input; Submit and Start derive theirs from the managed session, action, and `work_item_id`. Create uses `201 Created` for the first write and `200 OK` for replay; Submit and Start use `200 OK` for both.
- **E6 — Idempotency documentation:** Added per-action comments in `onexd/src/cave_progress.rs` documenting key derivation and first-write/replay status semantics.

### Verification

- `onex-core` locked cargo check passes.
- Native `onexd` compilation remains environment-blocked by the host's native dependency build stage; see the release report.

### Deferred to 0.2.1

- Adapter-backed validation that native turn evidence belongs to the expected session (`onex-core/src/bus_evidence.rs`).

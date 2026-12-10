# Changelog

## 0.2.0 — 2026-12-10

### Added

- Added material audience projections and read-only audience labels for `private`, `cave_members`, and `explicit` materials.
- Added the desktop material management page with audience filters, private-stash view, project-memory view, server-side cursor pagination, and material detail navigation.
- Added desktop material detail handling for audience visibility labels and unauthorized `404` responses without stale content.
- Added the mobile material list and detail routes at `#/materials`, including audience labels, content summaries, cursor pagination, and unauthorized `404` handling.
- Added mobile approval actions for approve, reject, and stop, with the active session view grouped by space and the required touch-sized controls.

### Verification

- `bun test ./server/web/tests` passes with 116 tests and 0 failures.
- Browser acceptance covers 402×874 layout, touch targets of at least 44px, no horizontal overflow, audience filtering, private-stash and project-memory views, mobile material pagination, unauthorized material reads, audit immutability, and material revision/content immutability.

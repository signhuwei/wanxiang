-- Blocked is a first-class, non-billing wait (contracts/work-item.md §3). The
-- reason is a vocabulary fixed by readiness (§5.1), so it lives in its own
-- append-only table rather than overloading work_items.
CREATE TABLE work_item_blocks (
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  reason       TEXT NOT NULL CHECK (reason IN
                 ('no_package','device_offline','no_workspace','no_agent_release','material_pending','budget_pending')),
  actor        TEXT NOT NULL REFERENCES members(user_id),
  at           TEXT NOT NULL
) STRICT;
CREATE INDEX work_item_blocks_by_item ON work_item_blocks(work_item_id, at DESC);

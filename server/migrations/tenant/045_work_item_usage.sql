-- P2: usage carries the work item that was launched (contracts/work-item.md
-- §2.6 rule 2). A delegation records the work item from its launch receipt;
-- usage then derives work_item_id and cave_id from it, unchanged for the life
-- of the session.
ALTER TABLE task_delegations ADD COLUMN work_item_id TEXT REFERENCES work_items(id);
CREATE INDEX task_delegations_by_work_item ON task_delegations(work_item_id) WHERE work_item_id IS NOT NULL;
CREATE INDEX usage_by_work_item ON usage(work_item_id, at) WHERE work_item_id IS NOT NULL;
CREATE INDEX usage_by_cave ON usage(cave_id, at) WHERE cave_id IS NOT NULL;

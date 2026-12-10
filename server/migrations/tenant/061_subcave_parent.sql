-- P2 location-evidence backfill for work items created after migration 042.
-- Cave workspace bindings are physical location evidence, never hierarchy links.
-- Existing explicit location evidence is preserved; copied rows are historical
-- released manual evidence, not active claims.
-- lntn_subcaves stays writable: it remains the live cave-hierarchy binding
-- (work-item-migration.md §2.1) until the gngn nested-workflow path is
-- migrated; do not freeze it here.
INSERT INTO work_item_locations(work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence)
SELECT DISTINCT i.id,b.workspace_id,b.device_id,b.user_id,w.canonical_root_hash,b.created_at,b.created_at,'manual'
FROM cave_workspace_bindings b
JOIN work_items i ON i.cave_id=b.cave_id
JOIN workspaces w ON w.id=b.workspace_id AND w.device_id=b.device_id AND w.user_id=b.user_id
WHERE NOT EXISTS (
  SELECT 1 FROM work_item_locations existing
  WHERE existing.work_item_id=i.id AND existing.workspace_id=b.workspace_id AND existing.claimed_at=b.created_at
);

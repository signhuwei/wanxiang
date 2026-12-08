-- P4: project memory is a material shared with the project, not a new object
-- class: it keeps the same audience and revision machinery, and the role lets
-- the readiness roll call and the UI tell it apart from ordinary material.
--
-- SQLite cannot widen a CHECK in place, but ADD COLUMN accepts one, so the
-- table is extended instead of rebuilt (a rebuild would trip the foreign keys
-- from material_audiences/material_readers inside the migration transaction).
ALTER TABLE materials ADD COLUMN role TEXT NOT NULL DEFAULT 'material'
  CHECK (role IN ('material','memory'));
CREATE INDEX materials_by_cave_role ON materials(cave_id, role);

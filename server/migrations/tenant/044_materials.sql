-- P2: materials replace the single caves.excerpt field (contracts/work-item.md
-- §2.5). A material is a revisioned object with an explicit audience, so the
-- private stash and shared material are distinguishable at the data layer.
--
-- sha256 is nullable: old excerpts were text, not files, and SQLite cannot
-- compute a digest here. New materials always carry one.
CREATE TABLE materials (
  id         TEXT PRIMARY KEY,
  cave_id    TEXT REFERENCES caves(id),
  owner_id   TEXT NOT NULL REFERENCES members(user_id),
  kind       TEXT NOT NULL CHECK (kind IN ('excerpt','note','file')),
  title      TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  sha256     TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  content    TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX materials_by_cave ON materials(cave_id, created_at DESC, id);

-- Union of audiences: any matching row grants; a material with no audience
-- row is private to its owner.
CREATE TABLE material_audiences (
  material_id TEXT NOT NULL REFERENCES materials(id),
  audience    TEXT NOT NULL CHECK (audience IN ('private','cave_members','explicit')),
  PRIMARY KEY (material_id, audience)
) STRICT;
CREATE TABLE material_readers (
  material_id TEXT NOT NULL REFERENCES materials(id),
  user_id     TEXT NOT NULL REFERENCES members(user_id),
  PRIMARY KEY (material_id, user_id)
) STRICT;

-- The old excerpt was shown to cave members; copy it as such.
INSERT INTO materials(id,cave_id,owner_id,kind,title,revision,sha256,content,created_at)
SELECT 'mat_' || c.id,c.id,c.creator_id,'excerpt',c.title,1,NULL,c.excerpt,c.created_at
FROM caves c WHERE c.excerpt IS NOT NULL;
INSERT INTO material_audiences(material_id,audience)
SELECT 'mat_' || c.id,'cave_members' FROM caves c WHERE c.excerpt IS NOT NULL;

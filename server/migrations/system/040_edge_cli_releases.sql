ALTER TABLE desktop_releases ADD COLUMN source_commit TEXT;

CREATE TABLE desktop_release_cli_artifacts (
  release_id TEXT NOT NULL REFERENCES desktop_releases(id),
  target TEXT NOT NULL CHECK (target IN ('linux-x64', 'windows-x64')),
  size INTEGER NOT NULL CHECK (size > 0),
  sha256 TEXT NOT NULL,
  artifact_path TEXT NOT NULL,
  PRIMARY KEY (release_id, target)
);

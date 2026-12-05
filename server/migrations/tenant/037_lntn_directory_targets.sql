ALTER TABLE lntn_directory_snapshots ADD COLUMN roots_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE lntn_directory_snapshots ADD COLUMN codex_json TEXT;

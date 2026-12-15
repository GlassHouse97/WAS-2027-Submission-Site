-- Keep the public receipt stable, independently of each multipart upload ID.
-- Existing submissions keep their original UUID receipt.
ALTER TABLE submissions ADD COLUMN initial_upload_id TEXT;
CREATE UNIQUE INDEX submissions_upload_idx ON submissions (initial_upload_id);
ALTER TABLE submissions ADD COLUMN edited_at TEXT;
ALTER TABLE submissions ADD COLUMN edit_count INTEGER NOT NULL DEFAULT 0 CHECK (edit_count >= 0);

-- Every successful edit archives the preceding version. Unchanged files share
-- the same private R2 key across versions, without a second upload or copy.
CREATE TABLE submission_history (
    upload_id TEXT PRIMARY KEY NOT NULL,
    receipt TEXT NOT NULL REFERENCES submissions(receipt) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    saved_at TEXT NOT NULL,
    notes TEXT NOT NULL,
    UNIQUE (receipt, version)
) STRICT;

CREATE TABLE submission_history_files (
    upload_id TEXT NOT NULL REFERENCES submission_history(upload_id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 4),
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size > 0),
    object_key TEXT NOT NULL,
    PRIMARY KEY (upload_id, position)
) STRICT;

CREATE INDEX history_files_download_idx ON submission_history_files (id);

-- Rebuild only the child table so legacy references to submissions remain valid.
CREATE TABLE submission_files_new (
    id TEXT PRIMARY KEY NOT NULL,
    receipt TEXT NOT NULL REFERENCES submissions(receipt),
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 4),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 125 * 1024 * 1024),
    object_key TEXT NOT NULL UNIQUE,
    UNIQUE (receipt, position)
) STRICT;

INSERT INTO submission_files_new (id, receipt, position, name, size, object_key)
SELECT id, receipt, position, name, size, object_key
FROM submission_files;

DROP TABLE submission_files;
ALTER TABLE submission_files_new RENAME TO submission_files;

CREATE TABLE upload_sessions (
    receipt TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX upload_sessions_expiry_idx ON upload_sessions (expires_at);

-- Keep private R2 object keys queued until deletion succeeds.
CREATE TABLE pending_file_deletions (
    object_key TEXT PRIMARY KEY NOT NULL
) STRICT;

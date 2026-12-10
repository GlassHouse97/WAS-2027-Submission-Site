CREATE TABLE event_submission_code (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    salt TEXT NOT NULL CHECK (length(salt) = 22),
    digest TEXT NOT NULL CHECK (length(digest) = 43),
    revision INTEGER NOT NULL CHECK (revision >= 1)
) STRICT;

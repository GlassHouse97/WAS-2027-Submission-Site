CREATE TABLE submission_event_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    salt TEXT NOT NULL CHECK (length(salt) IN (22, 32))
) STRICT;

INSERT INTO submission_event_settings (id, salt)
VALUES (1, COALESCE(
    (SELECT salt FROM event_submission_code WHERE id = 1),
    lower(hex(randomblob(16)))
));

CREATE TABLE submission_events (
    id INTEGER PRIMARY KEY CHECK (id >= 1),
    name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(name) BETWEEN 1 AND 120),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    code_digest TEXT UNIQUE CHECK (code_digest IS NULL OR length(code_digest) = 43),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    CHECK (id = 1 OR code_digest IS NOT NULL)
) STRICT;

INSERT INTO submission_events (id, name, code_digest, revision)
VALUES (1, 'Default event',
    (SELECT digest FROM event_submission_code WHERE id = 1),
    COALESCE((SELECT revision FROM event_submission_code WHERE id = 1), 1)
);

ALTER TABLE submissions
ADD COLUMN event_id INTEGER REFERENCES submission_events(id);

CREATE INDEX submissions_event_date_idx ON submissions (event_id, submitted_at DESC, receipt DESC);

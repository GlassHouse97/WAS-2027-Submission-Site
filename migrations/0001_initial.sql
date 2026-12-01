CREATE TABLE submissions (
    receipt TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    team TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    submitted_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'submitted'
        CHECK (status IN ('submitted', 'in_review', 'scored', 'published')),
    max_score INTEGER NOT NULL CHECK (max_score BETWEEN 1 AND 10000),
    score REAL CHECK (score BETWEEN 0 AND max_score),
    feedback TEXT NOT NULL DEFAULT '',
    review_notes TEXT NOT NULL DEFAULT '',
    CHECK (status NOT IN ('scored', 'published') OR score IS NOT NULL)
) STRICT;

CREATE INDEX submissions_date_idx ON submissions (submitted_at DESC, receipt DESC);
CREATE INDEX submissions_status_date_idx ON submissions (status, submitted_at DESC, receipt DESC);

CREATE TABLE submission_files (
    id TEXT PRIMARY KEY NOT NULL,
    receipt TEXT NOT NULL REFERENCES submissions(receipt),
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 4),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 20971520),
    object_key TEXT NOT NULL UNIQUE,
    UNIQUE (receipt, position)
) STRICT;

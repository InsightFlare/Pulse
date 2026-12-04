-- This index records commits observed on the upstream main branch, not authenticated client builds.
CREATE TABLE builds (
  git_sha TEXT PRIMARY KEY,
  committed_at TEXT NOT NULL,
  first_indexed_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX builds_committed ON builds(committed_at DESC, git_sha DESC);
CREATE TABLE build_sync_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  last_success_at INTEGER NOT NULL,
  observed_commits INTEGER NOT NULL
);

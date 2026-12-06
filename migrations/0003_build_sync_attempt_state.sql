-- Only the latest UTC day's bounded attempt state; no upstream response or exception text.
CREATE TABLE build_sync_attempt_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  day TEXT NOT NULL,
  last_slot INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 3),
  status TEXT NOT NULL CHECK(status IN ('running','success','failed')),
  error_code TEXT
);

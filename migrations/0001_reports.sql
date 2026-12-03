-- All timestamps and budgets are based on receiver UTC, not client time.
CREATE TABLE reports (
  instance_id TEXT NOT NULL,
  report_date TEXT NOT NULL,
  git_sha TEXT,
  app_version TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  receive_date TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL CHECK(payload_bytes BETWEEN 1 AND 131072),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  overview_json TEXT NOT NULL CHECK(json_valid(overview_json)),
  PRIMARY KEY(instance_id, report_date)
) WITHOUT ROWID;
CREATE INDEX reports_date ON reports(report_date, instance_id);
CREATE INDEX reports_received ON reports(received_at);
CREATE INDEX reports_build_date ON reports(git_sha, report_date);

CREATE TABLE ingest_budgets (
  day TEXT PRIMARY KEY,
  reports INTEGER NOT NULL DEFAULT 0,
  new_instances INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Atomic global admission budget: triggers execute within the insert transaction.
-- Duplicates never consume another admission or overwrite the existing report.
CREATE TRIGGER reports_budget_guard BEFORE INSERT ON reports
WHEN NOT EXISTS (SELECT 1 FROM reports WHERE instance_id=NEW.instance_id AND report_date=NEW.report_date)
BEGIN
  SELECT CASE WHEN COALESCE((SELECT reports FROM ingest_budgets WHERE day=NEW.receive_date),0)>=500
    OR COALESCE((SELECT bytes FROM ingest_budgets WHERE day=NEW.receive_date),0)+NEW.payload_bytes>8388608
    OR (NOT EXISTS (SELECT 1 FROM reports WHERE instance_id=NEW.instance_id)
      AND COALESCE((SELECT new_instances FROM ingest_budgets WHERE day=NEW.receive_date),0)>=100)
    THEN RAISE(ABORT,'pulse_admission_budget') END;
  INSERT INTO ingest_budgets(day,reports,new_instances,bytes)
    VALUES(NEW.receive_date,1,CASE WHEN EXISTS(SELECT 1 FROM reports WHERE instance_id=NEW.instance_id) THEN 0 ELSE 1 END,NEW.payload_bytes)
    ON CONFLICT(day) DO UPDATE SET reports=reports+1,new_instances=new_instances+excluded.new_instances,bytes=bytes+excluded.bytes;
END;

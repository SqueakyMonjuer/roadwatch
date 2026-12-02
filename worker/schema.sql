CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  heading INTEGER,
  note TEXT,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  up INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0,
  iphash TEXT
);
CREATE INDEX IF NOT EXISTS reports_geo ON reports (lat, lon);
CREATE INDEX IF NOT EXISTS reports_exp ON reports (expires);
CREATE INDEX IF NOT EXISTS reports_ip ON reports (iphash, created);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);

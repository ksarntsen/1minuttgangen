CREATE TABLE IF NOT EXISTS scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT NOT NULL,
  name TEXT NOT NULL,
  class_name TEXT NOT NULL,
  points INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  correct INTEGER NOT NULL,
  accuracy INTEGER NOT NULL,
  best_streak INTEGER NOT NULL,
  max_factor INTEGER NOT NULL,
  elapsed_sec REAL NOT NULL,
  avg_sec REAL NOT NULL,
  reason_text TEXT NOT NULL,
  mistakes TEXT NOT NULL DEFAULT '[]',
  slowest_correct TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS scores_player_id_idx
  ON scores (player_id, points DESC, accuracy DESC, best_streak DESC, created_ms DESC);
CREATE INDEX IF NOT EXISTS scores_class_points_idx
  ON scores (class_name, points DESC, accuracy DESC, best_streak DESC, created_ms DESC);
CREATE INDEX IF NOT EXISTS scores_points_idx
  ON scores (points DESC, accuracy DESC, best_streak DESC, created_ms DESC);
CREATE INDEX IF NOT EXISTS scores_created_ms_idx
  ON scores (created_ms DESC);

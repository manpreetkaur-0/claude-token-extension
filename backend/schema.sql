-- Claude Token Meter — PostgreSQL schema
-- Run once: psql -U postgres -d token_meter -f schema.sql

CREATE TABLE IF NOT EXISTS sessions (
  id           VARCHAR(120) PRIMARY KEY,
  tab_id       INTEGER      DEFAULT 0,
  platform     VARCHAR(50)  DEFAULT 'claude',
  start_time   BIGINT,
  last_updated BIGINT
);

CREATE TABLE IF NOT EXISTS messages (
  id         SERIAL       PRIMARY KEY,
  session_id VARCHAR(120) REFERENCES sessions(id) ON DELETE CASCADE,
  role       VARCHAR(20),
  text       TEXT,
  timestamp  BIGINT
);

CREATE INDEX IF NOT EXISTS idx_messages_session  ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_platform ON sessions(platform);
CREATE INDEX IF NOT EXISTS idx_sessions_updated  ON sessions(last_updated DESC);

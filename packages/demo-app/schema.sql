-- Spans: every request/sub-call is a row. A "trace" is all spans sharing a
-- trace_id. Root spans (api-gateway) have parent_span_id = NULL.
CREATE TABLE IF NOT EXISTS spans (
  trace_id        TEXT NOT NULL,
  span_id         TEXT NOT NULL,
  parent_span_id  TEXT,
  service         TEXT NOT NULL,
  operation       TEXT NOT NULL,
  start_ms        INTEGER NOT NULL,
  duration_ms     INTEGER NOT NULL,
  status          TEXT NOT NULL, -- 'ok' | 'error'
  http_status     INTEGER,
  error_message   TEXT,
  attributes      TEXT, -- JSON blob, e.g. {"cache_hit": true, "product_id": "..."}
  PRIMARY KEY (trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_spans_service_start ON spans(service, start_ms);
CREATE INDEX IF NOT EXISTS idx_spans_start ON spans(start_ms);
CREATE INDEX IF NOT EXISTS idx_spans_status_start ON spans(status, start_ms);
CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id);

CREATE TABLE IF NOT EXISTS deploys (
  id              TEXT PRIMARY KEY,
  service         TEXT NOT NULL,
  version         TEXT NOT NULL,
  deployed_at_ms  INTEGER NOT NULL,
  summary         TEXT
);

CREATE INDEX IF NOT EXISTS idx_deploys_service_time ON deploys(service, deployed_at_ms);

-- Current config snapshot per service. One row per service, overwritten on
-- "change" (we only ever seed one snapshot, since resource_configs isn't
-- time-travel -- it's what the agent would see if it queried the live
-- config right now, same as a real cloud API).
CREATE TABLE IF NOT EXISTS resource_configs (
  service         TEXT PRIMARY KEY,
  config          TEXT NOT NULL, -- JSON blob
  updated_at_ms   INTEGER NOT NULL
);

-- Owned by the agent Worker, not demo-app -- lives in the same D1 database
-- purely because it's the one binding the agent already has. The actual
-- conversation for each investigation lives in that investigation's own
-- Durable Object storage; this table is a queryable index over all of them
-- (list/filter/count), which DO storage alone can't give you since each
-- instance's storage is private and un-enumerable without already knowing
-- its id.
CREATE TABLE IF NOT EXISTS investigation_index (
  id                TEXT PRIMARY KEY,
  prompt            TEXT NOT NULL,
  status            TEXT NOT NULL, -- 'running' | 'done' | 'error'
  created_at_ms     INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL,
  step_count        INTEGER NOT NULL DEFAULT 0,
  neurons_used      REAL NOT NULL DEFAULT 0,
  findings_summary  TEXT,
  nothing_found     INTEGER, -- 0/1, NULL until concluded
  error             TEXT
);

CREATE INDEX IF NOT EXISTS idx_investigation_index_created ON investigation_index(created_at_ms DESC);

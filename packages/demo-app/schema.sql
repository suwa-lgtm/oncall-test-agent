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

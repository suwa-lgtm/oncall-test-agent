#!/usr/bin/env node
// Generates the 14-day seeded history as chunked .sql files under
// packages/demo-app/seed-sql/, applied with `wrangler d1 execute --remote`.
//
// Row *volume* here is deliberately subsampled from what "real" traffic at
// this scale would produce (we don't insert one row per every simulated
// request) -- that's purely to keep the SQL file count and D1 write volume
// reasonable for a take-home. The physics are NOT subsampled: payments
// latency for each seeded checkout is computed from checkoutsPerMinuteAt(t),
// the true underlying load curve, not from how many rows we happened to
// insert around it. So the load-correlation pattern the agent has to find
// is real, just observed through a sparser sample -- the same tradeoff a
// real observability pipeline makes when it samples traces.
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import {
  authDurationMs,
  authErrored,
  catalogBaseDurationMs,
  catalogCacheHit,
  checkoutsPerMinuteAt,
  dbDurationMs,
  dbErrored,
  hourOfDay,
  isCatalogBugActive,
  paymentsDurationMs,
  trafficMultiplier,
  CATALOG_BUG_DEPLOY_OFFSET_MS,
  CATALOG_BUG_FIX_OFFSET_MS,
  CATALOG_CACHE_TTL_SECONDS,
  PAYMENTS_LOAD_THRESHOLD,
  SANE_CACHE_TTL_SECONDS,
} from "../src/simulate.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, "..", "seed-sql");
const WINDOW_DAYS = 14;
const TICK_MINUTES = 2;
const ROWS_PER_FILE = 4000; // keeps each .sql file small enough for `wrangler d1 execute`

// SEED_NOW_MS lets a re-run regenerate data for the exact same window as an
// already-deployed demo-app (whose SIM_WINDOW_START_MS is fixed at deploy
// time) -- without it, re-running would drift the window forward and
// desync from what's live.
const now = process.env.SEED_NOW_MS ? Number(process.env.SEED_NOW_MS) : Date.now();
const windowStartMs = now - WINDOW_DAYS * 24 * 60 * 60 * 1000;

const newId = () => crypto.randomUUID().slice(0, 12);
const esc = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);

let spanRows = [];
let fileIndex = 0;
let totalSpans = 0;
let totalRequests = 0;
const counters = { catalogBugErrors: 0, peakCheckoutRequests: 0, cacheMisses: 0 };

const ROWS_PER_INSERT = 150; // SQLite/D1 rejects a single INSERT with too many value-tuples (SQLITE_TOOBIG)

async function flushSpanFile() {
  if (spanRows.length === 0) return;
  let sql = "";
  for (let i = 0; i < spanRows.length; i += ROWS_PER_INSERT) {
    const chunk = spanRows.slice(i, i + ROWS_PER_INSERT);
    sql +=
      `INSERT INTO spans (trace_id, span_id, parent_span_id, service, operation, start_ms, duration_ms, status, http_status, error_message, attributes) VALUES\n` +
      chunk.join(",\n") +
      ";\n";
  }
  fileIndex += 1;
  await writeFile(path.join(OUT_DIR, `spans-${String(fileIndex).padStart(4, "0")}.sql`), sql);
  spanRows = [];
}

function pushSpan(s) {
  spanRows.push(
    `(${esc(s.traceId)}, ${esc(s.spanId)}, ${esc(s.parentSpanId)}, ${esc(s.service)}, ${esc(s.operation)}, ${s.startMs}, ${s.durationMs}, ${esc(s.status)}, ${s.httpStatus ?? "NULL"}, ${esc(s.errorMessage)}, ${esc(JSON.stringify(s.attributes ?? {}))})`
  );
  totalSpans += 1;
}

// Mirrors packages/demo-app/src/index.ts's request handlers, minus D1/DO --
// this runs in plain Node, so it can't use the Worker's Tracer/D1 bindings.
function genCatalogLookup(traceId, parentSpanId, startMs, simTimeMs) {
  const spanId = newId();
  const errored = isCatalogBugActive(simTimeMs, windowStartMs) && Math.random() < (1 / 7);
  if (errored) counters.catalogBugErrors += 1;
  const cacheHit = catalogCacheHit(Math.random());
  if (!cacheHit) counters.cacheMisses += 1;

  let cursor = 0;
  if (!cacheHit) {
    const dbSpanId = newId();
    const dbDur = dbDurationMs(Math.random());
    const dbErr = dbErrored(Math.random());
    pushSpan({
      traceId,
      spanId: dbSpanId,
      parentSpanId: spanId,
      service: "inventory-db",
      operation: "db.query",
      startMs: startMs + cursor,
      durationMs: dbDur,
      status: dbErr ? "error" : "ok",
      errorMessage: dbErr ? "connection reset" : null,
    });
    cursor += dbDur;
  }
  cursor += catalogBaseDurationMs(cacheHit, Math.random());

  pushSpan({
    traceId,
    spanId,
    parentSpanId,
    service: "catalog-service",
    operation: "catalog.getProduct",
    startMs,
    durationMs: cursor,
    status: errored ? "error" : "ok",
    errorMessage: errored ? "TypeError: cannot read property 'sku' of undefined" : null,
    attributes: { cache_hit: cacheHit, called_inventory_db: !cacheHit },
  });
  return { durationMs: cursor, errored };
}

function genBrowseTrace(simTimeMs) {
  const traceId = crypto.randomUUID();
  const rootSpanId = newId();
  const catalog = genCatalogLookup(traceId, rootSpanId, simTimeMs, simTimeMs);
  pushSpan({
    traceId,
    spanId: rootSpanId,
    parentSpanId: null,
    service: "api-gateway",
    operation: "GET /browse",
    startMs: simTimeMs,
    durationMs: catalog.durationMs,
    status: catalog.errored ? "error" : "ok",
    httpStatus: catalog.errored ? 502 : 200,
  });
}

function genCheckoutTrace(simTimeMs) {
  const traceId = crypto.randomUUID();
  const rootSpanId = newId();
  let cursor = 0;
  const checkoutsPerMinute = checkoutsPerMinuteAt(simTimeMs);
  if (checkoutsPerMinute > PAYMENTS_LOAD_THRESHOLD) counters.peakCheckoutRequests += 1;

  const authDur = authDurationMs(Math.random());
  const authErr = authErrored(Math.random());
  pushSpan({
    traceId,
    spanId: newId(),
    parentSpanId: rootSpanId,
    service: "auth-service",
    operation: "auth.verify",
    startMs: simTimeMs + cursor,
    durationMs: authDur,
    status: authErr ? "error" : "ok",
    errorMessage: authErr ? "token validation failed" : null,
  });
  cursor += authDur;
  if (authErr) {
    pushSpan({
      traceId,
      spanId: rootSpanId,
      parentSpanId: null,
      service: "api-gateway",
      operation: "POST /checkout",
      startMs: simTimeMs,
      durationMs: cursor,
      status: "error",
      httpStatus: 502,
      errorMessage: "auth failed",
    });
    return;
  }

  const catalog = genCatalogLookup(traceId, rootSpanId, simTimeMs + cursor, simTimeMs);
  cursor += catalog.durationMs;
  if (catalog.errored) {
    pushSpan({
      traceId,
      spanId: rootSpanId,
      parentSpanId: null,
      service: "api-gateway",
      operation: "POST /checkout",
      startMs: simTimeMs,
      durationMs: cursor,
      status: "error",
      httpStatus: 502,
      errorMessage: "catalog lookup failed",
    });
    return;
  }

  const paySpanId = newId();
  const payDur = paymentsDurationMs(checkoutsPerMinute, Math.random());
  pushSpan({
    traceId,
    spanId: paySpanId,
    parentSpanId: rootSpanId,
    service: "payments-service",
    operation: "payments.charge",
    startMs: simTimeMs + cursor,
    durationMs: payDur,
    status: "ok",
    attributes: { checkouts_per_minute: Math.round(checkoutsPerMinute) },
  });
  cursor += payDur;

  const ledgerDur = dbDurationMs(Math.random());
  pushSpan({
    traceId,
    spanId: newId(),
    parentSpanId: paySpanId,
    service: "users-db",
    operation: "db.write_ledger",
    startMs: simTimeMs + cursor,
    durationMs: ledgerDur,
    status: "ok",
  });
  cursor += ledgerDur;

  pushSpan({
    traceId,
    spanId: rootSpanId,
    parentSpanId: null,
    service: "api-gateway",
    operation: "POST /checkout",
    startMs: simTimeMs,
    durationMs: cursor,
    status: "ok",
    httpStatus: 200,
  });
}

async function main() {
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  for (let t = windowStartMs; t < now; t += TICK_MINUTES * 60 * 1000) {
    const mult = trafficMultiplier(hourOfDay(t));
    const requests = Math.min(12, Math.max(1, Math.round(2 * mult)));
    for (let i = 0; i < requests; i++) {
      totalRequests += 1;
      if (Math.random() < 0.3) genCheckoutTrace(t);
      else genBrowseTrace(t);
    }
    if (spanRows.length >= ROWS_PER_FILE) await flushSpanFile();
  }
  await flushSpanFile();

  const deploys = [
    { service: "auth-service", version: "v2.1.0", offsetMs: 2 * 86400000, summary: "rotate signing keys" },
    { service: "payments-service", version: "v3.0.1", offsetMs: 5 * 86400000, summary: "retry tuning" },
    { service: "catalog-service", version: "v1.3.2", offsetMs: 7 * 86400000, summary: "add category filter" },
    {
      service: "catalog-service",
      version: "v1.4.0",
      offsetMs: CATALOG_BUG_DEPLOY_OFFSET_MS,
      summary: "switch product lookup to bucketed index",
    },
    {
      service: "catalog-service",
      version: "v1.4.1",
      offsetMs: CATALOG_BUG_FIX_OFFSET_MS,
      summary: "revert bucketed index (hotfix)",
    },
    { service: "api-gateway", version: "v0.9.4", offsetMs: 12 * 86400000, summary: "bump timeout defaults" },
  ];
  const deploySql = deploys
    .map(
      (d, i) =>
        `INSERT INTO deploys (id, service, version, deployed_at_ms, summary) VALUES (${esc("dep-" + i)}, ${esc(d.service)}, ${esc(d.version)}, ${windowStartMs + d.offsetMs}, ${esc(d.summary)});`
    )
    .join("\n");
  await writeFile(path.join(OUT_DIR, "deploys.sql"), deploySql + "\n");

  const configs = [
    { service: "api-gateway", config: { timeout_ms: 30000, max_retries: 2 } },
    { service: "auth-service", config: { token_ttl_seconds: 3600, max_retries: 1 } },
    {
      service: "catalog-service",
      config: {
        cache_enabled: true,
        cache_ttl_seconds: CATALOG_CACHE_TTL_SECONDS,
        recommended_cache_ttl_seconds: SANE_CACHE_TTL_SECONDS,
        max_retries: 2,
      },
    },
    { service: "payments-service", config: { ledger_lock_timeout_ms: 5000, max_concurrent: 200, max_retries: 3 } },
    { service: "inventory-db", config: { max_connections: 50, query_timeout_ms: 2000 } },
    { service: "users-db", config: { max_connections: 50, query_timeout_ms: 2000 } },
  ];
  const configSql = configs
    .map(
      (c) =>
        `INSERT INTO resource_configs (service, config, updated_at_ms) VALUES (${esc(c.service)}, ${esc(JSON.stringify(c.config))}, ${now});`
    )
    .join("\n");
  await writeFile(path.join(OUT_DIR, "resource_configs.sql"), configSql + "\n");

  const runAll = `#!/bin/bash
set -e
DB_NAME="\${1:-polylane-demo-app-db}"
for f in "$(dirname "$0")"/*.sql; do
  echo "applying $f"
  npx wrangler d1 execute "$DB_NAME" --remote --file="$f"
done
`;
  await writeFile(path.join(OUT_DIR, "run-all.sh"), runAll, { mode: 0o755 });

  console.log(`window: ${new Date(windowStartMs).toISOString()} .. ${new Date(now).toISOString()}`);
  console.log(`SIM_WINDOW_START_MS=${windowStartMs}`);
  console.log(`total requests: ${totalRequests}, total spans: ${totalSpans}`);
  console.log(`${fileIndex} span files + deploys.sql + resource_configs.sql written to ${OUT_DIR}`);
  console.log(
    `sanity counters -- catalogBugErrors=${counters.catalogBugErrors}, ` +
      `checkout-requests-during-peak(>${PAYMENTS_LOAD_THRESHOLD}/min)=${counters.peakCheckoutRequests}, ` +
      `cacheMisses=${counters.cacheMisses}/${totalRequests}`
  );
}

main();

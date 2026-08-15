import { Tracer, newSpanId, type SpanRecord } from "./tracer";
import {
  authDurationMs,
  authErrored,
  catalogBaseDurationMs,
  catalogCacheHit,
  dbDurationMs,
  dbErrored,
  hourOfDay,
  isCatalogBugActive,
  paymentsDurationMs,
  trafficMultiplier,
  CATALOG_BUG_ERROR_RATE,
} from "./simulate";

export interface Env {
  DB: D1Database;
  LOAD_TRACKER: DurableObjectNamespace;
  // Anchors the 14-day seeded history window. Set once at seed time (see
  // scripts/generate-seed.mjs) and reused here so the catalog-service bug
  // window (a fixed offset into that history) lines up for anyone re-reading
  // the seeded data, and so live traffic correctly falls *after* the window.
  SIM_WINDOW_START_MS: string;
}

// --- LoadTracker Durable Object ------------------------------------------
// Single global instance. Every checkout trace registers itself here and
// gets back the current checkouts/minute, which drives payments-service's
// queueing behavior (planted problem #1). A DO instead of in-process state
// because Workers isolates don't reliably share memory across concurrent
// requests/instances -- this does.
export class LoadTracker {
  state: DurableObjectState;
  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(_req: Request): Promise<Response> {
    const now = Date.now();
    const stored = (await this.state.storage.get<number[]>("timestamps")) ?? [];
    const timestamps = stored.filter((t) => now - t < 60_000);
    timestamps.push(now);
    await this.state.storage.put("timestamps", timestamps);
    return new Response(JSON.stringify({ checkoutsPerMinute: timestamps.length }), {
      headers: { "content-type": "application/json" },
    });
  }
}

async function runCatalogLookup(
  tracer: Tracer,
  traceId: string,
  parentSpanId: string,
  startMs: number,
  simTimeMs: number,
  windowStartMs: number
): Promise<{ durationMs: number; errored: boolean }> {
  const spanId = newSpanId();
  const bugActive = isCatalogBugActive(simTimeMs, windowStartMs);
  const errored = bugActive && Math.random() < CATALOG_BUG_ERROR_RATE;
  const cacheHit = catalogCacheHit(Math.random()); // ttl misconfig (problem #3) -> always false
  let cursor = 0;
  let calledDb = false;

  if (!cacheHit) {
    calledDb = true;
    const dbSpanId = newSpanId();
    const dbDur = dbDurationMs(Math.random());
    const dbErr = dbErrored(Math.random());
    tracer.record({
      traceId,
      spanId: dbSpanId,
      parentSpanId: spanId,
      service: "inventory-db",
      operation: "db.query",
      startMs: startMs + cursor,
      durationMs: dbDur,
      status: dbErr ? "error" : "ok",
      errorMessage: dbErr ? "connection reset" : undefined,
    });
    cursor += dbDur;
  }

  const ownDur = catalogBaseDurationMs(cacheHit, Math.random());
  cursor += ownDur;

  tracer.record({
    traceId,
    spanId,
    parentSpanId,
    service: "catalog-service",
    operation: "catalog.getProduct",
    startMs,
    durationMs: cursor,
    status: errored ? "error" : "ok",
    errorMessage: errored ? "TypeError: cannot read property 'sku' of undefined" : undefined,
    attributes: { cache_hit: cacheHit, called_inventory_db: calledDb },
  });

  return { durationMs: cursor, errored };
}

async function runBrowseTrace(env: Env, simTimeMs: number, windowStartMs: number) {
  const traceId = crypto.randomUUID();
  const tracer = new Tracer();
  const rootSpanId = newSpanId();

  const catalogResult = await runCatalogLookup(tracer, traceId, rootSpanId, simTimeMs, simTimeMs, windowStartMs);

  tracer.record({
    traceId,
    spanId: rootSpanId,
    parentSpanId: null,
    service: "api-gateway",
    operation: "GET /browse",
    startMs: simTimeMs,
    durationMs: catalogResult.durationMs,
    status: catalogResult.errored ? "error" : "ok",
    httpStatus: catalogResult.errored ? 502 : 200,
  });

  return { traceId, tracer, httpStatus: catalogResult.errored ? 502 : 200 };
}

async function runCheckoutTrace(env: Env, simTimeMs: number, windowStartMs: number) {
  const traceId = crypto.randomUUID();
  const tracer = new Tracer();
  const rootSpanId = newSpanId();
  let cursor = 0;

  const loadId = env.LOAD_TRACKER.idFromName("global");
  const loadResp = await env.LOAD_TRACKER.get(loadId).fetch("https://load-tracker/checkout");
  const { checkoutsPerMinute } = (await loadResp.json()) as { checkoutsPerMinute: number };

  try {
    const authSpanId = newSpanId();
    const authDur = authDurationMs(Math.random());
    const authErr = authErrored(Math.random());
    tracer.record({
      traceId,
      spanId: authSpanId,
      parentSpanId: rootSpanId,
      service: "auth-service",
      operation: "auth.verify",
      startMs: simTimeMs + cursor,
      durationMs: authDur,
      status: authErr ? "error" : "ok",
      errorMessage: authErr ? "token validation failed" : undefined,
    });
    cursor += authDur;
    if (authErr) throw new Error("auth failed");

    const catalogResult = await runCatalogLookup(
      tracer,
      traceId,
      rootSpanId,
      simTimeMs + cursor,
      simTimeMs,
      windowStartMs
    );
    cursor += catalogResult.durationMs;
    if (catalogResult.errored) throw new Error("catalog lookup failed");

    const paySpanId = newSpanId();
    const payDur = paymentsDurationMs(checkoutsPerMinute, Math.random());
    tracer.record({
      traceId,
      spanId: paySpanId,
      parentSpanId: rootSpanId,
      service: "payments-service",
      operation: "payments.charge",
      startMs: simTimeMs + cursor,
      durationMs: payDur,
      status: "ok",
      attributes: { checkouts_per_minute: checkoutsPerMinute },
    });
    cursor += payDur;

    const ledgerSpanId = newSpanId();
    const ledgerDur = dbDurationMs(Math.random());
    tracer.record({
      traceId,
      spanId: ledgerSpanId,
      parentSpanId: paySpanId,
      service: "users-db",
      operation: "db.write_ledger",
      startMs: simTimeMs + cursor,
      durationMs: ledgerDur,
      status: "ok",
    });
    cursor += ledgerDur;

    tracer.record({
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
    return { traceId, tracer, httpStatus: 200 };
  } catch (e) {
    tracer.record({
      traceId,
      spanId: rootSpanId,
      parentSpanId: null,
      service: "api-gateway",
      operation: "POST /checkout",
      startMs: simTimeMs,
      durationMs: cursor,
      status: "error",
      httpStatus: 502,
      errorMessage: (e as Error).message,
    });
    return { traceId, tracer, httpStatus: 502 };
  }
}

async function handleTrace(
  env: Env,
  ctx: ExecutionContext,
  kind: "browse" | "checkout"
): Promise<Response> {
  const windowStartMs = Number(env.SIM_WINDOW_START_MS);
  const simTimeMs = Date.now();
  const { traceId, tracer, httpStatus } =
    kind === "checkout"
      ? await runCheckoutTrace(env, simTimeMs, windowStartMs)
      : await runBrowseTrace(env, simTimeMs, windowStartMs);
  ctx.waitUntil(tracer.flush(env.DB));
  return new Response(JSON.stringify({ traceId, status: httpStatus < 400 ? "ok" : "error" }), {
    status: httpStatus,
    headers: { "content-type": "application/json" },
  });
}

/** Fires one tick of synthetic traffic, volume scaled by time of day. */
async function generateTrafficTick(env: Env, ctx: ExecutionContext): Promise<void> {
  const windowStartMs = Number(env.SIM_WINDOW_START_MS);
  const simTimeMs = Date.now();
  const mult = trafficMultiplier(hourOfDay(simTimeMs));
  const baseRequests = 4; // per cron tick (every minute, see wrangler.toml)
  const count = Math.round(baseRequests * mult);

  const work: Promise<unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const isCheckout = Math.random() < 0.3;
    const p = (isCheckout ? runCheckoutTrace(env, simTimeMs, windowStartMs) : runBrowseTrace(env, simTimeMs, windowStartMs)).then(
      ({ tracer }) => tracer.flush(env.DB)
    );
    work.push(p);
  }
  ctx.waitUntil(Promise.all(work));
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      return new Response("ok");
    }
    if (url.pathname === "/browse") {
      return handleTrace(env, ctx, "browse");
    }
    if (url.pathname === "/checkout") {
      return handleTrace(env, ctx, "checkout");
    }
    if (url.pathname === "/admin/tick" && req.method === "POST") {
      // Manual trigger for local dev / on-demand background traffic.
      const n = Number(url.searchParams.get("n") ?? "1");
      for (let i = 0; i < n; i++) await generateTrafficTick(env, ctx);
      return new Response("ok");
    }
    if (url.pathname === "/admin/burst-checkout" && req.method === "POST") {
      // Fires N real, concurrent checkout traces right now, so the LoadTracker
      // DO sees genuine concurrency and payments-service actually queues --
      // a live, on-demand reproduction of planted problem #1, not just
      // something visible in seeded history.
      const n = Math.min(Number(url.searchParams.get("n") ?? "50"), 200);
      const windowStartMs = Number(env.SIM_WINDOW_START_MS);
      const simTimeMs = Date.now();
      const results = await Promise.all(
        Array.from({ length: n }, () => runCheckoutTrace(env, simTimeMs, windowStartMs))
      );
      ctx.waitUntil(Promise.all(results.map((r) => r.tracer.flush(env.DB))));
      return new Response(JSON.stringify({ fired: n, traceIds: results.map((r) => r.traceId) }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    await generateTrafficTick(env, ctx);
  },
};

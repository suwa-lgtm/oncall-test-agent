/**
 * Pure simulation model for the demo system's telemetry.
 *
 * No Cloudflare or Node APIs here on purpose: this file is imported both by
 * the live Worker (packages/demo-app/src/index.ts) to generate real request
 * telemetry, and by the offline seed script (scripts/generate-seed.mjs) to
 * backfill history. Keeping the formulas in one place means live traffic and
 * seeded history tell a physically consistent story.
 */

export const SERVICES = [
  "api-gateway",
  "auth-service",
  "catalog-service",
  "payments-service",
  "inventory-db",
  "users-db",
] as const;

export type Service = (typeof SERVICES)[number];

// --- Planted problem #2: a bad catalog-service deploy -----------------------
// v1.4.0 ships a bug that makes getProduct() throw for ~1 in 7 lookups
// (a hash-bucket check that should have been an allowlist but was inverted).
// v1.4.1, ~30h later, reverts it. Both are logged in the `deploys` table so
// the failure window lines up exactly with the deploy timestamps.
export const CATALOG_BUG_DEPLOY_OFFSET_MS = 9 * 24 * 60 * 60 * 1000; // day 9 of a 14-day window
export const CATALOG_BUG_FIX_OFFSET_MS = CATALOG_BUG_DEPLOY_OFFSET_MS + 30 * 60 * 60 * 1000;
export const CATALOG_BUG_ERROR_RATE = 1 / 7;

export function isCatalogBugActive(simTimeMs: number, windowStartMs: number): boolean {
  const t = simTimeMs - windowStartMs;
  return t >= CATALOG_BUG_DEPLOY_OFFSET_MS && t < CATALOG_BUG_FIX_OFFSET_MS;
}

// --- Planted problem #3: misconfigured catalog cache TTL --------------------
// catalog-service's cache_ttl_seconds is 0 (should be ~60s per the other
// services' configs). Every request is a cache miss, so catalog-service hits
// inventory-db on ~100% of calls instead of ~15%. Doesn't error, doesn't even
// show up as elevated p99 necessarily -- it shows up as inventory-db call
// volume being roughly 1:1 with catalog-service calls instead of a fraction.
export const CATALOG_CACHE_TTL_SECONDS = 0; // misconfigured; sane default is 60
export const SANE_CACHE_TTL_SECONDS = 60;
export const HEALTHY_CACHE_HIT_RATE = 0.85; // hit rate catalog-service *would* have at ttl=60s

export function catalogCacheHit(rand: number): boolean {
  // With ttl=0 every request is a miss, in line with CATALOG_CACHE_TTL_SECONDS.
  if (CATALOG_CACHE_TTL_SECONDS <= 0) return false;
  return rand < HEALTHY_CACHE_HIT_RATE;
}

// --- Planted problem #1: payments-service queues under load -----------------
// payments-service holds a small synchronous ledger lock. Below ~35
// concurrent checkouts/minute it's ~70ms flat. Above that it queues:
// latency grows roughly with the square of how far over threshold the
// current load is. This is a real effect of the (deliberately naive) ledger
// implementation, not a lookup table -- see LoadTracker in index.ts for how
// "concurrent load" is measured live.
export const PAYMENTS_BASE_MS = 70;
export const PAYMENTS_LOAD_THRESHOLD = 35; // checkouts/minute before queueing kicks in

export function paymentsDurationMs(checkoutsPerMinute: number, rand: number): number {
  const over = Math.max(0, checkoutsPerMinute - PAYMENTS_LOAD_THRESHOLD);
  const congestionMs = 9 * over * over; // quadratic queueing blowup
  const jitter = 1 + (rand - 0.5) * 0.3; // +/-15% jitter
  return Math.round((PAYMENTS_BASE_MS + congestionMs) * jitter);
}

// --- Traffic shape ------------------------------------------------------
// Two daily peaks (local-hour-of-day terms), otherwise a quiet baseline.
export function trafficMultiplier(hourOfDay: number): number {
  const peak1 = Math.exp(-((hourOfDay - 12.5) ** 2) / (2 * 1.2 ** 2)); // ~12:30
  const peak2 = Math.exp(-((hourOfDay - 18.5) ** 2) / (2 * 1.3 ** 2)); // ~18:30
  return 1 + 3.2 * peak1 + 4.0 * peak2; // peaks run ~4-5x baseline volume
}

export function hourOfDay(ms: number): number {
  const d = new Date(ms);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

// True underlying checkout rate at a point in time -- used by the seed
// script to compute realistic payments-service latency even though the
// *row volume* we actually insert is subsampled for storage practicality
// (see scripts/generate-seed.mjs). Baseline 10/min is comfortably under
// PAYMENTS_LOAD_THRESHOLD; only the ~2hr daily peaks push it over.
export function checkoutsPerMinuteAt(simTimeMs: number): number {
  return 10 * trafficMultiplier(hourOfDay(simTimeMs));
}

// --- Leaf service noise (auth, db) --------------------------------------
export function authDurationMs(rand: number): number {
  return Math.round(18 + rand * 12); // 18-30ms, boring and reliable
}

export function authErrored(rand: number): boolean {
  return rand < 0.002; // background noise, not a planted problem
}

export function dbDurationMs(rand: number): number {
  return Math.round(6 + rand * 10); // 6-16ms
}

export function dbErrored(rand: number): boolean {
  return rand < 0.001;
}

export function catalogBaseDurationMs(cacheHit: boolean, rand: number): number {
  // cache hit: fast in-memory read. cache miss: has to wait on the
  // inventory-db child span (added by the caller), plus its own overhead.
  return cacheHit ? Math.round(4 + rand * 4) : Math.round(10 + rand * 6);
}

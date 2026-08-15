# Infra Investigator

An agent that investigates a live, simulated e-commerce system's telemetry on
Cloudflare Workers -- not a log viewer, an investigator: it queries,
aggregates, samples, and drills into traces on its own to find root causes,
the way an on-call engineer would.

**Try it:** https://polylane-infra-agent.yixingtree.workers.dev

## What it does

Two Workers:

- **`polylane-demo-app`** simulates a 6-service e-commerce system
  (api-gateway, auth-service, catalog-service, payments-service,
  inventory-db, users-db). Every request runs real instrumented code --
  actual cache logic, actual load-dependent queueing, actual deploy-gated
  error injection -- and writes spans to D1. A cron trigger fires live
  traffic every minute, and `POST /admin/burst-checkout?n=50` fires a real
  concurrent burst on demand so the load-dependent problem below can be
  reproduced live, not just found in history.
- **`polylane-infra-agent`** is the investigator. You ask it a question in
  the chat UI; a Durable Object runs an agent loop against Workers AI,
  calling tools to query the telemetry, until it either concludes or runs
  out of step budget.

## How it works

```
                     ┌─────────────────┐
  cron (every 1m) ──▶│  polylane-demo-  │──writes spans──▶┌────┐
  POST /checkout   ─▶│  app (Worker)    │                 │ D1 │
  POST /browse     ─▶│  + LoadTracker DO│                 └────┘
  burst-checkout   ─▶│  (concurrency)   │                    ▲
                     └──────────────────┘                    │ reads
                                                              │ (tools)
  chat UI ──POST /api/investigations──▶┌───────────────────┐ │
                                       │ polylane-infra-    │─┘
  poll GET /api/investigations/:id──▶ │ agent (Worker)      │
                                       │  Investigation DO   │──▶ Workers AI
                                       │  (agent loop, alarm-│    (tool calls)
                                       │   driven)           │
                                       └────────────────────┘
```

**The agent loop** (`packages/agent/src/investigation.ts`): a Durable Object
holds the conversation, calls Workers AI with 5 tools, executes whichever
tool the model calls, appends the result, and repeats -- driven by
`state.storage.setAlarm()`, not by an open HTTP connection. Start an
investigation, close the tab: the DO keeps firing its own alarm and making
progress regardless. Reopen `/api/investigations/:id` (the chat UI does this
via a client-side history list) and the full transcript, including whatever
happened while you were gone, is right there.

**The tools** (`packages/agent/src/tools.ts`) exist specifically because the
dataset (~150k+ spans) is far too large for one context window:

| Tool | Purpose |
|---|---|
| `get_system_context` | Service topology, deploy history, resource configs, and the actual telemetry time range -- always called first to orient. |
| `aggregate_spans` | count / avg / max duration / error rate, optionally grouped by service, operation, status, or hour. The primary way to find a pattern across the whole dataset. |
| `sample_spans` | Up to 50 raw rows for close reading, ordered by newest / slowest / random. Capped on purpose -- it cannot be used to read the dataset. |
| `get_trace` | Every span for one trace_id, to follow a specific lead end to end. |
| `finalize_investigation` | Submits structured findings and ends the investigation. Refused (see below) until real evidence has actually been gathered. |

There is deliberately no "get all spans" tool. Every question has to be
answered by aggregate → sample → drill down, the same way a human would
work a dataset too big to eyeball.

**Guardrails against the model going sideways**, found by actually running
this against the live API (full story in `NOTES.md`):
- The model sometimes narrates a tool call in prose without invoking the
  actual function-calling mechanism, then tries to conclude on that phantom
  evidence. `finalize_investigation` is refused until at least 2 real tool
  executions have happened (with an escape valve near the step budget so it
  can't get stuck forever).
- The model sometimes returns structured fields (`findings`, `nothing_found`)
  as JSON-encoded strings instead of typed values. Normalized server-side
  before anything is persisted.
- Model calls are retried with backoff on transient failure; after 3 retries
  the investigation is marked `error` with the real error message preserved,
  not silently dropped.
- A tool that throws (bad args, no matching data) returns a structured error
  back to the model as a normal tool result, so it can adjust instead of the
  whole investigation crashing.

## Planted problems and honest results

Three problems are planted directly in the simulation logic in
`packages/demo-app/src/simulate.ts` (not injected into pre-generated data --
the same formulas drive both the seeded history and live traffic):

1. **`payments-service` queues under load.** A naive ledger lock means
   latency is flat (~70ms) below ~35 checkouts/minute, then grows
   quadratically above it. Only visible during the two daily traffic peaks --
   an average over all time looks completely normal.
2. **A `catalog-service` deploy broke lookups.** `v1.4.0` ("switch product
   lookup to bucketed index") introduced a ~14% error rate that lines up
   exactly with the deploy timestamp, and stops exactly at the `v1.4.1`
   hotfix ~30 hours later.
3. **`catalog-service`'s cache is misconfigured.** `cache_ttl_seconds: 0`
   (config also lists `recommended_cache_ttl_seconds: 60` right next to it)
   means every request is a cache miss -- `inventory-db` gets called on
   ~100% of catalog requests instead of ~15%. No errors, no latency spike;
   it just quietly triples downstream load.

### Results

*Numbers below are from a partial evaluation run
(`RUNS_PER_CASE=3 CONCURRENCY=3 node eval/run-eval.mjs`) against
`llama-3.3-70b-instruct-fp8-fast`. Mid-run, the account's Workers AI free
allocation (10k neurons/day, shared across every model) was exhausted --
some runs errored out rather than being genuinely evaluated (marked below).
I switched the deployed default to `gpt-oss-20b` (cheaper per call) and will
re-run to completion once the quota resets; this section will be updated
with the final numbers before this is considered done. See NOTES.md for the
full story.*

| Problem | Prompt phrasing | Result |
|---|---|---|
| #1 load-dependent latency | "Why is checkout slow during peak hours?" | 2/3 found |
| #1 load-dependent latency | "Investigate payments-service performance -- is there any pattern to when it's slow?" | 0/3 found |
| #2 deploy-correlated errors | "Did the last catalog-service deploy cause any problems?" | 3/3 found |
| #2 deploy-correlated errors | "Investigate any recent errors in catalog-service and what caused them." | 0/3 found |
| #3 cache misconfiguration | "Are any resources misconfigured in a way that matters?" | 1/1 found (2/3 runs errored on quota, not evaluated) |
| control (auth-service, no planted problem) | "Is there anything wrong with auth-service?" | not evaluated (quota exhausted) |

Even from this partial run, one honest pattern is already clear: **phrasing
matters a lot more than it should.** A leading question ("did the deploy
cause problems?") pointed the model straight at `get_system_context`'s
deploy list and it found problem #2 reliably. A neutral, open-ended version
of the same question ("investigate recent errors") found it 0/3 times --
it tended to stop at "error rate is low overall" using an all-time aggregate
instead of grouping by time to notice the error *window*. That's a real
limitation of the current system prompt / tool design, not a fluke, and it's
exactly the kind of gap this exercise is designed to surface rather than
hide. Problem #1 shows a similar shape: the model reliably checks
`error_rate` (which is always 0 for payments-service -- it never errors,
only slows down) and often stops there instead of checking whether duration
correlates with load, which is the actual mechanism.

## Decisions and tradeoffs

- **D1 (SQLite) over KV/R2 for telemetry.** The core investigative move here
  is aggregation (`GROUP BY service`, `WHERE status='error' AND start_ms
  BETWEEN...`), and D1 gives that for free. Reading D1 straight from the
  agent's tool calls, in the same account as the demo-app's D1, kept the
  architecture to two Workers instead of three.
- **Historical row volume is subsampled, physics isn't.** ~152k spans are
  seeded rather than literally simulating every request at real-world
  scale, which would be millions of rows for a two-week window. Payments
  latency for each seeded checkout is still computed from the *true*
  underlying load curve (`checkoutsPerMinuteAt()`), not from how many rows
  happened to be sampled around it -- so the load-correlation pattern the
  agent has to find is real, just observed through a sparser sample, the
  same tradeoff a real observability pipeline makes when it samples traces.
- **One global `LoadTracker` Durable Object for concurrency**, not
  per-instance in-memory counters, since Workers isolates don't reliably
  share state across concurrent requests. Simple, and correct for a
  single-service demo; wouldn't shard past one DO's throughput ceiling.
- **A hard step budget (12) instead of context summarization.** Tool
  results accumulate in the conversation across steps; a longer-running
  investigation would eventually need to compact or summarize older turns
  rather than just capping steps. Capping was the one-day-scope choice --
  see "what's next."
- **`get_system_context` bundles services + deploys + configs into one
  call** rather than three separate tools, since all three are small and
  almost always needed together to orient. Fewer, better-scoped tools over
  more granular ones.
- **No raw-dump tool, anywhere.** `sample_spans` hard-caps at 50 rows even
  if the model asks for more. This is the one piece of req. 4 I refused to
  compromise on: if the honest answer were ever "let the model fetch
  everything," the exercise wouldn't have started.

## What I'd do next with more time

- **Context compaction** instead of a hard step cap -- summarize older
  tool results once the transcript gets long, so investigations aren't
  bounded by an arbitrary step count.
- **A real percentile metric.** `aggregate_spans` has `avg`/`max`/`count`/
  `error_rate` but not p95/p99, since SQLite has no built-in percentile and
  a correct grouped version is nontrivial. Right now the model has to
  approximate tail latency via `sample_spans(order_by='duration_desc')`,
  which works but is a workaround.
- **A background watchdog mode** (the exercise's 4th suggested direction) --
  right now every investigation is user-initiated; a cron-triggered agent
  that periodically checks its own aggregates against a rolling baseline and
  opens an investigation unprompted would be a natural extension of the
  alarm-driven DO that's already here.
- **Finish the evaluation** against the now-default `gpt-oss-20b` (blocked
  on the daily neuron quota resetting -- see above), and expand it: more
  prompt phrasings per problem, and a genuine control group across all 6
  services to measure the false-positive rate, not just one.
- **Real inter-service HTTP calls** instead of an in-process call graph.
  Would make the "instrument a small demo app" requirement even more
  literal, at the cost of Workers-to-Workers latency and more moving
  deploy pieces for a take-home.

## Running it yourself

```
npm install
npm run dev:demo    # packages/demo-app, wrangler dev
npm run dev:agent   # packages/agent, wrangler dev
```

To (re)seed history against a real deployed demo-app:
```
cd packages/demo-app
node scripts/generate-seed.mjs        # writes packages/demo-app/seed-sql/
bash seed-sql/run-all.sh polylane-demo-app-db
```

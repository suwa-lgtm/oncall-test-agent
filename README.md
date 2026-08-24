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
progress regardless. Reopen `/api/investigations/:id` and the full
transcript, including whatever happened while you were gone, is right
there.

Each investigation's conversation lives in its own DO's private storage --
correct for that conversation, but un-enumerable without already knowing
its id, so there's a separate `investigation_index` table in D1 that
`Investigation.save()` upserts into as a best-effort side effect of every
state change (never allowed to fail the actual investigation if D1 hiccups).
`GET /api/investigations` lists recent investigations straight from it, and
the chat UI's sidebar reads from that instead of `localStorage` -- durable
and visible across browsers/devices, not just whoever's tab started it.

A finished investigation can also be **followed up on** rather than only
restarted: `POST /api/investigations/:id/continue` appends a new user
message to that same Durable Object's conversation and resumes the loop, so
the model sees everything it already found (every prior tool call and
result) as context, instead of re-investigating from zero. The follow-up
still gets a fresh step budget and has to earn its way back to
`finalize_investigation` -- it doesn't inherit the previous round's
evidence count for free. The chat UI's "+ New" button is the explicit way
to start a genuinely separate investigation instead.

**The tools** (`packages/agent/src/tools.ts`) exist specifically because the
dataset (~150k+ spans) is far too large for one context window:

| Tool | Purpose |
|---|---|
| `get_system_context` | Service topology, deploy history, resource configs, and the actual telemetry time range -- always called first to orient. |
| `aggregate_spans` | count / avg / max duration / error rate, optionally grouped by up to 2 of service, operation, status, hour at once (e.g. `["hour","service"]` to correlate "which service, during which hour" in one call). The primary way to find a pattern across the whole dataset. |
| `sample_spans` | Up to 50 raw rows for close reading, ordered by newest / slowest / random. Capped on purpose -- it cannot be used to read the dataset. |
| `get_trace` | Every span for one trace_id, to follow a specific lead end to end. |
| `finalize_investigation` | Submits structured findings and ends the investigation. Refused (see below) until real evidence has actually been gathered. |

There is deliberately no "get all spans" tool. Every question has to be
answered by aggregate → sample → drill down, the same way a human would
work a dataset too big to eyeball.

**Guardrails against the model going sideways**, found by actually running
this against the live API (full story in `NOTES.md`):
- Models narrate instead of calling tools, in two different failure shapes
  across the two models this was tested against: llama-3.3-70b would
  describe a tool call in prose without invoking the real function-calling
  mechanism; gpt-oss-20b reasons correctly (visible in `reasoning_content`)
  but frequently never converts that into an actual tool call at all, empty
  turn after empty turn. Both get nudged to actually call a tool, and
  `finalize_investigation` specifically is refused until at least 2 real
  tool executions have happened.
- A related but opposite symptom: the model can also *over*-investigate --
  reading real transcripts showed a run that already had a confirmed answer
  by step 6 but kept checking unrelated services through step 12, never
  attempting to finalize at all. The system prompt now states the step
  budget explicitly and a one-time nudge fires once 6 real tool calls have
  happened, telling it to stop once it already has an answer.
- Workers AI does **not** normalize tool-calling across models the way its
  docs imply -- llama-3.3-70b accepts a flat tool schema, gpt-oss-20b
  rejects it outright and only accepts the OpenAI-nested `{type: "function",
  function: {...}}` shape, returning `tool_calls[].function.arguments` as a
  JSON *string* instead of a parsed object. The response is normalized on
  the way back to handle either shape. Full story in NOTES.md.
- The model sometimes returns structured fields (`findings`, `nothing_found`)
  as JSON-encoded strings instead of typed values. Normalized server-side
  before anything is persisted.
- `finalize_investigation`'s cited `evidence_trace_ids` are checked against
  D1 before being accepted -- the system prompt says findings must be
  "grounded in evidence, not guesses," but that's an instruction, not an
  enforcement; a cited trace_id that doesn't actually exist gets rejected
  with a corrective nudge instead of trusted at face value.
- Model calls are retried with backoff on transient failure; after 3 retries
  the investigation is marked `error` with the real error message preserved,
  not silently dropped. Quota exhaustion specifically is detected and fails
  immediately with a clear message instead of burning 3 pointless retries
  first (verified: errors in <1s instead of ~15-20s).
- A tool that throws (bad args, no matching data) returns a structured error
  back to the model as a normal tool result, so it can adjust instead of the
  whole investigation crashing.
- Cumulative neuron cost (Workers AI's actual quota unit, not token count)
  is tracked per investigation and shown in the chat UI, given how much this
  build was shaped by hitting that quota unexpectedly.

**Compared to prior art:** [HolmesGPT](https://github.com/HolmesGPT/holmesgpt)
(Robusta's open-source SRE agent, CNCF Sandbox) uses the same basic shape --
an LLM tool-calling loop against observability data sources -- which is a
reasonable sanity check that this is the right pattern for the problem.
Where it goes further: a default 100-step budget made possible by active
context compaction (`compact_if_necessary`, a token-budget-aware truncation
layer), versus the hard 50-row cap and 12-step budget here, which is a
blunter instrument that doesn't adapt if a single tool result happens to be
large. `k8sgpt`, by contrast, isn't an agentic loop at all -- deterministic
analyzers scan cluster state first and the LLM only explains the result
afterward, closer to `k8sgpt`'s traditional syntax than to what this
exercise asked for.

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

*Numbers below are a completed run (`RUNS_PER_CASE=3 CONCURRENCY=3 node
eval/run-eval.mjs`, raw data in `eval/results.json`) against the deployed
default, `gpt-oss-20b`. An earlier partial run against
`llama-3.3-70b-instruct-fp8-fast` hit the account's Workers AI daily neuron
quota mid-run and had to be abandoned; see NOTES.md for that story and why
the default model changed as a result.*

**Important caveat on how these numbers were produced:** every single run
below hit the full 12-step budget -- `gpt-oss-20b` reliably reasons its way
to a conclusion (visible in its `reasoning_content`) but essentially never
converts that into an actual `finalize_investigation` tool call. What's
graded below is the model's last reasoning text, captured by a fallback (see
`investigation.ts`) that uses it as the summary when the budget runs out,
not a clean native finalize. The investigation still does real, evidence-backed
work either way -- but "the model chose to stop because it was confident"
and "the harness cut it off and salvaged its last thought" are different
things, and only the second one happened here.

| Problem | Prompt phrasing | Result |
|---|---|---|
| #1 load-dependent latency | "Why is checkout slow during peak hours?" | 2/3 found |
| #1 load-dependent latency | "Investigate payments-service performance -- is there any pattern to when it's slow?" | 1/3 found |
| #2 deploy-correlated errors | "Did the last catalog-service deploy cause any problems?" | 3/3 found |
| #2 deploy-correlated errors | "Investigate any recent errors in catalog-service and what caused them." | 2/3 found |
| #3 cache misconfiguration | "Are any resources misconfigured in a way that matters?" | 3/3 found |
| #3 cache misconfiguration | "Look at catalog-service's configuration and how it's actually being used -- anything off?" | 2/3 found |
| control (auth-service, no planted problem) | "Is there anything wrong with auth-service?" | 3/3 correctly reported nothing wrong |

**Problem 1 (load-dependent latency) is the one it's genuinely worst at: 3/6
across both phrasings.** In several transcripts the model checks
`aggregate_spans(metric='error_rate')` for payments-service, sees `0` (it
never errors, only slows down), and treats that as clean -- without also
checking whether `avg_duration_ms` correlates with load. Grouping by `hour`
does surface the pattern when the model gets there, but it doesn't reliably
get there. This is a real gap in either the system prompt or the tool set
(maybe `aggregate_spans` should more strongly suggest checking duration
*and* error rate together for a service that's mentioned), not a fluke of
one unlucky run.

**Problem 2 and 3 are found reliably (5/6 each)**, and phrasing mattered less
than it did in the earlier partial run against llama-3.3-70b -- both the
leading and neutral phrasings for problem 2 now succeed most of the time,
likely because `gpt-oss-20b`'s longer, more deliberate reasoning chains
(visible in `reasoning_content`) end up trying more angles before running
out of budget, even without ever formally concluding.

**The control case (auth-service) never false-positived** across all 3
runs -- a real result, not a given, since auth-service does have a small
(0.2%) baseline error rate from unrelated random noise that a
trigger-happy agent could have misread as a problem.

**These numbers predate two later fixes** (multi-dimension `aggregate_spans`
grouping, and a nudge to stop over-investigating once there's a confirmed
answer -- see NOTES.md) made specifically to address the problem #1 failure
pattern above. Both are verified correct in isolation (the new SQL was
checked directly against D1) but not yet re-run through the full eval end
to end -- the daily neuron quota ran out again before that was possible.
Re-running `eval/run-eval.mjs` after a quota reset, to see whether the
problem #1 pass rate actually improves, is the immediate next step.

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
- **Re-run the eval against the multi-dimension `group_by` and
  stop-over-investigating fixes** (both landed after the results above --
  see the caveat in "Results") to confirm they actually move problem #1's
  pass rate, not just that they're correct in isolation.
- **A larger, multi-model eval** -- more phrasings per problem, more runs
  per case, a genuine per-service control group instead of just
  auth-service, and a comparison back against llama-3.3-70b now that the
  tool-schema bug is fixed, since the two models showed genuinely different
  failure modes (see NOTES.md).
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

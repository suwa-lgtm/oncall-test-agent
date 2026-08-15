# NOTES

Three things that broke or surprised me while building this, and what changed as a result.

## 1. The model narrates tool calls instead of making them

Early testing (`packages/agent/src/investigation.ts`) looked fine on the first
few investigations, but a transcript against the live deployed agent showed
this pattern:

```
assistant: "...I would like to check the average duration of the operations
in the payments-service. Calling tool aggregate_spans with arguments
{...}"
```

That is plain text, not an actual `tool_calls` entry in the API response.
The model described making a call instead of making one. My loop correctly
saw an empty `tool_calls` array and nudged it to continue -- so it didn't
crash -- but the next time this happened, the model went ahead and called
`finalize_investigation` anyway, citing "average duration metrics" as
evidence for a query it had only described, never run.

I suspect this happened because the assistant messages I inject for its
*real* past tool calls are formatted as `"Calling tool X with arguments
{...}"` plain text (see note #2 below on why), and the model started
pattern-matching that style back at me instead of using the actual
function-calling mechanism.

**What changed:** `finalize_investigation` now requires at least 2 real,
executed tool calls first (tracked server-side in `meta.realToolCalls`,
incremented only when a tool actually runs) -- with an escape valve near the
step budget so a stubborn model can't get permanently stuck. The nudge
message was also sharpened to say explicitly that describing a call in words
doesn't count. This is the kind of "what happens when the model goes
sideways" failure mode that's easy to miss if you only read a transcript
that happened to work.

## 2. Structured tool arguments come back stringified

Workers AI's function calling returns `tool_calls[].arguments` as parsed
JSON per the docs, and mostly it does. But for the `finalize_investigation`
call's `findings` (an array-of-objects field) and `nothing_found` (a
boolean), the model frequently returned them JSON-*encoded as a string*
instead of the actual typed value:

```json
{"summary": "...", "findings": "[{\"title\": \"...\"}]", "nothing_found": "true"}
```

`nothing_found` as the *string* `"false"` is a classic latent bug -- it's
truthy in JS, so a naive `if (findings.nothing_found)` check would render
"no problems found" even when problems *were* found. This would have quietly
corrupted both the chat UI and the eval harness's grading without ever
throwing an error.

**What changed:** added `normalizeFindings()` in `investigation.ts` that
JSON.parses `findings` if it arrived as a string and coerces `"true"`/`"false"`
strings to real booleans, applied once, server-side, before the result is
ever persisted -- so nothing downstream (UI, eval harness, a future
evaluator) has to special-case it.

## 3. The free Workers AI quota is shared across every model on the account

Requirement 1 says the free tier is enough, and for a single investigation
it is -- but the 10,000 neurons/day allocation is spent by *any* model you
call, not per-model. Between manual testing and running the evaluation
harness (Note 7 below) against the live agent, I burned through the entire
daily allocation and got:

```
you have used up your daily free allocation of 10,000 neurons, please
upgrade to Cloudflare's Workers Paid plan if you would like to continue
usage.
```

I initially assumed switching to a smaller model would unblock things
immediately -- it didn't. I confirmed this by hitting three different
candidate models directly via the Workers AI REST API and getting the exact
same quota error from all three, which is what proved the quota is
account-wide, not model-scoped.

**What changed:** switched the default model from
`llama-3.3-70b-instruct-fp8-fast` to `gpt-oss-20b` (a smaller model
purpose-built for tool use) so future usage stretches further within the
daily allocation, and rewrote the eval harness (`eval/run-eval.mjs`) to
detect this specific error and abort early instead of burning through
remaining test cases against a dead API, and to write results incrementally
so a run that gets cut off mid-batch doesn't lose what it already collected.
The honest cost of this: I couldn't finish a full evaluation run against the
70B model before the quota reset, so the numbers in the README are from
`gpt-oss-20b`, not the model I did most of my interactive testing against.

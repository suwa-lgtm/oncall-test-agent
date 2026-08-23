# NOTES

Three things that broke or surprised me while building this, and what changed as a result.

## 1. Workers AI does not normalize tool-calling across models

I built and tested the agent loop against `llama-3.3-70b-instruct-fp8-fast`
first: flat `{name, description, parameters}` tool definitions, and a
response shape with a convenient top-level `{response, tool_calls}`. It
worked well. After exhausting that model's neuron budget (see #3) I switched
the default to `gpt-oss-20b` -- a straightforward one-line model swap, or so
I assumed. Every single call immediately failed:

```
AiError: Invalid input (code: 8001)
```

I tested directly against the REST API to isolate it from my own code, and
found:

- `llama-3.3-70b` accepts my flat tool shape and returns *both* a
  convenience `{response, tool_calls}` at the top level *and* a full
  OpenAI-style `choices[0].message`.
- `gpt-oss-20b` rejects the flat tool shape outright. It only accepts the
  OpenAI-nested `{type: "function", function: {name, description,
  parameters}}` shape, and only ever returns the full `choices[0].message`
  -- no top-level convenience field at all. Its `tool_calls[].function.
  arguments` is also a JSON *string*, not the parsed object llama returns.

I confirmed the nested shape works for *both* models before standardizing on
it, rather than branching per-model. **What changed:** `investigation.ts`
now always sends the OpenAI-nested tool shape, and normalizes the response
by reading `choices[0].message` first (parsing `arguments` if it's a
string), falling back to the flat shape if a future model returns that
instead. Cloudflare's own function-calling docs don't mention this
divergence -- I only found it by testing directly against the REST API for
each candidate model before trusting a model swap in the actual agent.

## 2. A model can look like it's investigating without ever calling a tool

Two different models, two different versions of the same underlying
failure: the model produces text that *looks* like progress but isn't an
actual tool invocation.

With `llama-3.3-70b`, it would narrate a call in prose --
`"...Calling tool aggregate_spans with arguments {...}"` as plain assistant
text, not a real `tool_calls` entry -- then try to `finalize_investigation`
citing that phantom call as evidence.

With `gpt-oss-20b` (a reasoning-style model), it was subtler: it reasons
correctly in a separate `reasoning_content` field, often reaching a
defensible conclusion, but the turn's actual `content` comes back empty and
no tool is called -- over and over, silently burning the step budget. In my
eval run every single case hit the full 12-step budget for exactly this
reason: the model reasons its way to something correct but essentially
never converts it into a real `finalize_investigation` call.

**What changed:** `finalize_investigation` is refused until at least 2 real
tool executions have happened server-side (`meta.realToolCalls`, incremented
only when a tool genuinely runs), with an escape valve near the step budget
so it can't get stuck forever. `reasoning_content` is surfaced as a fallback
when `content` is empty, so an empty-looking turn isn't just silently
dropped. And when the step budget does run out, the investigation's
`summary` now falls back to the model's last real reasoning text instead of
a generic "ran out of steps" message -- so a budget cutoff doesn't erase
work the model actually did. Separately, structured fields
(`finalize_investigation`'s `findings`, `nothing_found`) sometimes come back
JSON-encoded as strings instead of the typed values the schema asked for
(`"nothing_found": "false"` is truthy in JS -- a real latent bug); that's
now coerced server-side before anything is persisted, so nothing downstream
has to guess.

## 3. The free Workers AI quota is shared across every model on the account

Requirement 1 says the free tier is enough, and for a single investigation
it is -- but the 10,000 neurons/day allocation is spent by *any* model you
call, not per-model. Between manual testing and running the evaluation
harness against the live agent, I burned through the entire daily
allocation and got:

```
you have used up your daily free allocation of 10,000 neurons, please
upgrade to Cloudflare's Workers Paid plan if you would like to continue
usage.
```

I initially assumed switching to a smaller model would unblock things
immediately -- it didn't. I confirmed the quota is account-wide, not
model-scoped, by hitting three different candidate models directly via the
Workers AI REST API and getting the identical quota error from all three.

**What changed:** switched the default model to `gpt-oss-20b` (smaller,
purpose-built for tool use) so future usage stretches further within the
daily allocation -- which is what surfaced note #1 above, since it turned
out not to be a drop-in replacement. Also rewrote the eval harness
(`eval/run-eval.mjs`) to detect this specific error and abort early instead
of burning through remaining test cases against a dead API, and to write
results incrementally so a run that gets cut off mid-batch doesn't lose what
it already collected -- which is exactly what happened to the first eval
run, and why the results in the README are from a second, later run after
the quota reset and the schema bug was fixed.

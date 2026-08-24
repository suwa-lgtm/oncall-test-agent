import { runTool, TOOL_DEFS, ToolError } from "./tools";

export interface Env {
  DB: D1Database;
  AI: Ai;
  INVESTIGATION: DurableObjectNamespace;
}

// Workers AI's free allocation (10k neurons/day) is shared across every
// model on the account, not per-model -- switching models doesn't buy back
// quota already spent today, but a smaller model spends less per
// investigation going forward. gpt-oss-20b is ~1/3 the params of the
// llama-3.3-70b we started with and is purpose-built for tool use, at some
// cost to reasoning depth. See NOTES.md.
const MODEL = "@cf/openai/gpt-oss-20b";
const MAX_STEPS = 12;
const MAX_RETRIES_PER_STEP = 3;
const QUOTA_ERROR_RE = /daily free allocation|10,?000 neurons/i;

// Workers AI does not normalize tool-calling across models the way its docs
// imply. llama-3.3-70b accepts a flat {name, description, parameters} tool
// shape and returns a convenience top-level {response, tool_calls} field
// alongside a full OpenAI-style `choices[0].message`. gpt-oss-20b rejects
// the flat tool shape outright (code 8001 "Invalid input") and only ever
// returns the OpenAI shape, no top-level convenience field. The OpenAI
// nested {type: "function", function: {...}} tool shape works for both
// models, so that's what's sent; the response is normalized on the way
// back to handle either shape, since a future model swap could go either
// way again.
const OPENAI_TOOL_DEFS = TOOL_DEFS.map((t) => ({ type: "function", function: t }));

function extractModelResult(raw: any): { text: string | null; toolCalls: { name: string; arguments: any }[] } {
  const message = raw?.choices?.[0]?.message;
  if (message) {
    const toolCalls = (message.tool_calls ?? []).map((tc: any) => {
      let args = tc.function?.arguments ?? tc.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      return { name: tc.function?.name ?? tc.name, arguments: args ?? {} };
    });
    // Reasoning-style models (e.g. gpt-oss) can return an empty `content`
    // with the actual thinking in `reasoning_content` when they stall
    // without calling a tool -- surface that instead of a blank turn.
    const text = message.content ?? message.reasoning_content ?? null;
    return { text, toolCalls };
  }
  if (Array.isArray(raw?.tool_calls)) {
    return { text: raw.response ?? null, toolCalls: raw.tool_calls };
  }
  return { text: raw?.response ?? null, toolCalls: [] };
}
// The model will sometimes narrate a tool call in prose ("Calling tool X...")
// without actually invoking the function-calling mechanism, then finalize
// anyway on the strength of that narration. Refuse finalize_investigation
// until at least this many *real* tool executions have happened, unless the
// step budget is nearly exhausted (escape valve so it can't get stuck).
const MIN_REAL_TOOL_CALLS_BEFORE_FINALIZE = 2;

const SYSTEM_PROMPT = `You are an infrastructure investigator for a small e-commerce system on Cloudflare Workers, made of six services: api-gateway, auth-service, catalog-service, payments-service, inventory-db, users-db. You have tools to query real telemetry (spans/traces) recorded from that system.

Your job: investigate the user's question and find the ROOT CAUSE, grounded in evidence, not guesses. The dataset is far too large to read directly (well over 100k spans) -- you must aggregate and sample your way to an answer, the way a real engineer would: get oriented, look for anomalies in aggregates, sample or trace into anything suspicious, then confirm your hypothesis with more data before concluding.

Rules:
- Call get_system_context first if you haven't already, to see the service topology, recent deploys, and configs.
- Prefer aggregate_spans for trends/comparisons; use sample_spans or get_trace only to inspect concrete examples once you have a lead.
- To correlate two things (e.g. "which service, during which hour"), pass BOTH dimensions to one aggregate_spans call via group_by -- e.g. group_by=["hour","service"]. Do not call it once per dimension and try to reconcile two separate results yourself; that wastes steps and is easy to get wrong.
- Do not claim something is a root cause without having queried data that supports it.
- You have a HARD LIMIT of ${MAX_STEPS} steps total, and each step costs real money -- this is not a budget to spend fully by default. Most questions can be answered in 4-8 tool calls: orient, find the anomaly, confirm it with one more targeted query. The moment you have evidence that actually answers the question, stop gathering more and call finalize_investigation -- do not keep checking additional services "to be thorough" once you already have a confirmed answer.
- When you are confident in your conclusion (or have run out of promising leads), call finalize_investigation exactly once with your findings. If you genuinely find nothing wrong, say so via nothing_found -- do not invent a problem.`;

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

interface Meta {
  id: string;
  prompt: string;
  status: "running" | "done" | "error";
  createdAtMs: number;
  updatedAtMs: number;
  stepCount: number;
  retries: number;
  realToolCalls: number;
  nudgedToConclude: boolean;
  neuronsUsed: number;
  error?: string;
  findings?: unknown;
}

// Some models over-investigate: they keep finding new angles to check even
// after they already have a confirmed answer, and never volunteer to stop
// (see NOTES.md). Once this many real tool calls have happened, inject one
// explicit "you may have enough already" reminder -- just once, so it reads
// as a nudge rather than nagging every subsequent step.
const REAL_TOOL_CALLS_SUGGEST_CONCLUDING = 6;

/** The model sometimes returns findings/booleans JSON-encoded as strings
 * instead of the actual typed value the schema asked for. Coerce defensively
 * so a UI or evaluator downstream never has to guess about the shape. */
function normalizeFindings(raw: any): any {
  if (raw == null || typeof raw !== "object") return raw;
  const out = { ...raw };
  if (typeof out.findings === "string") {
    try {
      out.findings = JSON.parse(out.findings);
    } catch {
      out.findings = [];
    }
  }
  if (!Array.isArray(out.findings)) out.findings = [];
  if (typeof out.nothing_found === "string") out.nothing_found = out.nothing_found === "true";
  return out;
}

function collectCitedTraceIds(findings: any): string[] {
  const ids = new Set<string>();
  for (const f of findings?.findings ?? []) {
    for (const id of f?.evidence_trace_ids ?? []) {
      if (typeof id === "string" && id) ids.add(id);
    }
  }
  return [...ids];
}

/** The model can cite a trace_id as "evidence" that it never actually
 * looked up -- a plausible-looking guess rather than something it read via
 * get_trace/sample_spans. Cheap to check against D1 directly rather than
 * just trusting the claim. */
async function findInvalidTraceIds(db: D1Database, traceIds: string[]): Promise<string[]> {
  const placeholders = traceIds.map(() => "?").join(",");
  const result = await db.prepare(`SELECT DISTINCT trace_id FROM spans WHERE trace_id IN (${placeholders})`).bind(...traceIds).all();
  const found = new Set((result.results as any[]).map((r) => r.trace_id));
  return traceIds.filter((id) => !found.has(id));
}

async function upsertIndex(db: D1Database, meta: Meta): Promise<void> {
  const findings = meta.findings as any;
  await db
    .prepare(
      `INSERT INTO investigation_index (id, prompt, status, created_at_ms, updated_at_ms, step_count, neurons_used, findings_summary, nothing_found, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         updated_at_ms = excluded.updated_at_ms,
         step_count = excluded.step_count,
         neurons_used = excluded.neurons_used,
         findings_summary = excluded.findings_summary,
         nothing_found = excluded.nothing_found,
         error = excluded.error`
    )
    .bind(
      meta.id,
      meta.prompt,
      meta.status,
      meta.createdAtMs,
      meta.updatedAtMs,
      meta.stepCount,
      meta.neuronsUsed,
      findings?.summary ?? null,
      findings?.nothing_found == null ? null : findings.nothing_found ? 1 : 0,
      meta.error ?? null
    )
    .run();
}

export class Investigation {
  ctx: DurableObjectState;
  env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  private async loadMeta(): Promise<Meta | undefined> {
    return this.ctx.storage.get<Meta>("meta");
  }
  private async loadMessages(): Promise<ChatMessage[]> {
    return (await this.ctx.storage.get<ChatMessage[]>("messages")) ?? [];
  }
  private async save(meta: Meta, messages: ChatMessage[]): Promise<void> {
    meta.updatedAtMs = Date.now();
    await this.ctx.storage.put({ meta, messages });
    // Best-effort: the index is a convenience for listing/browsing, not
    // load-bearing for the investigation itself, so a D1 hiccup here must
    // never fail the actual save.
    try {
      await upsertIndex(this.env.DB, meta);
    } catch {
      // ignored
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/start" && req.method === "POST") {
      const existing = await this.loadMeta();
      if (existing) return Response.json({ meta: existing });

      const { prompt, id } = (await req.json()) as { prompt: string; id: string };
      const meta: Meta = {
        id,
        prompt,
        status: "running",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
        stepCount: 0,
        retries: 0,
        realToolCalls: 0,
        nudgedToConclude: false,
        neuronsUsed: 0,
      };
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ];
      await this.save(meta, messages);
      await this.ctx.storage.setAlarm(Date.now()); // kick off the loop; survives disconnects from here on
      return Response.json({ meta });
    }

    if (url.pathname === "/continue" && req.method === "POST") {
      const meta = await this.loadMeta();
      if (!meta) return new Response("not found", { status: 404 });
      if (meta.status === "running") {
        return Response.json(
          { error: "investigation is still running -- wait for it to finish before following up" },
          { status: 409 }
        );
      }

      const { prompt } = (await req.json()) as { prompt: string };
      if (!prompt?.trim()) return Response.json({ error: "prompt is required" }, { status: 400 });

      const messages = await this.loadMessages();
      messages.push({ role: "user", content: prompt.trim() });

      // A follow-up is a new round of work on the same conversation: the
      // model keeps everything it already found (full messages history),
      // but gets a fresh step budget and has to earn its way back to
      // finalize_investigation rather than inheriting the previous round's
      // tool-call count. neuronsUsed stays cumulative across the whole
      // investigation, not reset per round.
      meta.status = "running";
      meta.stepCount = 0;
      meta.retries = 0;
      meta.realToolCalls = 0;
      meta.nudgedToConclude = false;
      meta.findings = undefined;
      meta.error = undefined;

      await this.save(meta, messages);
      await this.ctx.storage.setAlarm(Date.now());
      return Response.json({ meta });
    }

    if (url.pathname === "/state" && req.method === "GET") {
      const meta = await this.loadMeta();
      if (!meta) return new Response("not found", { status: 404 });
      const messages = await this.loadMessages();
      return Response.json({ meta, messages: messages.filter((m) => m.role !== "system") });
    }

    return new Response("not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const meta = await this.loadMeta();
    if (!meta || meta.status !== "running") return;

    if (meta.stepCount >= MAX_STEPS) {
      meta.status = "done";
      const priorMessages = await this.loadMessages();
      // The model may have reached a real conclusion in its last text
      // response without ever converting it into an actual
      // finalize_investigation tool call -- surface that instead of
      // discarding it, so a budget cutoff doesn't erase real reasoning.
      const lastAssistantText = [...priorMessages]
        .reverse()
        .find((m) => m.role === "assistant" && !m.content.startsWith("Calling tool "))?.content;
      meta.findings = {
        summary:
          lastAssistantText ??
          "Investigation stopped after reaching its step budget without calling finalize_investigation.",
        findings: [],
        nothing_found: false,
        budget_exhausted: true,
      };
      await this.save(meta, priorMessages);
      return;
    }

    const messages = await this.loadMessages();

    let raw: any;
    try {
      raw = await this.env.AI.run(MODEL, { messages, tools: OPENAI_TOOL_DEFS } as any);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      const isQuotaError = QUOTA_ERROR_RE.test(message);
      meta.retries += 1;
      // Quota exhaustion won't clear in the next few seconds -- retrying is
      // just a slower way to arrive at the same failure, so fail fast with a
      // message that actually explains what happened instead of a raw
      // AiError string after 3 pointless retries.
      if (isQuotaError || meta.retries > MAX_RETRIES_PER_STEP) {
        meta.status = "error";
        meta.error = isQuotaError
          ? "Daily Workers AI quota reached for this account (10,000 neurons/day, shared across every model). Resets roughly 24h after it was first hit -- try again later."
          : `model call failed after ${MAX_RETRIES_PER_STEP} retries: ${message}`;
        await this.save(meta, messages);
        return;
      }
      await this.save(meta, messages);
      await this.ctx.storage.setAlarm(Date.now() + 2000 * meta.retries);
      return;
    }
    meta.retries = 0;
    meta.neuronsUsed += raw?.usage?.neurons ?? 0;

    const { text, toolCalls } = extractModelResult(raw);

    if (toolCalls.length === 0) {
      // Model produced plain text instead of calling a tool. Nudge it to
      // either keep investigating or explicitly finalize -- we don't treat
      // silence as "done" because that's an easy way for a model to bail
      // early without evidence.
      messages.push({ role: "assistant", content: text ?? "(no output)" });
      const nearBudget = meta.stepCount >= MAX_STEPS - 3;
      messages.push({
        role: "user",
        content: nearBudget
          ? "That was not an actual tool call, and you are almost out of steps. On your NEXT response you must invoke finalize_investigation as a real tool call (not describe it in text) with whatever conclusion your evidence so far supports."
          : "That response did not actually invoke a tool (describing a tool call in words does not count -- you must use the tool-calling mechanism). Call a tool now, or call finalize_investigation if you truly have enough evidence.",
      });
      meta.stepCount += 1;
      await this.save(meta, messages);
      await this.ctx.storage.setAlarm(Date.now());
      return;
    }

    for (const call of toolCalls) {
      messages.push({
        role: "assistant",
        content: `Calling tool ${call.name} with arguments ${JSON.stringify(call.arguments ?? {})}`,
      });

      if (call.name === "finalize_investigation") {
        if (meta.realToolCalls < MIN_REAL_TOOL_CALLS_BEFORE_FINALIZE && meta.stepCount < MAX_STEPS - 2) {
          messages.push({
            role: "user",
            content: `You've only actually executed ${meta.realToolCalls} tool call(s) so far -- that's not enough to ground a conclusion. Gather more evidence (aggregate, sample, or trace) before calling finalize_investigation again.`,
          });
          continue;
        }

        const normalized = normalizeFindings(call.arguments);
        const citedTraceIds = collectCitedTraceIds(normalized);
        const invalidTraceIds = citedTraceIds.length
          ? await findInvalidTraceIds(this.env.DB, citedTraceIds)
          : [];
        if (invalidTraceIds.length > 0 && meta.stepCount < MAX_STEPS - 1) {
          messages.push({
            role: "user",
            content: `finalize_investigation cited evidence_trace_ids that don't exist in the data: ${invalidTraceIds.join(", ")}. Only cite trace_ids you actually got back from get_trace or sample_spans -- do not invent or guess one. Omit evidence_trace_ids for a finding if you don't have a real one, then call finalize_investigation again.`,
          });
          continue;
        }

        meta.status = "done";
        meta.findings = normalized;
        break;
      }

      let toolResult: unknown;
      try {
        toolResult = await runTool(this.env.DB, call.name, call.arguments);
      } catch (err) {
        toolResult = {
          error: err instanceof ToolError ? err.message : `tool '${call.name}' failed: ${(err as Error).message}`,
        };
      }
      meta.realToolCalls += 1;
      messages.push({
        role: "user",
        content: `Tool ${call.name} returned:\n${JSON.stringify(toolResult)}\n\nContinue the investigation.`,
      });
    }

    if (meta.status === "running" && !meta.nudgedToConclude && meta.realToolCalls >= REAL_TOOL_CALLS_SUGGEST_CONCLUDING) {
      meta.nudgedToConclude = true;
      messages.push({
        role: "user",
        content:
          "You've now made several tool calls. If you already have evidence that answers the question, stop investigating further angles and call finalize_investigation now -- don't keep checking additional services just to be thorough once you have a confirmed answer.",
      });
    }

    meta.stepCount += 1;
    await this.save(meta, messages);
    if (meta.status === "running") {
      await this.ctx.storage.setAlarm(Date.now()); // next step, independent of any open HTTP connection
    }
  }
}

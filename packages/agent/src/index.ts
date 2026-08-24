import { Investigation, type Env as InvestigationEnv } from "./investigation";

export { Investigation };

export interface Env extends InvestigationEnv {}

function idStub(env: Env, id: string): DurableObjectStub {
  return env.INVESTIGATION.get(env.INVESTIGATION.idFromName(id));
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/api/investigations" && req.method === "POST") {
      let body: { prompt?: string };
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "expected JSON body with a 'prompt' field" }, { status: 400 });
      }
      const prompt = (body.prompt ?? "").trim();
      if (!prompt) return Response.json({ error: "prompt is required" }, { status: 400 });
      if (prompt.length > 2000) return Response.json({ error: "prompt too long" }, { status: 400 });

      const id = crypto.randomUUID();
      const resp = await idStub(env, id).fetch("https://investigation/start", {
        method: "POST",
        body: JSON.stringify({ prompt, id }),
      });
      const data = await resp.json();
      return Response.json({ id, ...(data as object) }, { status: resp.status });
    }

    if (url.pathname === "/api/investigations" && req.method === "GET") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? "50"), 1), 200);
      const result = await env.DB.prepare(
        "SELECT id, prompt, status, created_at_ms, updated_at_ms, step_count, neurons_used, findings_summary, nothing_found, error FROM investigation_index ORDER BY created_at_ms DESC LIMIT ?"
      )
        .bind(limit)
        .all();
      return Response.json({ investigations: result.results });
    }

    const continueMatch = url.pathname.match(/^\/api\/investigations\/([a-zA-Z0-9-]+)\/continue$/);
    if (continueMatch && req.method === "POST") {
      let body: { prompt?: string };
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "expected JSON body with a 'prompt' field" }, { status: 400 });
      }
      const prompt = (body.prompt ?? "").trim();
      if (!prompt) return Response.json({ error: "prompt is required" }, { status: 400 });
      if (prompt.length > 2000) return Response.json({ error: "prompt too long" }, { status: 400 });

      const resp = await idStub(env, continueMatch[1]).fetch("https://investigation/continue", {
        method: "POST",
        body: JSON.stringify({ prompt }),
      });
      const respBody = await resp.text();
      return new Response(respBody, { status: resp.status, headers: { "content-type": "application/json" } });
    }

    const stateMatch = url.pathname.match(/^\/api\/investigations\/([a-zA-Z0-9-]+)$/);
    if (stateMatch && req.method === "GET") {
      const resp = await idStub(env, stateMatch[1]).fetch("https://investigation/state");
      const body = await resp.text();
      return new Response(body, { status: resp.status, headers: { "content-type": "application/json" } });
    }

    return new Response("not found", { status: 404 });
  },
};

// Tool definitions (schema, for the model) and implementations (against D1)
// for the investigator agent. Every tool here exists specifically because a
// hundred-thousand-plus-span dataset does not fit in a model's context: the
// agent has to aggregate, sample, or drill into one trace, never "select *".

export interface ToolDef {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const SERVICES_INFO = [
  { service: "api-gateway", role: "public entrypoint, fronts /browse and /checkout" },
  { service: "auth-service", role: "verifies the caller's token on /checkout" },
  { service: "catalog-service", role: "looks up product data, backed by a cache in front of inventory-db" },
  { service: "payments-service", role: "charges the order, holds a ledger lock" },
  { service: "inventory-db", role: "leaf datastore behind catalog-service" },
  { service: "users-db", role: "leaf datastore behind payments-service (ledger writes)" },
];

const FILTER_SCHEMA = {
  type: "object",
  properties: {
    service: { type: "string", description: "exact service name, e.g. 'payments-service'" },
    operation: { type: "string", description: "exact operation name, e.g. 'payments.charge'" },
    status: { type: "string", enum: ["ok", "error"] },
    since_ms: { type: "number", description: "epoch ms, inclusive lower bound on span start time" },
    until_ms: { type: "number", description: "epoch ms, exclusive upper bound on span start time" },
  },
};

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "get_system_context",
    description:
      "Returns the service topology, recent deploys, current resource configs, and the actual time range covered by the telemetry data. Always call this first to orient yourself before querying spans.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "aggregate_spans",
    description:
      "Run an aggregation over the spans table -- count, average duration, max duration, or error rate -- with filters, optionally grouped by up to 2 dimensions at once (service/operation/status/hour). This is the primary way to find patterns across a dataset far too large to read span-by-span. Always prefer this over sample_spans when you want a trend or comparison rather than examples. Combine dimensions to correlate, e.g. group_by=['hour','service'] answers 'which service is slow, and during which hour' in one call -- do not call this twice (once per dimension) and try to reconcile the two results yourself.",
    parameters: {
      type: "object",
      properties: {
        metric: { type: "string", enum: ["count", "avg_duration_ms", "max_duration_ms", "error_rate"] },
        group_by: {
          type: "array",
          items: { type: "string", enum: ["service", "operation", "status", "hour"] },
          maxItems: 2,
          description: "0, 1, or 2 dimensions. Omit or leave empty for a single overall number.",
        },
        filters: FILTER_SCHEMA,
      },
      required: ["metric"],
    },
  },
  {
    name: "sample_spans",
    description:
      "Fetch up to 50 individual span rows matching filters, for close reading of concrete examples. Use order_by='duration_desc' to see the slowest outliers, 'newest' for the most recent, or 'random' for a representative sample. Do NOT use this to try to read the whole dataset -- it is capped at 50 rows on purpose.",
    parameters: {
      type: "object",
      properties: {
        filters: FILTER_SCHEMA,
        limit: { type: "number", description: "max 50", default: 20 },
        order_by: { type: "string", enum: ["newest", "duration_desc", "random"], default: "newest" },
      },
    },
  },
  {
    name: "get_trace",
    description:
      "Fetch every span belonging to one trace_id, in order, to see exactly how one request flowed through the system end to end. Use this to follow a specific lead you found via sample_spans or aggregate_spans.",
    parameters: {
      type: "object",
      properties: { trace_id: { type: "string" } },
      required: ["trace_id"],
    },
  },
  {
    name: "finalize_investigation",
    description:
      "Call this exactly once, when you are done, to submit your findings. This ends the investigation -- do not call it until you have actually gathered evidence for every claim you make.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "1-3 sentence plain-English summary of what you found" },
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              service: { type: "string" },
              confidence: { type: "string", enum: ["low", "medium", "high"] },
              evidence: { type: "string", description: "what data you looked at that supports this" },
              evidence_trace_ids: {
                type: "array",
                items: { type: "string" },
                description:
                  "Only trace_ids you actually saw in a get_trace or sample_spans result -- these are checked against real data. Omit if you don't have a specific one; do not guess.",
              },
            },
            required: ["title", "confidence", "evidence"],
          },
        },
        nothing_found: { type: "boolean", description: "set true if a thorough investigation found no issues" },
      },
      required: ["summary", "findings"],
    },
  },
];

interface Filters {
  service?: string;
  operation?: string;
  status?: "ok" | "error";
  since_ms?: number;
  until_ms?: number;
}

function whereClause(filters?: Filters): { where: string; binds: unknown[] } {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filters?.service) {
    clauses.push("service = ?");
    binds.push(filters.service);
  }
  if (filters?.operation) {
    clauses.push("operation = ?");
    binds.push(filters.operation);
  }
  if (filters?.status) {
    clauses.push("status = ?");
    binds.push(filters.status);
  }
  if (typeof filters?.since_ms === "number") {
    clauses.push("start_ms >= ?");
    binds.push(filters.since_ms);
  }
  if (typeof filters?.until_ms === "number") {
    clauses.push("start_ms < ?");
    binds.push(filters.until_ms);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", binds };
}

export class ToolError extends Error {}

async function getSystemContext(db: D1Database) {
  const [deploys, configs, range] = await Promise.all([
    db.prepare("SELECT service, version, deployed_at_ms, summary FROM deploys ORDER BY deployed_at_ms ASC").all(),
    db.prepare("SELECT service, config, updated_at_ms FROM resource_configs").all(),
    db.prepare("SELECT MIN(start_ms) as min_ms, MAX(start_ms) as max_ms, COUNT(*) as total_spans FROM spans").first(),
  ]);
  return {
    services: SERVICES_INFO,
    deploys: deploys.results,
    resource_configs: (configs.results as any[]).map((c) => ({ ...c, config: JSON.parse(c.config as string) })),
    telemetry_time_range: range,
  };
}

const METRIC_SQL: Record<string, string> = {
  count: "COUNT(*)",
  avg_duration_ms: "AVG(duration_ms)",
  max_duration_ms: "MAX(duration_ms)",
  error_rate: "CAST(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS REAL) / COUNT(*)",
};

const GROUP_BY_COLUMN: Record<string, string> = {
  service: "service",
  operation: "operation",
  status: "status",
  hour: "CAST(start_ms / 3600000 AS INTEGER)",
};

async function aggregateSpans(
  db: D1Database,
  args: { metric: string; group_by?: string[]; filters?: Filters }
) {
  const metricSql = METRIC_SQL[args.metric];
  if (!metricSql) throw new ToolError(`unknown metric '${args.metric}'. valid: ${Object.keys(METRIC_SQL).join(", ")}`);

  const dims = [...new Set(args.group_by ?? [])];
  if (dims.length > 2) throw new ToolError("group_by supports at most 2 dimensions");
  for (const d of dims) {
    if (!(d in GROUP_BY_COLUMN))
      throw new ToolError(`unknown group_by dimension '${d}'. valid: ${Object.keys(GROUP_BY_COLUMN).join(", ")}`);
  }

  const { where, binds } = whereClause(args.filters);

  if (dims.length === 0) {
    const sql = `SELECT ${metricSql} as value FROM spans ${where}`.trim();
    const row = await db.prepare(sql).bind(...binds).first();
    return { metric: args.metric, value: (row as any)?.value ?? null };
  }

  const selectCols = dims.map((d, i) => `${GROUP_BY_COLUMN[d]} as g${i}`).join(", ");
  const groupCols = dims.map((_, i) => `g${i}`).join(", ");
  const sql =
    `SELECT ${selectCols}, ${metricSql} as value FROM spans ${where} GROUP BY ${groupCols} ORDER BY value DESC LIMIT 400`.trim();
  const result = await db.prepare(sql).bind(...binds).all();
  return {
    metric: args.metric,
    group_by: dims,
    rows: result.results.map((r: any) => {
      const group: Record<string, unknown> = {};
      dims.forEach((d, i) => {
        group[d] = d === "hour" ? new Date(r[`g${i}`] * 3600000).toISOString() : r[`g${i}`];
      });
      return { group, value: r.value };
    }),
  };
}

async function sampleSpans(
  db: D1Database,
  args: { filters?: Filters; limit?: number; order_by?: string }
) {
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
  const orderSql =
    args.order_by === "duration_desc"
      ? "duration_ms DESC"
      : args.order_by === "random"
        ? "RANDOM()"
        : "start_ms DESC";
  const { where, binds } = whereClause(args.filters);
  const sql = `SELECT trace_id, span_id, parent_span_id, service, operation, start_ms, duration_ms, status, http_status, error_message, attributes FROM spans ${where} ORDER BY ${orderSql} LIMIT ?`;
  const result = await db.prepare(sql).bind(...binds, limit).all();
  return {
    count: result.results.length,
    truncated_notice: "capped at 50 rows -- use aggregate_spans for totals/trends across the full dataset",
    spans: result.results,
  };
}

async function getTrace(db: D1Database, args: { trace_id: string }) {
  if (!args.trace_id) throw new ToolError("trace_id is required");
  const result = await db
    .prepare(
      "SELECT trace_id, span_id, parent_span_id, service, operation, start_ms, duration_ms, status, http_status, error_message, attributes FROM spans WHERE trace_id = ? ORDER BY start_ms ASC"
    )
    .bind(args.trace_id)
    .all();
  if (result.results.length === 0) throw new ToolError(`no spans found for trace_id '${args.trace_id}'`);
  return { spans: result.results };
}

export async function runTool(db: D1Database, name: string, args: any): Promise<unknown> {
  switch (name) {
    case "get_system_context":
      return getSystemContext(db);
    case "aggregate_spans":
      return aggregateSpans(db, args ?? {});
    case "sample_spans":
      return sampleSpans(db, args ?? {});
    case "get_trace":
      return getTrace(db, args ?? {});
    default:
      throw new ToolError(`unknown tool '${name}'`);
  }
}

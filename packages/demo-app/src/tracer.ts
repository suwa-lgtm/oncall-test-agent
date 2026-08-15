export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  operation: string;
  startMs: number;
  durationMs: number;
  status: "ok" | "error";
  httpStatus?: number;
  errorMessage?: string;
  attributes?: Record<string, unknown>;
}

export function newSpanId(): string {
  return crypto.randomUUID().slice(0, 12);
}

/** Buffers spans for one trace and flushes them to D1 in a single batch. */
export class Tracer {
  private spans: SpanRecord[] = [];

  record(span: SpanRecord): void {
    this.spans.push(span);
  }

  async flush(db: D1Database): Promise<void> {
    if (this.spans.length === 0) return;
    const stmt = db.prepare(
      `INSERT INTO spans (trace_id, span_id, parent_span_id, service, operation, start_ms, duration_ms, status, http_status, error_message, attributes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const batch = this.spans.map((s) =>
      stmt.bind(
        s.traceId,
        s.spanId,
        s.parentSpanId,
        s.service,
        s.operation,
        s.startMs,
        s.durationMs,
        s.status,
        s.httpStatus ?? null,
        s.errorMessage ?? null,
        JSON.stringify(s.attributes ?? {})
      )
    );
    // D1 batches are capped well above what one trace needs (a handful of spans).
    await db.batch(batch);
  }
}

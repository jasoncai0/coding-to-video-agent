import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LlmChatOptions, LlmChatResult, LlmMessage, LlmProvider } from "../providers/llm-provider.js";

export const TRACE_FIELD_LIMIT = 24_000;
export type TraceStatus = "running" | "ok" | "error";
export type SpanKind = "turn" | "step" | "llm" | "verify" | "render";

export interface TraceSpan {
  id: string;
  traceId: string;
  parentId: string | null;
  sessionId: string;
  turnId: string;
  name: string;
  kind: SpanKind;
  status: TraceStatus;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  input: unknown;
  output: unknown;
  error: string | null;
  metadata: Record<string, unknown> | null;
  sequence: number;
}

export interface TraceSummary {
  traceId: string;
  sessionId: string;
  turnId: string;
  name: string;
  status: TraceStatus;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  spanCount: number;
  llmCount: number;
  totalTokens: number;
  metadata: Record<string, unknown> | null;
}

export interface TraceDetail {
  summary: TraceSummary;
  spans: TraceSpan[];
}

interface TraceContext {
  traceId: string;
  spanId: string;
  sessionId: string;
  turnId: string;
}

const SENSITIVE_KEY =
  /^(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential|cookie)$/i;
const SECRET_TEXT = /(?:\bsk-[A-Za-z0-9_-]{8,}\b|\bBearer\s+[A-Za-z0-9._-]{8,}\b)/g;

export function redactSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return value.replace(SECRET_TEXT, "[REDACTED]");
  if (!value || typeof value !== "object") return value;
  if (seen.has(value as object)) return "[Circular]";
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? "[REDACTED]" : redactSecrets(v, seen);
  }
  return out;
}

function packField(value: unknown): string | null {
  if (value === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(redactSecrets(value), (_k, v) => (typeof v === "bigint" ? String(v) : v));
  } catch {
    text = JSON.stringify({ text: String(value) });
  }
  if (text.length <= TRACE_FIELD_LIMIT) return text;
  return JSON.stringify({
    __truncated: true,
    originalLength: text.length,
    preview: text.slice(0, TRACE_FIELD_LIMIT),
  });
}

function unpackField<T = unknown>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return String(raw) as unknown as T;
  }
}

function formatErr(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(SECRET_TEXT, "[REDACTED]").slice(0, 4000);
}

/**
 * Langfuse / Tempo-inspired SQLite Trace Store & AsyncLocalStorage Tracer
 * Tracks Session -> Turn -> Step -> LLM (full System/User Prompts, Output, Tokens, Latency).
 */
export class TraceStore {
  private readonly db: DatabaseSync;
  private readonly als = new AsyncLocalStorage<TraceContext>();

  constructor(dbPath = path.resolve(process.cwd(), "data/c2v-traces.sqlite")) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trace_spans (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        parent_id TEXT,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        input TEXT,
        output TEXT,
        error TEXT,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_trace_spans_trace ON trace_spans(trace_id, seq);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_session ON trace_spans(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_root ON trace_spans(parent_id, seq);
    `);
  }

  get currentContext(): TraceContext | undefined {
    return this.als.getStore();
  }

  async runTurn<T>(
    params: {
      sessionId: string;
      turnId: string;
      name: string;
      input: unknown;
      metadata?: Record<string, unknown>;
    },
    fn: () => Promise<T>
  ): Promise<{ result: T; traceId: string }> {
    const traceId = `tr_${randomUUID().slice(0, 12)}`;
    const spanId = randomUUID();
    const startedMs = Date.now();

    this.db
      .prepare(
        `INSERT INTO trace_spans(id, trace_id, parent_id, session_id, turn_id, name, kind, status, started_at, input, metadata)
         VALUES(?, ?, NULL, ?, ?, ?, 'turn', 'running', ?, ?, ?)`
      )
      .run(
        spanId,
        traceId,
        params.sessionId,
        params.turnId,
        params.name,
        new Date(startedMs).toISOString(),
        packField(params.input),
        packField(params.metadata ?? {})
      );

    const ctx: TraceContext = {
      traceId,
      spanId,
      sessionId: params.sessionId,
      turnId: params.turnId,
    };

    try {
      const result = await this.als.run(ctx, fn);
      this.db
        .prepare(`UPDATE trace_spans SET status='ok', ended_at=?, duration_ms=?, output=? WHERE id=?`)
        .run(new Date().toISOString(), Date.now() - startedMs, packField(result), spanId);
      return { result, traceId };
    } catch (err) {
      this.db
        .prepare(`UPDATE trace_spans SET status='error', ended_at=?, duration_ms=?, error=? WHERE id=?`)
        .run(new Date().toISOString(), Date.now() - startedMs, formatErr(err), spanId);
      throw err;
    }
  }

  async runSpan<T>(
    params: {
      name: string;
      kind: SpanKind;
      input?: unknown;
      metadata?: Record<string, unknown>;
      /** Attach to an existing traceId when invoked outside an active turn (e.g. export step) */
      fallbackTrace?: { traceId: string; sessionId: string; turnId: string; parentId?: string | null };
    },
    fn: () => Promise<T>
  ): Promise<T> {
    const parent = this.als.getStore();
    const traceId = parent?.traceId ?? params.fallbackTrace?.traceId;
    if (!traceId) {
      return fn();
    }

    const spanId = randomUUID();
    const parentId = parent?.spanId ?? params.fallbackTrace?.parentId ?? null;
    const sessionId = parent?.sessionId ?? params.fallbackTrace?.sessionId ?? "default";
    const turnId = parent?.turnId ?? params.fallbackTrace?.turnId ?? "default";
    const startedMs = Date.now();

    this.db
      .prepare(
        `INSERT INTO trace_spans(id, trace_id, parent_id, session_id, turn_id, name, kind, status, started_at, input, metadata)
         VALUES(?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`
      )
      .run(
        spanId,
        traceId,
        parentId,
        sessionId,
        turnId,
        params.name,
        params.kind,
        new Date(startedMs).toISOString(),
        packField(params.input),
        packField(params.metadata ?? {})
      );

    const childCtx: TraceContext = { traceId, spanId, sessionId, turnId };
    try {
      const res = await this.als.run(childCtx, fn);
      this.db
        .prepare(`UPDATE trace_spans SET status='ok', ended_at=?, duration_ms=?, output=? WHERE id=?`)
        .run(new Date().toISOString(), Date.now() - startedMs, packField(res), spanId);
      return res;
    } catch (err) {
      this.db
        .prepare(`UPDATE trace_spans SET status='error', ended_at=?, duration_ms=?, error=? WHERE id=?`)
        .run(new Date().toISOString(), Date.now() - startedMs, formatErr(err), spanId);
      throw err;
    }
  }

  private mapSpan(row: Record<string, unknown>): TraceSpan {
    return {
      id: String(row.id),
      traceId: String(row.trace_id),
      parentId: row.parent_id ? String(row.parent_id) : null,
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      name: String(row.name),
      kind: String(row.kind) as SpanKind,
      status: String(row.status) as TraceStatus,
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      input: unpackField(row.input),
      output: unpackField(row.output),
      error: row.error ? String(row.error) : null,
      metadata: unpackField<Record<string, unknown>>(row.metadata),
      sequence: Number(row.seq),
    };
  }

  listTraces(limit = 50): TraceSummary[] {
    const roots = this.db
      .prepare(
        `SELECT * FROM trace_spans WHERE parent_id IS NULL ORDER BY seq DESC LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return roots.map((rootRow) => {
      const traceId = String(rootRow.trace_id);
      const spans = this.db
        .prepare(`SELECT kind, output FROM trace_spans WHERE trace_id = ?`)
        .all(traceId) as Array<Record<string, unknown>>;

      let llmCount = 0;
      let totalTokens = 0;
      for (const s of spans) {
        if (s.kind === "llm") {
          llmCount += 1;
          const out = unpackField<{ usage?: { totalTokens?: number } }>(s.output);
          if (out?.usage?.totalTokens) totalTokens += out.usage.totalTokens;
        }
      }

      return {
        traceId,
        sessionId: String(rootRow.session_id),
        turnId: String(rootRow.turn_id),
        name: String(rootRow.name),
        status: String(rootRow.status) as TraceStatus,
        startedAt: String(rootRow.started_at),
        endedAt: rootRow.ended_at ? String(rootRow.ended_at) : null,
        durationMs: rootRow.duration_ms === null ? null : Number(rootRow.duration_ms),
        spanCount: spans.length,
        llmCount,
        totalTokens,
        metadata: unpackField<Record<string, unknown>>(rootRow.metadata),
      };
    });
  }

  getTraceDetail(traceId: string): TraceDetail | null {
    const rows = this.db
      .prepare(`SELECT * FROM trace_spans WHERE trace_id = ? ORDER BY seq ASC`)
      .all(traceId) as Array<Record<string, unknown>>;
    if (rows.length === 0) return null;

    const spans = rows.map((r) => this.mapSpan(r));
    const root = spans.find((s) => s.parentId === null) ?? spans[0];
    let llmCount = 0;
    let totalTokens = 0;
    for (const s of spans) {
      if (s.kind === "llm") {
        llmCount += 1;
        const out = s.output as { usage?: { totalTokens?: number } } | null;
        if (out?.usage?.totalTokens) totalTokens += out.usage.totalTokens;
      }
    }

    return {
      summary: {
        traceId: root.traceId,
        sessionId: root.sessionId,
        turnId: root.turnId,
        name: root.name,
        status: root.status,
        startedAt: root.startedAt,
        endedAt: root.endedAt,
        durationMs: root.durationMs,
        spanCount: spans.length,
        llmCount,
        totalTokens,
        metadata: root.metadata,
      },
      spans,
    };
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Transparently wraps any LlmProvider so every chat / completeJson call automatically
 * records a child `kind: "llm"` Span containing exact System/User Prompts, Output, Tokens, and Latency.
 */
export function wrapLlmProviderWithTrace(provider: LlmProvider, store: TraceStore): LlmProvider {
  if (!provider.available) return provider;
  return {
    capability: "llm",
    id: provider.id,
    model: provider.model,
    available: provider.available,
    reason: provider.reason,
    describe: () => provider.describe(),
    async chat(messages: LlmMessage[], options?: LlmChatOptions): Promise<LlmChatResult> {
      return store.runSpan(
        {
          name: `LLM · ${provider.id}/${options?.tier ?? "standard"}`,
          kind: "llm",
          input: {
            messages,
            tier: options?.tier ?? "standard",
            jsonMode: Boolean(options?.jsonMode),
            temperature: options?.temperature,
            maxTokens: options?.maxTokens,
          },
          metadata: {
            provider: provider.id,
            model: provider.model,
            tier: options?.tier ?? "standard",
          },
        },
        () => provider.chat(messages, options)
      );
    },
    async completeJson<T>(
      messages: LlmMessage[],
      options?: LlmChatOptions
    ): Promise<{ data: T; raw: LlmChatResult }> {
      return store.runSpan(
        {
          name: `LLM JSON · ${provider.id}/${options?.tier ?? "standard"}`,
          kind: "llm",
          input: {
            messages,
            tier: options?.tier ?? "standard",
            jsonMode: true,
            temperature: options?.temperature,
            maxTokens: options?.maxTokens,
          },
          metadata: {
            provider: provider.id,
            model: provider.model,
            tier: options?.tier ?? "standard",
          },
        },
        () => provider.completeJson<T>(messages, options)
      );
    },
  };
}

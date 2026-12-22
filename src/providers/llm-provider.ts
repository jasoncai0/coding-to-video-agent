import fs from "node:fs";
import path from "node:path";
import type { ReasoningTier } from "../contracts/types.js";

export type LlmRole = "system" | "user" | "assistant";

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

export interface LlmChatOptions {
  tier?: ReasoningTier;
  jsonMode?: boolean;
  sessionAffinity?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmChatResult {
  content: string;
  model: string;
  provider: string;
  latencyMs: number;
  usage?: LlmUsage;
}

export interface ProviderDescription {
  capability: "llm";
  id: string;
  model: string;
  baseUrl?: string;
  available: boolean;
  reason?: string;
}

export interface LlmProvider {
  readonly capability: "llm";
  readonly id: string;
  readonly model: string;
  readonly available: boolean;
  readonly reason?: string;
  chat(messages: LlmMessage[], options?: LlmChatOptions): Promise<LlmChatResult>;
  completeJson<T>(messages: LlmMessage[], options?: LlmChatOptions): Promise<{ data: T; raw: LlmChatResult }>;
  describe(): ProviderDescription;
}

/** Minimal zero-dependency .env loader (does not overwrite existing process.env) */
export function loadDotEnv(cwd = process.cwd()): void {
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function extractJsonObject<T>(text: string): T {
  const trimmed = text.trim();
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  for (const candidate of [trimmed, fenced]) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // try next
    }
  }
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(fenced.slice(start, end + 1)) as T;
  }
  throw new Error(`LLM_INVALID_JSON: unable to parse JSON from response (${trimmed.slice(0, 120)})`);
}

interface OpenAiCompatConfig {
  id: string;
  apiKey?: string;
  baseUrl: string;
  models: Record<ReasoningTier, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly capability = "llm" as const;
  readonly id: string;
  readonly model: string;
  readonly available: boolean;
  readonly reason?: string;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly models: Record<ReasoningTier, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: OpenAiCompatConfig) {
    this.id = cfg.id;
    this.apiKey = cfg.apiKey?.trim() || undefined;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.models = cfg.models;
    this.model = cfg.models.standard;
    this.available = Boolean(this.apiKey);
    this.reason = this.available ? undefined : `Missing API key for provider "${cfg.id}"`;
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  describe(): ProviderDescription {
    return {
      capability: "llm",
      id: this.id,
      model: this.model,
      baseUrl: this.baseUrl,
      available: this.available,
      reason: this.reason,
    };
  }

  async chat(messages: LlmMessage[], options?: LlmChatOptions): Promise<LlmChatResult> {
    if (!this.available || !this.apiKey) {
      throw new Error(`[${this.id}] Provider unavailable: ${this.reason}`);
    }

    const tier = options?.tier ?? "standard";
    const targetModel = this.models[tier] ?? this.model;
    const started = Date.now();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    const body: Record<string, unknown> = {
      model: targetModel,
      messages,
    };
    // deepseek-reasoner does not support temperature/response_format in some endpoints; safe-guard
    if (!targetModel.includes("reasoner")) {
      if (options?.temperature !== undefined) body.temperature = options.temperature;
      if (options?.jsonMode) body.response_format = { type: "json_object" };
    }
    if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (options?.sessionAffinity) {
      headers["X-Session-Affinity"] = options.sessionAffinity;
    }

    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    const rawText = await res.text();
    let parsed: {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      error?: { message?: string };
    } = {};
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      // keep empty
    }

    if (!res.ok) {
      const msg = parsed.error?.message ?? rawText.slice(0, 240);
      throw new Error(`[${this.id}] HTTP ${res.status}: ${msg}`);
    }

    const content = parsed.choices?.[0]?.message?.content ?? "";
    return {
      content,
      model: targetModel,
      provider: this.id,
      latencyMs: Date.now() - started,
      usage: parsed.usage
        ? {
            promptTokens: parsed.usage.prompt_tokens ?? 0,
            completionTokens: parsed.usage.completion_tokens ?? 0,
            totalTokens: parsed.usage.total_tokens ?? 0,
          }
        : undefined,
    };
  }

  async completeJson<T>(
    messages: LlmMessage[],
    options?: LlmChatOptions
  ): Promise<{ data: T; raw: LlmChatResult }> {
    const raw = await this.chat(messages, { ...options, jsonMode: true });
    const data = extractJsonObject<T>(raw.content);
    return { data, raw };
  }
}

export class OfflineRuleProvider implements LlmProvider {
  readonly capability = "llm" as const;
  readonly id = "baseline-rule";
  readonly model = "deterministic-rule-v1";
  readonly available = false;
  readonly reason = "Offline deterministic baseline mode";

  describe(): ProviderDescription {
    return {
      capability: "llm",
      id: this.id,
      model: this.model,
      available: false,
      reason: this.reason,
    };
  }

  async chat(): Promise<LlmChatResult> {
    throw new Error("OfflineRuleProvider does not perform remote LLM calls");
  }

  async completeJson<T>(): Promise<{ data: T; raw: LlmChatResult }> {
    throw new Error("OfflineRuleProvider does not perform remote LLM calls");
  }
}

export function createLlmProvider(
  env: Record<string, string | undefined> = process.env,
  preferredId?: string
): LlmProvider {
  const id = (
    preferredId ??
    env.C2V_LLM_PROVIDER ??
    (env.DEEPSEEK_API_KEY ? "deepseek" : env.OPENAI_API_KEY ? "openai" : "baseline")
  )
    .trim()
    .toLowerCase();

  if (id === "deepseek") {
    return new OpenAiCompatibleProvider({
      id: "deepseek",
      apiKey: env.DEEPSEEK_API_KEY ?? env.LLM_API_KEY,
      baseUrl: env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1",
      models: {
        fast: env.DEEPSEEK_MODEL_FAST ?? "deepseek-chat",
        standard: env.DEEPSEEK_MODEL_STD ?? "deepseek-chat",
        pro: env.DEEPSEEK_MODEL_PRO ?? "deepseek-reasoner",
      },
    });
  }

  if (id === "openai") {
    return new OpenAiCompatibleProvider({
      id: "openai",
      apiKey: env.OPENAI_API_KEY ?? env.LLM_API_KEY,
      baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      models: {
        fast: env.LLM_MODEL_FAST ?? "gpt-4o-mini",
        standard: env.LLM_MODEL_STD ?? "gpt-4o",
        pro: env.LLM_MODEL_PRO ?? "o3-mini",
      },
    });
  }

  return new OfflineRuleProvider();
}

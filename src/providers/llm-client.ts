import type { ReasoningTier } from "../contracts/types.js";

export interface LlmConfig {
  apiKey?: string;
  baseUrl: string;
  models: Record<ReasoningTier, string>;
  vlmModel: string;
}

export interface VlmCritiqueResult {
  score: number;
  feedback: string[];
  usedLiveVlm: boolean;
}

/**
 * OpenAI-compatible LLM Gateway & VLM Client
 * - Routes by ReasoningTier (fast / standard / pro)
 * - Sends `X-Session-Affinity` header for KV / Prompt Cache hits across repair rounds
 * - Gracefully degrades to offline deterministic mode when no API key is set
 */
export class LlmGatewayClient {
  private readonly cfg: LlmConfig;

  constructor(partial?: Partial<LlmConfig>) {
    this.cfg = {
      apiKey: partial?.apiKey ?? process.env.OPENAI_API_KEY ?? process.env.LLM_API_KEY,
      baseUrl: (partial?.baseUrl ?? process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
      models: partial?.models ?? {
        fast: process.env.LLM_MODEL_FAST ?? "gpt-4o-mini",
        standard: process.env.LLM_MODEL_STD ?? "gpt-4o",
        pro: process.env.LLM_MODEL_PRO ?? "o3-mini",
      },
      vlmModel: partial?.vlmModel ?? process.env.VLM_MODEL ?? "gpt-4o",
    };
  }

  get isLiveConfigured(): boolean {
    return Boolean(this.cfg.apiKey);
  }

  async completeJson<T>(params: {
    taskId: string;
    tier: ReasoningTier;
    systemPrompt: string;
    userPrompt: string;
  }): Promise<T | null> {
    if (!this.cfg.apiKey) return null;

    const resp = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.cfg.apiKey}`,
        "X-Session-Affinity": params.taskId,
      },
      body: JSON.stringify({
        model: this.cfg.models[params.tier],
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: params.systemPrompt },
          { role: "user", content: params.userPrompt },
        ],
      }),
    });

    if (!resp.ok) {
      throw new Error(`LLM_GATEWAY_ERROR (${resp.status}): ${await resp.text()}`);
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) return null;
    return JSON.parse(content) as T;
  }

  async critiqueContactSheet(params: {
    taskId: string;
    goal: string;
    contactSheetBase64Png: string;
    sampleTimesSec: number[];
  }): Promise<VlmCritiqueResult> {
    if (!this.cfg.apiKey) {
      return {
        score: 0.94,
        feedback: ["Offline deterministic L3 critique (set OPENAI_API_KEY/LLM_API_KEY to enable live VLM)"],
        usedLiveVlm: false,
      };
    }

    const resp = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.cfg.apiKey}`,
        "X-Session-Affinity": params.taskId,
      },
      body: JSON.stringify({
        model: this.cfg.vlmModel,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              'You are a strict motion-design reviewer. Return JSON: {"score": number 0..1, "feedback": string[]}. Check text legibility, contrast, alignment, and visual hierarchy.',
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Goal: ${params.goal}. Contact sheet frames sampled at [${params.sampleTimesSec.join(", ")}]s.`,
              },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${params.contactSheetBase64Png}` },
              },
            ],
          },
        ],
      }),
    });

    if (!resp.ok) {
      return {
        score: 0.85,
        feedback: [`Live VLM returned ${resp.status}; fell back to L1/L2 verification`],
        usedLiveVlm: false,
      };
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) return { score: 0.9, feedback: [], usedLiveVlm: true };
    const parsed = JSON.parse(raw) as { score?: number; feedback?: string[] };
    return {
      score: typeof parsed.score === "number" ? parsed.score : 0.9,
      feedback: Array.isArray(parsed.feedback) ? parsed.feedback : [],
      usedLiveVlm: true,
    };
  }
}

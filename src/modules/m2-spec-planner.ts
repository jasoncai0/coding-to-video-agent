import type {
  AudioTimelineAnchor,
  CreationMode,
  EditableVar,
  EngineType,
  SceneSpec,
  TimelineSpec,
} from "../contracts/types.js";
import type { LlmChatResult, LlmProvider } from "../providers/llm-provider.js";
import { MOTION_REGISTRY, type RegistryComponentId } from "../registry/components.js";
import type { AssembledContext } from "./m1-context-adapter.js";

const VALID_COMPONENTS = new Set<string>(MOTION_REGISTRY.map((c) => c.id));

interface LlmPlannedDraft {
  engine?: EngineType;
  headline?: string;
  metricValue?: string;
  metricLabel?: string;
  ctaText?: string;
  scenes?: Array<{
    title?: string;
    subtitle?: string;
    accentBadge?: string;
    registryComponent?: string;
  }>;
}

export interface PlanOutcome {
  spec: TimelineSpec;
  usedLiveLlm: boolean;
  llmTrace?: {
    provider: string;
    model: string;
    latencyMs: number;
    totalTokens?: number;
  };
}

/**
 * M2: Reasoning-Tiered Storyboard & Motion Spec Planner
 * - Supports live LLM planning via LlmProvider (DeepSeek / OpenAI) with strict schema validation
 * - Falls back cleanly to deterministic rule planner when provider is offline
 */
export class SpecPlanner {
  constructor(private readonly provider?: LlmProvider) {}

  async planWithLlm(
    ctx: AssembledContext,
    audio: AudioTimelineAnchor & { voiceoverAudioPath?: string },
    overrideProvider?: LlmProvider
  ): Promise<PlanOutcome> {
    const baseSpec = this.plan(ctx, audio);
    const activeProvider = overrideProvider ?? this.provider;
    if (!activeProvider || !activeProvider.available) {
      return { spec: baseSpec, usedLiveLlm: false };
    }

    const componentList = MOTION_REGISTRY.map((c) => `${c.id} (${c.category}): ${c.description}`).join("\n");
    const systemPrompt = [
      "You are the M2 Storyboard & Motion Spec Planner for a deterministic Coding-to-Video Sub-Agent.",
      "Output ONLY a valid JSON object matching this schema:",
      '{ "engine": "web2d" | "webgl3d", "headline": "short <= 18 chars", "metricValue": "e.g. 3.2x", "metricLabel": "short <= 14 chars", "ctaText": "short <= 10 chars", "scenes": [ { "title": "...", "subtitle": "...", "accentBadge": "...", "registryComponent": "<id>" } ] }',
      "Return exactly 3 scenes. Choose registryComponent ONLY from:",
      componentList,
      "Keep all copy concise so it never overflows the 90% action-safe box.",
    ].join("\n");

    const userPrompt = JSON.stringify({
      goal: ctx.task.goal,
      engineHint: ctx.task.engineHint,
      brandName: ctx.brandTokens.brandName,
      durationSec: ctx.task.constraints.durationSec,
      humanOverrides: ctx.humanEditDiff?.changedVars ?? {},
    });

    const { data, raw }: { data: LlmPlannedDraft; raw: LlmChatResult } =
      await activeProvider.completeJson<LlmPlannedDraft>(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        {
          tier: ctx.task.reasoningTier,
          sessionAffinity: ctx.task.taskId,
          temperature: 0.3,
          maxTokens: 900,
        }
      );

    // Merge LLM output onto deterministic baseSpec, preserving CRDT human overrides & timing anchors
    const humanVars = ctx.humanEditDiff?.changedVars ?? {};
    const mergedSpec: TimelineSpec = {
      ...baseSpec,
      engine:
        ctx.task.engineHint !== "auto"
          ? ctx.task.engineHint
          : data.engine === "webgl3d" || data.engine === "web2d"
            ? data.engine
            : baseSpec.engine,
    };

    const headline = humanVars.headline?.after ?? (data.headline?.trim() || baseSpec.scenes[0].title);
    const metricValue = humanVars.metricValue?.after ?? (data.metricValue?.trim() || "3.2x");
    const metricLabel = humanVars.metricLabel?.after ?? (data.metricLabel?.trim() || "核心提效指标");
    const ctaText = humanVars.ctaText?.after ?? (data.ctaText?.trim() || "立即体验");

    if (Array.isArray(data.scenes) && data.scenes.length >= 3) {
      mergedSpec.scenes = baseSpec.scenes.map((s, idx) => {
        const llmScene = data.scenes![idx];
        const comp =
          llmScene?.registryComponent && VALID_COMPONENTS.has(llmScene.registryComponent)
            ? (llmScene.registryComponent as RegistryComponentId)
            : s.registryComponent;
        return {
          ...s,
          title: idx === 0 ? headline : llmScene?.title?.trim() || s.title,
          subtitle: idx === 2 ? ctaText : llmScene?.subtitle?.trim() || s.subtitle,
          accentBadge: llmScene?.accentBadge?.trim() || s.accentBadge,
          metricValue: idx === 1 ? metricValue : s.metricValue,
          metricLabel: idx === 1 ? metricLabel : s.metricLabel,
          registryComponent: comp,
        };
      });
    } else {
      mergedSpec.scenes[0].title = headline;
      mergedSpec.scenes[1].metricValue = metricValue;
      mergedSpec.scenes[1].metricLabel = metricLabel;
      mergedSpec.scenes[2].subtitle = ctaText;
    }

    mergedSpec.editableVars = mergedSpec.editableVars.map((v) => {
      if (v.key === "headline") return { ...v, value: headline };
      if (v.key === "metricValue") return { ...v, value: metricValue };
      if (v.key === "metricLabel") return { ...v, value: metricLabel };
      if (v.key === "ctaText") return { ...v, value: ctaText };
      return v;
    });

    return {
      spec: mergedSpec,
      usedLiveLlm: true,
      llmTrace: {
        provider: raw.provider,
        model: raw.model,
        latencyMs: raw.latencyMs,
        totalTokens: raw.usage?.totalTokens,
      },
    };
  }
  selectEngine(ctx: AssembledContext): EngineType {
    const hint = ctx.task.engineHint;
    if (hint !== "auto") return hint;
    const g = ctx.task.goal.toLowerCase();
    if (g.includes("blender") || g.includes("流体") || g.includes("机械拆解")) {
      return "blender3d";
    }
    if (g.includes("three.js") || g.includes("3d地球") || g.includes("webgl")) {
      return "webgl3d";
    }
    return "web2d";
  }

  classifyCreationMode(goal: string, engine: EngineType): CreationMode {
    if (engine !== "web2d") return "template_deck";
    const g = goal.toLowerCase();
    const deckKeywords = [
      "发布", "预告片", "品牌", "数据", "图表", "chart", "cli", "mcp",
      "代码", "指标", "广告", "ppt", "演示", "宣传片", "kpi", "引擎", "测试",
    ];
    if (deckKeywords.some((k) => g.includes(k))) {
      return "template_deck";
    }
    return "visual_scene";
  }

  plan(
    ctx: AssembledContext,
    audio: AudioTimelineAnchor & { voiceoverAudioPath?: string }
  ): TimelineSpec {
    const engine = this.selectEngine(ctx);
    const creationMode = this.classifyCreationMode(ctx.task.goal, engine);
    const { width, height, fps, durationSec, transparentBackground } = ctx.task.constraints;
    const cuts = audio.recommendedSceneCutsSec;

    const s1Start = cuts[0] ?? 0;
    const s2Start = cuts[1] ?? Number((durationSec * 0.34).toFixed(2));
    const s3Start = cuts[2] ?? Number((durationSec * 0.68).toFixed(2));

    const humanVars = ctx.humanEditDiff?.changedVars ?? {};
    const headline = humanVars.headline?.after ?? this.extractHeadline(ctx.task.goal);
    const metricValue = humanVars.metricValue?.after ?? "3.2x";
    const metricLabel = humanVars.metricLabel?.after ?? "渲染与迭代提效";
    const ctaText = humanVars.ctaText?.after ?? "立即体验";
    const accentColor = humanVars.accentColor?.after ?? ctx.brandTokens.primaryColor;

    const goalLower = ctx.task.goal.toLowerCase();
    const middleComponent =
      goalLower.includes("图表") || goalLower.includes("chart") || goalLower.includes("数据")
        ? "bar_chart_race"
        : goalLower.includes("代码") || goalLower.includes("cli") || goalLower.includes("mcp")
          ? "terminal_code_typing"
          : "metric_counter_card";

    const scenes: SceneSpec[] = [
      {
        sceneId: "scene_01_intro",
        trackIndex: 0,
        title: headline,
        subtitle: `${ctx.brandTokens.brandName} · Coding-to-Video`,
        accentBadge: "NEW RELEASE",
        startSec: s1Start,
        durationSec: Number((s2Start - s1Start).toFixed(3)),
        registryComponent: "hero_kinetic_title",
        transition: "fade_slide",
        editableVarKeys: ["headline", "accentColor"],
      },
      {
        sceneId: "scene_02_metric",
        trackIndex: 0,
        title: "确定性渲染 · 零漂移交付",
        subtitle: "从分镜规约到画布实时微调，全链路可验证",
        metricValue,
        metricLabel,
        startSec: s2Start,
        durationSec: Number((s3Start - s2Start).toFixed(3)),
        registryComponent: middleComponent,
        transition: "scale_pop",
        editableVarKeys: ["metricValue", "metricLabel", "accentColor"],
      },
      {
        sceneId: "scene_03_cta",
        trackIndex: 0,
        title: ctx.brandTokens.brandName,
        subtitle: ctaText,
        accentBadge: "READY TO SHIP",
        startSec: s3Start,
        durationSec: Number((durationSec - s3Start).toFixed(3)),
        registryComponent: "cta_brand_endcard",
        transition: "wipe_clean",
        editableVarKeys: ["ctaText", "accentColor"],
      },
    ];

    const editableVars: EditableVar[] =
      creationMode === "visual_scene"
        ? [
            { key: "headline", label: "角标标题", type: "text", value: headline, sceneId: "scene_01_intro" },
            { key: "accentColor", label: "主题强调色", type: "color", value: accentColor, sceneId: "global" },
            { key: "speed", label: "动画速率", type: "number", value: humanVars.speed?.after ?? "1.0", sceneId: "global" },
          ]
        : [
            { key: "headline", label: "主标题", type: "text", value: headline, sceneId: "scene_01_intro" },
            { key: "metricValue", label: "核心指标", type: "text", value: metricValue, sceneId: "scene_02_metric" },
            { key: "metricLabel", label: "指标说明", type: "text", value: metricLabel, sceneId: "scene_02_metric" },
            { key: "ctaText", label: "行动号召 (CTA)", type: "text", value: ctaText, sceneId: "scene_03_cta" },
            { key: "accentColor", label: "品牌强调色", type: "color", value: accentColor, sceneId: "global" },
          ];

    const verificationSampleTimesSec = scenes.map((s) =>
      Number((s.startSec + s.durationSec * 0.5).toFixed(3))
    );

    return {
      taskId: ctx.task.taskId,
      engine,
      creationMode,
      reasoningTier: ctx.task.reasoningTier,
      width,
      height,
      fps,
      durationSec,
      transparentBackground: Boolean(transparentBackground),
      goal: ctx.task.goal,
      voiceoverAudioPath: audio.voiceoverAudioPath,
      subtitles: audio.wordTimestamps,
      brandTokens: {
        ...ctx.brandTokens,
        primaryColor: accentColor,
      },
      safeArea: {
        actionSafeRatio: 0.9,
        titleSafeRatio: 0.8,
      },
      scenes,
      editableVars,
      verificationSampleTimesSec,
    };
  }

  private extractHeadline(goal: string): string {
    const clean = goal.replace(/\s+/g, " ").trim();
    if (clean.length <= 16) return clean;
    return clean.slice(0, 16);
  }
}

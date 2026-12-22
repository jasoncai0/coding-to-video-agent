import type { VideoTaskSpec } from "./contracts/types.js";
import { createLlmProvider, loadDotEnv } from "./providers/llm-provider.js";
import { CodingToVideoSubAgent } from "./subagent.js";

async function main(): Promise<void> {
  loadDotEnv();
  const provider = createLlmProvider(process.env, "deepseek");
  console.log("Provider:", JSON.stringify(provider.describe()));

  if (!provider.available) {
    throw new Error("DEEPSEEK_API_KEY not configured in .env or environment");
  }

  const agent = new CodingToVideoSubAgent(undefined, provider);
  const task: VideoTaskSpec = {
    taskId: "vt_deepseek_e2e_01",
    entryMode: "canvas_subagent",
    tenantId: "t_brand_01",
    canvasId: "cv_deepseek",
    targetNodeId: "node_ds_01",
    mode: "create",
    reasoningTier: "standard",
    engineHint: "auto",
    goal: "为 AI 设计工具 Lovart 制作 6 秒新品发布片，突出 3 倍渲染提速和画布实时协同",
    constraints: {
      width: 1280,
      height: 720,
      fps: 15,
      durationSec: 4,
      exportFormats: ["mp4"],
    },
    audioConfig: {
      voiceoverText: "Lovart 新一代代码视频引擎，三倍提速，画布实时协同",
      beatSync: true,
    },
    assetRefs: ["asset_brand_lovart", "asset_logo_01"],
    budget: { maxTokens: 40000, maxRepairRounds: 3 },
  };

  console.log("[1/2] Invoking CodingToVideoSubAgent with live DeepSeek provider...");
  const delivery = await agent.runTask(task, { useLiveLlm: true, synthesizeAudio: true });
  console.log("Delivery summary:", JSON.stringify({
    taskId: delivery.taskId,
    engineUsed: delivery.engineUsed,
    state: delivery.state,
    llmTrace: delivery.llmTrace,
    editableVars: delivery.editableVars,
    verificationSummary: delivery.verificationSummary,
  }, null, 2));

  console.log("[2/2] Exporting DeepSeek-planned video via sharded renderer + FFmpeg...");
  const exported = await agent.exportSession(task.taskId, ["mp4"]);
  console.log("Export result:", JSON.stringify(exported, null, 2));
}

main().catch((err) => {
  console.error("DeepSeek E2E debug failed:", err);
  process.exit(1);
});

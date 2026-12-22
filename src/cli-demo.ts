import type { VideoTaskSpec } from "./contracts/types.js";
import { CodingToVideoSubAgent } from "./subagent.js";

/**
 * Full E2E Demo (Phase 1 + 2 + 3):
 * 1. Web2D + Audio-First real TTS synthesis + L1/L2/L3 verification + CRDT Catch-up + Sharded Parallel MP4 (with muxed audio) & Transparent WebM
 * 2. WebGL3D Engine routing + L1/L2 verification + Sharded Parallel MP4 export
 */
async function main(): Promise<void> {
  const agent = new CodingToVideoSubAgent();

  const web2dTask: VideoTaskSpec = {
    taskId: "vt_e2e_web2d",
    entryMode: "canvas_subagent",
    tenantId: "t_brand_01",
    canvasId: "cv_8892",
    targetNodeId: "node_vid_03",
    mode: "create",
    reasoningTier: "standard",
    engineHint: "auto",
    goal: "数据图表引擎性能发布",
    constraints: {
      width: 1280,
      height: 720,
      fps: 15,
      durationSec: 3,
      exportFormats: ["mp4", "webm_alpha"],
    },
    audioConfig: {
      voiceoverText: "Deterministic code to video engine, ready to ship.",
      bgmAssetRef: "asset_bgm_04",
      beatSync: true,
    },
    assetRefs: ["asset_brand_lovart", "asset_logo_01", "asset_bgm_04"],
    budget: { maxTokens: 40000, maxRepairRounds: 3 },
  };

  console.log("[1/5] Running Web2D task with Audio-First TTS + L1/L2/L3 verification...");
  const d1 = await agent.runTask(web2dTask, { synthesizeAudio: true });
  console.log("Web2D verification:", JSON.stringify(d1.verificationSummary));

  console.log("[2/5] Applying human CRDT canvas edit (zero LLM cost)...");
  agent.patchCanvasVars(web2dTask.taskId, {
    headline: "Lovart Coding-to-Video v2",
    accentColor: "#10B981",
  });

  console.log("[3/5] Running iterate Catch-up + sharded parallel export (MP4 with audio + WebM Alpha)...");
  const iterTask: VideoTaskSpec = { ...web2dTask, taskId: "vt_e2e_web2d_v2", mode: "iterate", reasoningTier: "fast" };
  await agent.runTask(iterTask, { synthesizeAudio: true });
  const web2dExport = await agent.exportSession(iterTask.taskId, ["mp4", "webm_alpha"]);
  console.log("Web2D export:", JSON.stringify(web2dExport, null, 2));

  console.log("[4/5] Running Engine-WebGL3D task (auto-routed via goal)...");
  const webglTask: VideoTaskSpec = {
    ...web2dTask,
    taskId: "vt_e2e_webgl3d",
    targetNodeId: "node_vid_3d",
    engineHint: "webgl3d",
    goal: "3D WebGL 引擎核心演示",
    audioConfig: undefined,
    constraints: { width: 1280, height: 720, fps: 15, durationSec: 3, exportFormats: ["mp4"] },
  };
  const d3d = await agent.runTask(webglTask);
  console.log("WebGL3D verification:", JSON.stringify({ engine: d3d.engineUsed, ...d3d.verificationSummary }));

  console.log("[5/5] Exporting WebGL3D MP4 via sharded parallel renderer...");
  const webglExport = await agent.exportSession(webglTask.taskId, ["mp4"]);
  console.log("WebGL3D export:", JSON.stringify(webglExport, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

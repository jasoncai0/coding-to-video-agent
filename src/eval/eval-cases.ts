import type { VideoTaskSpec } from "../contracts/types.js";
import { CodingToVideoSubAgent } from "../subagent.js";
import { check, type EvalCaseDef, type Evidence } from "./types.js";

function baseTask(id: string, overrides?: Partial<VideoTaskSpec>): VideoTaskSpec {
  return {
    taskId: `eval_${id}_${Date.now().toString(36)}`,
    entryMode: "canvas_subagent",
    tenantId: "t_brand_01",
    canvasId: "cv_eval",
    targetNodeId: `node_eval_${id}`,
    mode: "create",
    reasoningTier: "standard",
    engineHint: "auto",
    goal: "为 AI 设计平台 Lovart 制作 6 秒品牌发布片，突出确定性渲染",
    constraints: {
      width: 1280,
      height: 720,
      fps: 30,
      durationSec: 6,
      exportFormats: ["mp4"],
    },
    audioConfig: {
      voiceoverText: "新一代代码视频引擎，确定性渲染，画布实时协同",
      bgmAssetRef: "asset_bgm_04",
      beatSync: true,
    },
    assetRefs: ["asset_brand_lovart", "asset_logo_01", "asset_bgm_04"],
    budget: { maxTokens: 40000, maxRepairRounds: 3 },
    ...overrides,
  };
}

export const EVAL_CATALOG: EvalCaseDef[] = [
  {
    id: "c2v_brand_launch_web2d",
    title: "品牌发布片 Web2D 确定性编码与 L1/L2 验收",
    category: "web2d_coding",
    description: "验证从自然语言目标生成 3 幕分镜、通过 L1 静态确定性与 L2 无头安全区检测，并暴露完整 CRDT 可编辑变量。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("brand_launch");
      const delivery = await agent.runTask(task, {
        useLiveLlm: ctx.mode === "live",
        providerOverride: ctx.provider,
      });
      const snap = agent.crdtBridge.getSnapshot(delivery.projectSnapshotId)!;
      const evidence: Evidence[] = [
        { kind: "spec", label: "场景编排", text: JSON.stringify(snap.spec.scenes.map((s) => ({ id: s.sceneId, comp: s.registryComponent, title: s.title }))) },
        { kind: "verification", label: "L1/L2/L3 校验", text: JSON.stringify(delivery.verificationSummary) },
      ];
      if (delivery.llmTrace?.usedLiveLlm) {
        evidence.push({ kind: "model", label: "LLM 轨迹", text: JSON.stringify(delivery.llmTrace) });
      }
      return {
        checks: [
          check("L1 静态确定性契约通过", 30, true, delivery.verificationSummary.l1Passed, "l1Passed=true", delivery.verificationSummary.l1Passed),
          check("L2 Headless 安全区与非黑屏通过", 30, true, delivery.verificationSummary.l2Passed, "l2Passed=true", delivery.verificationSummary.l2Passed),
          check("生成 3 个连续场景", 20, false, snap.spec.scenes.length === 3, "3 scenes", snap.spec.scenes.length),
          check("暴露完整 CRDT 可编辑变量槽位", 20, false, delivery.editableVars.length >= 5, ">=5 editableVars", delivery.editableVars.length),
        ],
        evidence,
      };
    },
  },
  {
    id: "c2v_data_chart_viz",
    title: "数据可视化图表动效组件路由与渲染",
    category: "data_viz",
    description: "验证数据/图表需求命中 bar_chart_race 组件，且无头浏览器下无越界和运行时报错。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("data_chart", {
        goal: "制作 Q4 性能对比数据图表动效视频，用 bar_chart_race 对比渲染提效",
      });
      const delivery = await agent.runTask(task, {
        useLiveLlm: ctx.mode === "live",
        providerOverride: ctx.provider,
      });
      const snap = agent.crdtBridge.getSnapshot(delivery.projectSnapshotId)!;
      const hasChart = snap.spec.scenes.some((s) => s.registryComponent === "bar_chart_race");
      return {
        checks: [
          check("L1 静态契约通过", 30, true, delivery.verificationSummary.l1Passed, "true", delivery.verificationSummary.l1Passed),
          check("L2 布局检测通过", 30, true, delivery.verificationSummary.l2Passed, "true", delivery.verificationSummary.l2Passed),
          check("命中 bar_chart_race 数据组件", 25, false, hasChart, "bar_chart_race", snap.spec.scenes.map((s) => s.registryComponent)),
          check("HTML 包含确定性柱状图节点", 15, false, snap.rootHtml.includes("bar-fill") || snap.rootHtml.includes("metric-card"), "chart/metric markup", true),
        ],
        evidence: [
          { kind: "spec", label: "选定组件", text: snap.spec.scenes.map((s) => s.registryComponent).join(" -> ") },
        ],
      };
    },
  },
  {
    id: "c2v_dev_cli_terminal",
    title: "开发者 CLI / MCP 工具宣传片",
    category: "product_demo",
    description: "验证开发者工具类目标命中 terminal_code_typing 组件并通过确定性校验。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("cli_demo", {
        goal: "制作 MCP CLI 代码工具发布演示视频，使用 terminal_code_typing 展示命令行",
      });
      const delivery = await agent.runTask(task, {
        useLiveLlm: ctx.mode === "live",
        providerOverride: ctx.provider,
      });
      const snap = agent.crdtBridge.getSnapshot(delivery.projectSnapshotId)!;
      const hasTerm = snap.spec.scenes.some((s) => s.registryComponent === "terminal_code_typing");
      return {
        checks: [
          check("L1 静态契约通过", 35, true, delivery.verificationSummary.l1Passed, "true", delivery.verificationSummary.l1Passed),
          check("L2 布局检测通过", 35, true, delivery.verificationSummary.l2Passed, "true", delivery.verificationSummary.l2Passed),
          check("命中 terminal_code_typing 组件", 30, false, hasTerm, "terminal_code_typing", snap.spec.scenes.map((s) => s.registryComponent)),
        ],
        evidence: [
          { kind: "spec", label: "场景组件", text: snap.spec.scenes.map((s) => s.registryComponent).join(" -> ") },
        ],
      };
    },
  },
  {
    id: "c2v_webgl3d_product",
    title: "3D WebGL 引擎自动路由与确定性渲染",
    category: "engine_3d",
    description: "验证 3D 需求路由至 webgl3d 引擎，生成确定性 3D Canvas 工程并通过 L1/L2 检验。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("webgl3d", {
        engineHint: "auto",
        goal: "制作 3D WebGL 核心架构旋转展示视频",
      });
      const delivery = await agent.runTask(task, {
        useLiveLlm: ctx.mode === "live",
        providerOverride: ctx.provider,
      });
      const snap = agent.crdtBridge.getSnapshot(delivery.projectSnapshotId)!;
      return {
        checks: [
          check("正确路由至 webgl3d 引擎", 35, true, delivery.engineUsed === "webgl3d", "webgl3d", delivery.engineUsed),
          check("L1 静态确定性通过", 30, true, delivery.verificationSummary.l1Passed, "true", delivery.verificationSummary.l1Passed),
          check("L2 Headless 3D 布局检测通过", 25, true, delivery.verificationSummary.l2Passed, "true", delivery.verificationSummary.l2Passed),
          check("产物包含 3D Canvas 节点", 10, false, snap.rootHtml.includes('id="canvas3d"'), "canvas3d present", snap.rootHtml.includes('id="canvas3d"')),
        ],
        evidence: [
          { kind: "spec", label: "引擎路由", text: `engineUsed=${delivery.engineUsed}, snapshotId=${delivery.projectSnapshotId}` },
        ],
      };
    },
  },
  {
    id: "c2v_audio_first_beatsync",
    title: "Audio-First 词级字幕与 120BPM 拍点吸附",
    category: "audio_sync",
    description: "验证音画先行管线生成词级时间戳，并将场景切点对齐到 0.5s（120BPM）节拍网格。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("audio_sync", {
        constraints: { width: 1280, height: 720, fps: 30, durationSec: 6, exportFormats: ["mp4"] },
        audioConfig: { voiceoverText: "第一段开场，第二段数据，第三段行动号召", beatSync: true },
      });
      const delivery = await agent.runTask(task, {
        useLiveLlm: ctx.mode === "live",
        providerOverride: ctx.provider,
      });
      const snap = agent.crdtBridge.getSnapshot(delivery.projectSnapshotId)!;
      const cuts = snap.spec.scenes.map((s) => s.startSec);
      const allOnBeat = cuts.every((c) => Math.abs((c * 2) - Math.round(c * 2)) < 0.001);
      const hasSubtitles = (snap.spec.subtitles?.length ?? 0) >= 3;
      return {
        checks: [
          check("所有场景切点对齐 120BPM (0.5s) 拍点", 40, true, allOnBeat, "multiple of 0.5s", cuts),
          check("生成词级字幕时间戳", 30, false, hasSubtitles, ">=3 word timestamps", snap.spec.subtitles?.length ?? 0),
          check("字幕层挂载到确定性 HTML", 30, false, snap.rootHtml.includes('id="subtitle-bar"'), "subtitle-bar", true),
        ],
        evidence: [
          { kind: "spec", label: "切点与字幕", text: JSON.stringify({ cuts, subtitleCount: snap.spec.subtitles?.length ?? 0 }) },
        ],
      };
    },
  },
  {
    id: "c2v_crdt_catchup_no_overwrite",
    title: "CRDT 画布人工精修与 Agent 二改 Catch-up 不覆盖",
    category: "crdt_collab",
    description: "验证用户在 CRDT 画布修改主标题与品牌色后，Agent 执行二改迭代不会覆盖人工修改。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const t1 = baseTask("crdt_1", { targetNodeId: "node_crdt_shared" });
      await agent.runTask(t1, { useLiveLlm: false, skipBrowserVerify: true });

      agent.patchCanvasVars(t1.taskId, {
        headline: "人工锁定标题_V9",
        accentColor: "#10B981",
      });

      const t2 = baseTask("crdt_2", {
        targetNodeId: "node_crdt_shared",
        mode: "iterate",
        reasoningTier: "fast",
        goal: "把节奏调紧凑一点，不要改我的标题和配色",
      });
      const d2 = await agent.runTask(t2, {
        useLiveLlm: ctx.mode === "live",
        providerOverride: ctx.provider,
        skipBrowserVerify: true,
      });

      const headline = d2.editableVars.find((v) => v.key === "headline")?.value;
      const accent = d2.editableVars.find((v) => v.key === "accentColor")?.value;
      return {
        checks: [
          check("人工修改的主标题未被覆盖", 50, true, headline === "人工锁定标题_V9", "人工锁定标题_V9", headline),
          check("人工修改的品牌色未被覆盖", 50, true, accent === "#10B981", "#10B981", accent),
        ],
        evidence: [
          { kind: "crdt", label: "二改后变量", text: JSON.stringify({ headline, accent }) },
        ],
      };
    },
  },
  {
    id: "c2v_determinism_self_heal",
    title: "非确定性代码拦截（L1 硬门禁）与自愈修复",
    category: "self_healing",
    description: "验证 L1 静态检查能拦截 Date.now/Math.random/setTimeout/fetch，且修复函数能还原为合法确定性工程。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("self_heal");
      const assembled = agent.contextAdapter.assemble(task);
      const audio = await agent.audioPipeline.prepare(task.audioConfig, 6);
      const spec = agent.specPlanner.plan(assembled, audio);
      const cleanSnap = agent.codegen.generate(spec);

      const brokenSnap = {
        ...cleanSnap,
        rootHtml: cleanSnap.rootHtml + "<script>setTimeout(()=>fetch('/x'),10);const r=Date.now()+Math.random();</script>",
      };
      const brokenReport = await agent.verifier.verify(brokenSnap, { skipBrowser: true });
      const codes = brokenReport.issues.map((i) => i.code);
      const repairedSnap = agent.codegen.repair(brokenSnap, brokenReport, 1);
      const repairedReport = await agent.verifier.verify(repairedSnap, { skipBrowser: true });

      return {
        checks: [
          check("拦截 Date.now 与 Math.random", 30, true, codes.includes("FORBIDDEN_DATE_NOW") && codes.includes("FORBIDDEN_MATH_RANDOM"), "both caught", codes),
          check("拦截 setTimeout 与 fetch", 30, true, codes.includes("FORBIDDEN_TIMER") && codes.includes("FORBIDDEN_NETWORK_FETCH"), "both caught", codes),
          check("自愈修复后 L1 校验通过", 40, true, repairedReport.l1Passed, "l1Passed=true", repairedReport.l1Passed),
        ],
        evidence: [
          { kind: "verification", label: "拦截错误码", text: codes.join(", ") },
        ],
      };
    },
  },
  {
    id: "c2v_security_tenant_acl_credit",
    title: "多租户资产越权拦截与 Credit 失败全额退款",
    category: "governance",
    description: "验证跨租户访问资产被 M1 拒绝、状态机转入 FAILED 且预冻结 Credit 全额退还。",
    async run(ctx) {
      const agent = new CodingToVideoSubAgent(undefined, ctx.provider);
      const task = baseTask("acl", { tenantId: "t_evil_tenant", assetRefs: ["asset_brand_lovart"] });
      let denied = false;
      try {
        await agent.runTask(task, { useLiveLlm: false, skipBrowserVerify: true });
      } catch (e) {
        denied = String(e).includes("PERMISSION_DENIED");
      }
      const session = agent.getSession(task.taskId);
      const credit = session ? agent.creditLedger.getRecord(session.freezeId) : undefined;

      return {
        checks: [
          check("跨租户资产访问抛出 PERMISSION_DENIED", 40, true, denied, "PERMISSION_DENIED", denied),
          check("任务状态机正确收敛为 FAILED", 30, true, session?.fsm.state === "FAILED", "FAILED", session?.fsm.state),
          check("预冻结 Credit 全额退还", 30, true, credit?.status === "REFUNDED" && credit.refundedCredits === credit.frozenCredits, "REFUNDED", credit),
        ],
        evidence: [
          { kind: "verification", label: "治理记录", text: JSON.stringify({ denied, state: session?.fsm.state, credit }) },
        ],
      };
    },
  },
];

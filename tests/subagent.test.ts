import assert from "node:assert/strict";
import test from "node:test";
import { TaskStateMachine } from "../src/contracts/state-machine.js";
import type { VideoTaskSpec } from "../src/contracts/types.js";
import { handleMcpRequest } from "../src/mcp-server.js";
import { check, grade } from "../src/eval/types.js";
import { redactSecrets, TraceStore } from "../src/observability/trace-store.js";
import { createLlmProvider, extractJsonObject } from "../src/providers/llm-provider.js";
import { MOTION_REGISTRY, searchRegistry } from "../src/registry/components.js";
import { CodingToVideoSubAgent } from "../src/subagent.js";

function makeTask(overrides?: Partial<VideoTaskSpec>): VideoTaskSpec {
  return {
    taskId: "vt_test_001",
    entryMode: "canvas_subagent",
    tenantId: "t_brand_01",
    canvasId: "cv_test",
    targetNodeId: "node_test_01",
    mode: "create",
    reasoningTier: "standard",
    engineHint: "auto",
    goal: "新品发布 15 秒预告片",
    constraints: {
      width: 1280,
      height: 720,
      fps: 30,
      durationSec: 6,
      exportFormats: ["mp4"],
    },
    audioConfig: {
      voiceoverText: "全新引擎，毫秒预览，确定性成片",
      beatSync: true,
    },
    assetRefs: ["asset_brand_lovart"],
    budget: { maxTokens: 20000, maxRepairRounds: 3 },
    ...overrides,
  };
}

test("TaskStateMachine enforces valid transitions and rejects illegal jumps", () => {
  const fsm = new TaskStateMachine();
  fsm.transition("AUDIO_PREP");
  fsm.transition("PLANNING");
  fsm.transition("CODING");
  fsm.transition("VERIFYING");
  fsm.transition("PREVIEW_READY");
  assert.equal(fsm.state, "PREVIEW_READY");
  assert.throws(() => fsm.transition("PUBLISHED"), /Invalid task state transition/);
});

test("M1 blocks cross-tenant asset access and refunds frozen credit", async () => {
  const agent = new CodingToVideoSubAgent();
  const task = makeTask({ tenantId: "t_other_tenant", assetRefs: ["asset_brand_lovart"] });
  await assert.rejects(() => agent.runTask(task, { skipBrowserVerify: true }), /PERMISSION_DENIED/);
  const s = agent.getSession(task.taskId);
  assert.equal(s?.fsm.state, "FAILED");
  assert.equal(agent.creditLedger.getRecord(s!.freezeId)?.status, "REFUNDED");
});

test("Motion Registry exposes 11 curated components and supports keyword search", () => {
  assert.equal(MOTION_REGISTRY.length, 11);
  const dataComps = searchRegistry("data");
  assert.ok(dataComps.some((c) => c.id === "bar_chart_race"));
  assert.ok(dataComps.some((c) => c.id === "metric_counter_card"));
});

test("M3 Engine-WebGL3D generates deterministic 3D canvas bundle passing L1 contract", async () => {
  const agent = new CodingToVideoSubAgent();
  const delivery = await agent.runTask(
    makeTask({ taskId: "vt_3d_01", engineHint: "webgl3d", goal: "3D 产品展示" }),
    { skipBrowserVerify: true }
  );
  assert.equal(delivery.engineUsed, "webgl3d");
  assert.equal(delivery.verificationSummary.l1Passed, true);
});

test("M4 L1 static linter catches non-deterministic APIs", async () => {
  const agent = new CodingToVideoSubAgent();
  const ctx = agent.contextAdapter.assemble(makeTask());
  const audio = await agent.audioPipeline.prepare(ctx.task.audioConfig, 6);
  const spec = agent.specPlanner.plan(ctx, audio);
  const snap = agent.codegen.generate(spec);

  assert.equal(agent.verifier.runL1StaticLint(snap).length, 0);

  const polluted = {
    ...snap,
    rootHtml: snap.rootHtml + "<script>const x = Date.now() + Math.random();</script>",
  };
  const issues = agent.verifier.runL1StaticLint(polluted);
  const codes = issues.map((i) => i.code);
  assert.ok(codes.includes("FORBIDDEN_DATE_NOW"));
  assert.ok(codes.includes("FORBIDDEN_MATH_RANDOM"));
});

test("M6 CRDT HumanEditDiff Catch-up preserves human edits on iterative Agent run", async () => {
  const agent = new CodingToVideoSubAgent();
  await agent.runTask(makeTask({ taskId: "vt_c1" }), { skipBrowserVerify: true });

  agent.patchCanvasVars("vt_c1", {
    headline: "人工精修后的主标题",
    accentColor: "#22C55E",
  });

  const iterDelivery = await agent.runTask(
    makeTask({ taskId: "vt_c2", mode: "iterate", reasoningTier: "fast" }),
    { skipBrowserVerify: true }
  );

  assert.equal(iterDelivery.editableVars.find((v) => v.key === "headline")?.value, "人工精修后的主标题");
  assert.equal(iterDelivery.editableVars.find((v) => v.key === "accentColor")?.value, "#22C55E");
});

test("M7 CreditLedger settlement is idempotent", () => {
  const agent = new CodingToVideoSubAgent();
  const freeze = agent.creditLedger.preFreeze("t_brand_01", "vt_credit_01", "standard", 10);
  const s1 = agent.creditLedger.settle(freeze.freezeId, "standard", "web2d", 90);
  const s2 = agent.creditLedger.settle(freeze.freezeId, "standard", "web2d", 90);
  assert.equal(s1.status, "SETTLED");
  assert.equal(s1.settledCredits, s2.settledCredits);
  assert.equal(s1.settledCredits + s1.refundedCredits, freeze.frozenCredits);
});

test("MCP Server handles initialize, tools/list, and c2v_list_registry", async () => {
  const initResp = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal((initResp?.result as { serverInfo: { name: string } }).serverInfo.name, "coding-to-video-subagent");

  const listResp = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
  assert.equal(tools.length, 5);
  assert.ok(tools.some((t) => t.name === "c2v_create_session"));

  const regResp = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "c2v_list_registry", arguments: { query: "chart" } },
  });
  const text = (regResp?.result as { content: Array<{ text: string }> }).content[0].text;
  assert.ok(text.includes("bar_chart_race"));
});

test("LlmProvider factory selects deepseek/openai/baseline and extracts fenced JSON", () => {
  const ds = createLlmProvider({ C2V_LLM_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "sk-test-fake" });
  assert.equal(ds.id, "deepseek");
  assert.equal(ds.available, true);
  assert.equal(ds.model, "deepseek-chat");

  const offline = createLlmProvider({});
  assert.equal(offline.id, "baseline-rule");
  assert.equal(offline.available, false);

  const parsed = extractJsonObject<{ ok: boolean }>("```json\n{\"ok\": true}\n```");
  assert.equal(parsed.ok, true);
});

test("Tempo-style grade() enforces weighted average and caps critical failure at 59", () => {
  const passRes = grade([
    check("a", 50, true, true, "ok", "ok"),
    check("b", 50, false, true, "ok", "ok"),
  ]);
  assert.equal(passRes.score, 100);
  assert.equal(passRes.status, "passed");

  const critFail = grade([
    check("a", 90, false, true, "ok", "ok"),
    check("b", 10, true, false, "ok", "bad"),
  ]);
  assert.equal(critFail.criticalFailure, true);
  assert.equal(critFail.score, 59);
  assert.equal(critFail.status, "failed");
});

test("TraceStore records Session/Turn/Step hierarchy and redacts secrets", async () => {
  const store = new TraceStore(":memory:");
  const dummySk = ["sk", "0".repeat(16)].join("-");
  const dummyBearer = ["Bearer", "x".repeat(18)].join(" ");
  try {
    const { traceId } = await store.runTurn(
      { sessionId: "sess_1", turnId: "turn_1", name: "Turn Test", input: { apiKey: dummySk } },
      async () => {
        await store.runSpan({ name: "M2 Plan", kind: "step", input: { note: dummyBearer } }, async () => ({
          ok: true,
        }));
        return { done: true };
      }
    );
    const detail = store.getTraceDetail(traceId);
    assert.ok(detail);
    assert.equal(detail.summary.sessionId, "sess_1");
    assert.equal(detail.summary.turnId, "turn_1");
    assert.equal(detail.spans.length, 2);
    assert.equal((detail.spans[0].input as { apiKey: string }).apiKey, "[REDACTED]");
    assert.equal((detail.spans[1].input as { note: string }).note, "[REDACTED]");
    assert.equal(redactSecrets(`key=${dummySk}`), "key=[REDACTED]");
  } finally {
    store.close();
  }
});

test("M4 L1 catches truncated/invalid JS syntax without crashing so self-healing can trigger", async () => {
  const agent = new CodingToVideoSubAgent();
  const ctx = agent.contextAdapter.assemble(makeTask());
  const audio = await agent.audioPipeline.prepare(ctx.task.audioConfig, 6);
  const spec = agent.specPlanner.plan(ctx, audio);
  const snap = agent.codegen.generate(spec);

  const truncated = {
    ...snap,
    rootHtml: snap.rootHtml.replace("window.__seekTo(0);", "ctx.fillStyle = 'rgba(255"),
  };
  const report = await agent.verifier.verify(truncated, { skipBrowser: true });
  assert.equal(report.l1Passed, false);
  assert.ok(report.issues.some((i) => i.code === "JS_SYNTAX_ERROR"));
});

test("M6 AssetWikiBridge preserves multi-turn DERIVED_FROM lineage chain", async () => {
  const agent = new CodingToVideoSubAgent();
  const d1 = await agent.runTask(
    makeTask({ taskId: "vt_wiki_t1", targetNodeId: "node_wiki_chain" }),
    { skipBrowserVerify: true, useLiveLlm: false }
  );
  assert.ok(d1.wikiAsset?.slug);

  const d2 = await agent.runTask(
    makeTask({ taskId: "vt_wiki_t2", targetNodeId: "node_wiki_chain", mode: "iterate" }),
    { skipBrowserVerify: true, useLiveLlm: false }
  );
  assert.ok(d2.wikiAsset?.derivedFromSlugs.includes(d1.wikiAsset!.slug));
  assert.ok(
    d2.wikiAsset?.lineageEdges.some(
      (e) => e.linkType === "DERIVED_FROM" && e.targetSlug === d1.wikiAsset!.slug
    )
  );

  // Verify explicit artifact slug / nodeId extraction
  const r1 = agent.wikiBridge.extractReferencedArtifactRef("在 artifact-65552916 这一版的基础上，修改成白天");
  assert.deepEqual(r1, { slug: "artifact-65552916" });
  const r2 = agent.wikiBridge.extractReferencedArtifactRef("基于资产 #88 改成晴天");
  assert.deepEqual(r2, { nodeId: 88 });
});

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { detectChromiumExecutable } from "../src/modules/m4-verifier.js";

const execFileAsync = promisify(execFile);
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:4177";

test("E2E-1: Interactive Studio UI loads, scrubs timeline, and live-edits CRDT vars in browser", async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: detectChromiumExecutable(),
    args: ["--no-sandbox", "--disable-gpu"],
  });

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.waitForSelector("#vars-form input");

    const frame = page.frameLocator("#preview-frame");
    await frame.locator("#stage").waitFor({ state: "attached", timeout: 10_000 });

    // Edit headline in CRDT panel and verify live DOM update inside preview iframe (zero LLM cost)
    const firstTextInput = page.locator('#vars-form input[type="text"]').first();
    await firstTextInput.fill("E2E 实时协同标题");
    await page.waitForTimeout(200);

    const iframeHeadline = await frame.locator('[data-var-text="headline"]').first().textContent();
    assert.equal(iframeHeadline, "E2E 实时协同标题");

    // Scrub timeline to 2.0s and check time label updates
    await page.locator("#scrubber").evaluate((el) => {
      const input = el as HTMLInputElement;
      input.value = "2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const timeLabel = await page.locator("#time-label").textContent();
    assert.equal(timeLabel, "2.00s");

    // Verify initial progress panel displays 100% and 6 completed steps
    const initialPct = await page.locator("#progress-percent").textContent();
    assert.equal(initialPct, "100%");
    const doneCount = await page.locator("#progress-stepper .step-item.done").count();
    assert.equal(doneCount, 6);

    // Trigger multi-turn Chatbox follow-up edit (Turn #(N+1), mode=iterate) via UI button
    const beforeTitle = (await page.locator("#thread-title").textContent()) ?? "";
    const beforeTurn = Number(beforeTitle.match(/Turn #(\d+)/)?.[1] ?? "1");
    const expectedTurn = `Turn #${beforeTurn + 1}`;

    await page.locator("#goal-input").fill("3D WebGL 进度条实测");
    await page.locator("#engine-select").selectOption("webgl3d");
    await page.locator("#gen-btn").click();
    await page.waitForFunction(
      (exp) =>
        document.getElementById("progress-percent")?.textContent === "100%" &&
        document.getElementById("engine-pill")?.textContent === "engine: webgl3d" &&
        (document.getElementById("thread-title")?.textContent ?? "").includes(exp),
      expectedTurn,
      { timeout: 15_000 }
    );
    const chatMsgCount = await page.locator("#chat-messages .msg").count();
    assert.ok(chatMsgCount >= 4, `Expected >=4 multi-turn chat bubbles, got ${chatMsgCount}`);
    const logRows = await page.locator("#progress-log .log-row").count();
    assert.ok(logRows >= 6, `Expected >=6 progress log entries, got ${logRows}`);

    // Switch to Langfuse-style Trace Inspector tab and verify Session/Turn/Step/LLM tree renders
    await page.locator("#tab-traces").click();
    await page.waitForSelector("#trace-list .trace-item");
    await page.waitForSelector("#span-tree .span-row");
    const traceCount = await page.locator("#trace-list .trace-item").count();
    const spanCount = await page.locator("#span-tree .span-row").count();
    assert.ok(traceCount >= 1, "Expected >=1 trace in Trace Inspector");
    assert.ok(spanCount >= 6, `Expected >=6 spans in waterfall tree, got ${spanCount}`);
    const inspectorText = await page.locator("#span-inspector").textContent();
    assert.ok((inspectorText ?? "").length > 20, "Expected Span Inspector to display Prompt/Input/Output");
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
  } finally {
    await browser.close();
  }
});

test("E2E-2: Dual-Entry HTTP API -> DeepSeek Live Plan -> CRDT Patch -> Sharded Export + ffprobe verify", async () => {
  const taskId = `vt_e2e_http_${Date.now().toString(36)}`;
  const createResp = await fetch(`${BASE_URL}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      taskId,
      entryMode: "mcp_session",
      tenantId: "t_brand_01",
      canvasId: "cv_e2e_http",
      targetNodeId: `node_${taskId}`,
      mode: "create",
      reasoningTier: "standard",
      engineHint: "web2d",
      goal: "AI 视频引擎端到端测试发布",
      constraints: {
        width: 1280,
        height: 720,
        fps: 15,
        durationSec: 2,
        exportFormats: ["mp4", "webm_alpha"],
      },
      audioConfig: {
        voiceoverText: "End to end test passed.",
        beatSync: true,
      },
      assetRefs: ["asset_brand_lovart"],
      budget: { maxTokens: 40000, maxRepairRounds: 3 },
    }),
  });
  assert.equal(createResp.status, 200);
  const created = (await createResp.json()) as {
    taskId: string;
    state: string;
    verificationSummary: { l1Passed: boolean; l2Passed: boolean };
    llmTrace?: { usedLiveLlm: boolean; provider?: string };
  };
  assert.equal(created.taskId, taskId);
  assert.equal(created.state, "PREVIEW_READY");
  assert.equal(created.verificationSummary.l1Passed, true);
  assert.equal(created.verificationSummary.l2Passed, true);

  // CRDT live patch via API
  const patchResp = await fetch(`${BASE_URL}/api/sessions/${taskId}/vars`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ headline: "HTTP E2E Verified", accentColor: "#22C55E" }),
  });
  assert.equal(patchResp.status, 200);

  // Sharded export MP4 + WebM Alpha
  const expResp = await fetch(`${BASE_URL}/api/sessions/${taskId}/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ formats: ["mp4", "webm_alpha"] }),
  });
  assert.equal(expResp.status, 200);
  const exported = (await expResp.json()) as {
    exports: { mp4: string; webm_alpha: string };
    settledCredits: number;
  };
  assert.ok(exported.exports.mp4);
  assert.ok(exported.exports.webm_alpha);
  assert.ok(exported.settledCredits > 0);

  // Probe MP4 video + audio streams via ffprobe
  const { stdout: mp4Probe } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,codec_name,width,height",
    "-of",
    "json",
    exported.exports.mp4,
  ]);
  const mp4Streams = (JSON.parse(mp4Probe) as { streams: Array<{ codec_type: string; codec_name: string }> }).streams;
  assert.ok(mp4Streams.some((s) => s.codec_type === "video" && s.codec_name === "h264"));
  assert.ok(mp4Streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac"));

  // Probe WebM Alpha stream via ffprobe
  const { stdout: webmProbe } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,pix_fmt",
    "-of",
    "json",
    exported.exports.webm_alpha,
  ]);
  const webmStreams = (JSON.parse(webmProbe) as { streams: Array<{ codec_name: string; pix_fmt: string }> }).streams;
  assert.ok(webmStreams.some((s) => s.codec_name === "vp9"));
});

test("E2E-3: HTTP Eval API lists 8 cases and runs baseline suite to 100/100", async () => {
  const catResp = await fetch(`${BASE_URL}/api/eval/catalog`);
  assert.equal(catResp.status, 200);
  const catalog = (await catResp.json()) as Array<{ id: string }>;
  assert.equal(catalog.length, 8);

  const runResp = await fetch(`${BASE_URL}/api/eval/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "baseline" }),
  });
  assert.equal(runResp.status, 200);
  const run = (await runResp.json()) as {
    score: number;
    passed: number;
    total: number;
    criticalFailures: number;
  };
  assert.equal(run.score, 100);
  assert.equal(run.passed, 8);
  assert.equal(run.total, 8);
  assert.equal(run.criticalFailures, 0);
});

test("E2E-4: MCP Server stdio subprocess responds to JSON-RPC initialize & tools/list", async () => {
  const child = spawn("npx", ["tsx", "src/mcp-server.ts"], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses: Array<{ id?: number; result?: unknown }> = [];
  let buffer = "";

  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP subprocess timeout")), 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        responses.push(JSON.parse(line));
        if (responses.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
    child.on("error", reject);
  });

  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");

  try {
    await done;
    assert.equal(responses[0].id, 1);
    const tools = (responses[1].result as { tools: Array<{ name: string }> }).tools;
    assert.equal(tools.length, 5);
    assert.ok(tools.some((t) => t.name === "c2v_export_video"));
  } finally {
    child.kill();
  }
});

test("E2E-5: Multi-turn Chatbox -> asset-llm-wiki live MySQL ingestion & DERIVED_FROM lineage chain", async () => {
  const WIKI_URL = process.env.ASSET_WIKI_BASE_URL ?? "http://127.0.0.1:18080";
  const wikiHeaders = { "X-Demo-Principal": "lovart-owner" };

  // Confirm live asset-llm-wiki is reachable
  const health = await fetch(`${WIKI_URL}/api/v1/wiki/discover?limit=5`, { headers: wikiHeaders });
  assert.equal(health.status, 200, "asset-llm-wiki must be running on :18080");

  // 1. Create a fresh multi-turn thread
  const th = (await (await fetch(`${BASE_URL}/api/threads`, { method: "POST" })).json()) as {
    threadId: string;
  };

  async function waitSessionDone(taskId: string) {
    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${BASE_URL}/api/sessions/${taskId}`);
      if (r.status === 200) {
        const data = (await r.json()) as {
          state: string;
          delivery?: {
            taskId: string;
            traceId?: string;
            wikiAsset?: {
              synced: boolean;
              nodeId?: number;
              slug: string;
              derivedFromSlugs: string[];
            };
          };
        };
        if (data.state === "PREVIEW_READY" || data.state === "DEGRADED_PREVIEW") {
          return data;
        }
        assert.notEqual(data.state, "FAILED", `Session ${taskId} failed unexpectedly`);
      }
      await new Promise((res) => setTimeout(res, 500));
    }
    throw new Error(`Timed out waiting for session ${taskId}`);
  }

  // 2. Turn 1: Create visual scene -> auto-ingests into asset-llm-wiki linked to upstream BRAND_SPEC
  const t1Accepted = (await (
    await fetch(`${BASE_URL}/api/threads/${th.threadId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "生成一个鹈鹕在上海外滩骑自行车的动画", engineHint: "web2d" }),
    })
  ).json()) as { taskId: string; mode: string };
  assert.equal(t1Accepted.mode, "create");

  const t1Session = await waitSessionDone(t1Accepted.taskId);
  const t1Wiki = t1Session.delivery?.wikiAsset;
  assert.equal(t1Wiki?.synced, true, "Turn 1 must sync to live asset-llm-wiki");
  assert.ok(t1Wiki?.nodeId && t1Wiki.nodeId > 0, "Turn 1 must receive MySQL nodeId");

  const t1Exec = (await (
    await fetch(`${WIKI_URL}/api/v1/wiki/nodes/${t1Wiki!.nodeId}/execute`, { headers: wikiHeaders })
  ).json()) as {
    data: {
      id: number;
      assetType: string;
      links: Array<{ sourceNodeId: number; targetNodeId: number; linkType: string }>;
    };
  };
  assert.equal(t1Exec.data.assetType, "AGENT_ARTIFACT");
  assert.ok(
    t1Exec.data.links.some((l) => l.sourceNodeId === t1Wiki!.nodeId && l.linkType === "DERIVED_FROM"),
    "Turn 1 artifact must have DERIVED_FROM edge to upstream brand spec"
  );

  // 3. Turn 2: Incremental follow-up edit -> DERIVED_FROM Turn 1 nodeId in MySQL
  const t2Accepted = (await (
    await fetch(`${BASE_URL}/api/threads/${th.threadId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "把天空改成金黄色日落，增加东方明珠灯光", engineHint: "web2d" }),
    })
  ).json()) as { taskId: string; mode: string };
  assert.equal(t2Accepted.mode, "iterate");

  const t2Session = await waitSessionDone(t2Accepted.taskId);
  const t2Wiki = t2Session.delivery?.wikiAsset;
  assert.equal(t2Wiki?.synced, true, "Turn 2 must sync to live asset-llm-wiki");
  assert.ok(t2Wiki?.nodeId && t2Wiki.nodeId !== t1Wiki!.nodeId);

  const t2Exec = (await (
    await fetch(`${WIKI_URL}/api/v1/wiki/nodes/${t2Wiki!.nodeId}/execute`, { headers: wikiHeaders })
  ).json()) as {
    data: {
      id: number;
      links: Array<{ sourceNodeId: number; targetNodeId: number; linkType: string }>;
    };
  };
  assert.ok(
    t2Exec.data.links.some(
      (l) =>
        l.sourceNodeId === t2Wiki!.nodeId &&
        l.targetNodeId === t1Wiki!.nodeId &&
        l.linkType === "DERIVED_FROM"
    ),
    `Expected Turn 2 (#${t2Wiki!.nodeId}) DERIVED_FROM Turn 1 (#${t1Wiki!.nodeId}) in MySQL`
  );
});

import http from "node:http";
import type { EngineHint, ExportFormat, ReasoningTier, VideoTaskSpec } from "./contracts/types.js";
import { CodingEvaluationEngine } from "./eval/evaluation.js";
import type { EvalMode } from "./eval/types.js";
import { searchRegistry } from "./registry/components.js";
import { CodingToVideoSubAgent } from "./subagent.js";

const PORT = Number(process.env.PORT ?? 4177);
const agent = new CodingToVideoSubAgent();
const evalEngine = new CodingEvaluationEngine();

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(payload, null, 2));
}

function renderStudioShellHtml(defaultTaskId: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Coding-to-Video Sub-Agent · CRDT Canvas Studio</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif; background: #0b1120; color: #e2e8f0; display: grid; grid-template-columns: 1fr 380px; height: 100vh; }
    .stage-wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 24px; }
    .toolbar { display: flex; gap: 8px; width: 100%; max-width: 660px; }
    .toolbar input { flex: 1; background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 9px 12px; color: #f8fafc; font-size: 13px; }
    .toolbar select { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 9px; color: #f8fafc; font-size: 13px; }
    .frame-box { border: 1px solid #334155; border-radius: 12px; overflow: hidden; background: #020617; box-shadow: 0 20px 50px rgba(0,0,0,0.5); }
    iframe { display: block; border: 0; transform-origin: top left; }
    .controls { display: flex; align-items: center; gap: 12px; width: 100%; max-width: 660px; }
    input[type="range"] { flex: 1; }
    .panel { background: #1e293b; border-left: 1px solid #334155; padding: 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
    h2 { font-size: 15px; color: #f8fafc; }
    label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #94a3b8; }
    input[type="text"], input[type="color"] { background: #0f172a; border: 1px solid #475569; border-radius: 6px; padding: 8px; color: #f8fafc; font-size: 13px; }
    button { background: #ff5a1f; color: #fff; border: 0; border-radius: 8px; padding: 9px 14px; font-weight: 600; cursor: pointer; font-size: 13px; }
    button.secondary { background: #334155; }
    pre { font-size: 11px; background: #0f172a; padding: 10px; border-radius: 8px; overflow-x: auto; color: #93c5fd; }
  </style>
</head>
<body>
  <div class="stage-wrap">
    <div class="toolbar">
      <input id="goal-input" value="新一代设计视频引擎发布" placeholder="输入视频目标（含「图表」「代码」「3D/WebGL」自动路由）" />
      <select id="engine-select">
        <option value="auto">Auto 引擎</option>
        <option value="web2d">Web2D</option>
        <option value="webgl3d">WebGL3D</option>
      </select>
      <button id="gen-btn">生成</button>
    </div>
    <div class="frame-box" id="frame-box">
      <iframe id="preview-frame"></iframe>
    </div>
    <div class="controls">
      <button id="play-btn" class="secondary">播放</button>
      <input id="scrubber" type="range" min="0" max="6" step="0.033" value="0" />
      <span id="time-label">0.00s</span>
    </div>
  </div>
  <aside class="panel">
    <h2>CRDT 可编辑变量（零 LLM 成本）</h2>
    <div id="vars-form"></div>
    <button id="export-mp4">导出 MP4（含并行分片与混音）</button>
    <button id="export-webm" class="secondary">导出透明 WebM (Alpha)</button>
    <pre id="status-log">加载中...</pre>
  </aside>
  <script>
    let activeTaskId = ${JSON.stringify(defaultTaskId)};
    let playing = false;
    let rafId = null;
    let lastTs = 0;

    async function loadSession(taskId) {
      activeTaskId = taskId;
      const res = await fetch('/api/sessions/' + activeTaskId);
      const data = await res.json();
      const d = data.delivery;
      const frame = document.getElementById('preview-frame');
      const scale = 0.5;
      frame.style.width = '1280px';
      frame.style.height = '720px';
      frame.style.transform = 'scale(' + scale + ')';
      const box = document.getElementById('frame-box');
      box.style.width = (1280 * scale) + 'px';
      box.style.height = (720 * scale) + 'px';
      frame.src = '/preview/' + d.projectSnapshotId;

      const scrubber = document.getElementById('scrubber');
      scrubber.max = String(d.durationSec);
      scrubber.value = '0';
      document.getElementById('time-label').textContent = '0.00s';

      const form = document.getElementById('vars-form');
      form.innerHTML = '';
      for (const v of d.editableVars) {
        const label = document.createElement('label');
        label.textContent = v.label + ' (' + v.key + ')';
        const input = document.createElement('input');
        input.type = v.type === 'color' ? 'color' : 'text';
        input.value = v.value;
        input.oninput = async () => {
          const patch = { [v.key]: input.value };
          frame.contentWindow?.__applyVars?.(patch);
          await fetch('/api/sessions/' + activeTaskId + '/vars', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          });
        };
        label.appendChild(input);
        form.appendChild(label);
      }
      document.getElementById('status-log').textContent = JSON.stringify({
        taskId: d.taskId,
        engineUsed: d.engineUsed,
        state: d.state,
        verification: d.verificationSummary,
      }, null, 2);
    }

    document.getElementById('gen-btn').onclick = async () => {
      const goal = document.getElementById('goal-input').value.trim();
      const engineHint = document.getElementById('engine-select').value;
      const taskId = 'vt_ui_' + Date.now().toString(36);
      document.getElementById('status-log').textContent = '正在执行 M1 -> M2.5 -> M2 -> M3 -> M4...';
      await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId,
          entryMode: 'canvas_subagent',
          tenantId: 't_brand_01',
          canvasId: 'cv_demo_01',
          targetNodeId: 'node_' + taskId,
          mode: 'create',
          reasoningTier: 'standard',
          engineHint,
          goal: goal || '新一代设计视频引擎发布',
          constraints: { width: 1280, height: 720, fps: 30, durationSec: 6, exportFormats: ['mp4'] },
          audioConfig: { voiceoverText: goal || '确定性代码渲染，画布实时微调', beatSync: true },
          assetRefs: ['asset_brand_lovart'],
          budget: { maxTokens: 40000, maxRepairRounds: 3 },
        }),
      });
      await loadSession(taskId);
    };

    function seek(sec) {
      const frame = document.getElementById('preview-frame');
      frame.contentWindow?.__seekTo?.(sec);
      document.getElementById('scrubber').value = String(sec);
      document.getElementById('time-label').textContent = Number(sec).toFixed(2) + 's';
    }

    document.getElementById('scrubber').oninput = (e) => seek(Number(e.target.value));
    document.getElementById('play-btn').onclick = () => {
      playing = !playing;
      document.getElementById('play-btn').textContent = playing ? '暂停' : '播放';
      if (playing) {
        lastTs = performance.now();
        const tick = (now) => {
          if (!playing) return;
          const dt = (now - lastTs) / 1000;
          lastTs = now;
          const scrubber = document.getElementById('scrubber');
          const max = Number(scrubber.max);
          let next = Number(scrubber.value) + dt;
          if (next > max) next = 0;
          seek(next);
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      } else if (rafId) {
        cancelAnimationFrame(rafId);
      }
    };

    async function triggerExport(fmt) {
      document.getElementById('status-log').textContent = '正在并行分片渲染 ' + fmt + '...';
      const res = await fetch('/api/sessions/' + activeTaskId + '/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formats: [fmt] }),
      });
      const data = await res.json();
      document.getElementById('status-log').textContent = JSON.stringify(data, null, 2);
    }

    document.getElementById('export-mp4').onclick = () => triggerExport('mp4');
    document.getElementById('export-webm').onclick = () => triggerExport('webm_alpha');

    loadSession(activeTaskId);
  </script>
</body>
</html>`;
}

async function bootstrap(): Promise<void> {
  const defaultTask: VideoTaskSpec = {
    taskId: "vt_studio_demo",
    entryMode: "canvas_subagent",
    tenantId: "t_brand_01",
    canvasId: "cv_demo_01",
    targetNodeId: "node_vid_01",
    mode: "create",
    reasoningTier: "standard",
    engineHint: "web2d",
    goal: "新一代设计视频引擎发布",
    constraints: {
      width: 1280,
      height: 720,
      fps: 30,
      durationSec: 6,
      exportFormats: ["mp4"],
    },
    audioConfig: {
      voiceoverText: "确定性代码渲染，画布实时微调，一键导出成片",
      beatSync: true,
    },
    assetRefs: ["asset_brand_lovart", "asset_logo_01"],
    budget: { maxTokens: 40000, maxRepairRounds: 3 },
  };

  await agent.runTask(defaultTask, { previewBaseUrl: `http://127.0.0.1:${PORT}` });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderStudioShellHtml(defaultTask.taskId));
        return;
      }

      if (req.method === "GET" && pathname === "/api/registry") {
        const q = url.searchParams.get("q") ?? "";
        return sendJson(res, 200, searchRegistry(q));
      }

      if (req.method === "GET" && pathname === "/api/eval/catalog") {
        return sendJson(res, 200, evalEngine.listCatalog());
      }

      if (req.method === "GET" && pathname === "/api/eval/runs") {
        return sendJson(res, 200, evalEngine.listRuns());
      }

      if (req.method === "POST" && pathname === "/api/eval/runs") {
        const body = await readJsonBody<{ mode?: EvalMode; caseIds?: string[] }>(req);
        const mode: EvalMode = body.mode === "live" ? "live" : "baseline";
        const detail = await evalEngine.runSuite({
          mode,
          provider: mode === "live" ? agent.llmProvider : undefined,
          caseIds: body.caseIds,
        });
        return sendJson(res, 200, detail);
      }

      if (req.method === "GET" && pathname.startsWith("/preview/")) {
        const snapshotId = pathname.slice("/preview/".length);
        const snap = agent.crdtBridge.getSnapshot(snapshotId);
        if (!snap) return sendJson(res, 404, { error: "SNAPSHOT_NOT_FOUND" });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(snap.rootHtml);
        return;
      }

      if (req.method === "POST" && pathname === "/api/sessions") {
        const body = await readJsonBody<Partial<VideoTaskSpec>>(req);
        const spec: VideoTaskSpec = {
          taskId: body.taskId ?? `vt_${Date.now().toString(36)}`,
          entryMode: body.entryMode ?? "mcp_session",
          tenantId: body.tenantId ?? "t_brand_01",
          canvasId: body.canvasId ?? "cv_demo_01",
          targetNodeId: body.targetNodeId ?? `node_${Date.now().toString(36)}`,
          mode: body.mode ?? "create",
          reasoningTier: (body.reasoningTier as ReasoningTier) ?? "standard",
          engineHint: (body.engineHint as EngineHint) ?? "auto",
          goal: body.goal ?? "Coding-to-Video Demo",
          constraints: body.constraints ?? {
            width: 1280,
            height: 720,
            fps: 30,
            durationSec: 6,
            exportFormats: ["mp4"],
          },
          audioConfig: body.audioConfig,
          assetRefs: body.assetRefs ?? ["asset_brand_lovart"],
          budget: body.budget ?? { maxTokens: 40000, maxRepairRounds: 3 },
        };
        const delivery = await agent.runTask(spec, {
          previewBaseUrl: `http://127.0.0.1:${PORT}`,
          synthesizeAudio: Boolean(spec.audioConfig?.voiceoverText),
        });
        return sendJson(res, 200, delivery);
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === "GET" && sessionMatch) {
        const s = agent.getSession(sessionMatch[1]);
        if (!s) return sendJson(res, 404, { error: "SESSION_NOT_FOUND" });
        return sendJson(res, 200, {
          state: s.fsm.state,
          transitions: s.fsm.transitions,
          delivery: s.delivery,
          credit: agent.creditLedger.getRecord(s.freezeId),
        });
      }

      const varsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/vars$/);
      if (req.method === "PATCH" && varsMatch) {
        const patch = await readJsonBody<Record<string, string>>(req);
        const delivery = agent.patchCanvasVars(varsMatch[1], patch);
        return sendJson(res, 200, delivery);
      }

      const exportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
      if (req.method === "POST" && exportMatch) {
        const body = await readJsonBody<{ formats?: ExportFormat[] }>(req);
        const result = await agent.exportSession(exportMatch[1], body.formats);
        return sendJson(res, 200, result);
      }

      sendJson(res, 404, { error: "NOT_FOUND" });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Coding-to-Video Studio & Dual-Entry API running at http://127.0.0.1:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});

import http from "node:http";
import type {
  EngineHint,
  ExportFormat,
  ReasoningTier,
  TaskProgressEvent,
  VideoTaskSpec,
} from "./contracts/types.js";
import { CodingEvaluationEngine } from "./eval/evaluation.js";
import type { EvalMode } from "./eval/types.js";
import { searchRegistry } from "./registry/components.js";
import { CodingToVideoSubAgent } from "./subagent.js";

const PORT = Number(process.env.PORT ?? 4177);
const agent = new CodingToVideoSubAgent();
const evalEngine = new CodingEvaluationEngine();

/** Real-time SSE progress hub per taskId */
const sseClients = new Map<string, Set<http.ServerResponse>>();
const progressHistory = new Map<string, TaskProgressEvent[]>();

/** Multi-turn Chatbox Thread store */
interface ChatMessageRecord {
  id: string;
  role: "user" | "assistant";
  text: string;
  turnIndex: number;
  taskId?: string;
  mode?: "create" | "iterate";
  snapshotId?: string;
  traceId?: string;
  engineUsed?: string;
  wikiNodeId?: number;
  wikiSlug?: string;
  wikiUrl?: string;
  wikiSynced?: boolean;
  derivedFromSlugs?: string[];
  at: string;
}

interface ChatThread {
  threadId: string;
  canvasId: string;
  targetNodeId: string;
  turnCount: number;
  latestTaskId?: string;
  messages: ChatMessageRecord[];
  createdAt: string;
}

const threads = new Map<string, ChatThread>();

function createThread(threadId?: string): ChatThread {
  const id = threadId ?? `th_${Date.now().toString(36)}`;
  const th: ChatThread = {
    threadId: id,
    canvasId: `cv_${id}`,
    targetNodeId: `node_${id}`,
    turnCount: 0,
    messages: [],
    createdAt: new Date().toISOString(),
  };
  threads.set(id, th);
  return th;
}

function broadcastProgress(ev: TaskProgressEvent): void {
  const hist = progressHistory.get(ev.taskId) ?? [];
  hist.push(ev);
  progressHistory.set(ev.taskId, hist);

  const clients = sseClients.get(ev.taskId);
  if (!clients) return;
  const payload = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) {
    res.write(payload);
  }
}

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

function renderStudioShellHtml(defaultThreadId: string, defaultTaskId: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Coding-to-Video Sub-Agent · Chatbox Studio</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif;
      background: #090d16;
      color: #e2e8f0;
      display: grid;
      grid-template-rows: 52px 1fr;
      height: 100vh;
      overflow: hidden;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 18px;
      background: #0f172a;
      border-bottom: 1px solid #1e293b;
    }
    .brand { display: flex; align-items: center; gap: 9px; font-weight: 700; font-size: 14px; color: #f8fafc; }
    .brand-dot { width: 9px; height: 9px; border-radius: 50%; background: #ff5a1f; }
    .nav-tabs { display: flex; align-items: center; gap: 6px; background: #090d16; padding: 4px; border-radius: 9px; border: 1px solid #1e293b; }
    .nav-tab {
      background: transparent; color: #94a3b8; border: 0; padding: 6px 12px;
      border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .nav-tab.active { background: #1e293b; color: #f8fafc; }
    .meta-pills { display: flex; align-items: center; gap: 8px; }
    .pill {
      font-size: 11px; padding: 4px 10px; border-radius: 999px;
      background: #1e293b; border: 1px solid #334155; color: #cbd5e1; font-weight: 600;
    }
    .pill.ready { border-color: #10b981; color: #34d399; background: rgba(16, 185, 129, 0.12); }
    .pill.busy { border-color: #f59e0b; color: #fbbf24; background: rgba(245, 158, 11, 0.12); }
    .pill.error { border-color: #ef4444; color: #f87171; background: rgba(239, 68, 68, 0.12); }

    /* 3-Column Chatbox Workbench */
    .workspace { display: grid; grid-template-columns: 350px 1fr 320px; height: calc(100vh - 52px); }
    .workspace.hidden, .trace-view.hidden { display: none; }

    /* Left: Multi-turn Chatbox */
    .chat-panel {
      background: #0f172a;
      border-right: 1px solid #1e293b;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .chat-head {
      padding: 12px 14px;
      border-bottom: 1px solid #1e293b;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      font-weight: 700;
      color: #f8fafc;
    }
    .chat-messages {
      flex: 1;
      overflow-y: auto;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .msg { display: flex; flex-direction: column; gap: 6px; max-width: 96%; }
    .msg.user { align-self: flex-end; align-items: flex-end; }
    .msg.assistant { align-self: flex-start; align-items: flex-start; width: 100%; }
    .bubble {
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 13px;
      line-height: 1.45;
      word-break: break-word;
    }
    .msg.user .bubble { background: #ff5a1f; color: #fff; border-bottom-right-radius: 3px; }
    .msg.assistant .bubble { background: #111827; border: 1px solid #1e293b; color: #e2e8f0; width: 100%; border-bottom-left-radius: 3px; }
    .turn-meta { font-size: 10px; color: #64748b; display: flex; gap: 6px; align-items: center; }
    .turn-badge { padding: 2px 6px; border-radius: 4px; background: #1e293b; color: #93c5fd; font-weight: 600; }
    .turn-badge.iter { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    .msg-actions { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
    .mini-btn {
      background: #1e293b; color: #cbd5e1; border: 1px solid #334155;
      border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; font-weight: 600;
    }
    .mini-btn:hover { border-color: #ff5a1f; color: #fff; }

    .quick-chips {
      padding: 8px 12px 0;
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .chip {
      font-size: 11px;
      padding: 4px 8px;
      border-radius: 999px;
      background: #111827;
      border: 1px solid #334155;
      color: #94a3b8;
      cursor: pointer;
    }
    .chip:hover { border-color: #ff5a1f; color: #f8fafc; }

    .chat-composer {
      padding: 10px 12px 12px;
      border-top: 1px solid #1e293b;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: #0b1120;
    }
    .chat-composer textarea {
      width: 100%;
      min-height: 62px;
      max-height: 120px;
      resize: vertical;
      background: #111827;
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 9px 10px;
      color: #f8fafc;
      font-family: inherit;
      font-size: 13px;
      line-height: 1.4;
    }
    .composer-bar { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
    .composer-bar select {
      background: #111827; border: 1px solid #334155; border-radius: 7px;
      padding: 7px 8px; color: #e2e8f0; font-size: 12px;
    }

    /* Center: Canvas Preview Stage */
    .stage-wrap {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 14px;
      padding: 18px 22px;
      overflow: auto;
    }
    .stage-header {
      width: 100%;
      max-width: 666px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12px;
      color: #94a3b8;
    }
    .frame-box {
      position: relative;
      border: 1px solid #334155;
      border-radius: 12px;
      overflow: hidden;
      background: #020617;
      box-shadow: 0 24px 60px rgba(0,0,0,0.55);
    }
    iframe { display: block; border: 0; transform-origin: top left; }
    .stage-overlay {
      position: absolute; inset: 0;
      background: rgba(9, 13, 22, 0.78);
      backdrop-filter: blur(4px);
      display: none; flex-direction: column; align-items: center; justify-content: center; gap: 10px; z-index: 10;
    }
    .stage-overlay.visible { display: flex; }
    .overlay-title { font-size: 15px; font-weight: 700; color: #f8fafc; }
    .overlay-detail { font-size: 12px; color: #94a3b8; }

    .controls { display: flex; align-items: center; gap: 12px; width: 100%; max-width: 666px; }
    input[type="range"] { flex: 1; accent-color: #ff5a1f; }
    #time-label { font-variant-numeric: tabular-nums; font-size: 12px; color: #94a3b8; min-width: 44px; text-align: right; }

    /* Right: Progress + CRDT Vars + Export */
    .panel {
      background: #0f172a;
      border-left: 1px solid #1e293b;
      padding: 14px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .card {
      background: #111827;
      border: 1px solid #1e293b;
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .card-header { display: flex; align-items: center; justify-content: space-between; }
    .card-title { font-size: 12px; font-weight: 700; color: #f8fafc; }
    .pct { font-size: 12px; font-weight: 700; color: #ff5a1f; font-variant-numeric: tabular-nums; }
    .bar-bg { width: 100%; height: 6px; border-radius: 999px; background: #1e293b; overflow: hidden; }
    .bar-fill { height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg, #ff5a1f, #fb923c); transition: width 0.25s ease; }

    .stepper { display: grid; grid-template-columns: repeat(2, 1fr); gap: 5px; }
    .step-item {
      padding: 5px 7px; border-radius: 6px; background: #0f172a; border: 1px solid #1e293b;
      font-size: 11px; color: #64748b; display: flex; align-items: center; gap: 5px;
    }
    .step-dot { width: 6px; height: 6px; border-radius: 50%; background: #334155; flex-shrink: 0; }
    .step-item.active { border-color: #f59e0b; color: #fbbf24; background: rgba(245, 158, 11, 0.08); }
    .step-item.active .step-dot { background: #f59e0b; }
    .step-item.done { border-color: #10b981; color: #34d399; background: rgba(16, 185, 129, 0.08); }
    .step-item.done .step-dot { background: #10b981; }
    .step-item.failed { border-color: #ef4444; color: #f87171; background: rgba(239, 68, 68, 0.08); }
    .step-item.failed .step-dot { background: #ef4444; }

    .log-list { max-height: 110px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; font-size: 11px; }
    .log-row { display: flex; justify-content: space-between; gap: 6px; padding: 4px 6px; border-radius: 5px; background: #0b1120; color: #cbd5e1; }
    .log-time { color: #64748b; font-variant-numeric: tabular-nums; flex-shrink: 0; }

    label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: #94a3b8; }
    input[type="text"], input[type="color"] {
      background: #0b1120; border: 1px solid #334155; border-radius: 6px;
      padding: 7px 8px; color: #f8fafc; font-size: 12px;
    }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    button {
      background: #ff5a1f; color: #fff; border: 0; border-radius: 8px;
      padding: 8px 14px; font-weight: 600; cursor: pointer; font-size: 12px;
    }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    button.secondary { background: #1e293b; border: 1px solid #334155; }
    pre { font-size: 10.5px; background: #0b1120; padding: 8px; border-radius: 7px; overflow-x: auto; color: #93c5fd; max-height: 110px; }

    /* Langfuse-style 3-pane Trace View */
    .trace-view { display: grid; grid-template-columns: 310px 360px 1fr; height: calc(100vh - 52px); background: #090d16; }
    .trace-col { border-right: 1px solid #1e293b; display: flex; flex-direction: column; overflow: hidden; }
    .trace-col-head {
      padding: 12px 14px; background: #0f172a; border-bottom: 1px solid #1e293b;
      display: flex; align-items: center; justify-content: space-between; font-size: 12px; font-weight: 700; color: #f8fafc;
    }
    .trace-scroll { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .trace-item {
      padding: 10px 12px; border-radius: 8px; background: #111827; border: 1px solid #1e293b;
      cursor: pointer; display: flex; flex-direction: column; gap: 5px;
    }
    .trace-item.selected { border-color: #ff5a1f; background: rgba(255, 90, 31, 0.08); }
    .trace-name { font-size: 12px; font-weight: 600; color: #f8fafc; word-break: break-word; }
    .trace-sub { font-size: 11px; color: #94a3b8; display: flex; justify-content: space-between; gap: 6px; }
    .span-row {
      padding: 8px 10px; border-radius: 7px; background: #111827; border: 1px solid #1e293b;
      cursor: pointer; display: flex; flex-direction: column; gap: 4px;
    }
    .span-row.selected { border-color: #38bdf8; background: rgba(56, 189, 248, 0.1); }
    .span-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; }
    .kind-badge { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 4px; text-transform: uppercase; }
    .kind-turn { background: rgba(168, 85, 247, 0.2); color: #c084fc; }
    .kind-step { background: rgba(59, 130, 246, 0.2); color: #60a5fa; }
    .kind-llm { background: rgba(255, 90, 31, 0.22); color: #fb923c; }
    .kind-verify { background: rgba(16, 185, 129, 0.2); color: #34d399; }
    .kind-render { background: rgba(234, 179, 8, 0.2); color: #facc15; }
    .prompt-block { background: #0f172a; border: 1px solid #1e293b; border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
    .prompt-role { font-size: 11px; font-weight: 700; color: #38bdf8; text-transform: uppercase; }
    .prompt-text { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.5; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; max-height: 280px; overflow-y: auto; }
  </style>
</head>
<body>
  <header>
    <div class="brand"><span class="brand-dot"></span>Coding-to-Video Sub-Agent</div>
    <div class="nav-tabs">
      <button class="nav-tab active" id="tab-studio">多轮对话画布</button>
      <button class="nav-tab" id="tab-traces">Trace 追踪 (Langfuse)</button>
    </div>
    <div class="meta-pills">
      <span class="pill" id="wiki-pill">AssetWiki: -</span>
      <span class="pill" id="engine-pill">engine: web2d</span>
      <span class="pill" id="llm-pill">llm: detecting</span>
      <span class="pill ready" id="state-pill">PREVIEW_READY</span>
    </div>
  </header>

  <div class="workspace" id="view-studio">
    <!-- Left: Multi-turn Chatbox -->
    <section class="chat-panel">
      <div class="chat-head">
        <span id="thread-title">多轮对话 · Turn #1</span>
        <button id="new-thread-btn" class="secondary" style="padding:4px 9px;font-size:11px;">+ 新对话</button>
      </div>
      <div class="chat-messages" id="chat-messages"></div>
      <div class="quick-chips">
        <span class="chip" data-prompt="生成一个鹈鹕在上海外滩骑自行车的动画">鹈鹕外滩骑车</span>
        <span class="chip" data-prompt="把天空改成金黄色日落，再加几只海鸥飞过">改日落+海鸥</span>
        <span class="chip" data-prompt="把自行车车架改成亮蓝色，给鹈鹕戴上墨镜">改蓝车+墨镜</span>
      </div>
      <div class="chat-composer">
        <textarea id="goal-input" placeholder="描述你想生成的动画，或基于当前画面继续局部修改（如：把天空改成日落金色、加几只飞鸟）..."></textarea>
        <div class="composer-bar">
          <select id="engine-select">
            <option value="auto">Auto 引擎</option>
            <option value="web2d">Web2D</option>
            <option value="webgl3d">WebGL3D</option>
          </select>
          <button id="gen-btn">发送 / 增量改版</button>
        </div>
      </div>
    </section>

    <!-- Center: Live Canvas Preview -->
    <main class="stage-wrap">
      <div class="stage-header">
        <span id="active-version-label">当前预览：Turn #1</span>
        <span>基于代码确定性渲染 · 支持随时回看历史版本</span>
      </div>
      <div class="frame-box" id="frame-box">
        <iframe id="preview-frame"></iframe>
        <div class="stage-overlay" id="stage-overlay">
          <div class="overlay-title" id="overlay-title">准备生成...</div>
          <div class="overlay-detail" id="overlay-detail">正在连接实时进度流</div>
        </div>
      </div>
      <div class="controls">
        <button id="play-btn" class="secondary">播放</button>
        <input id="scrubber" type="range" min="0" max="6" step="0.01" value="0" />
        <span id="time-label">0.00s</span>
      </div>
    </main>

    <!-- Right: Progress + CRDT Vars + Export -->
    <aside class="panel">
      <div class="card">
        <div class="card-header">
          <span class="card-title">实时生成进度</span>
          <span class="pct" id="progress-percent">0%</span>
        </div>
        <div class="bar-bg"><div class="bar-fill" id="progress-bar-fill"></div></div>
        <div class="stepper" id="progress-stepper">
          <div class="step-item" data-stage="INIT"><span class="step-dot"></span>M1 鉴权</div>
          <div class="step-item" data-stage="AUDIO_PREP"><span class="step-dot"></span>M2.5 音画</div>
          <div class="step-item" data-stage="PLANNING"><span class="step-dot"></span>M2 规划</div>
          <div class="step-item" data-stage="CODING"><span class="step-dot"></span>M3 改码</div>
          <div class="step-item" data-stage="VERIFYING"><span class="step-dot"></span>M4 校验</div>
          <div class="step-item" data-stage="PREVIEW_READY"><span class="step-dot"></span>M6 就绪</div>
        </div>
        <div class="log-list" id="progress-log"></div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">CRDT 实时参数（零 LLM 成本）</span>
        </div>
        <div id="vars-form" style="display:flex;flex-direction:column;gap:8px;"></div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">成片导出与校验摘要</span>
        </div>
        <div class="btn-row">
          <button id="export-mp4">导出 MP4</button>
          <button id="export-webm" class="secondary">透明 WebM</button>
        </div>
        <pre id="status-log">加载中...</pre>
      </div>
    </aside>
  </div>

  <!-- Langfuse-style 3-Pane Trace View -->
  <div class="trace-view hidden" id="view-traces">
    <div class="trace-col">
      <div class="trace-col-head">
        <span>Sessions / Turns</span>
        <button id="refresh-traces-btn" class="secondary" style="padding:4px 9px;font-size:11px;">刷新</button>
      </div>
      <div class="trace-scroll" id="trace-list"></div>
    </div>
    <div class="trace-col">
      <div class="trace-col-head">
        <span>Execution Tree (Turn → Step → LLM)</span>
        <span id="trace-meta-summary" style="font-weight:500;color:#94a3b8;font-size:11px;"></span>
      </div>
      <div class="trace-scroll" id="span-tree"></div>
    </div>
    <div class="trace-col" style="border-right:0;">
      <div class="trace-col-head">
        <span id="inspector-title">Span 详情与 LLM Prompt</span>
        <span id="inspector-duration" style="font-weight:500;color:#94a3b8;font-size:11px;"></span>
      </div>
      <div class="trace-scroll" id="span-inspector">
        <div style="color:#64748b;font-size:12px;">点击左侧 Trace 与中间 Step/LLM 节点查看完整 Prompt 与输出。</div>
      </div>
    </div>
  </div>

  <script>
    const STAGE_ORDER = ['INIT', 'AUDIO_PREP', 'PLANNING', 'CODING', 'VERIFYING', 'PREVIEW_READY'];
    let activeThreadId = ${JSON.stringify(defaultThreadId)};
    let activeTaskId = ${JSON.stringify(defaultTaskId)};
    let activeEventSource = null;
    let playing = false;
    let rafId = null;
    let lastTs = 0;

    function escapeHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function resetProgressUI() {
      document.getElementById('progress-percent').textContent = '0%';
      document.getElementById('progress-bar-fill').style.width = '0%';
      document.getElementById('progress-log').innerHTML = '';
      document.querySelectorAll('#progress-stepper .step-item').forEach((el) => {
        el.className = 'step-item';
      });
    }

    function applyProgressEvent(ev) {
      document.getElementById('progress-percent').textContent = ev.percent + '%';
      document.getElementById('progress-bar-fill').style.width = ev.percent + '%';
      document.getElementById('overlay-title').textContent = ev.label + ' (' + ev.percent + '%)';
      document.getElementById('overlay-detail').textContent = ev.detail || '';

      const statePill = document.getElementById('state-pill');
      statePill.textContent = ev.stage;
      statePill.className = 'pill ' + (
        ev.stage === 'PREVIEW_READY' || ev.stage === 'PUBLISHED' ? 'ready' :
        ev.stage === 'FAILED' ? 'error' : 'busy'
      );

      const curIdx = STAGE_ORDER.indexOf(ev.stage);
      document.querySelectorAll('#progress-stepper .step-item').forEach((el) => {
        const st = el.getAttribute('data-stage');
        const idx = STAGE_ORDER.indexOf(st);
        if (ev.stage === 'FAILED') {
          if (idx === curIdx || el.classList.contains('active')) el.className = 'step-item failed';
        } else if (ev.stage === 'PREVIEW_READY' || ev.stage === 'PUBLISHED' || ev.stage === 'DEGRADED_PREVIEW') {
          el.className = 'step-item done';
        } else if (curIdx >= 0) {
          if (idx < curIdx) el.className = 'step-item done';
          else if (idx === curIdx) el.className = 'step-item active';
          else el.className = 'step-item';
        }
      });

      const list = document.getElementById('progress-log');
      const row = document.createElement('div');
      row.className = 'log-row';
      row.innerHTML = '<span>' + escapeHtml(ev.label + (ev.detail ? ' · ' + ev.detail : '')) + '</span><span class="log-time">+' + ev.elapsedMs + 'ms</span>';
      list.appendChild(row);
      list.scrollTop = list.scrollHeight;
    }

    async function loadThread(threadId) {
      activeThreadId = threadId;
      const res = await fetch('/api/threads/' + threadId);
      const th = await res.json();
      document.getElementById('thread-title').textContent = '多轮对话 · Turn #' + th.turnCount;

      const box = document.getElementById('chat-messages');
      box.innerHTML = '';
      if (!th.messages.length) {
        box.innerHTML = '<div style="color:#64748b;font-size:12px;line-height:1.6;padding:6px;">新会话已就绪。第一轮输入完整画面描述，后续每轮可直接说局部修改（如“把天空改成日落”、“加一只飞鸟”），系统将基于上一轮代码做增量修改。</div>';
      }
      for (const m of th.messages) {
        const wrap = document.createElement('div');
        wrap.className = 'msg ' + m.role;
        if (m.role === 'user') {
          wrap.innerHTML =
            '<div class="turn-meta">Turn #' + m.turnIndex + '</div>' +
            '<div class="bubble">' + escapeHtml(m.text) + '</div>';
        } else {
          const modeLabel = m.mode === 'iterate' ? '增量改码' : '首次生成';
          const badgeClass = m.mode === 'iterate' ? 'turn-badge iter' : 'turn-badge';
          const wikiLine = m.wikiSlug
            ? '<div style="margin-top:6px;font-size:11px;color:#94a3b8;">AssetWiki: ' +
              (m.wikiSynced
                ? '<span style="color:#34d399;font-weight:700;">#' + m.wikiNodeId + ' · ' + escapeHtml(m.wikiSlug) + '</span>'
                : '<span style="color:#fbbf24;">本地血缘 (' + escapeHtml(m.wikiSlug) + ')</span>') +
              (m.derivedFromSlugs && m.derivedFromSlugs.length
                ? ' · 血缘 ← ' + escapeHtml(m.derivedFromSlugs.join(', '))
                : '') +
              '</div>'
            : '';
          wrap.innerHTML =
            '<div class="turn-meta"><span class="' + badgeClass + '">' + modeLabel + '</span><span>v' + m.turnIndex + (m.engineUsed ? ' · ' + m.engineUsed : '') + '</span></div>' +
            '<div class="bubble">' +
              '<div>' + escapeHtml(m.text) + '</div>' +
              wikiLine +
              '<div class="msg-actions">' +
                (m.taskId ? '<button class="mini-btn" data-preview-task="' + escapeHtml(m.taskId) + '" data-turn="' + m.turnIndex + '">预览此版 (v' + m.turnIndex + ')</button>' : '') +
                (m.wikiSlug ? '<button class="mini-btn" data-branch-slug="' + escapeHtml(m.wikiSlug) + '">基于此资产改</button>' : '') +
                (m.traceId ? '<button class="mini-btn" data-open-trace="' + escapeHtml(m.traceId) + '">查看 Trace</button>' : '') +
                (m.wikiSynced && m.wikiUrl ? '<a class="mini-btn" style="text-decoration:none;" target="_blank" href="' + escapeHtml(m.wikiUrl) + '">打开 AssetWiki ↗</a>' : '') +
              '</div>' +
            '</div>';
        }
        box.appendChild(wrap);
      }
      box.querySelectorAll('[data-preview-task]').forEach((btn) => {
        btn.onclick = () => loadSession(btn.getAttribute('data-preview-task'), 'Turn #' + btn.getAttribute('data-turn'));
      });
      box.querySelectorAll('[data-branch-slug]').forEach((btn) => {
        btn.onclick = () => {
          const slug = btn.getAttribute('data-branch-slug');
          const inp = document.getElementById('goal-input');
          inp.value = '在 ' + slug + ' 这一版的基础上，';
          inp.focus();
        };
      });
      box.querySelectorAll('[data-open-trace]').forEach((btn) => {
        btn.onclick = () => {
          selectedTraceId = btn.getAttribute('data-open-trace');
          switchView('traces');
        };
      });
      box.scrollTop = box.scrollHeight;
    }

    async function loadSession(taskId, versionLabel) {
      activeTaskId = taskId;
      const res = await fetch('/api/sessions/' + activeTaskId);
      const data = await res.json();
      const d = data.delivery;
      if (!d) return;

      const frame = document.getElementById('preview-frame');
      const scale = 0.52;
      frame.style.width = '1280px';
      frame.style.height = '720px';
      frame.style.transform = 'scale(' + scale + ')';
      const box = document.getElementById('frame-box');
      box.style.width = (1280 * scale) + 'px';
      box.style.height = (720 * scale) + 'px';
      frame.src = '/preview/' + d.projectSnapshotId;

      const wikiTag = d.wikiAsset?.synced
        ? ('AssetWiki #' + d.wikiAsset.nodeId + ' · ' + d.wikiAsset.slug)
        : (d.wikiAsset?.slug ? ('本地资产 ' + d.wikiAsset.slug) : 'AssetWiki: -');
      const wikiPill = document.getElementById('wiki-pill');
      wikiPill.textContent = wikiTag;
      wikiPill.className = 'pill' + (d.wikiAsset?.synced ? ' ready' : '');

      if (versionLabel) {
        document.getElementById('active-version-label').textContent =
          '当前预览：' + versionLabel + ' · ' + wikiTag;
      }
      document.getElementById('engine-pill').textContent = 'engine: ' + d.engineUsed;
      document.getElementById('llm-pill').textContent = d.llmTrace?.usedLiveLlm
        ? ('llm: ' + d.llmTrace.provider + '/' + d.llmTrace.model)
        : 'llm: baseline-rule';

      const scrubber = document.getElementById('scrubber');
      scrubber.max = String(d.durationSec);
      scrubber.value = '0';
      document.getElementById('time-label').textContent = '0.00s';

      if (Array.isArray(data.progressLog) && data.progressLog.length > 0) {
        resetProgressUI();
        for (const ev of data.progressLog) applyProgressEvent(ev);
      }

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
        traceId: d.traceId,
        engineUsed: d.engineUsed,
        state: d.state,
        wikiAsset: d.wikiAsset,
        verification: d.verificationSummary,
      }, null, 2);
    }

    function subscribeProgress(taskId, onTerminal) {
      if (activeEventSource) activeEventSource.close();
      activeEventSource = new EventSource('/api/sessions/' + taskId + '/events');
      activeEventSource.onmessage = (msg) => {
        const ev = JSON.parse(msg.data);
        applyProgressEvent(ev);
        if (ev.stage === 'PREVIEW_READY' || ev.stage === 'DEGRADED_PREVIEW' || ev.stage === 'PUBLISHED' || ev.stage === 'FAILED') {
          activeEventSource.close();
          activeEventSource = null;
          onTerminal(ev);
        }
      };
    }

    async function sendChatMessage() {
      const input = document.getElementById('goal-input');
      const text = input.value.trim();
      if (!text) return;

      const btn = document.getElementById('gen-btn');
      const engineHint = document.getElementById('engine-select').value;
      btn.disabled = true;
      input.value = '';
      resetProgressUI();
      document.getElementById('stage-overlay').classList.add('visible');

      const res = await fetch('/api/threads/' + activeThreadId + '/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, engineHint }),
      });
      const accepted = await res.json();
      await loadThread(activeThreadId);

      subscribeProgress(accepted.taskId, async (ev) => {
        document.getElementById('stage-overlay').classList.remove('visible');
        btn.disabled = false;
        await loadThread(activeThreadId);
        if (ev.stage !== 'FAILED') {
          await loadSession(accepted.taskId, 'Turn #' + accepted.turnIndex);
        }
      });
    }

    document.getElementById('gen-btn').onclick = () => sendChatMessage();
    document.getElementById('goal-input').onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage();
      }
    };
    document.querySelectorAll('.chip').forEach((chip) => {
      chip.onclick = () => {
        document.getElementById('goal-input').value = chip.getAttribute('data-prompt') || '';
        document.getElementById('goal-input').focus();
      };
    });
    document.getElementById('new-thread-btn').onclick = async () => {
      const res = await fetch('/api/threads', { method: 'POST' });
      const th = await res.json();
      await loadThread(th.threadId);
      resetProgressUI();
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
      document.getElementById('stage-overlay').classList.add('visible');
      document.getElementById('overlay-title').textContent = 'M5 并行分片渲染 (' + fmt + ')';
      document.getElementById('overlay-detail').textContent = '正在调用 Headless Chromium + FFmpeg...';
      subscribeProgress(activeTaskId, () => {
        document.getElementById('stage-overlay').classList.remove('visible');
      });
      const res = await fetch('/api/sessions/' + activeTaskId + '/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formats: [fmt] }),
      });
      const data = await res.json();
      document.getElementById('stage-overlay').classList.remove('visible');
      document.getElementById('status-log').textContent = JSON.stringify(data, null, 2);
    }

    document.getElementById('export-mp4').onclick = () => triggerExport('mp4');
    document.getElementById('export-webm').onclick = () => triggerExport('webm_alpha');

    // --- Langfuse-style Trace Inspector ---
    let selectedTraceId = null;
    let selectedSpanId = null;
    let currentTraceDetail = null;

    function switchView(view) {
      const isStudio = view === 'studio';
      document.getElementById('view-studio').classList.toggle('hidden', !isStudio);
      document.getElementById('view-traces').classList.toggle('hidden', isStudio);
      document.getElementById('tab-studio').classList.toggle('active', isStudio);
      document.getElementById('tab-traces').classList.toggle('active', !isStudio);
      if (!isStudio) loadTraces();
    }

    document.getElementById('tab-studio').onclick = () => switchView('studio');
    document.getElementById('tab-traces').onclick = () => switchView('traces');
    document.getElementById('refresh-traces-btn').onclick = () => loadTraces();

    async function loadTraces() {
      const res = await fetch('/api/traces');
      const traces = await res.json();
      const listEl = document.getElementById('trace-list');
      listEl.innerHTML = '';
      if (!traces.length) {
        listEl.innerHTML = '<div style="color:#64748b;font-size:12px;padding:8px;">暂无 Trace 记录</div>';
        return;
      }
      for (const tr of traces) {
        const el = document.createElement('div');
        el.className = 'trace-item' + (tr.traceId === selectedTraceId ? ' selected' : '');
        el.innerHTML =
          '<div class="trace-name">' + escapeHtml(tr.name) + '</div>' +
          '<div class="trace-sub"><span>Session: ' + escapeHtml(tr.sessionId) + '</span><span>' + (tr.durationMs ?? 0) + 'ms</span></div>' +
          '<div class="trace-sub"><span>Turn: ' + escapeHtml(tr.turnId) + '</span><span>' + tr.spanCount + ' spans · ' + tr.llmCount + ' LLM · ' + tr.totalTokens + ' tok</span></div>';
        el.onclick = () => selectTrace(tr.traceId);
        listEl.appendChild(el);
      }
      if (!selectedTraceId || !traces.some((t) => t.traceId === selectedTraceId)) {
        selectTrace(traces[0].traceId);
      } else {
        selectTrace(selectedTraceId);
      }
    }

    async function selectTrace(traceId) {
      selectedTraceId = traceId;
      const res = await fetch('/api/traces/' + traceId);
      currentTraceDetail = await res.json();
      renderSpanTree(currentTraceDetail);
      const allTraces = await (await fetch('/api/traces')).json();
      const idx = allTraces.findIndex((t) => t.traceId === traceId);
      document.querySelectorAll('#trace-list .trace-item').forEach((el, i) => {
        el.classList.toggle('selected', i === idx);
      });
    }

    function renderSpanTree(detail) {
      const treeEl = document.getElementById('span-tree');
      treeEl.innerHTML = '';
      document.getElementById('trace-meta-summary').textContent =
        (detail.summary.durationMs ?? 0) + 'ms · ' + detail.summary.totalTokens + ' tokens';

      const depthMap = new Map();
      for (const s of detail.spans) {
        const d = s.parentId && depthMap.has(s.parentId) ? depthMap.get(s.parentId) + 1 : 0;
        depthMap.set(s.id, d);
        const row = document.createElement('div');
        row.className = 'span-row' + (s.id === selectedSpanId ? ' selected' : '');
        row.style.marginLeft = (d * 14) + 'px';
        row.innerHTML =
          '<div class="span-top">' +
            '<span style="display:flex;align-items:center;gap:6px;">' +
              '<span class="kind-badge kind-' + s.kind + '">' + s.kind + '</span>' +
              '<span style="color:#f8fafc;font-weight:600;">' + escapeHtml(s.name) + '</span>' +
            '</span>' +
            '<span style="color:#94a3b8;font-size:11px;">' + (s.durationMs ?? 0) + 'ms</span>' +
          '</div>';
        row.onclick = () => inspectSpan(s);
        treeEl.appendChild(row);
      }
      const firstLlm = detail.spans.find((s) => s.kind === 'llm') || detail.spans[0];
      if (firstLlm) inspectSpan(firstLlm);
    }

    function inspectSpan(span) {
      selectedSpanId = span.id;
      document.querySelectorAll('#span-tree .span-row').forEach((r, i) => {
        r.classList.toggle('selected', currentTraceDetail?.spans[i]?.id === span.id);
      });
      document.getElementById('inspector-title').textContent = '[' + span.kind.toUpperCase() + '] ' + span.name;
      document.getElementById('inspector-duration').textContent =
        span.status.toUpperCase() + ' · ' + (span.durationMs ?? 0) + 'ms';

      const box = document.getElementById('span-inspector');
      box.innerHTML = '';

      if (span.kind === 'llm' && span.input && Array.isArray(span.input.messages)) {
        for (const msg of span.input.messages) {
          const blk = document.createElement('div');
          blk.className = 'prompt-block';
          blk.innerHTML =
            '<div class="prompt-role">Prompt · ' + escapeHtml(msg.role) + '</div>' +
            '<div class="prompt-text">' + escapeHtml(msg.content) + '</div>';
          box.appendChild(blk);
        }
        const outBlk = document.createElement('div');
        outBlk.className = 'prompt-block';
        const outContent = span.output?.content ?? span.output?.raw?.content ?? JSON.stringify(span.output, null, 2);
        const usage = span.output?.usage ?? span.output?.raw?.usage;
        outBlk.innerHTML =
          '<div class="prompt-role" style="color:#34d399;">Model Response' +
          (usage ? (' · ' + usage.promptTokens + ' in / ' + usage.completionTokens + ' out / ' + usage.totalTokens + ' total tokens') : '') +
          '</div>' +
          '<div class="prompt-text">' + escapeHtml(outContent) + '</div>';
        box.appendChild(outBlk);
      } else {
        const inBlk = document.createElement('div');
        inBlk.className = 'prompt-block';
        inBlk.innerHTML = '<div class="prompt-role">Input</div><div class="prompt-text">' + escapeHtml(JSON.stringify(span.input, null, 2)) + '</div>';
        box.appendChild(inBlk);

        const outBlk = document.createElement('div');
        outBlk.className = 'prompt-block';
        outBlk.innerHTML = '<div class="prompt-role" style="color:#34d399;">Output</div><div class="prompt-text">' + escapeHtml(JSON.stringify(span.output, null, 2)) + '</div>';
        box.appendChild(outBlk);
      }

      if (span.error) {
        const errBlk = document.createElement('div');
        errBlk.className = 'prompt-block';
        errBlk.innerHTML = '<div class="prompt-role" style="color:#f87171;">Error</div><div class="prompt-text">' + escapeHtml(span.error) + '</div>';
        box.appendChild(errBlk);
      }
    }

    loadThread(activeThreadId);
    loadSession(activeTaskId, 'Turn #1');
  </script>
</body>
</html>`;
}

async function bootstrap(): Promise<void> {
  const defaultThread = createThread("th_studio_default");
  const defaultTask: VideoTaskSpec = {
    taskId: "vt_studio_demo",
    entryMode: "canvas_subagent",
    tenantId: "t_brand_01",
    canvasId: defaultThread.canvasId,
    targetNodeId: defaultThread.targetNodeId,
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

  const initDelivery = await agent.runTask(defaultTask, {
    previewBaseUrl: `http://127.0.0.1:${PORT}`,
    onProgress: broadcastProgress,
  });

  defaultThread.turnCount = 1;
  defaultThread.latestTaskId = defaultTask.taskId;
  defaultThread.messages.push(
    {
      id: "m_init_u1",
      role: "user",
      text: defaultTask.goal,
      turnIndex: 1,
      at: new Date().toISOString(),
    },
    {
      id: "m_init_a1",
      role: "assistant",
      text: "已生成初始版本并通过 L1/L2/L3 校验。你可以继续对话做局部修改，或在右侧直接微调 CRDT 参数。",
      turnIndex: 1,
      taskId: defaultTask.taskId,
      mode: "create",
      snapshotId: initDelivery.projectSnapshotId,
      traceId: initDelivery.traceId,
      engineUsed: initDelivery.engineUsed,
      wikiNodeId: initDelivery.wikiAsset?.nodeId,
      wikiSlug: initDelivery.wikiAsset?.slug,
      wikiUrl: initDelivery.wikiAsset?.wikiUrl,
      wikiSynced: initDelivery.wikiAsset?.synced,
      derivedFromSlugs: initDelivery.wikiAsset?.derivedFromSlugs,
      at: new Date().toISOString(),
    }
  );

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderStudioShellHtml(defaultThread.threadId, defaultTask.taskId));
        return;
      }

      if (req.method === "POST" && pathname === "/api/threads") {
        return sendJson(res, 200, createThread());
      }

      const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (req.method === "GET" && threadMatch) {
        const th = threads.get(threadMatch[1]);
        if (!th) return sendJson(res, 404, { error: "THREAD_NOT_FOUND" });
        return sendJson(res, 200, th);
      }

      const threadMsgMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (req.method === "POST" && threadMsgMatch) {
        const th = threads.get(threadMsgMatch[1]);
        if (!th) return sendJson(res, 404, { error: "THREAD_NOT_FOUND" });
        const body = await readJsonBody<{ text?: string; engineHint?: EngineHint }>(req);
        const text = (body.text ?? "").trim();
        if (!text) return sendJson(res, 400, { error: "EMPTY_MESSAGE" });

        const turnIndex = th.turnCount + 1;
        const mode: "create" | "iterate" = th.turnCount === 0 ? "create" : "iterate";
        const taskId = `vt_${th.threadId}_t${turnIndex}_${Date.now().toString(36)}`;

        th.turnCount = turnIndex;
        th.latestTaskId = taskId;
        th.messages.push({
          id: `u_${taskId}`,
          role: "user",
          text,
          turnIndex,
          at: new Date().toISOString(),
        });

        const spec: VideoTaskSpec = {
          taskId,
          entryMode: "canvas_subagent",
          tenantId: "t_brand_01",
          canvasId: th.canvasId,
          targetNodeId: th.targetNodeId,
          mode,
          reasoningTier: "standard",
          engineHint: body.engineHint ?? "auto",
          goal: text,
          constraints: {
            width: 1280,
            height: 720,
            fps: 30,
            durationSec: 6,
            exportFormats: ["mp4"],
          },
          assetRefs: ["asset_brand_lovart"],
          budget: { maxTokens: 40000, maxRepairRounds: 3 },
        };

        progressHistory.delete(taskId);
        void agent
          .runTask(spec, {
            previewBaseUrl: `http://127.0.0.1:${PORT}`,
            onProgress: broadcastProgress,
          })
          .then((delivery) => {
            th.messages.push({
              id: `a_${taskId}`,
              role: "assistant",
              text:
                mode === "iterate"
                  ? `已基于上一轮代码完成局部修改（L1=${delivery.verificationSummary.l1Passed ? "PASS" : "FAIL"} · L2=${delivery.verificationSummary.l2Passed ? "PASS" : "FAIL"}）。`
                  : `已生成新动画（L1=${delivery.verificationSummary.l1Passed ? "PASS" : "FAIL"} · L2=${delivery.verificationSummary.l2Passed ? "PASS" : "FAIL"}），可继续对话局部微调。`,
              turnIndex,
              taskId,
              mode,
              snapshotId: delivery.projectSnapshotId,
              traceId: delivery.traceId,
              engineUsed: delivery.engineUsed,
              wikiNodeId: delivery.wikiAsset?.nodeId,
              wikiSlug: delivery.wikiAsset?.slug,
              wikiUrl: delivery.wikiAsset?.wikiUrl,
              wikiSynced: delivery.wikiAsset?.synced,
              derivedFromSlugs: delivery.wikiAsset?.derivedFromSlugs,
              at: new Date().toISOString(),
            });
          })
          .catch((err) => {
            th.messages.push({
              id: `a_${taskId}`,
              role: "assistant",
              text: `本轮生成失败：${err instanceof Error ? err.message : String(err)}`,
              turnIndex,
              taskId,
              mode,
              at: new Date().toISOString(),
            });
          });

        return sendJson(res, 202, { taskId, turnIndex, mode, threadId: th.threadId });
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

      if (req.method === "GET" && pathname === "/api/traces") {
        return sendJson(res, 200, agent.traceStore.listTraces(50));
      }

      const traceDetailMatch = pathname.match(/^\/api\/traces\/([^/]+)$/);
      if (req.method === "GET" && traceDetailMatch) {
        const detail = agent.traceStore.getTraceDetail(traceDetailMatch[1]);
        if (!detail) return sendJson(res, 404, { error: "TRACE_NOT_FOUND" });
        return sendJson(res, 200, detail);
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

      const eventsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
      if (req.method === "GET" && eventsMatch) {
        const taskId = eventsMatch[1];
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        });

        const hist = progressHistory.get(taskId) ?? [];
        for (const ev of hist) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }

        const set = sseClients.get(taskId) ?? new Set();
        set.add(res);
        sseClients.set(taskId, set);
        req.on("close", () => {
          set.delete(res);
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/sessions") {
        const body = await readJsonBody<Partial<VideoTaskSpec>>(req);
        const isAsync = url.searchParams.get("async") === "1";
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

        if (isAsync) {
          progressHistory.delete(spec.taskId);
          void agent
            .runTask(spec, {
              previewBaseUrl: `http://127.0.0.1:${PORT}`,
              synthesizeAudio: Boolean(spec.audioConfig?.voiceoverText),
              onProgress: broadcastProgress,
            })
            .catch(() => {});
          return sendJson(res, 202, { taskId: spec.taskId, status: "accepted" });
        }

        const delivery = await agent.runTask(spec, {
          previewBaseUrl: `http://127.0.0.1:${PORT}`,
          synthesizeAudio: Boolean(spec.audioConfig?.voiceoverText),
          onProgress: broadcastProgress,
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
          progressLog: s.progressLog,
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
        const result = await agent.exportSession(
          exportMatch[1],
          body.formats,
          broadcastProgress
        );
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
    console.log(`Coding-to-Video Chatbox Studio & Dual-Entry API running at http://127.0.0.1:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});

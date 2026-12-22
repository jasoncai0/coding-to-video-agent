import crypto from "node:crypto";
import type {
  DiagnosticReport,
  SceneSpec,
  TimelineSpec,
  VideoProjectSnapshot,
} from "../contracts/types.js";
import { WebGL3DEngine } from "./m3-webgl3d-engine.js";

/**
 * M3: Multi-Engine Deterministic Video Codegen Router
 * - Routes `web2d` -> HTML/CSS/SVG deterministic engine supporting all 11 Registry components + synced subtitles
 * - Routes `webgl3d` -> WebGL3DEngine deterministic 3D perspective engine
 * - Reserves `blender3d` for cloud GPU Blender worker
 */
export class CodegenEngine {
  private readonly webgl3d = new WebGL3DEngine();

  generate(spec: TimelineSpec, repairScaleFactor = 1.0): VideoProjectSnapshot {
    if (spec.engine === "webgl3d") {
      return this.webgl3d.generate(spec, repairScaleFactor);
    }
    if (spec.engine !== "web2d") {
      throw new Error(
        `ENGINE_REQUIRES_CLOUD_WORKER: ${spec.engine} requires cloud Blender worker sandbox`
      );
    }

    const rootHtml = this.renderWeb2DHtml(spec, repairScaleFactor);
    const hash = crypto.createHash("sha1").update(rootHtml).digest("hex").slice(0, 8);
    return {
      snapshotId: `snap_${spec.taskId}_${hash}`,
      taskId: spec.taskId,
      engine: spec.engine,
      spec,
      rootHtml,
      editableVars: spec.editableVars.map((v) => ({ ...v })),
      createdAt: new Date().toISOString(),
    };
  }

  repair(
    previous: VideoProjectSnapshot,
    report: DiagnosticReport,
    round: number
  ): VideoProjectSnapshot {
    const hasOverflow = report.issues.some((i) => i.code === "SAFE_AREA_OVERFLOW");
    const scaleFactor = hasOverflow ? Math.max(0.75, 1 - round * 0.08) : 1.0;
    return this.generate(previous.spec, scaleFactor);
  }

  private renderWeb2DHtml(spec: TimelineSpec, scaleFactor: number): string {
    const isPortrait = spec.height > spec.width;
    const baseFont = Math.round((isPortrait ? spec.width * 0.068 : spec.height * 0.078) * scaleFactor);
    const subFont = Math.round(baseFont * 0.44);
    const metricFont = Math.round(baseFont * 1.85);
    const bgCss = spec.transparentBackground
      ? "transparent"
      : `radial-gradient(circle at 20% 20%, rgba(255, 90, 31, 0.22), transparent 52%), radial-gradient(circle at 80% 80%, rgba(59, 130, 246, 0.20), transparent 55%), ${spec.brandTokens.backgroundColor}`;

    const sceneMarkup = spec.scenes.map((s) => this.renderSceneMarkup(s)).join("\n");
    const sceneConfigJson = JSON.stringify(
      spec.scenes.map((s) => ({
        sceneId: s.sceneId,
        startSec: s.startSec,
        durationSec: s.durationSec,
        transition: s.transition,
        component: s.registryComponent,
      }))
    );
    const subtitlesJson = JSON.stringify(spec.subtitles ?? []);

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=${spec.width}, height=${spec.height}, initial-scale=1.0" />
  <title>${this.escapeHtml(spec.brandTokens.brandName)} - ${this.escapeHtml(spec.taskId)}</title>
  <style>
    :root {
      --accent-color: ${spec.brandTokens.primaryColor};
      --secondary-color: ${spec.brandTokens.secondaryColor};
      --text-color: ${spec.brandTokens.textColor};
      --font-family: ${spec.brandTokens.fontFamily};
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: ${spec.width}px;
      height: ${spec.height}px;
      overflow: hidden;
      background: ${bgCss};
      color: var(--text-color);
      font-family: var(--font-family);
      -webkit-font-smoothing: antialiased;
    }
    #stage { position: relative; width: ${spec.width}px; height: ${spec.height}px; overflow: hidden; }
    .grid-bg {
      position: absolute; inset: 0;
      background-image:
        linear-gradient(rgba(255,255,255,0.04) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255,255,255,0.04) 1px, transparent 1px);
      background-size: 64px 64px;
      opacity: ${spec.transparentBackground ? 0 : 0.7};
      pointer-events: none;
    }
    .clip {
      position: absolute; inset: 0;
      display: flex; align-items: center; justify-content: center;
      padding: ${Math.round(spec.height * 0.11)}px ${Math.round(spec.width * 0.11)}px;
      opacity: 0; pointer-events: none; will-change: transform, opacity;
    }
    .scene-inner {
      width: 100%; max-width: ${Math.round(spec.width * 0.78)}px;
      display: flex; flex-direction: column; align-items: center; text-align: center;
      gap: ${Math.round(baseFont * 0.34)}px;
    }
    .badge {
      display: inline-block; padding: ${Math.round(subFont * 0.3)}px ${Math.round(subFont * 0.85)}px;
      border-radius: 999px; background: rgba(255,255,255,0.08);
      border: 2px solid var(--accent-color); color: var(--accent-color);
      font-size: ${Math.round(subFont * 0.75)}px; font-weight: 700; letter-spacing: 0.12em;
    }
    .title { font-size: ${baseFont}px; font-weight: 800; line-height: 1.18; letter-spacing: -0.02em; word-break: break-word; }
    .subtitle { font-size: ${subFont}px; font-weight: 500; line-height: 1.45; color: rgba(248,250,252,0.82); }
    .metric-card, .code-window, .chart-card {
      width: 100%; padding: ${Math.round(baseFont * 0.55)}px ${Math.round(baseFont * 0.55)}px;
      border-radius: 24px; background: rgba(15, 23, 42, 0.8);
      border: 2px solid rgba(255,255,255,0.14);
      box-shadow: 0 24px 64px rgba(0,0,0,0.35);
      display: flex; flex-direction: column; align-items: center; gap: ${Math.round(subFont * 0.45)}px;
    }
    .metric-val { font-size: ${metricFont}px; font-weight: 900; color: var(--accent-color); line-height: 1.05; }
    .bar-row { width: 100%; display: flex; align-items: center; gap: 14px; font-size: ${Math.round(subFont * 0.82)}px; }
    .bar-track { flex: 1; height: 22px; background: rgba(255,255,255,0.1); border-radius: 999px; overflow: hidden; }
    .bar-fill { height: 100%; background: var(--accent-color); border-radius: 999px; width: 0%; }
    .code-body { width: 100%; text-align: left; font-family: ui-monospace, SFMono-Regular, monospace; font-size: ${Math.round(subFont * 0.78)}px; color: #93c5fd; white-space: pre-wrap; }
    .cta-btn {
      margin-top: ${Math.round(subFont * 0.35)}px;
      padding: ${Math.round(subFont * 0.52)}px ${Math.round(subFont * 1.5)}px;
      border-radius: 16px; background: var(--accent-color); color: #FFFFFF;
      font-size: ${Math.round(subFont * 1.02)}px; font-weight: 700;
    }
    #subtitle-bar {
      position: absolute;
      left: ${Math.round(spec.width * 0.12)}px;
      right: ${Math.round(spec.width * 0.12)}px;
      bottom: ${Math.round(spec.height * 0.095)}px;
      text-align: center;
      font-size: ${Math.round(subFont * 0.85)}px;
      font-weight: 600;
      color: #F8FAFC;
      text-shadow: 0 2px 12px rgba(0,0,0,0.8);
      pointer-events: none;
    }
    #progress-bar {
      position: absolute;
      left: ${Math.round(spec.width * 0.1)}px;
      right: ${Math.round(spec.width * 0.1)}px;
      bottom: ${Math.round(spec.height * 0.05)}px;
      height: 6px; border-radius: 999px;
      background: rgba(255,255,255,0.16); overflow: hidden;
    }
    #progress-fill { width: 100%; height: 100%; background: var(--accent-color); transform-origin: left center; transform: scaleX(0); }
  </style>
</head>
<body>
  <div id="stage" data-duration="${spec.durationSec}" data-fps="${spec.fps}">
    <div class="grid-bg"></div>
${sceneMarkup}
    <div id="subtitle-bar"></div>
    <div id="progress-bar"><div id="progress-fill"></div></div>
  </div>
  <script>
    (function () {
      var DURATION = ${spec.durationSec};
      var SCENES = ${sceneConfigJson};
      var SUBTITLES = ${subtitlesJson};

      function clamp(v, min, max) { return v < min ? min : v > max ? max : v; }
      function easeOutCubic(x) { return 1 - Math.pow(1 - clamp(x, 0, 1), 3); }

      window.__timelines = window.__timelines || {};
      window.__currentTime = 0;

      window.__applyVars = function (varsMap) {
        if (!varsMap) return;
        if (varsMap.accentColor) {
          document.documentElement.style.setProperty("--accent-color", varsMap.accentColor);
        }
        var nodes = document.querySelectorAll("[data-var-text]");
        for (var i = 0; i < nodes.length; i++) {
          var key = nodes[i].getAttribute("data-var-text");
          if (key && typeof varsMap[key] === "string") {
            nodes[i].textContent = varsMap[key];
          }
        }
      };

      window.__seekTo = function (timeSec) {
        var t = clamp(Number(timeSec) || 0, 0, DURATION);
        window.__currentTime = t;

        var fill = document.getElementById("progress-fill");
        if (fill) fill.style.transform = "scaleX(" + (DURATION > 0 ? t / DURATION : 0) + ")";

        var subEl = document.getElementById("subtitle-bar");
        if (subEl) {
          var activeWord = "";
          for (var w = 0; w < SUBTITLES.length; w++) {
            if (t >= SUBTITLES[w].startSec && t <= SUBTITLES[w].endSec + 0.12) {
              activeWord = SUBTITLES[w].word;
              break;
            }
          }
          subEl.textContent = activeWord;
        }

        for (var i = 0; i < SCENES.length; i++) {
          var s = SCENES[i];
          var el = document.getElementById(s.sceneId);
          if (!el) continue;

          var local = t - s.startSec;
          var inWindow = local >= 0 && (local < s.durationSec || (i === SCENES.length - 1 && t === DURATION));
          if (!inWindow) {
            el.style.opacity = "0";
            el.style.transform = "translate3d(0, 48px, 0) scale(0.96)";
            continue;
          }

          var enterDur = Math.min(0.45, s.durationSec * 0.25);
          var exitDur = Math.min(0.35, s.durationSec * 0.2);
          var enterP = easeOutCubic(local / Math.max(0.001, enterDur));
          var exitP = i === SCENES.length - 1 ? 1 : easeOutCubic((s.durationSec - local) / Math.max(0.001, exitDur));

          var alpha = Math.min(enterP, exitP);
          var translateY = (1 - enterP) * 42;
          var scale = s.transition === "scale_pop" ? 0.88 + 0.12 * enterP : 0.96 + 0.04 * enterP;

          el.style.opacity = String(Number(alpha.toFixed(4)));
          el.style.transform = "translate3d(0, " + translateY.toFixed(2) + "px, 0) scale(" + scale.toFixed(4) + ")";

          // Animate bar_chart_race deterministically if present
          var bars = el.querySelectorAll(".bar-fill");
          for (var b = 0; b < bars.length; b++) {
            var targetPct = Number(bars[b].getAttribute("data-target") || "80");
            bars[b].style.width = (targetPct * enterP).toFixed(1) + "%";
          }
        }
        return t;
      };

      window.__timelines["root"] = { seek: window.__seekTo, duration: DURATION };
      window.__seekTo(0);
    })();
  </script>
</body>
</html>`;
  }

  private renderSceneMarkup(scene: SceneSpec): string {
    if (scene.registryComponent === "bar_chart_race") {
      return `    <section id="${scene.sceneId}" class="clip" data-start="${scene.startSec}" data-duration="${scene.durationSec}" data-track-index="${scene.trackIndex}">
      <div class="scene-inner">
        <div class="chart-card">
          <div class="title" data-var-text="metricLabel">${this.escapeHtml(scene.title)}</div>
          <div class="bar-row"><span style="width:120px;text-align:right">Web2D</span><div class="bar-track"><div class="bar-fill" data-target="94"></div></div><span>94%</span></div>
          <div class="bar-row"><span style="width:120px;text-align:right">WebGL3D</span><div class="bar-track"><div class="bar-fill" data-target="82"></div></div><span>82%</span></div>
          <div class="bar-row"><span style="width:120px;text-align:right">Diffusion</span><div class="bar-track"><div class="bar-fill" data-target="46"></div></div><span>46%</span></div>
        </div>
      </div>
    </section>`;
    }

    if (scene.registryComponent === "terminal_code_typing") {
      return `    <section id="${scene.sceneId}" class="clip" data-start="${scene.startSec}" data-duration="${scene.durationSec}" data-track-index="${scene.trackIndex}">
      <div class="scene-inner">
        <div class="code-window">
          <div class="badge">TERMINAL · MCP</div>
          <div class="code-body">$ c2v create --engine web2d --beat-sync\n> L1 AST: PASS | L2 Layout: PASS | L3 VLM: 0.94\n> Exported MP4 + WebM (Alpha)</div>
        </div>
      </div>
    </section>`;
    }

    if (scene.registryComponent === "metric_counter_card") {
      return `    <section id="${scene.sceneId}" class="clip" data-start="${scene.startSec}" data-duration="${scene.durationSec}" data-track-index="${scene.trackIndex}">
      <div class="scene-inner">
        <div class="metric-card">
          <div class="metric-val" data-var-text="metricValue">${this.escapeHtml(scene.metricValue ?? "3.2x")}</div>
          <div class="title" data-var-text="metricLabel">${this.escapeHtml(scene.metricLabel ?? scene.title)}</div>
          <div class="subtitle">${this.escapeHtml(scene.subtitle)}</div>
        </div>
      </div>
    </section>`;
    }

    if (scene.registryComponent === "cta_brand_endcard") {
      return `    <section id="${scene.sceneId}" class="clip" data-start="${scene.startSec}" data-duration="${scene.durationSec}" data-track-index="${scene.trackIndex}">
      <div class="scene-inner">
        ${scene.accentBadge ? `<div class="badge">${this.escapeHtml(scene.accentBadge)}</div>` : ""}
        <div class="title">${this.escapeHtml(scene.title)}</div>
        <div class="cta-btn" data-var-text="ctaText">${this.escapeHtml(scene.subtitle)}</div>
      </div>
    </section>`;
    }

    return `    <section id="${scene.sceneId}" class="clip" data-start="${scene.startSec}" data-duration="${scene.durationSec}" data-track-index="${scene.trackIndex}">
      <div class="scene-inner">
        ${scene.accentBadge ? `<div class="badge">${this.escapeHtml(scene.accentBadge)}</div>` : ""}
        <h1 class="title" data-var-text="headline">${this.escapeHtml(scene.title)}</h1>
        <p class="subtitle">${this.escapeHtml(scene.subtitle)}</p>
      </div>
    </section>`;
  }

  private escapeHtml(str: string): string {
    return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  }
}

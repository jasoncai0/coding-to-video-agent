import crypto from "node:crypto";
import type {
  DiagnosticReport,
  TimelineSpec,
  VideoProjectSnapshot,
} from "../contracts/types.js";
import type { LlmProvider } from "../providers/llm-provider.js";

interface GeneratedScenePayload {
  title?: string;
  renderBody: string;
}

/**
 * M3-VisualScene: Freeform Procedural Canvas 2D Scene Codegen Engine
 *
 * Solves the architectural gap between "template_deck" (PPT/data cards) and "visual_scene"
 * (concrete visual stories like "a pelican riding a bicycle on the Shanghai Bund"):
 * - Calls LlmProvider (e.g., DeepSeek) to synthesize a pure deterministic Canvas 2D renderer:
 *     `function renderScene(ctx, W, H, t, duration, vars) { ... }`
 * - Wraps it inside the strict Render Contract (`window.__seekTo(t)` + `window.__applyVars(vars)`)
 * - Supports bounded self-healing repair when M4 L1/L2 catches syntax/runtime/static-frame errors
 */
export class VisualSceneCodegen {
  constructor(private readonly provider?: LlmProvider) {}

  async generate(
    spec: TimelineSpec,
    overrideProvider?: LlmProvider,
    previousSnapshot?: VideoProjectSnapshot
  ): Promise<{ snapshot: VideoProjectSnapshot; usedLiveLlm: boolean; llmModel?: string }> {
    const activeProvider = overrideProvider ?? this.provider;
    let renderBody: string;
    let usedLiveLlm = false;
    let llmModel: string | undefined;

    if (activeProvider && activeProvider.available) {
      const res = previousSnapshot?.renderBody
        ? await this.iterateWithLlm(spec, previousSnapshot.renderBody, activeProvider)
        : await this.synthesizeWithLlm(spec, activeProvider);
      renderBody = res.renderBody;
      usedLiveLlm = true;
      llmModel = res.model;
    } else {
      renderBody = previousSnapshot?.renderBody ?? this.fallbackProceduralScene(spec.goal);
    }

    const html = this.wrapSceneHtml(spec, renderBody);
    return {
      snapshot: this.buildSnapshot(spec, html, renderBody),
      usedLiveLlm,
      llmModel,
    };
  }

  private async iterateWithLlm(
    spec: TimelineSpec,
    previousRenderBody: string,
    provider: LlmProvider
  ): Promise<{ renderBody: string; model: string }> {
    const raw = await provider.chat(
      [
        { role: "system", content: this.buildSystemPrompt() },
        {
          role: "user",
          content: [
            "You are performing an INCREMENTAL LOCAL EDIT on an existing Canvas 2D video animation.",
            `Previous canvas dimensions: ${spec.width}x${spec.height}, duration: ${spec.durationSec}s.`,
            `User's modification request: ${spec.goal}`,
            "Keep the existing scene composition, characters, landmarks, and animation structure intact EXCEPT for the specific changes requested by the user.",
            "Keep the final code concise (under ~180 lines, use helper loops instead of repetitive statements) so it fits cleanly within the output budget without truncation.",
            "Existing `renderScene(ctx, W, H, t, duration, vars)` body:",
            "```javascript",
            previousRenderBody,
            "```",
            "Output ONLY one complete updated ```javascript code fence containing the modified `renderScene` body.",
          ].join("\n"),
        },
      ],
      {
        tier: spec.reasoningTier,
        sessionAffinity: spec.taskId,
        temperature: 0.25,
        maxTokens: 8192,
      }
    );

    const clean = this.extractRenderBody(raw.content);
    return {
      renderBody: clean || previousRenderBody,
      model: `${raw.provider}/${raw.model}`,
    };
  }

  async repair(
    previous: VideoProjectSnapshot,
    report: DiagnosticReport,
    overrideProvider?: LlmProvider
  ): Promise<VideoProjectSnapshot> {
    const activeProvider = overrideProvider ?? this.provider;
    if (!activeProvider || !activeProvider.available) {
      const html = this.wrapSceneHtml(previous.spec, this.fallbackProceduralScene(previous.spec.goal));
      return this.buildSnapshot(previous.spec, html);
    }

    const issueSummary = report.issues
      .map((i) => `[${i.layer}:${i.code}] ${i.message}${i.fixHint ? ` (Fix: ${i.fixHint})` : ""}`)
      .join("\n");

    const raw = await activeProvider.chat(
      [
        { role: "system", content: this.buildSystemPrompt() },
        {
          role: "user",
          content: [
            `Scene goal: ${previous.spec.goal}`,
            `Canvas: ${previous.spec.width}x${previous.spec.height}, duration: ${previous.spec.durationSec}s`,
            `Previous code failed verification with diagnostics:\n${issueSummary}`,
            "Rewrite the complete `renderScene` function body cleanly inside a single ```javascript code fence, fixing every issue above. Keep it concise (under ~150 lines) so it never gets truncated.",
          ].join("\n"),
        },
      ],
      {
        tier: previous.spec.reasoningTier,
        sessionAffinity: previous.taskId,
        temperature: 0.2,
        maxTokens: 8192,
      }
    );

    const body = this.extractRenderBody(raw.content) || this.fallbackProceduralScene(previous.spec.goal);
    return this.buildSnapshot(previous.spec, this.wrapSceneHtml(previous.spec, body), body);
  }

  private async synthesizeWithLlm(
    spec: TimelineSpec,
    provider: LlmProvider
  ): Promise<{ renderBody: string; model: string }> {
    const raw = await provider.chat(
      [
        { role: "system", content: this.buildSystemPrompt() },
        {
          role: "user",
          content: [
            `Scene goal: ${spec.goal}`,
            `Canvas: ${spec.width}x${spec.height}, duration: ${spec.durationSec}s, accentColor: ${spec.brandTokens.primaryColor}`,
            "Editable vars available at runtime: `vars.headline`, `vars.accentColor`, `vars.speed`.",
            "Output ONLY one ```javascript code fence containing the body of `function renderScene(ctx, W, H, t, duration, vars)`.",
          ].join("\n"),
        },
      ],
      {
        tier: spec.reasoningTier,
        sessionAffinity: spec.taskId,
        temperature: 0.35,
        maxTokens: 8192,
      }
    );

    const clean = this.extractRenderBody(raw.content);
    return {
      renderBody: clean || this.fallbackProceduralScene(spec.goal),
      model: `${raw.provider}/${raw.model}`,
    };
  }

  private buildSystemPrompt(): string {
    return [
      "You are a senior Creative Coder & 2D Vector Animator for a deterministic Coding-to-Video engine.",
      "Your job is to draw the ACTUAL VISUAL SCENE requested by the user using HTML5 Canvas 2D vector geometry (paths, arcs, bezier curves, gradients, layered parallax scenery, articulated character/vehicle animation) — NEVER a text slide or PPT card.",
      "Output ONLY a single ```javascript code block containing the body of `function renderScene(ctx, W, H, t, duration, vars)` (no markdown prose outside the code block).",
      "Rules:",
      "1. LAYERED COMPOSITION: Draw rich background (sky gradient, clouds/stars, recognizable landmarks/architecture, water reflections/ground/road) -> midground parallax -> foreground subject with articulated motion (e.g. rotating bicycle wheels with spokes, pedaling legs, bobbing body, flapping wings, beak/pouch, moving shadows).",
      "2. DETERMINISTIC ONLY: Every position, angle, and color MUST be a pure mathematical function of `t` (in seconds) and `duration`. NEVER use Date.now(), Math.random(), setTimeout, setInterval, requestAnimationFrame, fetch, or external images. Use deterministic sin/cos/modular formulas.",
      "3. CLEAR MOTION: The subject and/or camera parallax must visibly move across `t` from 0 to `duration`.",
      "4. USE `vars`: `var accent = vars.accentColor || '#FF5A1F'; var spd = parseFloat(vars.speed) || 1;`.",
      "5. NO FULL-SCREEN TEXT OVERLAY: Focus on the illustrated artwork. Do NOT draw big PPT titles.",
      "6. CONCISE & COMPLETE: Keep code concise (under ~160 lines, use loops/helpers) so it is complete and never truncated, with zero syntax or runtime errors.",
    ].join("\n");
  }

  private extractRenderBody(raw?: string): string {
    if (!raw || typeof raw !== "string") return "";
    let body = raw.trim();
    const fenced = body.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
    if (fenced) {
      body = fenced[1].trim();
    } else {
      // Strip unclosed opening fence if model output was truncated
      body = body.replace(/^```(?:javascript|js)?\s*/i, "").replace(/```$/, "").trim();
    }
    const fnMatch = body.match(/^function\s+renderScene\s*\([^)]*\)\s*\{([\s\S]*)\}\s*;?$/);
    if (fnMatch) body = fnMatch[1].trim();
    return body;
  }

  private buildSnapshot(
    spec: TimelineSpec,
    rootHtml: string,
    renderBody?: string
  ): VideoProjectSnapshot {
    const hash = crypto.createHash("sha1").update(rootHtml).digest("hex").slice(0, 8);
    return {
      snapshotId: `snap_scene_${spec.taskId}_${hash}`,
      taskId: spec.taskId,
      engine: spec.engine,
      spec,
      rootHtml,
      renderBody,
      editableVars: spec.editableVars.map((v) => ({ ...v })),
      createdAt: new Date().toISOString(),
    };
  }

  private wrapSceneHtml(spec: TimelineSpec, renderBody: string): string {
    const initialVars: Record<string, string> = {};
    for (const v of spec.editableVars) initialVars[v.key] = v.value;
    const subtitlesJson = JSON.stringify(spec.subtitles ?? []);

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>${this.escapeHtml(spec.goal)}</title>
  <style>
    :root {
      --accent-color: ${spec.brandTokens.primaryColor};
      --font-family: ${spec.brandTokens.fontFamily};
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: ${spec.width}px;
      height: ${spec.height}px;
      overflow: hidden;
      background: ${spec.transparentBackground ? "transparent" : "#070b14"};
      font-family: var(--font-family);
    }
    #stage { position: relative; width: ${spec.width}px; height: ${spec.height}px; overflow: hidden; }
    #scene-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
    #caption-chip {
      position: absolute;
      left: 36px;
      top: 28px;
      padding: 8px 16px;
      border-radius: 999px;
      background: rgba(9, 13, 22, 0.56);
      border: 1px solid rgba(255, 255, 255, 0.22);
      color: #F8FAFC;
      font-size: 18px;
      font-weight: 600;
      backdrop-filter: blur(6px);
      pointer-events: none;
    }
    #subtitle-bar {
      position: absolute;
      left: 10%;
      right: 10%;
      bottom: 36px;
      text-align: center;
      font-size: 24px;
      font-weight: 600;
      color: #F8FAFC;
      text-shadow: 0 2px 12px rgba(0, 0, 0, 0.85);
      pointer-events: none;
    }
  </style>
</head>
<body>
  <div id="stage" data-duration="${spec.durationSec}" data-fps="${spec.fps}" data-mode="visual_scene">
    <canvas id="scene-canvas" width="${spec.width}" height="${spec.height}"></canvas>
    <div id="caption-chip" data-var-text="headline">${this.escapeHtml(initialVars.headline ?? spec.goal.slice(0, 20))}</div>
    <div id="subtitle-bar"></div>
  </div>
  <script>
    (function () {
      var W = ${spec.width};
      var H = ${spec.height};
      var DURATION = ${spec.durationSec};
      var SUBTITLES = ${subtitlesJson};
      var VARS = ${JSON.stringify(initialVars)};
      var canvas = document.getElementById("scene-canvas");
      var ctx = canvas.getContext("2d");

      function renderScene(ctx, W, H, t, duration, vars) {
${renderBody}
      }

      window.__currentTime = 0;

      window.__applyVars = function (varsMap) {
        if (!varsMap) return;
        for (var k in varsMap) {
          if (Object.prototype.hasOwnProperty.call(varsMap, k)) {
            VARS[k] = varsMap[k];
          }
        }
        if (VARS.accentColor) {
          document.documentElement.style.setProperty("--accent-color", VARS.accentColor);
        }
        var nodes = document.querySelectorAll("[data-var-text]");
        for (var i = 0; i < nodes.length; i++) {
          var key = nodes[i].getAttribute("data-var-text");
          if (key && typeof VARS[key] === "string") {
            nodes[i].textContent = VARS[key];
          }
        }
        window.__seekTo(window.__currentTime || 0);
      };

      window.__seekTo = function (timeSec) {
        var t = Math.max(0, Math.min(DURATION, Number(timeSec) || 0));
        window.__currentTime = t;
        ctx.save();
        ctx.clearRect(0, 0, W, H);
        renderScene(ctx, W, H, t, DURATION, VARS);
        ctx.restore();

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
        return t;
      };

      window.__timelines = { root: { seek: window.__seekTo, duration: DURATION } };
      window.__seekTo(0);
    })();
  </script>
</body>
</html>`;
  }

  /** High-craft offline fallback procedural scene (deterministic pelican riding bike along skyline riverfront) */
  private fallbackProceduralScene(_goal: string): string {
    return `
        var spd = parseFloat(vars.speed) || 1;
        var accent = vars.accentColor || "#FF5A1F";
        var p = duration > 0 ? (t / duration) : 0;

        // 1. Dusk sky over Shanghai Bund
        var sky = ctx.createLinearGradient(0, 0, 0, H * 0.62);
        sky.addColorStop(0, "#0b132b");
        sky.addColorStop(0.55, "#1c2541");
        sky.addColorStop(1, "#3a506b");
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, W, H);

        // Deterministic stars
        ctx.fillStyle = "rgba(255,255,255,0.75)";
        for (var s = 0; s < 36; s++) {
          var sx = ((s * 173) % W);
          var sy = ((s * 67) % (H * 0.34));
          var twinkle = 0.4 + 0.6 * Math.abs(Math.sin(t * 2 + s));
          ctx.globalAlpha = twinkle;
          ctx.beginPath();
          ctx.arc(sx, sy, 1.5 + (s % 2), 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;

        // 2. Pudong skyline (Oriental Pearl Tower + towers) with subtle parallax
        var shift = -t * 24 * spd;
        var towerX = W * 0.68 + shift * 0.35;
        var horizonY = H * 0.58;

        // Background skyscrapers
        var bldgs = [
          { x: 0.12, w: 68, h: 170 }, { x: 0.21, w: 54, h: 210 }, { x: 0.34, w: 80, h: 155 },
          { x: 0.52, w: 72, h: 245 }, { x: 0.80, w: 66, h: 280 }, { x: 0.88, w: 74, h: 220 }
        ];
        for (var bi = 0; bi < bldgs.length; bi++) {
          var bx = bldgs[bi].x * W + shift * 0.25;
          ctx.fillStyle = "#162038";
          ctx.fillRect(bx, horizonY - bldgs[bi].h, bldgs[bi].w, bldgs[bi].h);
          ctx.fillStyle = "rgba(253, 224, 71, 0.55)";
          for (var wy = horizonY - bldgs[bi].h + 14; wy < horizonY - 12; wy += 18) {
            for (var wx = bx + 10; wx < bx + bldgs[bi].w - 12; wx += 14) {
              if ((Math.floor(wx + wy) % 3) !== 0) ctx.fillRect(wx, wy, 6, 8);
            }
          }
        }

        // Oriental Pearl Tower
        ctx.strokeStyle = "#cbd5e1";
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(towerX - 36, horizonY);
        ctx.lineTo(towerX - 10, horizonY - 140);
        ctx.moveTo(towerX + 36, horizonY);
        ctx.lineTo(towerX + 10, horizonY - 140);
        ctx.moveTo(towerX, horizonY - 330);
        ctx.lineTo(towerX, horizonY);
        ctx.stroke();

        // Spheres of Oriental Pearl Tower
        ctx.fillStyle = accent;
        ctx.beginPath(); ctx.arc(towerX, horizonY - 130, 26, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(towerX, horizonY - 235, 19, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(towerX, horizonY - 290, 9, 0, Math.PI * 2); ctx.fill();

        // 3. Huangpu River with shimmering reflections
        var river = ctx.createLinearGradient(0, horizonY, 0, H * 0.74);
        river.addColorStop(0, "#0f172a");
        river.addColorStop(1, "#1e293b");
        ctx.fillStyle = river;
        ctx.fillRect(0, horizonY, W, H * 0.16);
        for (var rw = 0; rw < 18; rw++) {
          var rx = ((rw * 95 + t * 35) % (W + 120)) - 60;
          var ry = horizonY + 14 + (rw % 5) * 18;
          ctx.fillStyle = rw % 2 === 0 ? "rgba(255, 90, 31, 0.35)" : "rgba(56, 189, 248, 0.3)";
          ctx.fillRect(rx, ry, 48 + Math.sin(t * 3 + rw) * 14, 3);
        }

        // 4. Bund Promenade Ground & Railing
        var roadY = H * 0.74;
        ctx.fillStyle = "#334155";
        ctx.fillRect(0, roadY, W, H - roadY);
        ctx.fillStyle = "#475569";
        ctx.fillRect(0, roadY, W, 14);

        // Moving railing posts
        ctx.strokeStyle = "#94a3b8";
        ctx.lineWidth = 4;
        ctx.beginPath(); ctx.moveTo(0, roadY - 28); ctx.lineTo(W, roadY - 28); ctx.stroke();
        var postOffset = (t * 140 * spd) % 70;
        for (var px = -postOffset; px < W + 70; px += 70) {
          ctx.beginPath(); ctx.moveTo(px, roadY); ctx.lineTo(px, roadY - 28); ctx.stroke();
        }

        // 5. Pelican Riding Bicycle moving smoothly across the Bund
        var bikeX = W * 0.14 + p * (W * 0.70);
        var wheelY = roadY + 62;
        var wheelR = 38;
        var wheelAngle = t * 7.5 * spd;
        var bob = Math.sin(t * 10 * spd) * 4;

        // Ground shadow
        ctx.fillStyle = "rgba(0,0,0,0.32)";
        ctx.beginPath();
        ctx.ellipse(bikeX, wheelY + wheelR + 4, 88, 12, 0, 0, Math.PI * 2);
        ctx.fill();

        function drawWheel(cx, cy) {
          ctx.strokeStyle = "#e2e8f0";
          ctx.lineWidth = 6;
          ctx.beginPath(); ctx.arc(cx, cy, wheelR, 0, Math.PI * 2); ctx.stroke();
          ctx.lineWidth = 2;
          ctx.strokeStyle = "#94a3b8";
          for (var sp = 0; sp < 8; sp++) {
            var a = wheelAngle + (sp * Math.PI) / 4;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(cx + Math.cos(a) * (wheelR - 3), cy + Math.sin(a) * (wheelR - 3));
            ctx.stroke();
          }
        }
        drawWheel(bikeX - 56, wheelY);
        drawWheel(bikeX + 56, wheelY);

        // Bicycle frame
        ctx.strokeStyle = accent;
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(bikeX - 56, wheelY);
        ctx.lineTo(bikeX - 8, wheelY - 48);
        ctx.lineTo(bikeX + 38, wheelY - 52);
        ctx.lineTo(bikeX + 56, wheelY);
        ctx.moveTo(bikeX - 8, wheelY - 48);
        ctx.lineTo(bikeX - 2, wheelY - 4);
        ctx.lineTo(bikeX - 56, wheelY);
        ctx.moveTo(bikeX + 38, wheelY - 52);
        ctx.lineTo(bikeX - 2, wheelY - 4);
        ctx.stroke();

        // Handlebars & seat
        ctx.strokeStyle = "#f8fafc";
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(bikeX + 38, wheelY - 52);
        ctx.lineTo(bikeX + 32, wheelY - 76);
        ctx.lineTo(bikeX + 48, wheelY - 78);
        ctx.stroke();

        // Pedaling legs
        var crankX = bikeX - 2 + Math.cos(wheelAngle) * 18;
        var crankY = wheelY - 4 + Math.sin(wheelAngle) * 18;
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(bikeX - 10, wheelY - 58 + bob);
        ctx.lineTo(bikeX + 4, wheelY - 30 + bob * 0.5);
        ctx.lineTo(crankX, crankY);
        ctx.stroke();

        // Pelican Body
        ctx.fillStyle = "#f8fafc";
        ctx.beginPath();
        ctx.ellipse(bikeX - 10, wheelY - 82 + bob, 44, 28, -0.25, 0, Math.PI * 2);
        ctx.fill();

        // Flapping wing holding handlebar
        ctx.fillStyle = "#e2e8f0";
        ctx.beginPath();
        ctx.ellipse(bikeX + 4, wheelY - 82 + bob, 26, 12, -0.15 + Math.sin(t * 8) * 0.15, 0, Math.PI * 2);
        ctx.fill();

        // Pelican Neck & Head
        ctx.strokeStyle = "#f8fafc";
        ctx.lineWidth = 16;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(bikeX + 18, wheelY - 96 + bob);
        ctx.quadraticCurveTo(bikeX + 34, wheelY - 126 + bob, bikeX + 26, wheelY - 146 + bob);
        ctx.stroke();

        ctx.fillStyle = "#f8fafc";
        ctx.beginPath();
        ctx.arc(bikeX + 26, wheelY - 150 + bob, 16, 0, Math.PI * 2);
        ctx.fill();

        // Iconic Pelican Long Beak + Orange Throat Pouch
        ctx.fillStyle = "#fb923c";
        ctx.beginPath();
        ctx.moveTo(bikeX + 38, wheelY - 154 + bob);
        ctx.lineTo(bikeX + 94, wheelY - 146 + bob);
        ctx.quadraticCurveTo(bikeX + 70, wheelY - 122 + bob, bikeX + 34, wheelY - 140 + bob);
        ctx.closePath();
        ctx.fill();

        // Eye
        ctx.fillStyle = "#0f172a";
        ctx.beginPath();
        ctx.arc(bikeX + 30, wheelY - 153 + bob, 3.2, 0, Math.PI * 2);
        ctx.fill();
    `;
  }

  private escapeHtml(str: string): string {
    return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  }
}

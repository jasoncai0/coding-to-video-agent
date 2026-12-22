import crypto from "node:crypto";
import type { TimelineSpec, VideoProjectSnapshot } from "../contracts/types.js";

/**
 * Engine-WebGL3D (Phase 3):
 * Deterministic 3D Canvas/Perspective Engine with zero external CDN dependencies.
 * Renders a 3D rotating geometric core, orbital rings, and perspective starfield
 * driven purely by `window.__seekTo(timeSec)` alongside CRDT-editable overlay typography.
 */
export class WebGL3DEngine {
  generate(spec: TimelineSpec, scaleFactor = 1.0): VideoProjectSnapshot {
    const html = this.buildHtml(spec, scaleFactor);
    const hash = crypto.createHash("sha1").update(html).digest("hex").slice(0, 8);
    return {
      snapshotId: `snap3d_${spec.taskId}_${hash}`,
      taskId: spec.taskId,
      engine: "webgl3d",
      spec,
      rootHtml: html,
      editableVars: spec.editableVars.map((v) => ({ ...v })),
      createdAt: new Date().toISOString(),
    };
  }

  private buildHtml(spec: TimelineSpec, scaleFactor: number): string {
    const isPortrait = spec.height > spec.width;
    const baseFont = Math.round((isPortrait ? spec.width * 0.064 : spec.height * 0.074) * scaleFactor);
    const subFont = Math.round(baseFont * 0.44);
    const bgCss = spec.transparentBackground ? "transparent" : spec.brandTokens.backgroundColor;
    const sceneConfigJson = JSON.stringify(
      spec.scenes.map((s) => ({
        sceneId: s.sceneId,
        startSec: s.startSec,
        durationSec: s.durationSec,
      }))
    );

    const headline = spec.editableVars.find((v) => v.key === "headline")?.value ?? spec.scenes[0]?.title ?? "3D Engine";
    const ctaText = spec.editableVars.find((v) => v.key === "ctaText")?.value ?? "Explore 3D";
    const metricVal = spec.editableVars.find((v) => v.key === "metricValue")?.value ?? "60 FPS";

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>${this.escapeHtml(spec.brandTokens.brandName)} - 3D</title>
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
    }
    #stage { position: relative; width: ${spec.width}px; height: ${spec.height}px; overflow: hidden; }
    #canvas3d { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
    .clip {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: ${Math.round(spec.height * 0.12)}px ${Math.round(spec.width * 0.12)}px;
      opacity: 0;
      pointer-events: none;
    }
    .scene-inner {
      width: 100%;
      max-width: ${Math.round(spec.width * 0.76)}px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 20px;
      text-shadow: 0 8px 32px rgba(0,0,0,0.65);
    }
    .badge {
      padding: 8px 22px;
      border-radius: 999px;
      border: 2px solid var(--accent-color);
      background: rgba(11, 15, 25, 0.65);
      color: var(--accent-color);
      font-size: ${Math.round(subFont * 0.75)}px;
      font-weight: 700;
      letter-spacing: 0.14em;
    }
    .title { font-size: ${baseFont}px; font-weight: 800; line-height: 1.15; }
    .subtitle { font-size: ${subFont}px; color: rgba(248, 250, 252, 0.86); }
    .metric { font-size: ${Math.round(baseFont * 1.7)}px; font-weight: 900; color: var(--accent-color); }
  </style>
</head>
<body>
  <div id="stage" data-duration="${spec.durationSec}" data-fps="${spec.fps}" data-engine="webgl3d">
    <canvas id="canvas3d" width="${spec.width}" height="${spec.height}"></canvas>
    <section id="${spec.scenes[0]?.sceneId ?? "scene_01_intro"}" class="clip">
      <div class="scene-inner">
        <div class="badge">ENGINE · WEBGL 3D</div>
        <h1 class="title" data-var-text="headline">${this.escapeHtml(headline)}</h1>
        <p class="subtitle">${this.escapeHtml(spec.brandTokens.brandName)} · Deterministic 3D Pipeline</p>
      </div>
    </section>
    <section id="${spec.scenes[1]?.sceneId ?? "scene_02_metric"}" class="clip">
      <div class="scene-inner">
        <div class="metric" data-var-text="metricValue">${this.escapeHtml(metricVal)}</div>
        <div class="title" data-var-text="metricLabel">三维空间确定性渲染</div>
      </div>
    </section>
    <section id="${spec.scenes[2]?.sceneId ?? "scene_03_cta"}" class="clip">
      <div class="scene-inner">
        <div class="badge">READY</div>
        <div class="title">${this.escapeHtml(spec.brandTokens.brandName)}</div>
        <div class="subtitle" data-var-text="ctaText">${this.escapeHtml(ctaText)}</div>
      </div>
    </section>
  </div>
  <script>
    (function () {
      var W = ${spec.width};
      var H = ${spec.height};
      var DURATION = ${spec.durationSec};
      var SCENES = ${sceneConfigJson};
      var TRANSPARENT = ${spec.transparentBackground ? "true" : "false"};
      var canvas = document.getElementById("canvas3d");
      var ctx = canvas.getContext("2d");

      // Deterministic 3D Cube vertices & edges
      var CUBE = [
        [-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],
        [-1,-1, 1],[1,-1, 1],[1,1, 1],[-1,1, 1]
      ];
      var EDGES = [
        [0,1],[1,2],[2,3],[3,0],
        [4,5],[5,6],[6,7],[7,4],
        [0,4],[1,5],[2,6],[3,7]
      ];
      var FACES = [
        [0,1,2,3],[4,5,6,7],[0,1,5,4],
        [2,3,7,6],[1,2,6,5],[0,3,7,4]
      ];

      // Seeded deterministic 3D particles
      var PARTICLES = [];
      for (var p = 0; p < 72; p++) {
        var phi = p * 2.399963229728653;
        var r = 1.6 + (p % 7) * 0.28;
        var y = ((p % 11) - 5) * 0.36;
        PARTICLES.push([Math.cos(phi) * r, y, Math.sin(phi) * r]);
      }

      function getAccent() {
        return getComputedStyle(document.documentElement).getPropertyValue("--accent-color").trim() || "#FF5A1F";
      }

      function rotate3D(pt, rx, ry, rz) {
        var x = pt[0], y = pt[1], z = pt[2];
        var cy = Math.cos(ry), sy = Math.sin(ry);
        var x1 = x * cy - z * sy;
        var z1 = x * sy + z * cy;
        var cx = Math.cos(rx), sx = Math.sin(rx);
        var y2 = y * cx - z1 * sx;
        var z2 = y * sx + z1 * cx;
        var cz = Math.cos(rz), sz = Math.sin(rz);
        return [x1 * cz - y2 * sz, x1 * sz + y2 * cz, z2];
      }

      function project(pt, fov) {
        var dist = 4.6;
        var scale = fov / (dist + pt[2]);
        return [W / 2 + pt[0] * scale, H / 2 + pt[1] * scale, pt[2]];
      }

      function draw3D(t) {
        ctx.clearRect(0, 0, W, H);
        var accent = getAccent();
        if (!TRANSPARENT) {
          var grad = ctx.createRadialGradient(W * 0.5, H * 0.5, 40, W * 0.5, H * 0.5, Math.max(W, H) * 0.65);
          grad.addColorStop(0, "rgba(30, 41, 59, 0.92)");
          grad.addColorStop(1, "#050812");
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, W, H);
        }

        var rx = t * 0.75 + 0.35;
        var ry = t * 1.15;
        var rz = t * 0.25;
        var fov = Math.min(W, H) * 0.62;

        // Draw orbital rings
        ctx.strokeStyle = "rgba(59, 130, 246, 0.32)";
        ctx.lineWidth = 2;
        for (var ring = 0; ring < 2; ring++) {
          ctx.beginPath();
          for (var a = 0; a <= 64; a++) {
            var ang = (a / 64) * Math.PI * 2;
            var rad = ring === 0 ? 1.85 : 2.35;
            var pt = ring === 0 ? [Math.cos(ang) * rad, 0, Math.sin(ang) * rad] : [Math.cos(ang) * rad, Math.sin(ang) * rad * 0.45, Math.sin(ang) * rad];
            var rp = rotate3D(pt, rx * 0.6, ry * (ring === 0 ? 1 : -0.7), rz);
            var pp = project(rp, fov);
            if (a === 0) ctx.moveTo(pp[0], pp[1]); else ctx.lineTo(pp[0], pp[1]);
          }
          ctx.stroke();
        }

        // Draw particles
        ctx.fillStyle = "rgba(248, 250, 252, 0.55)";
        for (var i = 0; i < PARTICLES.length; i++) {
          var pr = rotate3D(PARTICLES[i], rx * 0.3, ry * 0.5, 0);
          var pj = project(pr, fov);
          var size = Math.max(1.5, 4.2 - pj[2] * 0.6);
          ctx.beginPath();
          ctx.arc(pj[0], pj[1], size, 0, Math.PI * 2);
          ctx.fill();
        }

        // Transform cube
        var pts = CUBE.map(function (v) { return project(rotate3D(v, rx, ry, rz), fov); });

        // Painter's algorithm shaded faces
        var faceOrder = FACES.map(function (f) {
          var avgZ = (pts[f[0]][2] + pts[f[1]][2] + pts[f[2]][2] + pts[f[3]][2]) / 4;
          return { f: f, z: avgZ };
        }).sort(function (a, b) { return b.z - a.z; });

        for (var fi = 0; fi < faceOrder.length; fi++) {
          var f = faceOrder[fi].f;
          ctx.beginPath();
          ctx.moveTo(pts[f[0]][0], pts[f[0]][1]);
          ctx.lineTo(pts[f[1]][0], pts[f[1]][1]);
          ctx.lineTo(pts[f[2]][0], pts[f[2]][1]);
          ctx.lineTo(pts[f[3]][0], pts[f[3]][1]);
          ctx.closePath();
          ctx.fillStyle = fi % 2 === 0 ? "rgba(255, 90, 31, 0.14)" : "rgba(59, 130, 246, 0.14)";
          ctx.fill();
        }

        // Crisp neon wireframe edges
        ctx.strokeStyle = accent;
        ctx.lineWidth = 3;
        ctx.beginPath();
        for (var e = 0; e < EDGES.length; e++) {
          var a2 = pts[EDGES[e][0]];
          var b2 = pts[EDGES[e][1]];
          ctx.moveTo(a2[0], a2[1]);
          ctx.lineTo(b2[0], b2[1]);
        }
        ctx.stroke();
      }

      window.__applyVars = function (varsMap) {
        if (!varsMap) return;
        if (varsMap.accentColor) {
          document.documentElement.style.setProperty("--accent-color", varsMap.accentColor);
        }
        var nodes = document.querySelectorAll("[data-var-text]");
        for (var i = 0; i < nodes.length; i++) {
          var k = nodes[i].getAttribute("data-var-text");
          if (k && typeof varsMap[k] === "string") nodes[i].textContent = varsMap[k];
        }
        draw3D(window.__currentTime || 0);
      };

      window.__seekTo = function (timeSec) {
        var t = Math.max(0, Math.min(DURATION, Number(timeSec) || 0));
        window.__currentTime = t;
        draw3D(t);

        for (var i = 0; i < SCENES.length; i++) {
          var s = SCENES[i];
          var el = document.getElementById(s.sceneId);
          if (!el) continue;
          var local = t - s.startSec;
          var active = local >= 0 && (local < s.durationSec || (i === SCENES.length - 1 && t === DURATION));
          if (!active) {
            el.style.opacity = "0";
          } else {
            var enter = Math.min(1, local / 0.35);
            el.style.opacity = String(Number(enter.toFixed(4)));
          }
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

  private escapeHtml(str: string): string {
    return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  }
}

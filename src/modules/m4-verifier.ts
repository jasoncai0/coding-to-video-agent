import fs from "node:fs";
import { chromium } from "playwright-core";
import type {
  DiagnosticIssue,
  DiagnosticReport,
  VideoProjectSnapshot,
} from "../contracts/types.js";
import { LlmGatewayClient } from "../providers/llm-client.js";

export function detectChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter((p): p is string => Boolean(p));

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

/**
 * M4: Multi-Layer Verification & Self-Healing Verifier
 * - L1 Static Contract Lint (<200ms, zero model cost):
 *   blocks wall-clock / non-deterministic APIs, validates __seekTo contract & track non-overlap
 * - L2 Headless Chromium Layout & Safe-Area Check (1-3s):
 *   seeks to verification sample timestamps, asserts zero JS errors, checks 90% action-safe bounds
 * - L3 VLM Critique Hook:
 *   computes deterministic quality score in offline MVP; ready to plug VLM endpoint
 */
export class VideoVerifier {
  constructor(private readonly llmClient = new LlmGatewayClient()) {}

  runL1StaticLint(snapshot: VideoProjectSnapshot): DiagnosticIssue[] {
    const issues: DiagnosticIssue[] = [];
    const html = snapshot.rootHtml;

    const forbiddenPatterns: Array<{ code: string; regex: RegExp; hint: string }> = [
      { code: "FORBIDDEN_DATE_NOW", regex: /\bDate\.now\s*\(/, hint: "Use timeline time parameter instead of Date.now()" },
      { code: "FORBIDDEN_MATH_RANDOM", regex: /\bMath\.random\s*\(/, hint: "Use seeded PRNG instead of Math.random()" },
      { code: "FORBIDDEN_TIMER", regex: /\b(setTimeout|setInterval|requestAnimationFrame)\s*\(/, hint: "Bind animation to window.__seekTo(t) instead of timers" },
      { code: "FORBIDDEN_NETWORK_FETCH", regex: /\bfetch\s*\(/, hint: "Pre-fetch all assets to local sandbox directory" },
      { code: "FORBIDDEN_MEDIA_PLAY", regex: /\.play\s*\(/, hint: "Never call .play() on media; seek deterministically" },
    ];

    for (const rule of forbiddenPatterns) {
      if (rule.regex.test(html)) {
        issues.push({
          layer: "L1_STATIC",
          severity: "error",
          code: rule.code,
          message: `Non-deterministic API detected (${rule.code})`,
          fixHint: rule.hint,
        });
      }
    }

    if (!html.includes("window.__seekTo")) {
      issues.push({
        layer: "L1_STATIC",
        severity: "error",
        code: "MISSING_SEEK_CONTRACT",
        message: "Render Contract violation: window.__seekTo is missing",
        fixHint: "Expose window.__seekTo(timeSec) for deterministic frame stepping",
      });
    }

    // Track overlap & duration boundary check
    const byTrack = new Map<number, Array<{ id: string; start: number; end: number }>>();
    for (const scene of snapshot.spec.scenes) {
      const end = Number((scene.startSec + scene.durationSec).toFixed(3));
      if (end > snapshot.spec.durationSec + 0.05) {
        issues.push({
          layer: "L1_STATIC",
          severity: "error",
          code: "DURATION_OVERRUN",
          elementId: scene.sceneId,
          message: `Scene ${scene.sceneId} ends at ${end}s > root duration ${snapshot.spec.durationSec}s`,
        });
      }
      const list = byTrack.get(scene.trackIndex) ?? [];
      list.push({ id: scene.sceneId, start: scene.startSec, end });
      byTrack.set(scene.trackIndex, list);
    }

    for (const [track, items] of byTrack.entries()) {
      items.sort((a, b) => a.start - b.start);
      for (let i = 1; i < items.length; i++) {
        if (items[i].start < items[i - 1].end - 0.001) {
          issues.push({
            layer: "L1_STATIC",
            severity: "error",
            code: "TRACK_OVERLAP",
            elementId: items[i].id,
            message: `Track ${track} overlap between ${items[i - 1].id} and ${items[i].id}`,
          });
        }
      }
    }

    return issues;
  }

  async runL2LayoutCheck(
    snapshot: VideoProjectSnapshot
  ): Promise<{ issues: DiagnosticIssue[]; firstKeyframePngBase64?: string }> {
    const issues: DiagnosticIssue[] = [];
    let firstKeyframePngBase64: string | undefined;
    const executablePath = detectChromiumExecutable();
    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const page = await browser.newPage({
        viewport: { width: snapshot.spec.width, height: snapshot.spec.height },
      });

      const runtimeErrors: string[] = [];
      page.on("pageerror", (err) => runtimeErrors.push(err.message));

      await page.setContent(snapshot.rootHtml, { waitUntil: "load" });

      const marginX = snapshot.spec.width * ((1 - snapshot.spec.safeArea.actionSafeRatio) / 2);
      const marginY = snapshot.spec.height * ((1 - snapshot.spec.safeArea.actionSafeRatio) / 2);

      for (const sampleSec of snapshot.spec.verificationSampleTimesSec) {
        await page.evaluate((t) => {
          (window as unknown as { __seekTo: (sec: number) => void }).__seekTo(t);
        }, sampleSec);

        if (!firstKeyframePngBase64) {
          const buf = await page.screenshot({ type: "png" });
          firstKeyframePngBase64 = buf.toString("base64");
        }

        const check = await page.evaluate(
          ({ minX, maxX, minY, maxY }) => {
            const visibleClips = Array.from(document.querySelectorAll(".clip")).filter((el) => {
              const style = window.getComputedStyle(el);
              return parseFloat(style.opacity) > 0.1;
            });

            const overflows: Array<{ id: string; detail: string }> = [];
            for (const clip of visibleClips) {
              const inner = clip.querySelector(".scene-inner") ?? clip;
              const rect = inner.getBoundingClientRect();
              if (
                rect.left < minX - 2 ||
                rect.right > maxX + 2 ||
                rect.top < minY - 2 ||
                rect.bottom > maxY + 2
              ) {
                overflows.push({
                  id: clip.id || "clip",
                  detail: `box=[${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.right)},${Math.round(rect.bottom)}]`,
                });
              }
            }
            return { visibleCount: visibleClips.length, overflows };
          },
          {
            minX: marginX,
            maxX: snapshot.spec.width - marginX,
            minY: marginY,
            maxY: snapshot.spec.height - marginY,
          }
        );

        if (check.visibleCount === 0) {
          issues.push({
            layer: "L2_LAYOUT",
            severity: "error",
            code: "BLANK_FRAME",
            timeSec: sampleSec,
            message: `No visible scene clip at t=${sampleSec}s`,
          });
        }

        for (const ov of check.overflows) {
          issues.push({
            layer: "L2_LAYOUT",
            severity: "error",
            code: "SAFE_AREA_OVERFLOW",
            timeSec: sampleSec,
            elementId: ov.id,
            message: `Element ${ov.id} overflows 90% action-safe box at t=${sampleSec}s (${ov.detail})`,
            fixHint: "Reduce base font scale or increase container padding",
          });
        }
      }

      for (const msg of runtimeErrors) {
        issues.push({
          layer: "L2_LAYOUT",
          severity: "error",
          code: "JS_RUNTIME_ERROR",
          message: `Uncaught JS error during seek: ${msg}`,
        });
      }
    } finally {
      await browser.close();
    }

    return { issues, firstKeyframePngBase64 };
  }

  async verify(
    snapshot: VideoProjectSnapshot,
    options?: { skipBrowser?: boolean; goal?: string }
  ): Promise<DiagnosticReport> {
    const l1Issues = this.runL1StaticLint(snapshot);
    const l1Passed = l1Issues.every((i) => i.severity !== "error");

    let l2Issues: DiagnosticIssue[] = [];
    let keyframePng: string | undefined;
    if (l1Passed && !options?.skipBrowser) {
      const l2 = await this.runL2LayoutCheck(snapshot);
      l2Issues = l2.issues;
      keyframePng = l2.firstKeyframePngBase64;
    }
    const l2Passed = l1Passed && l2Issues.every((i) => i.severity !== "error");

    let l3Score = 0.94;
    const l3Issues: DiagnosticIssue[] = [];
    if (l1Passed && l2Passed && keyframePng) {
      const critique = await this.llmClient.critiqueContactSheet({
        taskId: snapshot.taskId,
        goal: options?.goal ?? snapshot.spec.taskId,
        contactSheetBase64Png: keyframePng,
        sampleTimesSec: snapshot.spec.verificationSampleTimesSec,
      });
      l3Score = critique.score;
      if (critique.usedLiveVlm && critique.score < 0.7) {
        l3Issues.push({
          layer: "L3_VLM",
          severity: "error",
          code: "VLM_QUALITY_LOW",
          message: critique.feedback.join("; ") || "VLM visual score below threshold 0.70",
        });
      }
    } else if (!l1Passed || !l2Passed) {
      const errCount = [...l1Issues, ...l2Issues].filter((i) => i.severity === "error").length;
      l3Score = Math.max(0.3, 0.9 - errCount * 0.2);
    }

    const allIssues = [...l1Issues, ...l2Issues, ...l3Issues];
    return {
      passed: l1Passed && l2Passed && l3Issues.every((i) => i.severity !== "error"),
      l1Passed,
      l2Passed,
      l3Score,
      issues: allIssues,
      sampledTimesSec: snapshot.spec.verificationSampleTimesSec,
    };
  }
}

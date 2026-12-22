import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import type { ExportFormat, VideoProjectSnapshot } from "../contracts/types.js";
import { detectChromiumExecutable } from "./m4-verifier.js";

const execFileAsync = promisify(execFile);

export interface RenderExportResult {
  format: ExportFormat;
  outputPath: string;
  frameCount: number;
  shardsUsed: number;
  hasAudioTrack: boolean;
  elapsedMs: number;
}

/**
 * M5: Sharded Parallel Deterministic Renderer & FFmpeg Muxer (Phase 3 Upgrade)
 * - Splits `[0, totalFrames)` into parallel shards across concurrent headless Chromium workers
 * - Injects latest CRDT `varsOverride` into every shard before frame stepping
 * - Muxes synthesized voiceover audio track into MP4 (`-c:a aac -shortest`) when present
 * - Supports transparent WebM Alpha (`libvpx-vp9`, `yuva420p`)
 */
export class DeterministicRenderer {
  async exportVideo(
    snapshot: VideoProjectSnapshot,
    format: ExportFormat,
    outputDir: string,
    varsOverride?: Record<string, string>,
    options?: { concurrency?: number }
  ): Promise<RenderExportResult> {
    const startMs = Date.now();
    const isAlpha = format === "webm_alpha";
    const totalFrames = Math.max(1, Math.round(snapshot.spec.durationSec * snapshot.spec.fps));
    const concurrency = Math.max(1, Math.min(options?.concurrency ?? 3, totalFrames));

    const workDir = path.join(outputDir, `${snapshot.snapshotId}_${format}_frames`);
    await fs.rm(workDir, { recursive: true, force: true });
    await fs.mkdir(workDir, { recursive: true });

    let html = snapshot.rootHtml;
    if (isAlpha) {
      html = html
        .replace(/background:\s*radial-gradient[\s\S]*?;/, "background: transparent;")
        .replace(/\.grid-bg\s*\{[\s\S]*?opacity:\s*[^;]+;/, (m) =>
          m.replace(/opacity:\s*[^;]+;/, "opacity: 0;")
        );
    }

    const executablePath = detectChromiumExecutable();
    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const shardSize = Math.ceil(totalFrames / concurrency);
      const shardTasks: Promise<void>[] = [];

      for (let shardIdx = 0; shardIdx < concurrency; shardIdx++) {
        const startFrame = shardIdx * shardSize;
        const endFrame = Math.min(totalFrames, startFrame + shardSize);
        if (startFrame >= endFrame) break;

        shardTasks.push(
          (async () => {
            const page = await browser.newPage({
              viewport: { width: snapshot.spec.width, height: snapshot.spec.height },
            });
            try {
              await page.setContent(html, { waitUntil: "load" });
              if (varsOverride && Object.keys(varsOverride).length > 0) {
                await page.evaluate((vars) => {
                  (window as unknown as { __applyVars?: (v: Record<string, string>) => void }).__applyVars?.(
                    vars
                  );
                }, varsOverride);
              }

              for (let frame = startFrame; frame < endFrame; frame++) {
                const timeSec = frame / snapshot.spec.fps;
                await page.evaluate((t) => {
                  (window as unknown as { __seekTo: (sec: number) => void }).__seekTo(t);
                }, timeSec);

                const frameFile = path.join(workDir, `frame_${String(frame).padStart(5, "0")}.png`);
                await page.screenshot({
                  path: frameFile,
                  type: "png",
                  omitBackground: isAlpha,
                });
              }
            } finally {
              await page.close();
            }
          })()
        );
      }

      await Promise.all(shardTasks);
    } finally {
      await browser.close();
    }

    const ext = isAlpha ? "webm" : "mp4";
    const outputPath = path.join(outputDir, `${snapshot.snapshotId}.${ext}`);
    const inputPattern = path.join(workDir, "frame_%05d.png");

    let hasAudioTrack = false;
    const audioPath = !isAlpha ? snapshot.spec.voiceoverAudioPath : undefined;
    if (audioPath) {
      try {
        await fs.access(audioPath);
        hasAudioTrack = true;
      } catch {
        hasAudioTrack = false;
      }
    }

    const ffmpegArgs = isAlpha
      ? [
          "-y",
          "-framerate",
          String(snapshot.spec.fps),
          "-i",
          inputPattern,
          "-c:v",
          "libvpx-vp9",
          "-pix_fmt",
          "yuva420p",
          "-auto-alt-ref",
          "0",
          outputPath,
        ]
      : hasAudioTrack && audioPath
        ? [
            "-y",
            "-framerate",
            String(snapshot.spec.fps),
            "-i",
            inputPattern,
            "-i",
            audioPath,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-shortest",
            "-movflags",
            "+faststart",
            outputPath,
          ]
        : [
            "-y",
            "-framerate",
            String(snapshot.spec.fps),
            "-i",
            inputPattern,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            outputPath,
          ];

    await execFileAsync("ffmpeg", ffmpegArgs);
    await fs.rm(workDir, { recursive: true, force: true });

    return {
      format,
      outputPath,
      frameCount: totalFrames,
      shardsUsed: concurrency,
      hasAudioTrack,
      elapsedMs: Date.now() - startMs,
    };
  }
}

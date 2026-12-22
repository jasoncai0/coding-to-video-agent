import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AudioConfig, AudioTimelineAnchor, WordTimestamp } from "../contracts/types.js";

const execFileAsync = promisify(execFile);

/**
 * M2.5: Audio-First Pipeline (Phase 2 Upgrade)
 * - Optionally synthesizes real local voiceover audio via macOS `say` + FFmpeg (zero external API required)
 * - Probes exact audio duration via `ffprobe` and aligns word-level timestamps & BGM beat anchors
 * - Outputs `voiceoverAudioPath` so M5 FFmpeg muxes real synchronized audio into final MP4
 */
export class AudioFirstPipeline {
  async prepare(
    audioConfig: AudioConfig | undefined,
    targetDurationSec: number,
    options?: { outputDir?: string; taskId?: string; synthesizeAudio?: boolean }
  ): Promise<AudioTimelineAnchor & { voiceoverAudioPath?: string }> {
    const bpm = 120; // 0.5s per beat
    const beatInterval = 60 / bpm;
    const beatTimestampsSec: number[] = [];
    for (let t = 0; t <= targetDurationSec; t = Number((t + beatInterval).toFixed(3))) {
      beatTimestampsSec.push(t);
    }

    const wordTimestamps: WordTimestamp[] = [];
    let voiceoverDurationSec = 0;
    let voiceoverAudioPath: string | undefined;
    const text = audioConfig?.voiceoverText?.trim();

    if (text) {
      if (options?.synthesizeAudio && options.outputDir && options.taskId && process.platform === "darwin") {
        try {
          await fs.mkdir(options.outputDir, { recursive: true });
          const aiffPath = path.join(options.outputDir, `${options.taskId}_vo.aiff`);
          const wavPath = path.join(options.outputDir, `${options.taskId}_vo.wav`);
          await execFileAsync("say", ["-o", aiffPath, text]);
          await execFileAsync("ffmpeg", [
            "-y",
            "-i",
            aiffPath,
            "-af",
            "loudnorm=I=-14:TP=-1.5:LRA=11",
            "-ar",
            "44100",
            "-ac",
            "2",
            wavPath,
          ]);
          await fs.rm(aiffPath, { force: true });
          voiceoverAudioPath = wavPath;

          const { stdout } = await execFileAsync("ffprobe", [
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            wavPath,
          ]);
          const probed = parseFloat(stdout.trim());
          if (Number.isFinite(probed) && probed > 0) {
            voiceoverDurationSec = Number(probed.toFixed(3));
          }
        } catch {
          // Graceful fallback to estimated timing if `say` or `ffprobe` unavailable
        }
      }

      const tokens = text
        .split(/[\s，。！？,!.]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const totalChars = Math.max(1, tokens.reduce((acc, w) => acc + w.length, 0));
      const effectiveDur =
        voiceoverDurationSec > 0
          ? Math.min(targetDurationSec, voiceoverDurationSec)
          : Math.min(targetDurationSec, Math.max(2.4, totalChars * 0.22));

      let cursor = 0.15;
      for (const word of tokens) {
        const dur = Number(((word.length / totalChars) * Math.max(0.5, effectiveDur - 0.3)).toFixed(3));
        wordTimestamps.push({
          word,
          startSec: Number(cursor.toFixed(3)),
          endSec: Number((cursor + dur).toFixed(3)),
        });
        cursor += dur;
      }
      if (voiceoverDurationSec === 0) {
        voiceoverDurationSec = Number(cursor.toFixed(3));
      }
    }

    const snapToBeat = (sec: number): number => {
      if (!audioConfig?.beatSync || beatTimestampsSec.length === 0) return Number(sec.toFixed(2));
      let nearest = beatTimestampsSec[0];
      let minDiff = Math.abs(sec - nearest);
      for (const b of beatTimestampsSec) {
        const diff = Math.abs(sec - b);
        if (diff < minDiff) {
          minDiff = diff;
          nearest = b;
        }
      }
      return nearest;
    };

    const cut1 = snapToBeat(targetDurationSec * 0.34);
    const cut2 = snapToBeat(targetDurationSec * 0.68);

    return {
      hasVoiceover: Boolean(text),
      voiceoverDurationSec,
      wordTimestamps,
      beatTimestampsSec,
      recommendedSceneCutsSec: [0, cut1, cut2, targetDurationSec],
      voiceoverAudioPath,
    };
  }
}

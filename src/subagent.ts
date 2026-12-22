import path from "node:path";
import { TaskStateMachine } from "./contracts/state-machine.js";
import type {
  ExportFormat,
  VideoDeliveryPayload,
  VideoProjectSnapshot,
  VideoTaskSpec,
} from "./contracts/types.js";
import { AssetPermissionTree, ContextAdapter } from "./modules/m1-context-adapter.js";
import { SpecPlanner } from "./modules/m2-spec-planner.js";
import { AudioFirstPipeline } from "./modules/m25-audio-pipeline.js";
import { CodegenEngine } from "./modules/m3-codegen-engine.js";
import { VideoVerifier } from "./modules/m4-verifier.js";
import { DeterministicRenderer } from "./modules/m5-renderer.js";
import { CrdtCanvasBridge } from "./modules/m6-crdt-bridge.js";
import { CreditLedger } from "./modules/m7-credit-ledger.js";
import { createLlmProvider, loadDotEnv, type LlmProvider } from "./providers/llm-provider.js";

export interface SessionRecord {
  task: VideoTaskSpec;
  fsm: TaskStateMachine;
  freezeId: string;
  snapshot?: VideoProjectSnapshot;
  delivery?: VideoDeliveryPayload;
}

/**
 * Coding-to-Video Design Sub-Agent (Orchestrator)
 * Embeddable inside a Design Main Agent AND exposed via Dual-Entry Async Session API.
 */
export class CodingToVideoSubAgent {
  readonly assetTree = new AssetPermissionTree();
  readonly contextAdapter = new ContextAdapter(this.assetTree);
  readonly audioPipeline = new AudioFirstPipeline();
  readonly llmProvider: LlmProvider;
  readonly specPlanner: SpecPlanner;
  readonly codegen = new CodegenEngine();
  readonly verifier = new VideoVerifier();
  readonly renderer = new DeterministicRenderer();
  readonly crdtBridge = new CrdtCanvasBridge();
  readonly creditLedger = new CreditLedger();

  private readonly sessions = new Map<string, SessionRecord>();

  constructor(
    private readonly outputDir = path.resolve(process.cwd(), "output"),
    provider?: LlmProvider
  ) {
    loadDotEnv();
    this.llmProvider = provider ?? createLlmProvider();
    this.specPlanner = new SpecPlanner(this.llmProvider);
  }

  async runTask(
    task: VideoTaskSpec,
    options?: {
      skipBrowserVerify?: boolean;
      previewBaseUrl?: string;
      synthesizeAudio?: boolean;
      useLiveLlm?: boolean;
      providerOverride?: LlmProvider;
    }
  ): Promise<VideoDeliveryPayload> {
    const fsm = new TaskStateMachine("INIT");
    const freeze = this.creditLedger.preFreeze(
      task.tenantId,
      task.taskId,
      task.reasoningTier,
      task.constraints.durationSec
    );

    const session: SessionRecord = { task, fsm, freezeId: freeze.freezeId };
    this.sessions.set(task.taskId, session);

    try {
      // M1: Permission check + Progressive Asset Loading + CRDT HumanEditDiff Catch-up
      const humanDiff =
        task.mode === "iterate"
          ? this.crdtBridge.computeHumanEditDiff(task.targetNodeId)
          : undefined;
      const ctx = this.contextAdapter.assemble(task, humanDiff);

      // M2.5: Audio-First anchors (+ optional local TTS synthesis)
      fsm.transition("AUDIO_PREP", "Context assembled and authorized");
      const audioAnchor = await this.audioPipeline.prepare(
        task.audioConfig,
        task.constraints.durationSec,
        {
          outputDir: this.outputDir,
          taskId: task.taskId,
          synthesizeAudio: options?.synthesizeAudio,
        }
      );

      // M2: Spec-Driven TimelineSpec (Live LLM via LlmProvider or deterministic baseline)
      fsm.transition("PLANNING", "Audio anchors ready");
      const shouldUseLive = options?.useLiveLlm ?? this.llmProvider.available;
      const planOutcome = shouldUseLive
        ? await this.specPlanner.planWithLlm(ctx, audioAnchor, options?.providerOverride)
        : { spec: this.specPlanner.plan(ctx, audioAnchor), usedLiveLlm: false };
      const spec = planOutcome.spec;

      // M3 <-> M4: Bounded Codegen & Self-Healing Verification Loop (<= maxRepairRounds)
      fsm.transition("CODING", `Engine routed to ${spec.engine}`);
      let snapshot = this.codegen.generate(spec);
      let repairRoundsUsed = 0;

      fsm.transition("VERIFYING", "Running L1/L2/L3 checks");
      let report = await this.verifier.verify(snapshot, {
        skipBrowser: options?.skipBrowserVerify,
        goal: task.goal,
      });

      while (!report.passed && repairRoundsUsed < task.budget.maxRepairRounds) {
        repairRoundsUsed += 1;
        fsm.transition("CODING", `Self-healing round ${repairRoundsUsed}`);
        snapshot = this.codegen.repair(snapshot, report, repairRoundsUsed);
        fsm.transition("VERIFYING", `Re-verifying round ${repairRoundsUsed}`);
        report = await this.verifier.verify(snapshot, {
          skipBrowser: options?.skipBrowserVerify,
          goal: task.goal,
        });
      }

      if (report.passed) {
        fsm.transition("PREVIEW_READY", "All verification checks passed");
      } else {
        fsm.transition("DEGRADED_PREVIEW", "Reached max repair rounds with remaining warnings");
      }

      // M6: Mount to CRDT Collaborative Canvas
      const node = this.crdtBridge.mountSnapshot(task.canvasId, task.targetNodeId, snapshot);
      const base = options?.previewBaseUrl ?? "http://127.0.0.1:4177";

      const delivery: VideoDeliveryPayload = {
        taskId: task.taskId,
        nodeId: node.nodeId,
        state: fsm.state,
        engineUsed: snapshot.engine,
        projectSnapshotId: snapshot.snapshotId,
        previewBundleUrl: `${base}/preview/${snapshot.snapshotId}`,
        durationSec: spec.durationSec,
        fps: spec.fps,
        editableVars: node.editableVars,
        verificationSummary: {
          l1Passed: report.l1Passed,
          l2Passed: report.l2Passed,
          l3Score: report.l3Score,
          repairRoundsUsed,
          warnings: report.issues.map((i) => `[${i.code}] ${i.message}`),
        },
        llmTrace: {
          usedLiveLlm: planOutcome.usedLiveLlm,
          ...planOutcome.llmTrace,
        },
      };

      session.snapshot = snapshot;
      session.delivery = delivery;
      return delivery;
    } catch (err) {
      if (fsm.state !== "FAILED") {
        fsm.transition("FAILED", err instanceof Error ? err.message : String(err));
      }
      this.creditLedger.refundAll(freeze.freezeId);
      throw err;
    }
  }

  patchCanvasVars(taskId: string, patch: Record<string, string>): VideoDeliveryPayload {
    const session = this.sessions.get(taskId);
    if (!session || !session.delivery) {
      throw new Error(`SESSION_NOT_FOUND: ${taskId}`);
    }
    if (session.fsm.state !== "HUMAN_EDITING") {
      session.fsm.transition("HUMAN_EDITING", "User edited canvas variables");
    }
    const node = this.crdtBridge.applyHumanVarPatch(session.delivery.nodeId, patch);
    session.delivery.editableVars = node.editableVars;
    session.fsm.transition("PREVIEW_READY", "CRDT variables converged");
    session.delivery.state = session.fsm.state;
    return session.delivery;
  }

  async exportSession(
    taskId: string,
    formats?: ExportFormat[]
  ): Promise<{ exports: Partial<Record<ExportFormat, string>>; settledCredits: number }> {
    const session = this.sessions.get(taskId);
    if (!session || !session.snapshot || !session.delivery) {
      throw new Error(`SESSION_NOT_READY: ${taskId}`);
    }

    session.fsm.transition("RENDERING", "Export triggered");
    try {
      const targetFormats = formats ?? session.task.constraints.exportFormats;
      const node = this.crdtBridge.getNode(session.delivery.nodeId);
      const exportsMap: Partial<Record<ExportFormat, string>> = {};
      let totalRenderedFrames = 0;

      for (const fmt of targetFormats) {
        const res = await this.renderer.exportVideo(
          session.snapshot,
          fmt,
          this.outputDir,
          node?.currentVars
        );
        exportsMap[fmt] = res.outputPath;
        totalRenderedFrames += res.frameCount;
      }

      const settled = this.creditLedger.settle(
        session.freezeId,
        session.task.reasoningTier,
        session.snapshot.engine,
        totalRenderedFrames
      );

      session.fsm.transition("PUBLISHED", "Render exported and credit settled");
      session.delivery.state = session.fsm.state;
      session.delivery.exports = exportsMap;

      return { exports: exportsMap, settledCredits: settled.settledCredits };
    } catch (err) {
      session.fsm.transition("FAILED", err instanceof Error ? err.message : String(err));
      this.creditLedger.refundAll(session.freezeId);
      throw err;
    }
  }

  getSession(taskId: string): SessionRecord | undefined {
    return this.sessions.get(taskId);
  }
}

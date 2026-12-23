import path from "node:path";
import { TaskStateMachine } from "./contracts/state-machine.js";
import type {
  ExportFormat,
  TaskProgressEvent,
  TaskState,
  VideoDeliveryPayload,
  VideoProjectSnapshot,
  VideoTaskSpec,
} from "./contracts/types.js";
import { AssetPermissionTree, ContextAdapter } from "./modules/m1-context-adapter.js";
import { SpecPlanner, type PlanOutcome } from "./modules/m2-spec-planner.js";
import { AudioFirstPipeline } from "./modules/m25-audio-pipeline.js";
import { CodegenEngine } from "./modules/m3-codegen-engine.js";
import { VisualSceneCodegen } from "./modules/m3-scene-codegen.js";
import { VideoVerifier } from "./modules/m4-verifier.js";
import { DeterministicRenderer } from "./modules/m5-renderer.js";
import { CrdtCanvasBridge } from "./modules/m6-crdt-bridge.js";
import { AssetWikiBridge } from "./modules/m6-wiki-bridge.js";
import { CreditLedger } from "./modules/m7-credit-ledger.js";
import { TraceStore, wrapLlmProviderWithTrace } from "./observability/trace-store.js";
import { createLlmProvider, loadDotEnv, type LlmProvider } from "./providers/llm-provider.js";

export interface SessionRecord {
  task: VideoTaskSpec;
  fsm: TaskStateMachine;
  freezeId: string;
  traceId?: string;
  snapshot?: VideoProjectSnapshot;
  delivery?: VideoDeliveryPayload;
  progressLog: TaskProgressEvent[];
}

/**
 * Coding-to-Video Design Sub-Agent (Orchestrator)
 * Embeddable inside a Design Main Agent AND exposed via Dual-Entry Async Session API.
 */
export class CodingToVideoSubAgent {
  readonly assetTree = new AssetPermissionTree();
  readonly contextAdapter = new ContextAdapter(this.assetTree);
  readonly audioPipeline = new AudioFirstPipeline();
  readonly traceStore: TraceStore;
  readonly llmProvider: LlmProvider;
  readonly specPlanner: SpecPlanner;
  readonly codegen = new CodegenEngine();
  readonly visualSceneCodegen: VisualSceneCodegen;
  readonly verifier = new VideoVerifier();
  readonly renderer = new DeterministicRenderer();
  readonly crdtBridge = new CrdtCanvasBridge();
  readonly wikiBridge = new AssetWikiBridge();
  readonly creditLedger = new CreditLedger();

  private readonly sessions = new Map<string, SessionRecord>();

  constructor(
    private readonly outputDir = path.resolve(process.cwd(), "output"),
    provider?: LlmProvider,
    traceStore?: TraceStore
  ) {
    loadDotEnv();
    this.traceStore = traceStore ?? new TraceStore();
    const rawProvider = provider ?? createLlmProvider();
    this.llmProvider = wrapLlmProviderWithTrace(rawProvider, this.traceStore);
    this.specPlanner = new SpecPlanner(this.llmProvider);
    this.visualSceneCodegen = new VisualSceneCodegen(this.llmProvider);
  }

  async runTask(
    task: VideoTaskSpec,
    options?: {
      skipBrowserVerify?: boolean;
      previewBaseUrl?: string;
      synthesizeAudio?: boolean;
      useLiveLlm?: boolean;
      providerOverride?: LlmProvider;
      onProgress?: (event: TaskProgressEvent) => void;
    }
  ): Promise<VideoDeliveryPayload> {
    const startedAt = Date.now();
    const fsm = new TaskStateMachine("INIT");
    const freeze = this.creditLedger.preFreeze(
      task.tenantId,
      task.taskId,
      task.reasoningTier,
      task.constraints.durationSec
    );

    const session: SessionRecord = { task, fsm, freezeId: freeze.freezeId, progressLog: [] };
    this.sessions.set(task.taskId, session);

    const emit = (stage: TaskState, percent: number, label: string, detail?: string): void => {
      const ev: TaskProgressEvent = {
        taskId: task.taskId,
        stage,
        percent,
        label,
        detail,
        elapsedMs: Date.now() - startedAt,
        at: new Date().toISOString(),
      };
      session.progressLog.push(ev);
      options?.onProgress?.(ev);
    };

    try {
      const { result: delivery, traceId } = await this.traceStore.runTurn(
        {
          sessionId: task.canvasId,
          turnId: task.taskId,
          name: `Turn · ${task.goal.slice(0, 36)}`,
          input: {
            goal: task.goal,
            mode: task.mode,
            engineHint: task.engineHint,
            reasoningTier: task.reasoningTier,
            constraints: task.constraints,
          },
          metadata: {
            tenantId: task.tenantId,
            canvasId: task.canvasId,
            entryMode: task.entryMode,
            engineHint: task.engineHint,
            reasoningTier: task.reasoningTier,
          },
        },
        async () => {
          emit("INIT", 8, "M1 鉴权与资产装配", `租户 ${task.tenantId} · 预冻结 ${freeze.frozenCredits} Credits`);
          const ctx = await this.traceStore.runSpan(
            {
              name: "M1 鉴权与上下文装配",
              kind: "step",
              input: { tenantId: task.tenantId, assetRefs: task.assetRefs, mode: task.mode },
            },
            async () => {
              const humanDiff =
                task.mode === "iterate"
                  ? this.crdtBridge.computeHumanEditDiff(task.targetNodeId)
                  : undefined;
              return this.contextAdapter.assemble(task, humanDiff);
            }
          );

          fsm.transition("AUDIO_PREP", "Context assembled and authorized");
          emit(
            "AUDIO_PREP",
            22,
            "M2.5 Audio-First 音画先行",
            task.audioConfig?.voiceoverText ? "合成配音词级时间戳与 120BPM 拍点" : "无旁白，生成 120BPM 拍点网格"
          );
          const audioAnchor = await this.traceStore.runSpan(
            {
              name: "M2.5 Audio-First 音画先行",
              kind: "step",
              input: { audioConfig: task.audioConfig, durationSec: task.constraints.durationSec },
            },
            () =>
              this.audioPipeline.prepare(task.audioConfig, task.constraints.durationSec, {
                outputDir: this.outputDir,
                taskId: task.taskId,
                synthesizeAudio: options?.synthesizeAudio,
              })
          );

          fsm.transition("PLANNING", "Audio anchors ready");
          const shouldUseLive = options?.useLiveLlm ?? this.llmProvider.available;
          const activeProvider = options?.providerOverride
            ? wrapLlmProviderWithTrace(options.providerOverride, this.traceStore)
            : this.llmProvider;
          const previousNode =
            task.mode === "iterate" ? this.crdtBridge.getNode(task.targetNodeId) : undefined;
          let previousSnapshot = previousNode
            ? this.crdtBridge.getSnapshot(previousNode.snapshotId)
            : undefined;
          let explicitDerivedFromSlug: string | undefined;

          // M1.5: If user explicitly referenced an AssetWiki artifact (e.g. "在 artifact-65552916 这一版的基础上"),
          // resolve that exact artifact's code from local cache or live AssetWiki L2 instead of blindly using latest turn!
          const explicitRef = this.wikiBridge.extractReferencedArtifactRef(task.goal);
          if (explicitRef) {
            const resolved = await this.traceStore.runSpan(
              {
                name: `M1.5 溯源拉取指定基础资产 (${explicitRef.slug ?? `#${explicitRef.nodeId}`})`,
                kind: "step",
                input: explicitRef,
              },
              () =>
                this.wikiBridge.resolveArtifactSource(
                  explicitRef,
                  this.traceStore.currentContext?.traceId
                )
            );
            if (resolved) {
              explicitDerivedFromSlug = resolved.slug;
              if (resolved.localSnapshotId) {
                const localSnap = this.crdtBridge.getSnapshot(resolved.localSnapshotId);
                if (localSnap) previousSnapshot = localSnap;
              } else if (resolved.renderBody) {
                // Hydrate a synthetic base snapshot from live AssetWiki L2 code block
                previousSnapshot = {
                  snapshotId: `wiki_${resolved.slug}`,
                  taskId: task.taskId,
                  engine: "web2d",
                  spec: {
                    ...this.specPlanner.plan(ctx, audioAnchor),
                    creationMode: "visual_scene",
                  },
                  rootHtml: "",
                  renderBody: resolved.renderBody,
                  editableVars: [],
                  createdAt: new Date().toISOString(),
                };
              }
            }
          }

          const prelimSpec = this.specPlanner.plan(ctx, audioAnchor);
          // Preserve visual_scene mode when iterating on an existing visual_scene snapshot
          const isVisualScene =
            (prelimSpec.creationMode === "visual_scene" ||
              previousSnapshot?.spec.creationMode === "visual_scene") &&
            prelimSpec.engine === "web2d";
          if (isVisualScene) {
            prelimSpec.creationMode = "visual_scene";
          }

          emit(
            "PLANNING",
            42,
            isVisualScene
              ? previousSnapshot
                ? "M2 增量改版规划 (基于上一轮代码)"
                : "M2 视觉场景规划 (visual_scene)"
              : "M2 分镜与动效规约规划 (template_deck)",
            shouldUseLive ? `调用 ${activeProvider.id}/${activeProvider.model} (${task.reasoningTier})` : "离线确定性规则规划"
          );

          const planOutcome = await this.traceStore.runSpan<PlanOutcome>(
            {
              name: `M2 分镜规划 (${prelimSpec.creationMode})`,
              kind: "step",
              input: {
                goal: task.goal,
                creationMode: prelimSpec.creationMode,
                engine: prelimSpec.engine,
                basedOnSnapshotId: previousSnapshot?.snapshotId ?? null,
              },
            },
            async () =>
              shouldUseLive && !isVisualScene
                ? this.specPlanner.planWithLlm(ctx, audioAnchor, activeProvider)
                : { spec: prelimSpec, usedLiveLlm: false }
          );
          const spec = planOutcome.spec;

          fsm.transition("CODING", `Engine routed to ${spec.engine} (${spec.creationMode})`);
          emit(
            "CODING",
            62,
            isVisualScene
              ? previousSnapshot
                ? "M3 增量代码局部修改 (Canvas 2D)"
                : "M3 自由程序化场景代码生成 (Canvas 2D)"
              : "M3 确定性模板代码生成",
            isVisualScene
              ? (shouldUseLive ? `由 ${activeProvider.id}/${activeProvider.model} 编写矢量动画渲染代码` : "离线程序化场景渲染")
              : `引擎 ${spec.engine} · ${spec.scenes.length} 个场景`
          );

          let snapshot: VideoProjectSnapshot;
          let sceneUsedLiveLlm = false;
          const codegenRes = await this.traceStore.runSpan(
            {
              name: isVisualScene
                ? previousSnapshot
                  ? "M3 增量代码修改 (Canvas 2D)"
                  : "M3 自由场景代码生成 (Canvas 2D)"
                : `M3 模板代码生成 (${spec.engine})`,
              kind: "step",
              input: {
                engine: spec.engine,
                creationMode: spec.creationMode,
                sceneCount: spec.scenes.length,
                incrementalFrom: previousSnapshot?.snapshotId ?? null,
              },
            },
            async () => {
              if (isVisualScene) {
                const res = await this.visualSceneCodegen.generate(
                  spec,
                  shouldUseLive ? activeProvider : undefined,
                  previousSnapshot
                );
                return {
                  snapshot: res.snapshot,
                  usedLiveLlm: res.usedLiveLlm,
                  htmlBytes: res.snapshot.rootHtml.length,
                };
              }
              const s = this.codegen.generate(spec);
              return { snapshot: s, usedLiveLlm: false, htmlBytes: s.rootHtml.length };
            }
          );
          snapshot = codegenRes.snapshot;
          sceneUsedLiveLlm = codegenRes.usedLiveLlm;
          let repairRoundsUsed = 0;

          fsm.transition("VERIFYING", "Running L1/L2/L3 checks");
          emit(
            "VERIFYING",
            80,
            "M4 三级校验与自愈",
            isVisualScene
              ? "执行 L1 AST 契约 + L2 Canvas 像素活跃度/帧间运动检测 + L3 评分"
              : "执行 L1 AST 契约 + L2 Headless 安全区检测 + L3 评分"
          );
          let report = await this.traceStore.runSpan(
            {
              name: "M4 三级校验 (L1/L2/L3)",
              kind: "verify",
              input: { snapshotId: snapshot.snapshotId, creationMode: spec.creationMode },
            },
            () =>
              this.verifier.verify(snapshot, {
                skipBrowser: options?.skipBrowserVerify,
                goal: task.goal,
              })
          );

          while (!report.passed && repairRoundsUsed < task.budget.maxRepairRounds) {
            repairRoundsUsed += 1;
            fsm.transition("CODING", `Self-healing round ${repairRoundsUsed}`);
            emit("CODING", 72, `M3 自愈修复（第 ${repairRoundsUsed} 轮）`, report.issues.map((i) => i.code).join(", "));
            snapshot = await this.traceStore.runSpan(
              {
                name: `M3 自愈修复 (Round ${repairRoundsUsed})`,
                kind: "step",
                input: { issues: report.issues },
              },
              async () =>
                isVisualScene
                  ? this.visualSceneCodegen.repair(snapshot, report, shouldUseLive ? activeProvider : undefined)
                  : this.codegen.repair(snapshot, report, repairRoundsUsed)
            );
            fsm.transition("VERIFYING", `Re-verifying round ${repairRoundsUsed}`);
            emit("VERIFYING", 85, `M4 复检（第 ${repairRoundsUsed} 轮）`, "重新校验画面与契约");
            report = await this.traceStore.runSpan(
              {
                name: `M4 复检 (Round ${repairRoundsUsed})`,
                kind: "verify",
                input: { snapshotId: snapshot.snapshotId },
              },
              () =>
                this.verifier.verify(snapshot, {
                  skipBrowser: options?.skipBrowserVerify,
                  goal: task.goal,
                })
            );
          }

          const finalState: TaskState = report.passed ? "PREVIEW_READY" : "DEGRADED_PREVIEW";

          const node = await this.traceStore.runSpan(
            {
              name: "M6 CRDT 画布挂载",
              kind: "step",
              input: { canvasId: task.canvasId, nodeId: task.targetNodeId, snapshotId: snapshot.snapshotId },
            },
            async () => this.crdtBridge.mountSnapshot(task.canvasId, task.targetNodeId, snapshot)
          );
          const base = options?.previewBaseUrl ?? "http://127.0.0.1:4177";

          const d: VideoDeliveryPayload = {
            taskId: task.taskId,
            traceId: this.traceStore.currentContext?.traceId,
            nodeId: node.nodeId,
            state: finalState,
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
              usedLiveLlm: planOutcome.usedLiveLlm || sceneUsedLiveLlm,
              provider: planOutcome.llmTrace?.provider ?? (sceneUsedLiveLlm ? activeProvider.id : undefined),
              model: planOutcome.llmTrace?.model ?? (sceneUsedLiveLlm ? activeProvider.model : undefined),
              latencyMs: planOutcome.llmTrace?.latencyMs,
              totalTokens: planOutcome.llmTrace?.totalTokens,
            },
          };

          // M6-Wiki: Persist artifact into asset-llm-wiki BEFORE transitioning FSM to PREVIEW_READY
          emit("VERIFYING", 94, "M6 AssetWiki 资产入库与血缘建边", "写入 AGENT_ARTIFACT 并建立 DERIVED_FROM 关系边");
          d.wikiAsset = await this.traceStore.runSpan(
            {
              name: "M6 AssetWiki 资产入库与血缘建边",
              kind: "step",
              input: {
                wikiBaseUrl: this.wikiBridge.baseUrl,
                snapshotId: snapshot.snapshotId,
                previousSnapshotId: previousSnapshot?.snapshotId ?? null,
              },
            },
            () =>
              this.wikiBridge.commitVideoArtifact({
                snapshot,
                delivery: d,
                canvasNodeId: task.targetNodeId,
                previousSnapshotId: previousSnapshot?.snapshotId,
                explicitDerivedFromSlug,
              })
          );

          session.snapshot = snapshot;
          session.delivery = d;
          fsm.transition(
            finalState,
            report.passed ? "All verification checks passed" : "Reached max repair rounds with remaining warnings"
          );
          emit(
            fsm.state,
            100,
            "M6 画布挂载与资产入库完成",
            `Wiki=${d.wikiAsset.syncStatus}${d.wikiAsset.nodeId ? ` (#${d.wikiAsset.nodeId})` : ""} · 血缘=${d.wikiAsset.derivedFromSlugs.join(",") || "根"}`
          );
          return d;
        }
      );

      session.traceId = traceId;
      delivery.traceId = traceId;
      return delivery;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (fsm.state !== "FAILED") {
        fsm.transition("FAILED", msg);
      }
      emit("FAILED", 100, "任务失败（已自动退还额度）", msg);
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
    formats?: ExportFormat[],
    onProgress?: (event: TaskProgressEvent) => void
  ): Promise<{ exports: Partial<Record<ExportFormat, string>>; settledCredits: number }> {
    const session = this.sessions.get(taskId);
    if (!session || !session.snapshot || !session.delivery) {
      throw new Error(`SESSION_NOT_READY: ${taskId}`);
    }

    const startedAt = Date.now();
    const emit = (stage: TaskState, percent: number, label: string, detail?: string): void => {
      const ev: TaskProgressEvent = {
        taskId,
        stage,
        percent,
        label,
        detail,
        elapsedMs: Date.now() - startedAt,
        at: new Date().toISOString(),
      };
      session.progressLog.push(ev);
      onProgress?.(ev);
    };

    session.fsm.transition("RENDERING", "Export triggered");
    try {
      const targetFormats = formats ?? session.task.constraints.exportFormats;
      const node = this.crdtBridge.getNode(session.delivery.nodeId);
      const exportsMap: Partial<Record<ExportFormat, string>> = {};
      let totalRenderedFrames = 0;

      for (let idx = 0; idx < targetFormats.length; idx++) {
        const fmt = targetFormats[idx];
        const basePct = Math.round((idx / targetFormats.length) * 80) + 10;
        emit("RENDERING", basePct, `M5 并行分片渲染 (${fmt})`, "Headless Chromium 多分片截帧 + FFmpeg 封装");
        const res = await this.traceStore.runSpan(
          {
            name: `M5 并行分片导出 (${fmt})`,
            kind: "render",
            input: { format: fmt, snapshotId: session.snapshot.snapshotId },
            fallbackTrace: session.traceId
              ? {
                  traceId: session.traceId,
                  sessionId: session.task.canvasId,
                  turnId: session.task.taskId,
                }
              : undefined,
          },
          () =>
            this.renderer.exportVideo(
              session.snapshot!,
              fmt,
              this.outputDir,
              node?.currentVars
            )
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

      // Sync exported MP4/WebM paths as derived artifact in asset-llm-wiki
      session.delivery.wikiAsset = await this.traceStore.runSpan(
        {
          name: "M6 AssetWiki 成片入库与血缘建边",
          kind: "step",
          input: { exports: exportsMap, snapshotId: session.snapshot.snapshotId },
          fallbackTrace: session.traceId
            ? {
                traceId: session.traceId,
                sessionId: session.task.canvasId,
                turnId: session.task.taskId,
              }
            : undefined,
        },
        () =>
          this.wikiBridge.commitVideoArtifact({
            snapshot: session.snapshot!,
            delivery: session.delivery!,
            canvasNodeId: session.task.targetNodeId,
            previousSnapshotId: session.snapshot!.snapshotId,
            turnLabel: "Exported",
            exports: exportsMap,
          })
      );

      emit("PUBLISHED", 100, "M5 成片导出与资产入库完成", `已结算 ${settled.settledCredits} Credits`);

      return { exports: exportsMap, settledCredits: settled.settledCredits };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      session.fsm.transition("FAILED", msg);
      emit("FAILED", 100, "导出失败（已退还渲染额度）", msg);
      this.creditLedger.refundAll(session.freezeId);
      throw err;
    }
  }

  getSession(taskId: string): SessionRecord | undefined {
    return this.sessions.get(taskId);
  }
}

/**
 * Core contracts for Coding-to-Video Design Sub-Agent (v2 Architecture).
 * Aligns with:
 * - Main Design Agent <-> Sub-Agent protocol (VideoTaskSpec / VideoDeliveryPayload)
 * - Dual-Entry (Canvas Sub-Agent & External MCP Async Session)
 * - Audio-First Timeline Anchors
 * - Multi-Engine Render Router (web2d / webgl3d / blender3d)
 * - L1/L2/L3 Verification Diagnostics
 * - CRDT Canvas Variable Bridge & HumanEditDiff Catch-up
 */

export type EntryMode = "canvas_subagent" | "mcp_session";
export type TaskMode = "create" | "iterate";
export type ReasoningTier = "fast" | "standard" | "pro";
export type EngineType = "web2d" | "webgl3d" | "blender3d";
export type EngineHint = "auto" | EngineType;
export type ExportFormat = "mp4" | "webm_alpha";
export type CreationMode = "visual_scene" | "template_deck";

export type TaskState =
  | "INIT"
  | "AUDIO_PREP"
  | "PLANNING"
  | "WAIT_APPROVAL"
  | "CODING"
  | "VERIFYING"
  | "PREVIEW_READY"
  | "DEGRADED_PREVIEW"
  | "HUMAN_EDITING"
  | "RENDERING"
  | "PUBLISHED"
  | "FAILED"
  | "CANCELLED";

export interface VideoConstraints {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  exportFormats: ExportFormat[];
  requireStoryboardApproval?: boolean;
  transparentBackground?: boolean;
}

export interface AudioConfig {
  voiceoverText?: string;
  bgmAssetRef?: string;
  beatSync?: boolean;
}

export interface TaskBudget {
  maxTokens: number;
  maxRepairRounds: number;
  creditFreezeId?: string;
}

export interface VideoTaskSpec {
  taskId: string;
  entryMode: EntryMode;
  tenantId: string;
  canvasId: string;
  targetNodeId: string;
  mode: TaskMode;
  reasoningTier: ReasoningTier;
  engineHint: EngineHint;
  goal: string;
  constraints: VideoConstraints;
  audioConfig?: AudioConfig;
  assetRefs: string[];
  sourceUrls?: string[];
  budget: TaskBudget;
}

/** Asset Tree & Permission Tree representation */
export interface AssetMetadata {
  assetId: string;
  tenantId: string;
  kind: "brand_kit" | "image" | "video" | "audio" | "font";
  name: string;
  url?: string;
  brandTokens?: {
    brandName: string;
    primaryColor: string;
    secondaryColor: string;
    backgroundColor: string;
    textColor: string;
    fontFamily: string;
  };
  dimensions?: { width: number; height: number };
  durationSec?: number;
}

/** CRDT Canvas editable variable slot */
export interface EditableVar {
  key: string;
  label: string;
  type: "text" | "color" | "assetRef" | "number";
  value: string;
  sceneId: string;
}

export interface HumanEditDiff {
  baseSnapshotId: string;
  editedAt: string;
  changedVars: Record<string, { before: string; after: string }>;
}

/** M2.5 Audio-First Anchors */
export interface WordTimestamp {
  word: string;
  startSec: number;
  endSec: number;
}

export interface AudioTimelineAnchor {
  hasVoiceover: boolean;
  voiceoverDurationSec: number;
  wordTimestamps: WordTimestamp[];
  beatTimestampsSec: number[];
  recommendedSceneCutsSec: number[];
}

import type { RegistryComponentId } from "../registry/components.js";

/** M2 TimelineSpec (Spec-Driven contract before codegen) */
export interface SceneSpec {
  sceneId: string;
  trackIndex: number;
  title: string;
  subtitle: string;
  accentBadge?: string;
  metricValue?: string;
  metricLabel?: string;
  startSec: number;
  durationSec: number;
  registryComponent: RegistryComponentId;
  transition: "fade_slide" | "scale_pop" | "wipe_clean";
  editableVarKeys: string[];
}

export interface TimelineSpec {
  taskId: string;
  engine: EngineType;
  creationMode: CreationMode;
  reasoningTier: ReasoningTier;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  transparentBackground: boolean;
  goal: string;
  voiceoverAudioPath?: string;
  subtitles?: WordTimestamp[];
  brandTokens: {
    brandName: string;
    primaryColor: string;
    secondaryColor: string;
    backgroundColor: string;
    textColor: string;
    fontFamily: string;
  };
  safeArea: {
    actionSafeRatio: number; // 0.90
    titleSafeRatio: number;  // 0.80
  };
  scenes: SceneSpec[];
  editableVars: EditableVar[];
  verificationSampleTimesSec: number[];
}

/** M3 Generated Video Project Snapshot */
export interface VideoProjectSnapshot {
  snapshotId: string;
  taskId: string;
  engine: EngineType;
  spec: TimelineSpec;
  rootHtml: string;
  renderBody?: string;
  editableVars: EditableVar[];
  createdAt: string;
}

/** M4 Verification Diagnostics */
export interface DiagnosticIssue {
  layer: "L1_STATIC" | "L2_LAYOUT" | "L3_VLM";
  severity: "error" | "warning";
  code: string;
  message: string;
  timeSec?: number;
  elementId?: string;
  fixHint?: string;
}

export interface DiagnosticReport {
  passed: boolean;
  l1Passed: boolean;
  l2Passed: boolean;
  l3Score: number;
  issues: DiagnosticIssue[];
  sampledTimesSec: number[];
}

/** M6 Delivery Payload to Main Agent & CRDT Canvas */
export interface VideoDeliveryPayload {
  taskId: string;
  traceId?: string;
  nodeId: string;
  state: TaskState;
  engineUsed: EngineType;
  projectSnapshotId: string;
  previewBundleUrl: string;
  durationSec: number;
  fps: number;
  editableVars: EditableVar[];
  verificationSummary: {
    l1Passed: boolean;
    l2Passed: boolean;
    l3Score: number;
    repairRoundsUsed: number;
    warnings: string[];
  };
  llmTrace?: {
    usedLiveLlm: boolean;
    provider?: string;
    model?: string;
    latencyMs?: number;
    totalTokens?: number;
  };
  wikiAsset?: {
    synced: boolean;
    syncStatus: "SYNCED" | "LOCAL_FALLBACK";
    wikiUrl?: string;
    nodeId?: number;
    slug: string;
    parentId?: number;
    derivedFromSlugs: string[];
    lineageEdges: Array<{ linkType: "DERIVED_FROM" | "REFERENCES"; targetSlug: string }>;
    error?: string;
  };
  exports?: Partial<Record<ExportFormat, string>>;
}

/** M7 Credit Ledger Entry */
export interface CreditFreezeRecord {
  freezeId: string;
  tenantId: string;
  taskId: string;
  frozenCredits: number;
  settledCredits: number;
  refundedCredits: number;
  status: "FROZEN" | "SETTLED" | "REFUNDED";
  updatedAt: string;
}

export interface TaskProgressEvent {
  taskId: string;
  stage: TaskState;
  percent: number;
  label: string;
  detail?: string;
  elapsedMs: number;
  at: string;
}

import type { EditableVar, HumanEditDiff, VideoProjectSnapshot } from "../contracts/types.js";

export interface CanvasVideoNode {
  nodeId: string;
  canvasId: string;
  snapshotId: string;
  version: number;
  baseVars: Record<string, string>;
  currentVars: Record<string, string>;
  editableVars: EditableVar[];
  updatedAt: string;
}

/**
 * M6: CRDT Collaborative Canvas & Asset Tree Bridge
 * - Mounts generated VideoCompositionNode with parametric `editableVars`
 * - Accepts human direct edits without LLM calls (LWW per variable slot)
 * - Computes `HumanEditDiff` so the Sub-Agent's next turn catches up instead of overwriting human work
 */
export class CrdtCanvasBridge {
  private readonly nodes = new Map<string, CanvasVideoNode>();
  private readonly snapshots = new Map<string, VideoProjectSnapshot>();

  mountSnapshot(canvasId: string, nodeId: string, snapshot: VideoProjectSnapshot): CanvasVideoNode {
    this.snapshots.set(snapshot.snapshotId, snapshot);

    const baseVars: Record<string, string> = {};
    for (const v of snapshot.editableVars) {
      baseVars[v.key] = v.value;
    }

    const prev = this.nodes.get(nodeId);
    const node: CanvasVideoNode = {
      nodeId,
      canvasId,
      snapshotId: snapshot.snapshotId,
      version: (prev?.version ?? 0) + 1,
      baseVars,
      currentVars: { ...baseVars },
      editableVars: snapshot.editableVars.map((v) => ({ ...v })),
      updatedAt: new Date().toISOString(),
    };
    this.nodes.set(nodeId, node);
    return node;
  }

  applyHumanVarPatch(nodeId: string, patch: Record<string, string>): CanvasVideoNode {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`CANVAS_NODE_NOT_FOUND: ${nodeId}`);
    }
    const nextVars = { ...node.currentVars, ...patch };
    const nextEditable = node.editableVars.map((v) =>
      typeof patch[v.key] === "string" ? { ...v, value: patch[v.key] } : v
    );
    const updated: CanvasVideoNode = {
      ...node,
      version: node.version + 1,
      currentVars: nextVars,
      editableVars: nextEditable,
      updatedAt: new Date().toISOString(),
    };
    this.nodes.set(nodeId, updated);
    return updated;
  }

  computeHumanEditDiff(nodeId: string): HumanEditDiff | undefined {
    const node = this.nodes.get(nodeId);
    if (!node) return undefined;

    const changedVars: Record<string, { before: string; after: string }> = {};
    for (const [key, currentVal] of Object.entries(node.currentVars)) {
      const baseVal = node.baseVars[key];
      if (baseVal !== undefined && baseVal !== currentVal) {
        changedVars[key] = { before: baseVal, after: currentVal };
      }
    }

    if (Object.keys(changedVars).length === 0) return undefined;
    return {
      baseSnapshotId: node.snapshotId,
      editedAt: node.updatedAt,
      changedVars,
    };
  }

  getNode(nodeId: string): CanvasVideoNode | undefined {
    return this.nodes.get(nodeId);
  }

  getSnapshot(snapshotId: string): VideoProjectSnapshot | undefined {
    return this.snapshots.get(snapshotId);
  }
}

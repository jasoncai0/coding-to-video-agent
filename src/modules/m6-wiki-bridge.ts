import type { VideoDeliveryPayload, VideoProjectSnapshot } from "../contracts/types.js";

export interface WikiLineageEdge {
  linkType: "DERIVED_FROM" | "REFERENCES";
  targetSlug: string;
}

export interface WikiAssetReceipt {
  synced: boolean;
  syncStatus: "SYNCED" | "LOCAL_FALLBACK";
  wikiUrl?: string;
  nodeId?: number;
  slug: string;
  parentId?: number;
  derivedFromSlugs: string[];
  lineageEdges: WikiLineageEdge[];
  error?: string;
}

interface DiscoverNode {
  id: number;
  parentId: number;
  assetType: string;
  slug: string;
  title: string;
}

interface ApiEnvelope<T> {
  code: number;
  message: string;
  data: T;
}

/**
 * M6-WikiBridge: Integration client for `asset-llm-wiki` (AssetWiki OS, default http://127.0.0.1:18080)
 * - Auto-discovers parent space & upstream brand spec nodes via L0 `GET /api/v1/wiki/discover`
 * - Commits generated Coding-to-Video artifacts via `POST /api/v1/wiki/artifacts` (idempotent)
 * - Preserves full multi-turn lineage (`DERIVED_FROM` -> previous turn artifact slug + upstream brand specs)
 * - Propagates `X-Trace-Id` for cross-service distributed tracing (Node SubAgent -> Java AssetWiki OS)
 * - Degrades gracefully to local lineage receipt when AssetWiki OS is offline
 */
export class AssetWikiBridge {
  readonly baseUrl: string;
  readonly principal: string;
  private readonly slugBySnapshotId = new Map<string, { nodeId?: number; slug: string }>();
  private readonly slugByNodeId = new Map<string, { nodeId?: number; slug: string }>();

  constructor(options?: { baseUrl?: string; principal?: string }) {
    this.baseUrl = (
      options?.baseUrl ??
      process.env.ASSET_WIKI_BASE_URL ??
      "http://127.0.0.1:18080"
    ).replace(/\/+$/, "");
    this.principal = options?.principal ?? process.env.ASSET_WIKI_PRINCIPAL ?? "lovart-owner";
  }

  getLastWikiRefForCanvasNode(canvasNodeId: string): { nodeId?: number; slug: string } | undefined {
    return this.slugByNodeId.get(canvasNodeId);
  }

  async commitVideoArtifact(params: {
    snapshot: VideoProjectSnapshot;
    delivery: VideoDeliveryPayload;
    canvasNodeId: string;
    previousSnapshotId?: string;
    turnLabel?: string;
    exports?: Record<string, string | undefined>;
  }): Promise<WikiAssetReceipt> {
    const { snapshot, delivery, canvasNodeId, previousSnapshotId } = params;
    const derivedFromSlugs: string[] = [];
    const lineageEdges: WikiLineageEdge[] = [];

    // 1. Multi-turn parent artifact lineage (Turn N DERIVED_FROM Turn N-1)
    const prevRef =
      (previousSnapshotId ? this.slugBySnapshotId.get(previousSnapshotId) : undefined) ??
      this.slugByNodeId.get(canvasNodeId);
    if (prevRef?.slug) {
      derivedFromSlugs.push(prevRef.slug);
      lineageEdges.push({ linkType: "DERIVED_FROM", targetSlug: prevRef.slug });
    }

    const fallbackSlug = `c2v-${snapshot.snapshotId.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`;
    const title = `[C2V] ${snapshot.spec.goal.slice(0, 48)}${params.turnLabel ? ` (${params.turnLabel})` : ""}`;
    const markdownContent = this.buildArtifactMarkdown(snapshot, delivery, derivedFromSlugs, params.exports);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Demo-Principal": this.principal,
    };
    if (delivery.traceId) {
      headers["X-Trace-Id"] = delivery.traceId;
    }

    try {
      // 2. Discover L0 tree to locate parent folder & upstream Brand Spec anchor
      const discResp = await fetch(`${this.baseUrl}/api/v1/wiki/discover?limit=100`, {
        headers,
        signal: AbortSignal.timeout(4000),
      });
      if (!discResp.ok) {
        throw new Error(`DISCOVER_HTTP_${discResp.status}`);
      }
      const discJson = (await discResp.json()) as ApiEnvelope<{ nodes: DiscoverNode[] }>;
      const nodes = discJson.data?.nodes ?? [];

      // Choose best parent folder (prefer an existing SPACE node, else first node or 0)
      const spaceNode =
        nodes.find((n) => n.assetType === "SPACE" && n.parentId > 0) ??
        nodes.find((n) => n.assetType === "SPACE") ??
        nodes[0];
      const parentId = spaceNode?.id ?? 0;

      // Link to upstream BRAND_SPEC on Turn 1 if no previous artifact slug exists
      if (derivedFromSlugs.length === 0) {
        const brandSpec = nodes.find((n) => n.assetType === "BRAND_SPEC");
        if (brandSpec?.slug) {
          derivedFromSlugs.push(brandSpec.slug);
          lineageEdges.push({ linkType: "DERIVED_FROM", targetSlug: brandSpec.slug });
        }
      }

      // 3. Commit artifact via POST /api/v1/wiki/artifacts (creates AGENT_ARTIFACT + DERIVED_FROM edges)
      const idempotencyKey = `c2v-${delivery.taskId}-${snapshot.snapshotId}${params.exports ? "-exp" : ""}`.slice(0, 120);
      const commitResp = await fetch(`${this.baseUrl}/api/v1/wiki/artifacts`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({
          parentId,
          title,
          markdownContent,
          derivedFromSlugs,
          idempotencyKey,
        }),
      });

      if (!commitResp.ok) {
        const errText = await commitResp.text();
        throw new Error(`COMMIT_HTTP_${commitResp.status}: ${errText.slice(0, 160)}`);
      }

      const commitJson = (await commitResp.json()) as ApiEnvelope<{
        artifactNodeId?: number;
        nodeId?: number;
        slug?: string;
        derivedEdgeCount?: number;
      }>;
      const nodeId = commitJson.data?.artifactNodeId ?? commitJson.data?.nodeId;
      const slug = commitJson.data?.slug ?? fallbackSlug;

      this.slugBySnapshotId.set(snapshot.snapshotId, { nodeId, slug });
      this.slugByNodeId.set(canvasNodeId, { nodeId, slug });

      return {
        synced: true,
        syncStatus: "SYNCED",
        wikiUrl: `${this.baseUrl}/?nodeId=${nodeId ?? ""}`,
        nodeId,
        slug,
        parentId,
        derivedFromSlugs,
        lineageEdges,
      };
    } catch (err) {
      // Graceful offline fallback: still preserve local lineage chain
      this.slugBySnapshotId.set(snapshot.snapshotId, { slug: fallbackSlug });
      this.slugByNodeId.set(canvasNodeId, { slug: fallbackSlug });
      return {
        synced: false,
        syncStatus: "LOCAL_FALLBACK",
        slug: fallbackSlug,
        derivedFromSlugs,
        lineageEdges,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private buildArtifactMarkdown(
    snapshot: VideoProjectSnapshot,
    delivery: VideoDeliveryPayload,
    derivedFromSlugs: string[],
    exports?: Record<string, string | undefined>
  ): string {
    const varsLines = delivery.editableVars
      .map((v) => `- \`${v.key}\` (${v.label}): \`${v.value}\``)
      .join("\n");

    const exportLines = exports
      ? Object.entries(exports)
          .filter(([, p]) => Boolean(p))
          .map(([fmt, p]) => `- **${fmt}**: \`${p}\``)
          .join("\n")
      : "- 尚未导出成片（实时画布预览态）";

    const codePreview = snapshot.renderBody
      ? `\n## 核心渲染代码片段\n\n\`\`\`javascript\n${snapshot.renderBody.slice(0, 3500)}\n\`\`\`\n`
      : "";

    return [
      `# Coding-to-Video 产物：${snapshot.spec.goal}`,
      "",
      "## 血缘与追踪信息（Lineage & Trace）",
      `- **Task ID**: \`${delivery.taskId}\``,
      `- **Trace ID**: \`${delivery.traceId ?? "N/A"}\``,
      `- **Snapshot ID**: \`${snapshot.snapshotId}\``,
      `- **引擎 / 创作模式**: \`${snapshot.engine}\` / \`${snapshot.spec.creationMode}\``,
      `- **规格**: \`${snapshot.spec.width}x${snapshot.spec.height} @ ${snapshot.spec.fps}fps · ${snapshot.spec.durationSec}s\``,
      `- **模型轨迹**: \`${delivery.llmTrace?.usedLiveLlm ? `${delivery.llmTrace.provider}/${delivery.llmTrace.model}` : "baseline-rule"}\``,
      `- **上游血缘 (DERIVED_FROM)**: ${derivedFromSlugs.length ? derivedFromSlugs.map((s) => `\`${s}\``).join(", ") : "根产物"}`,
      `- **校验结果**: L1=${delivery.verificationSummary.l1Passed ? "PASS" : "FAIL"} · L2=${delivery.verificationSummary.l2Passed ? "PASS" : "FAIL"} · L3=${delivery.verificationSummary.l3Score}`,
      "",
      "## CRDT 可编辑参数槽位",
      varsLines || "- 无",
      "",
      "## 交付与成片路径",
      `- **实时预览地址**: ${delivery.previewBundleUrl}`,
      exportLines,
      codePreview,
    ].join("\n");
  }
}

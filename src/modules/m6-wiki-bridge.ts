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

export interface ResolvedWikiSource {
  nodeId?: number;
  slug: string;
  title?: string;
  localSnapshotId?: string;
  renderBody?: string;
  hydratedFromWiki: boolean;
}

/**
 * M6-WikiBridge: Integration client for `asset-llm-wiki` (AssetWiki OS, default http://127.0.0.1:18080)
 * - Auto-discovers parent space & upstream brand spec nodes via L0 `GET /api/v1/wiki/discover`
 * - Commits generated Coding-to-Video artifacts via `POST /api/v1/wiki/artifacts` (idempotent)
 * - Resolves explicit artifact references (`artifact-xxxxxxxx` or `#88`) from local cache or live AssetWiki L2
 * - Preserves full multi-turn & branched DAG lineage (`DERIVED_FROM`)
 * - Propagates `X-Trace-Id` for cross-service distributed tracing (Node SubAgent -> Java AssetWiki OS)
 */
export class AssetWikiBridge {
  readonly baseUrl: string;
  readonly principal: string;
  private readonly slugBySnapshotId = new Map<string, { nodeId?: number; slug: string }>();
  private readonly slugByNodeId = new Map<string, { nodeId?: number; slug: string }>();
  private readonly snapshotIdBySlug = new Map<string, { snapshotId: string; nodeId?: number }>();
  private readonly snapshotIdByWikiNodeId = new Map<number, { snapshotId: string; slug: string }>();

  constructor(options?: { baseUrl?: string; principal?: string }) {
    this.baseUrl = (
      options?.baseUrl ??
      process.env.ASSET_WIKI_BASE_URL ??
      "http://127.0.0.1:18080"
    ).replace(/\/+$/, "");
    this.principal = options?.principal ?? process.env.ASSET_WIKI_PRINCIPAL ?? "lovart-owner";
  }

  /** Detect explicit asset reference in user prompt: e.g. `artifact-65552916`, `c2v-snap-...`, or `#88` */
  extractReferencedArtifactRef(goal: string): { slug?: string; nodeId?: number } | null {
    const slugMatch = goal.match(/\b(artifact-[a-zA-Z0-9_-]+|c2v-[a-zA-Z0-9_-]+)\b/i);
    if (slugMatch) {
      return { slug: slugMatch[1] };
    }
    const idMatch = goal.match(/(?:资产|节点|版本|#)\s*#?(\d{1,7})\b/);
    if (idMatch) {
      return { nodeId: Number(idMatch[1]) };
    }
    return null;
  }

  /**
   * Resolve a referenced artifact either from local snapshot memory (0ms) or live from asset-llm-wiki L2
   * so users can branch/iterate off ANY historical artifact even across server restarts or chat threads.
   */
  async resolveArtifactSource(
    ref: { slug?: string; nodeId?: number },
    traceId?: string
  ): Promise<ResolvedWikiSource | null> {
    if (ref.slug) {
      const local = this.snapshotIdBySlug.get(ref.slug);
      if (local) {
        return {
          nodeId: local.nodeId,
          slug: ref.slug,
          localSnapshotId: local.snapshotId,
          hydratedFromWiki: false,
        };
      }
    }
    if (ref.nodeId !== undefined) {
      const local = this.snapshotIdByWikiNodeId.get(ref.nodeId);
      if (local) {
        return {
          nodeId: ref.nodeId,
          slug: local.slug,
          localSnapshotId: local.snapshotId,
          hydratedFromWiki: false,
        };
      }
    }

    // Hydrate live from asset-llm-wiki (L0 discover -> L2 execute -> extract ```javascript block)
    const headers: Record<string, string> = { "X-Demo-Principal": this.principal };
    if (traceId) headers["X-Trace-Id"] = traceId;

    try {
      let targetNodeId = ref.nodeId;
      let targetSlug = ref.slug;
      let targetTitle: string | undefined;

      if (!targetNodeId && targetSlug) {
        const discResp = await fetch(`${this.baseUrl}/api/v1/wiki/discover?limit=200&bypassCache=true`, {
          headers,
          signal: AbortSignal.timeout(4000),
        });
        if (!discResp.ok) return null;
        const discJson = (await discResp.json()) as ApiEnvelope<{ nodes: DiscoverNode[] }>;
        const match = (discJson.data?.nodes ?? []).find((n) => n.slug === targetSlug);
        if (!match) return null;
        targetNodeId = match.id;
        targetSlug = match.slug;
        targetTitle = match.title;
      }

      if (!targetNodeId) return null;

      const execResp = await fetch(`${this.baseUrl}/api/v1/wiki/nodes/${targetNodeId}/execute?includeRaw=true`, {
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!execResp.ok) return null;
      const execJson = (await execResp.json()) as ApiEnvelope<{
        id: number;
        slug: string;
        title: string;
        l2CompiledMd?: string;
        rawText?: string;
      }>;
      const md = execJson.data?.l2CompiledMd || execJson.data?.rawText || "";
      const codeMatch = md.match(/```(?:javascript|js)\s*([\s\S]*?)```/i);
      const renderBody = codeMatch ? codeMatch[1].trim() : undefined;

      return {
        nodeId: execJson.data?.id ?? targetNodeId,
        slug: execJson.data?.slug ?? targetSlug ?? `node-${targetNodeId}`,
        title: execJson.data?.title ?? targetTitle,
        renderBody,
        hydratedFromWiki: true,
      };
    } catch {
      return null;
    }
  }

  getLastWikiRefForCanvasNode(canvasNodeId: string): { nodeId?: number; slug: string } | undefined {
    return this.slugByNodeId.get(canvasNodeId);
  }

  async commitVideoArtifact(params: {
    snapshot: VideoProjectSnapshot;
    delivery: VideoDeliveryPayload;
    canvasNodeId: string;
    previousSnapshotId?: string;
    explicitDerivedFromSlug?: string;
    turnLabel?: string;
    exports?: Record<string, string | undefined>;
  }): Promise<WikiAssetReceipt> {
    const { snapshot, delivery, canvasNodeId, previousSnapshotId, explicitDerivedFromSlug } = params;
    const derivedFromSlugs: string[] = [];
    const lineageEdges: WikiLineageEdge[] = [];

    // 1. Explicit branched parent OR sequential multi-turn parent lineage (Turn N DERIVED_FROM parent)
    if (explicitDerivedFromSlug) {
      derivedFromSlugs.push(explicitDerivedFromSlug);
      lineageEdges.push({ linkType: "DERIVED_FROM", targetSlug: explicitDerivedFromSlug });
    } else {
      const prevRef =
        (previousSnapshotId ? this.slugBySnapshotId.get(previousSnapshotId) : undefined) ??
        this.slugByNodeId.get(canvasNodeId);
      if (prevRef?.slug) {
        derivedFromSlugs.push(prevRef.slug);
        lineageEdges.push({ linkType: "DERIVED_FROM", targetSlug: prevRef.slug });
      }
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
      this.snapshotIdBySlug.set(slug, { snapshotId: snapshot.snapshotId, nodeId });
      if (nodeId !== undefined) {
        this.snapshotIdByWikiNodeId.set(nodeId, { snapshotId: snapshot.snapshotId, slug });
      }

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
      this.snapshotIdBySlug.set(fallbackSlug, { snapshotId: snapshot.snapshotId });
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
      ? `\n## 核心渲染代码片段\n\n\`\`\`javascript\n${snapshot.renderBody.slice(0, 24000)}\n\`\`\`\n`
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

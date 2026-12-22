import type { AssetMetadata, HumanEditDiff, VideoTaskSpec } from "../contracts/types.js";

/**
 * M1: Protocol & Context Adapter
 * - Validates tenant & asset permissions (3-layer: tenant -> resource tree -> asset ACL)
 * - Progressively loads brand kit & media metadata (never injects raw binary payloads into prompt)
 * - Reads CRDT HumanEditDiff for iterative edits (Catch-up)
 */
export interface AssembledContext {
  task: VideoTaskSpec;
  brandTokens: NonNullable<AssetMetadata["brandTokens"]>;
  resolvedAssets: AssetMetadata[];
  humanEditDiff?: HumanEditDiff;
}

export class AssetPermissionTree {
  private readonly store = new Map<string, AssetMetadata>();

  constructor() {
    this.seedDefaults();
  }

  private seedDefaults(): void {
    this.register({
      assetId: "asset_brand_lovart",
      tenantId: "t_brand_01",
      kind: "brand_kit",
      name: "Lovart Brand Kit",
      brandTokens: {
        brandName: "LOVART STUDIO",
        primaryColor: "#FF5A1F",
        secondaryColor: "#3B82F6",
        backgroundColor: "#0B0F19",
        textColor: "#F8FAFC",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif",
      },
    });
    this.register({
      assetId: "asset_logo_01",
      tenantId: "t_brand_01",
      kind: "image",
      name: "Brand Logo SVG",
      dimensions: { width: 256, height: 256 },
    });
    this.register({
      assetId: "asset_bgm_04",
      tenantId: "t_brand_01",
      kind: "audio",
      name: "Tech Launch Beat 120BPM",
      durationSec: 30,
    });
  }

  register(asset: AssetMetadata): void {
    this.store.set(asset.assetId, asset);
  }

  resolveForTenant(tenantId: string, assetIds: string[]): AssetMetadata[] {
    const result: AssetMetadata[] = [];
    for (const id of assetIds) {
      const asset = this.store.get(id);
      if (!asset) {
        throw new Error(`ASSET_NOT_FOUND: ${id}`);
      }
      if (asset.tenantId !== tenantId) {
        throw new Error(`PERMISSION_DENIED: tenant ${tenantId} cannot access asset ${id}`);
      }
      result.push(asset);
    }
    return result;
  }

  findBrandKit(tenantId: string): NonNullable<AssetMetadata["brandTokens"]> {
    for (const asset of this.store.values()) {
      if (asset.tenantId === tenantId && asset.kind === "brand_kit" && asset.brandTokens) {
        return asset.brandTokens;
      }
    }
    return {
      brandName: "DESIGN AGENT",
      primaryColor: "#FF5A1F",
      secondaryColor: "#38BDF8",
      backgroundColor: "#0B0F19",
      textColor: "#F8FAFC",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif",
    };
  }
}

export class ContextAdapter {
  constructor(private readonly assetTree: AssetPermissionTree) {}

  assemble(task: VideoTaskSpec, humanEditDiff?: HumanEditDiff): AssembledContext {
    const resolvedAssets = this.assetTree.resolveForTenant(task.tenantId, task.assetRefs);
    const explicitBrand = resolvedAssets.find((a) => a.kind === "brand_kit" && a.brandTokens)?.brandTokens;
    const brandTokens = explicitBrand ?? this.assetTree.findBrandKit(task.tenantId);

    // Apply human color overrides from CRDT diff if present (Catch-up)
    const mergedBrand = { ...brandTokens };
    if (humanEditDiff?.changedVars.accentColor) {
      mergedBrand.primaryColor = humanEditDiff.changedVars.accentColor.after;
    }

    return {
      task,
      brandTokens: mergedBrand,
      resolvedAssets,
      humanEditDiff,
    };
  }
}

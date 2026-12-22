import crypto from "node:crypto";
import type { CreditFreezeRecord, EngineType, ReasoningTier } from "../contracts/types.js";

const TIER_BASE_CREDITS: Record<ReasoningTier, number> = {
  fast: 5,
  standard: 15,
  pro: 35,
};

const ENGINE_MULTIPLIER: Record<EngineType, number> = {
  web2d: 1,
  webgl3d: 1.5,
  blender3d: 4,
};

/**
 * M7: Commercialization Credit Ledger (Task / Credit Pre-freeze & Idempotent Settle)
 */
export class CreditLedger {
  private readonly records = new Map<string, CreditFreezeRecord>();

  preFreeze(
    tenantId: string,
    taskId: string,
    tier: ReasoningTier,
    estimatedDurationSec: number
  ): CreditFreezeRecord {
    const freezeId = `cf_${crypto.randomBytes(4).toString("hex")}`;
    const frozenCredits = TIER_BASE_CREDITS[tier] + Math.ceil(estimatedDurationSec * 0.5);
    const rec: CreditFreezeRecord = {
      freezeId,
      tenantId,
      taskId,
      frozenCredits,
      settledCredits: 0,
      refundedCredits: 0,
      status: "FROZEN",
      updatedAt: new Date().toISOString(),
    };
    this.records.set(freezeId, rec);
    return rec;
  }

  settle(
    freezeId: string,
    tier: ReasoningTier,
    engine: EngineType,
    renderedFrames: number
  ): CreditFreezeRecord {
    const rec = this.records.get(freezeId);
    if (!rec) throw new Error(`CREDIT_FREEZE_NOT_FOUND: ${freezeId}`);
    if (rec.status === "SETTLED") return rec; // idempotent

    const renderCost = Math.ceil((renderedFrames / 30) * 0.4 * ENGINE_MULTIPLIER[engine]);
    const actual = Math.min(rec.frozenCredits, TIER_BASE_CREDITS[tier] + renderCost);
    rec.settledCredits = actual;
    rec.refundedCredits = Math.max(0, rec.frozenCredits - actual);
    rec.status = "SETTLED";
    rec.updatedAt = new Date().toISOString();
    return rec;
  }

  refundAll(freezeId: string): CreditFreezeRecord {
    const rec = this.records.get(freezeId);
    if (!rec) throw new Error(`CREDIT_FREEZE_NOT_FOUND: ${freezeId}`);
    rec.settledCredits = 0;
    rec.refundedCredits = rec.frozenCredits;
    rec.status = "REFUNDED";
    rec.updatedAt = new Date().toISOString();
    return rec;
  }

  getRecord(freezeId: string): CreditFreezeRecord | undefined {
    return this.records.get(freezeId);
  }
}

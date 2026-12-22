import type { LlmProvider } from "../providers/llm-provider.js";

export type EvalMode = "baseline" | "live";

export interface Check {
  name: string;
  weight: number;
  critical: boolean;
  passed: boolean;
  expected: string;
  actual: unknown;
}

export interface Evidence {
  kind: "spec" | "verification" | "model" | "crdt" | "error";
  label: string;
  text: string;
}

export interface EvalCaseObservation {
  checks: Check[];
  evidence: Evidence[];
}

export interface EvalRunContext {
  mode: EvalMode;
  provider?: LlmProvider;
  signal?: AbortSignal;
}

export interface EvalCaseDef {
  id: string;
  title: string;
  category: string;
  description: string;
  run(ctx: EvalRunContext): Promise<EvalCaseObservation>;
}

export function check(
  name: string,
  weight: number,
  critical: boolean,
  passed: boolean,
  expected: string,
  actual: unknown
): Check {
  return { name, weight, critical, passed, expected, actual };
}

/**
 * Tempo-style weighted grading with critical-failure cap:
 * - Weighted average 0..100
 * - If any critical check fails, score is capped at 59 and status is "failed"
 * - Passed requires score >= 80 && !criticalFailure
 */
export function grade(checks: Check[]): {
  score: number;
  criticalFailure: boolean;
  status: "passed" | "failed";
} {
  if (
    !Array.isArray(checks) ||
    checks.length === 0 ||
    checks.some((c) => !Number.isFinite(c.weight) || c.weight <= 0 || typeof c.passed !== "boolean")
  ) {
    throw new Error("Invalid eval checks or weights");
  }
  const total = checks.reduce((sum, c) => sum + c.weight, 0);
  const earned = checks.reduce((sum, c) => sum + (c.passed ? c.weight : 0), 0);
  const criticalFailure = checks.some((c) => c.critical && !c.passed);
  const score = Math.min(Math.round((100 * earned) / total), criticalFailure ? 59 : 100);
  return {
    score,
    criticalFailure,
    status: score >= 80 && !criticalFailure ? "passed" : "failed",
  };
}

import { createLlmProvider, loadDotEnv } from "../providers/llm-provider.js";
import { CodingEvaluationEngine } from "./evaluation.js";
import type { EvalMode } from "./types.js";

async function main(): Promise<void> {
  loadDotEnv();
  const modeArg = process.argv.includes("--live") ? "live" : "baseline";
  const mode: EvalMode = modeArg;
  const provider = mode === "live" ? createLlmProvider(process.env) : undefined;

  const engine = new CodingEvaluationEngine();
  try {
    console.log(`Starting Coding-to-Video Eval Suite (mode=${mode}, provider=${provider?.id ?? "baseline-rule"})...`);
    const detail = await engine.runSuite({ mode, provider });

    console.log("\n=== Eval Run Summary ===");
    console.log(
      `Run ID: ${detail.id} | Mode: ${detail.mode} | Model: ${detail.modelName} | Build: ${detail.build}`
    );
    console.log(
      `Score: ${detail.score}/100 | Passed: ${detail.passed}/${detail.total} | Critical Failures: ${detail.criticalFailures}`
    );
    console.log("\n--- Per-Case Breakdown ---");
    for (const r of detail.results) {
      const icon = r.status === "passed" ? "PASS" : "FAIL";
      console.log(
        `[${icon}] ${r.caseId} (${r.category}) -> ${r.score}/100 (${r.durationMs}ms)${r.error ? ` ERROR: ${r.error}` : ""}`
      );
    }

    if (detail.passed < detail.total) {
      process.exitCode = 1;
    }
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

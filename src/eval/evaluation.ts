import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LlmProvider } from "../providers/llm-provider.js";
import { EVAL_CATALOG } from "./eval-cases.js";
import { grade, type Check, type EvalMode, type Evidence } from "./types.js";

const SUITE_VERSION = "1.0.0";

function computeBuildHash(rootDir = process.cwd()): string {
  const hash = createHash("sha256");
  const files = [
    "src/subagent.ts",
    "src/modules/m1-context-adapter.ts",
    "src/modules/m2-spec-planner.ts",
    "src/modules/m25-audio-pipeline.ts",
    "src/modules/m3-codegen-engine.ts",
    "src/modules/m3-webgl3d-engine.ts",
    "src/modules/m4-verifier.ts",
    "src/providers/llm-provider.ts",
    "src/eval/eval-cases.ts",
  ];
  for (const rel of files) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      hash.update(rel).update(fs.readFileSync(full));
    }
  }
  return hash.digest("hex").slice(0, 12);
}

export interface EvalCaseResultRow {
  caseId: string;
  title: string;
  category: string;
  status: string;
  score: number | null;
  criticalFailure: number;
  checks: Check[];
  evidence: Evidence[];
  durationMs: number | null;
  error: string | null;
}

export interface EvalRunSummary {
  id: string;
  mode: EvalMode;
  modelName: string;
  version: string;
  build: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  total: number;
  finished: number;
  passed: number;
  criticalFailures: number;
  score: number | null;
}

export interface EvalRunDetail extends EvalRunSummary {
  results: EvalCaseResultRow[];
}

/**
 * Tempo-style Coding Evaluation Engine backed by Node 23 built-in SQLite (`node:sqlite`).
 * Supports `baseline` (deterministic rule) vs `live` (DeepSeek/OpenAI LLMProvider) runs,
 * weighted scoring with critical-failure cap, build fingerprinting, and full run history.
 */
export class CodingEvaluationEngine {
  private readonly db: DatabaseSync;
  private readonly build: string;
  private readonly caseById = new Map(EVAL_CATALOG.map((c) => [c.id, c]));

  constructor(dbPath = path.resolve(process.cwd(), "data/c2v-evaluations.sqlite")) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.build = computeBuildHash();
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        modelName TEXT NOT NULL,
        version TEXT NOT NULL,
        build TEXT NOT NULL,
        status TEXT NOT NULL,
        startedAt TEXT NOT NULL,
        endedAt TEXT,
        ownerPid INTEGER NOT NULL,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS eval_results (
        runId TEXT NOT NULL REFERENCES eval_runs(id),
        caseId TEXT NOT NULL,
        position INTEGER NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        score INTEGER,
        criticalFailure INTEGER NOT NULL DEFAULT 0,
        checks TEXT NOT NULL DEFAULT '[]',
        evidence TEXT NOT NULL DEFAULT '[]',
        durationMs INTEGER,
        error TEXT,
        PRIMARY KEY(runId, caseId)
      );
    `);
  }

  listCatalog() {
    return EVAL_CATALOG.map(({ id, title, category, description }) => ({
      id,
      title,
      category,
      description,
    }));
  }

  async runSuite(params: {
    mode: EvalMode;
    provider?: LlmProvider;
    caseIds?: string[];
    caseTimeoutMs?: number;
  }): Promise<EvalRunDetail> {
    const mode = params.mode;
    if (mode === "live" && (!params.provider || !params.provider.available)) {
      throw new Error("LIVE_EVAL_REQUIRES_PROVIDER: configure DEEPSEEK_API_KEY or OPENAI_API_KEY");
    }

    const ids = params.caseIds ?? EVAL_CATALOG.map((c) => c.id);
    for (const id of ids) {
      if (!this.caseById.has(id)) throw new Error(`UNKNOWN_EVAL_CASE: ${id}`);
    }

    const runId = randomUUID();
    const modelName =
      mode === "live" && params.provider
        ? `${params.provider.id}/${params.provider.model}`
        : "baseline-rule";

    this.db
      .prepare(
        `INSERT INTO eval_runs(id, mode, modelName, version, build, status, startedAt, ownerPid)
         VALUES(?, ?, ?, ?, ?, 'running', ?, ?)`
      )
      .run(runId, mode, modelName, SUITE_VERSION, this.build, new Date().toISOString(), process.pid);

    const insertCase = this.db.prepare(
      `INSERT INTO eval_results(runId, caseId, position, title, category) VALUES(?, ?, ?, ?, ?)`
    );
    ids.forEach((caseId, idx) => {
      const def = this.caseById.get(caseId)!;
      insertCase.run(runId, caseId, idx, def.title, def.category);
    });

    const writeResult = this.db.prepare(
      `UPDATE eval_results
       SET status=?, score=?, criticalFailure=?, checks=?, evidence=?, durationMs=?, error=?
       WHERE runId=? AND caseId=?`
    );

    const timeoutMs = params.caseTimeoutMs ?? 90_000;

    for (const caseId of ids) {
      const def = this.caseById.get(caseId)!;
      this.db
        .prepare("UPDATE eval_results SET status='running' WHERE runId=? AND caseId=?")
        .run(runId, caseId);

      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("Case timed out")), timeoutMs);

      let checks: Check[] = [];
      let evidence: Evidence[] = [];
      let score = 0;
      let criticalFailure = false;
      let status: "passed" | "failed" | "error" = "error";
      let error: string | null = null;

      try {
        const obs = await def.run({
          mode,
          provider: mode === "live" ? params.provider : undefined,
          signal: controller.signal,
        });
        checks = obs.checks;
        evidence = obs.evidence;
        const graded = grade(checks);
        score = graded.score;
        criticalFailure = graded.criticalFailure;
        status = graded.status;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        evidence.push({ kind: "error", label: "执行错误", text: error });
      } finally {
        clearTimeout(timer);
      }

      writeResult.run(
        status,
        score,
        Number(criticalFailure),
        JSON.stringify(checks),
        JSON.stringify(evidence),
        Date.now() - started,
        error,
        runId,
        caseId
      );
    }

    this.db
      .prepare("UPDATE eval_runs SET status='completed', endedAt=? WHERE id=?")
      .run(new Date().toISOString(), runId);

    return this.getRunDetail(runId);
  }

  private get summarySql(): string {
    return `
      SELECT r.id, r.mode, r.modelName, r.version, r.build, r.status, r.startedAt, r.endedAt, r.error,
        COUNT(c.caseId) AS total,
        SUM(c.status IN ('passed', 'failed', 'error')) AS finished,
        SUM(c.status = 'passed') AS passed,
        SUM(c.criticalFailure) AS criticalFailures,
        CASE WHEN r.status = 'completed' THEN ROUND(AVG(c.score), 1) END AS score
      FROM eval_runs r
      JOIN eval_results c ON c.runId = r.id
    `;
  }

  listRuns(): EvalRunSummary[] {
    return this.db
      .prepare(`${this.summarySql} GROUP BY r.id ORDER BY r.rowid DESC LIMIT 20`)
      .all() as unknown as EvalRunSummary[];
  }

  getRunDetail(runId: string): EvalRunDetail {
    const run = this.db
      .prepare(`${this.summarySql} WHERE r.id = ? GROUP BY r.id`)
      .get(runId) as unknown as EvalRunSummary | undefined;
    if (!run) throw new Error(`EVAL_RUN_NOT_FOUND: ${runId}`);

    const rows = this.db
      .prepare(
        `SELECT caseId, title, category, status, score, criticalFailure, checks, evidence, durationMs, error
         FROM eval_results WHERE runId = ? ORDER BY position`
      )
      .all(runId) as Array<Record<string, unknown>>;

    const results: EvalCaseResultRow[] = rows.map((r) => ({
      caseId: String(r.caseId),
      title: String(r.title),
      category: String(r.category),
      status: String(r.status),
      score: r.score === null ? null : Number(r.score),
      criticalFailure: Number(r.criticalFailure),
      checks: JSON.parse(String(r.checks)),
      evidence: JSON.parse(String(r.evidence)),
      durationMs: r.durationMs === null ? null : Number(r.durationMs),
      error: r.error === null ? null : String(r.error),
    }));

    return { ...run, results };
  }

  close(): void {
    this.db.close();
  }
}

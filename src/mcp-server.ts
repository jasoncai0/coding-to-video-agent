import readline from "node:readline";
import type { EngineHint, ExportFormat, ReasoningTier, VideoTaskSpec } from "./contracts/types.js";
import { searchRegistry } from "./registry/components.js";
import { CodingToVideoSubAgent } from "./subagent.js";

/**
 * Phase 3: Standard MCP Server (JSON-RPC 2.0 over stdio)
 * Exposes the Coding-to-Video Sub-Agent to any Design Main Agent / Claude Code / Antigravity host.
 *
 * Tools:
 * - c2v_create_session
 * - c2v_query_session
 * - c2v_patch_vars
 * - c2v_export_video
 * - c2v_list_registry
 */
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const agent = new CodingToVideoSubAgent();

const TOOLS = [
  {
    name: "c2v_create_session",
    description: "Create or iterate a deterministic Coding-to-Video session (Web2D or WebGL3D) with L1/L2/L3 verification.",
    inputSchema: {
      type: "object",
      required: ["taskId", "goal"],
      properties: {
        taskId: { type: "string" },
        goal: { type: "string" },
        engineHint: { type: "string", enum: ["auto", "web2d", "webgl3d", "blender3d"] },
        reasoningTier: { type: "string", enum: ["fast", "standard", "pro"] },
        durationSec: { type: "number" },
        width: { type: "number" },
        height: { type: "number" },
        fps: { type: "number" },
        voiceoverText: { type: "string" },
        mode: { type: "string", enum: ["create", "iterate"] },
        targetNodeId: { type: "string" },
      },
    },
  },
  {
    name: "c2v_query_session",
    description: "Query state machine transitions, delivery payload, and credit ledger of a session.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: { taskId: { type: "string" } },
    },
  },
  {
    name: "c2v_patch_vars",
    description: "Patch CRDT editable variables on a mounted video node without re-invoking LLM.",
    inputSchema: {
      type: "object",
      required: ["taskId", "patch"],
      properties: {
        taskId: { type: "string" },
        patch: { type: "object", additionalProperties: { type: "string" } },
      },
    },
  },
  {
    name: "c2v_export_video",
    description: "Run sharded parallel Playwright + FFmpeg export for MP4 and/or transparent WebM Alpha.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        formats: { type: "array", items: { type: "string", enum: ["mp4", "webm_alpha"] } },
      },
    },
  },
  {
    name: "c2v_list_registry",
    description: "Search the curated Motion Graphics Registry (11 deterministic components).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
  },
];

export async function handleMcpRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  if (req.method === "notifications/initialized") return null;

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "coding-to-video-subagent", version: "0.2.0" },
        capabilities: { tools: {} },
      },
    };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id: req.id ?? null, result: { tools: TOOLS } };
  }

  if (req.method === "tools/call") {
    const name = String(req.params?.name ?? "");
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;

    try {
      let data: unknown;
      if (name === "c2v_list_registry") {
        data = searchRegistry(String(args.query ?? ""));
      } else if (name === "c2v_create_session") {
        const spec: VideoTaskSpec = {
          taskId: String(args.taskId),
          entryMode: "mcp_session",
          tenantId: "t_brand_01",
          canvasId: "cv_mcp_default",
          targetNodeId: String(args.targetNodeId ?? `node_${args.taskId}`),
          mode: args.mode === "iterate" ? "iterate" : "create",
          reasoningTier: (args.reasoningTier as ReasoningTier) ?? "standard",
          engineHint: (args.engineHint as EngineHint) ?? "auto",
          goal: String(args.goal),
          constraints: {
            width: Number(args.width ?? 1280),
            height: Number(args.height ?? 720),
            fps: Number(args.fps ?? 15),
            durationSec: Number(args.durationSec ?? 4),
            exportFormats: ["mp4"],
          },
          audioConfig: args.voiceoverText
            ? { voiceoverText: String(args.voiceoverText), beatSync: true }
            : undefined,
          assetRefs: ["asset_brand_lovart"],
          budget: { maxTokens: 40000, maxRepairRounds: 3 },
        };
        data = await agent.runTask(spec);
      } else if (name === "c2v_query_session") {
        const s = agent.getSession(String(args.taskId));
        if (!s) throw new Error(`SESSION_NOT_FOUND: ${args.taskId}`);
        data = {
          state: s.fsm.state,
          transitions: s.fsm.transitions,
          delivery: s.delivery,
          credit: agent.creditLedger.getRecord(s.freezeId),
        };
      } else if (name === "c2v_patch_vars") {
        data = agent.patchCanvasVars(
          String(args.taskId),
          (args.patch ?? {}) as Record<string, string>
        );
      } else if (name === "c2v_export_video") {
        data = await agent.exportSession(
          String(args.taskId),
          args.formats as ExportFormat[] | undefined
        );
      } else {
        throw new Error(`UNKNOWN_TOOL: ${name}`);
      }

      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id: req.id ?? null,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

// Start stdio loop when executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = await handleMcpRequest(req);
      if (resp) process.stdout.write(JSON.stringify(resp) + "\n");
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
        }) + "\n"
      );
    }
  });
}

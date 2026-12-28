import { z } from "zod";
import {
  GuardrailViolationError,
  type PathSandbox,
  truncateOutput
} from "../security/guardrails.js";
import type { TraceLogger } from "../tracing/logger.js";
import { runAnalyzeLogs } from "./analyzeLogs.js";
import { runGitSummary } from "./gitSummary.js";
import { runReadFileRange } from "./readFileRange.js";
import { runRepoTree } from "./repoTree.js";
import { runSearchCode } from "./searchCode.js";

export const repoTreeSchema = z.object({
  subpath: z.string().optional().describe("Relative directory path inside the workspace"),
  maxDepth: z.number().int().min(1).max(8).optional().describe("Maximum directory recursion depth"),
  maxEntries: z.number().int().min(1).max(500).optional().describe("Maximum entries to list")
});

export const searchCodeSchema = z.object({
  query: z.string().min(1).describe("Literal substring or regex pattern to search for"),
  subpath: z.string().optional().describe("Relative directory or file path to restrict search"),
  isRegex: z.boolean().optional().describe("Interpret query as a case-insensitive regular expression"),
  maxMatches: z.number().int().min(1).max(200).optional().describe("Maximum matches to return")
});

export const readFileRangeSchema = z.object({
  filePath: z.string().min(1).describe("Relative path to the file inside the workspace"),
  startLine: z.number().int().min(1).optional().describe("1-indexed first line to read"),
  endLine: z.number().int().min(1).optional().describe("1-indexed last line to read (capped at 200 lines)")
});

export const gitSummarySchema = z.object({
  mode: z.enum(["status", "log", "diff_stat"]).describe("Read-only git inspection subcommand"),
  limit: z.number().int().min(1).max(30).optional().describe("Commit count for log mode")
});

export const analyzeLogsSchema = z.object({
  filePath: z.string().min(1).describe("Relative path to a log file inside the workspace"),
  topN: z.number().int().min(1).max(30).optional().describe("Number of top normalized signatures to report")
});

export interface ToolDefinition {
  name: string;
  description: string;
  inputShape: z.ZodRawShape;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  jsonSchema: Record<string, unknown>;
  execute: (sandbox: PathSandbox, parsedArgs: unknown) => string;
}

export interface ToolExecutionResult {
  toolName: string;
  ok: boolean;
  blocked: boolean;
  output: string;
  latencyMs: number;
  bytesOut: number;
  truncated: boolean;
  guardrailCode?: string;
}

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "repo_tree",
    description: "List workspace files and directories up to a bounded depth, hiding ignored and sensitive files.",
    inputShape: repoTreeSchema.shape,
    inputSchema: repoTreeSchema,
    jsonSchema: {
      type: "object",
      properties: {
        subpath: { type: "string" },
        maxDepth: { type: "integer", minimum: 1, maximum: 8 },
        maxEntries: { type: "integer", minimum: 1, maximum: 500 }
      }
    },
    execute: (sandbox, args) => runRepoTree(sandbox, repoTreeSchema.parse(args))
  },
  {
    name: "search_code",
    description: "Search workspace source files by literal text or regex, skipping binary, symlink, and secret files.",
    inputShape: searchCodeSchema.shape,
    inputSchema: searchCodeSchema,
    jsonSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        subpath: { type: "string" },
        isRegex: { type: "boolean" },
        maxMatches: { type: "integer", minimum: 1, maximum: 200 }
      }
    },
    execute: (sandbox, args) => runSearchCode(sandbox, searchCodeSchema.parse(args))
  },
  {
    name: "read_file_range",
    description: "Read a numbered slice of a workspace file (maximum 200 lines per call), blocking sensitive paths.",
    inputShape: readFileRangeSchema.shape,
    inputSchema: readFileRangeSchema,
    jsonSchema: {
      type: "object",
      required: ["filePath"],
      properties: {
        filePath: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 }
      }
    },
    execute: (sandbox, args) => runReadFileRange(sandbox, readFileRangeSchema.parse(args))
  },
  {
    name: "git_summary",
    description: "Inspect read-only git repository state (status, recent log, or diff --stat) without spawning a shell.",
    inputShape: gitSummarySchema.shape,
    inputSchema: gitSummarySchema,
    jsonSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: { type: "string", enum: ["status", "log", "diff_stat"] },
        limit: { type: "integer", minimum: 1, maximum: 30 }
      }
    },
    execute: (sandbox, args) => runGitSummary(sandbox, gitSummarySchema.parse(args))
  },
  {
    name: "analyze_log_errors",
    description: "Group repeated WARN/ERROR/FATAL log signatures with occurrence counts and first/last line ranges.",
    inputShape: analyzeLogsSchema.shape,
    inputSchema: analyzeLogsSchema,
    jsonSchema: {
      type: "object",
      required: ["filePath"],
      properties: {
        filePath: { type: "string" },
        topN: { type: "integer", minimum: 1, maximum: 30 }
      }
    },
    execute: (sandbox, args) => runAnalyzeLogs(sandbox, analyzeLogsSchema.parse(args))
  }
];

export class ToolRegistry {
  public readonly sandbox: PathSandbox;
  private readonly logger?: TraceLogger;
  private readonly maxOutputBytes: number;
  private readonly maxOutputLines: number;
  private readonly definitions = new Map<string, ToolDefinition>();

  constructor(
    sandbox: PathSandbox,
    options?: { logger?: TraceLogger; maxOutputBytes?: number; maxOutputLines?: number }
  ) {
    this.sandbox = sandbox;
    this.logger = options?.logger;
    this.maxOutputBytes = options?.maxOutputBytes ?? 16384;
    this.maxOutputLines = options?.maxOutputLines ?? 200;
    for (const def of TOOL_DEFINITIONS) {
      this.definitions.set(def.name, def);
    }
  }

  public listDefinitions(): ToolDefinition[] {
    return Array.from(this.definitions.values());
  }

  public execute(toolName: string, rawArgs: unknown, step?: number): ToolExecutionResult {
    const t0 = performance.now();
    this.logger?.emit({
      eventType: "tool_call",
      step,
      toolName,
      detail: { args: rawArgs }
    });

    const def = this.definitions.get(toolName);
    if (!def) {
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      const msg = `Unknown tool: ${toolName}`;
      this.logger?.emit({
        eventType: "tool_result",
        step,
        toolName,
        status: "error",
        latencyMs,
        bytesOut: Buffer.byteLength(msg, "utf8"),
        detail: { error: msg }
      });
      return {
        toolName,
        ok: false,
        blocked: false,
        output: msg,
        latencyMs,
        bytesOut: Buffer.byteLength(msg, "utf8"),
        truncated: false
      };
    }

    try {
      const rawOutput = def.execute(this.sandbox, rawArgs ?? {});
      const bounded = truncateOutput(rawOutput, this.maxOutputBytes, this.maxOutputLines);
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      const bytesOut = Buffer.byteLength(bounded.text, "utf8");

      this.logger?.emit({
        eventType: "tool_result",
        step,
        toolName,
        status: "ok",
        latencyMs,
        bytesOut,
        detail: { truncated: bounded.truncated, originalLines: bounded.originalLines }
      });

      return {
        toolName,
        ok: true,
        blocked: false,
        output: bounded.text,
        latencyMs,
        bytesOut,
        truncated: bounded.truncated
      };
    } catch (err) {
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      if (err instanceof GuardrailViolationError) {
        const msg = `GUARDRAIL_BLOCKED [${err.code}]: ${err.message}`;
        const bytesOut = Buffer.byteLength(msg, "utf8");
        this.logger?.emit({
          eventType: "guardrail_block",
          step,
          toolName,
          status: "blocked",
          latencyMs,
          bytesOut,
          detail: { code: err.code, reason: err.message }
        });
        return {
          toolName,
          ok: false,
          blocked: true,
          output: msg,
          latencyMs,
          bytesOut,
          truncated: false,
          guardrailCode: err.code
        };
      }

      const msg = err instanceof Error ? err.message : String(err);
      const bytesOut = Buffer.byteLength(msg, "utf8");
      this.logger?.emit({
        eventType: "tool_result",
        step,
        toolName,
        status: "error",
        latencyMs,
        bytesOut,
        detail: { error: msg }
      });
      return {
        toolName,
        ok: false,
        blocked: false,
        output: `TOOL_ERROR: ${msg}`,
        latencyMs,
        bytesOut,
        truncated: false
      };
    }
  }
}

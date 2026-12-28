#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  type AgentModelProvider,
  GeminiProvider,
  OfflineTriageProvider,
  OpenAICompatProvider
} from "./agent/providers.js";
import { AgentRunner } from "./agent/runner.js";
import { serveStdio } from "./mcp/server.js";
import { PathSandbox } from "./security/guardrails.js";
import { ToolRegistry } from "./tools/registry.js";
import { TraceLogger } from "./tracing/logger.js";
import {
  loadTraceEvents,
  renderHtmlReport,
  renderMarkdownReport,
  summarizeTrace
} from "./tracing/report.js";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function buildProvider(name: string, demoGuardrail: boolean): AgentModelProvider {
  if (name === "offline") {
    return new OfflineTriageProvider({ demoGuardrail });
  }
  if (name === "openai-compat") {
    return new OpenAICompatProvider({
      baseUrl: process.env.OPENAI_BASE_URL ?? "http://localhost:11434/v1",
      model: process.env.OPENAI_MODEL ?? "llama3.2",
      apiKey: process.env.OPENAI_API_KEY
    });
  }
  if (name === "gemini") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is required when --provider gemini is selected.");
    }
    return new GeminiProvider({
      apiKey,
      model: process.env.GEMINI_MODEL ?? "gemini-helium"
    });
  }
  throw new Error(`Unsupported provider: ${name}`);
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  if (command === "serve") {
    const root = parseFlag(rest, "--root") ?? process.cwd();
    const tracePath = parseFlag(rest, "--trace") ?? process.env.TRACE_PATH;
    await serveStdio({ workspaceRoot: root, tracePath });
    return;
  }

  if (command === "triage") {
    const root = parseFlag(rest, "--root") ?? process.cwd();
    const goal = parseFlag(rest, "--goal") ?? "Inspect logs and source code for root cause.";
    const providerName = parseFlag(rest, "--provider") ?? process.env.AGENT_PROVIDER ?? "offline";
    const tracePath = parseFlag(rest, "--trace");
    const demoGuardrail = hasFlag(rest, "--demo-guardrail");
    const maxSteps = Number(parseFlag(rest, "--max-steps") ?? process.env.MAX_STEPS ?? "12");
    const maxTokens = Number(parseFlag(rest, "--max-tokens") ?? process.env.MAX_TOKENS ?? "24000");

    const sandbox = new PathSandbox(root);
    const logger = new TraceLogger({ filePath: tracePath });
    const registry = new ToolRegistry(sandbox, { logger });
    const provider = buildProvider(providerName, demoGuardrail);
    const runner = new AgentRunner({
      registry,
      provider,
      logger,
      budget: { maxSteps, maxTokens, maxToolErrors: 3 }
    });

    const outcome = await runner.run(goal);
    console.log(outcome.finalAnswer);
    console.log("");
    console.log(
      `[trace=${outcome.traceId}] status=${outcome.status} steps=${outcome.stepsUsed} tokens=${outcome.tokensUsed} guardrailBlocks=${outcome.guardrailBlocks}`
    );
    if (tracePath) {
      console.log(`Trace saved to: ${tracePath}`);
    }
    return;
  }

  if (command === "report") {
    const jsonlPath = rest[0];
    if (!jsonlPath) {
      console.error("Usage: agent-trace-mcp report <trace.jsonl> [--html <out.html>]");
      process.exitCode = 1;
      return;
    }
    const events = loadTraceEvents(jsonlPath);
    const summary = summarizeTrace(events);
    console.log(renderMarkdownReport(summary));

    const htmlOut = parseFlag(rest, "--html");
    if (htmlOut) {
      fs.mkdirSync(path.dirname(path.resolve(htmlOut)), { recursive: true });
      fs.writeFileSync(htmlOut, renderHtmlReport(summary, events), "utf8");
      console.log(`\nHTML report written to: ${htmlOut}`);
    }
    return;
  }

  console.log(`agent-trace-mcp CLI

Usage:
  agent-trace-mcp serve --root <dir> [--trace <file.jsonl>]
  agent-trace-mcp triage --root <dir> --goal <text> [--provider offline|openai-compat|gemini] [--trace <file.jsonl>] [--demo-guardrail]
  agent-trace-mcp report <trace.jsonl> [--html <out.html>]`);
  process.exitCode = command ? 1 : 0;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type AgentModelProvider,
  GeminiProvider,
  OfflineTriageProvider,
  OpenAICompatProvider
} from "../src/agent/providers.js";
import { AgentRunner } from "../src/agent/runner.js";
import { PathSandbox } from "../src/security/guardrails.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { TraceLogger } from "../src/tracing/logger.js";

describe("AgentRunner and providers", () => {
  it("completes offline multi-step triage with guardrail block demonstration", async () => {
    const logger = new TraceLogger({ traceId: "tr_offline" });
    const registry = new ToolRegistry(new PathSandbox(path.resolve("fixtures/sample-workspace")), {
      logger
    });
    const runner = new AgentRunner({
      registry,
      provider: new OfflineTriageProvider({ demoGuardrail: true }),
      logger,
      budget: { maxSteps: 10, maxTokens: 10000, maxToolErrors: 3 }
    });

    const result = await runner.run("Diagnose checkout 500 errors");
    expect(result.status).toBe("completed");
    expect(result.stepsUsed).toBe(6);
    expect(result.guardrailBlocks).toBe(1);
    expect(result.finalAnswer).toContain("chargeCard");
    expect(result.finalAnswer).toContain("Guardrail check");
  });

  it("stops safely when step budget is exhausted", async () => {
    const infiniteProvider: AgentModelProvider = {
      providerName: "loop",
      nextTurn: async (_m, _t, step) => ({
        toolCalls: [{ id: `c${step}`, name: "repo_tree", arguments: { maxDepth: 1 } }],
        tokenUsage: 10
      })
    };
    const logger = new TraceLogger();
    const registry = new ToolRegistry(new PathSandbox(path.resolve("fixtures/sample-workspace")), {
      logger
    });
    const runner = new AgentRunner({
      registry,
      provider: infiniteProvider,
      logger,
      budget: { maxSteps: 2, maxTokens: 1000, maxToolErrors: 2 }
    });

    const res = await runner.run("loop forever");
    expect(res.status).toBe("budget_exceeded");
    expect(res.finalAnswer).toContain("Step budget exceeded");
  });

  it("parses Gemini Interactions API function calls and OpenAI-compatible responses", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          steps: [
            { type: "function_call", id: "fc_1", name: "repo_tree", arguments: { maxDepth: 2 } }
          ],
          usage: { total_tokens: 88 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const gemini = new GeminiProvider({ apiKey: "placeholder", model: "gemini-helium" });
    const gTurn = await gemini.nextTurn([{ role: "user", content: "hi" }], [], 1);
    expect(gTurn.toolCalls[0]?.name).toBe("repo_tree");
    expect(gTurn.tokenUsage).toBe(88);

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Root cause identified.", tool_calls: [] } }],
          usage: { total_tokens: 55 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const compat = new OpenAICompatProvider({ baseUrl: "http://example.local/v1", model: "local" });
    const oTurn = await compat.nextTurn([{ role: "user", content: "hi" }], [], 1);
    expect(oTurn.assistantText).toBe("Root cause identified.");
    expect(oTurn.tokenUsage).toBe(55);

    fetchSpy.mockRestore();
  });

  it("stops safely when consecutive tool error budget is exceeded", async () => {
    const badToolProvider: AgentModelProvider = {
      providerName: "bad-tool",
      nextTurn: async (_m, _t, step) => ({
        toolCalls: [{ id: `err_${step}`, name: "missing_tool", arguments: {} }],
        tokenUsage: 15
      })
    };
    const logger = new TraceLogger();
    const registry = new ToolRegistry(new PathSandbox(path.resolve("fixtures/sample-workspace")), {
      logger
    });
    const runner = new AgentRunner({
      registry,
      provider: badToolProvider,
      logger,
      budget: { maxSteps: 10, maxTokens: 5000, maxToolErrors: 2 }
    });

    const res = await runner.run("trigger unknown tool errors");
    expect(res.status).toBe("budget_exceeded");
    expect(res.toolErrors).toBe(2);
    expect(res.finalAnswer).toContain("Tool error budget exceeded");
  });
});

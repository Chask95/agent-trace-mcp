import {
  type BudgetConfig,
  BudgetExceededError,
  BudgetTracker
} from "../security/guardrails.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { TraceLogger } from "../tracing/logger.js";
import type { AgentMessage, AgentModelProvider } from "./providers.js";

export interface AgentRunResult {
  traceId: string;
  status: "completed" | "budget_exceeded";
  finalAnswer: string;
  stepsUsed: number;
  tokensUsed: number;
  toolErrors: number;
  guardrailBlocks: number;
}

export class AgentRunner {
  private readonly registry: ToolRegistry;
  private readonly provider: AgentModelProvider;
  private readonly logger: TraceLogger;
  private readonly budgetConfig: Partial<BudgetConfig>;

  constructor(options: {
    registry: ToolRegistry;
    provider: AgentModelProvider;
    logger: TraceLogger;
    budget?: Partial<BudgetConfig>;
  }) {
    this.registry = options.registry;
    this.provider = options.provider;
    this.logger = options.logger;
    this.budgetConfig = options.budget ?? {};
  }

  public async run(goal: string): Promise<AgentRunResult> {
    const budget = new BudgetTracker(this.budgetConfig);
    const messages: AgentMessage[] = [
      {
        role: "system",
        content:
          "You are a disciplined software engineering triage agent. Inspect files and logs using the registered tools before reporting root cause."
      },
      { role: "user", content: goal }
    ];

    this.logger.emit({
      eventType: "run_start",
      detail: { goal, provider: this.provider.providerName, budget: this.budgetConfig }
    });

    const defs = this.registry.listDefinitions();
    let guardrailBlocks = 0;
    let finalAnswer = "";
    let status: "completed" | "budget_exceeded" = "completed";

    while (true) {
      let step: number;
      try {
        budget.beforeStep();
        step = budget.snapshot().stepsUsed;
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          status = "budget_exceeded";
          finalAnswer = `Stopped safely: ${err.message}`;
          break;
        }
        throw err;
      }

      const t0 = performance.now();
      const turn = await this.provider.nextTurn(messages, defs, step);
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      budget.recordTokens(turn.tokenUsage);

      this.logger.emit({
        eventType: "llm_turn",
        step,
        status: "ok",
        latencyMs,
        tokenUsage: turn.tokenUsage,
        detail: {
          toolCalls: turn.toolCalls.map((c) => c.name),
          hasAssistantText: Boolean(turn.assistantText)
        }
      });

      if (turn.toolCalls.length === 0) {
        finalAnswer = turn.assistantText ?? "(no final response produced)";
        break;
      }

      for (const call of turn.toolCalls) {
        const result = this.registry.execute(call.name, call.arguments, step);
        if (result.blocked) {
          guardrailBlocks += 1;
        } else if (!result.ok) {
          budget.recordToolError();
        }
        messages.push({
          role: "tool",
          toolName: call.name,
          toolCallId: call.id,
          content: result.output
        });
      }
    }

    const snap = budget.snapshot();
    this.logger.emit({
      eventType: "run_end",
      status,
      detail: { ...snap, guardrailBlocks }
    });

    return {
      traceId: this.logger.traceId,
      status,
      finalAnswer,
      stepsUsed: snap.stepsUsed,
      tokensUsed: snap.tokensUsed,
      toolErrors: snap.toolErrors,
      guardrailBlocks
    };
  }
}

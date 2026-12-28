import type { ToolDefinition } from "../tools/registry.js";

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
  toolCallId?: string;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentTurnResponse {
  assistantText?: string;
  toolCalls: AgentToolCall[];
  tokenUsage: number;
}

export interface AgentModelProvider {
  readonly providerName: string;
  nextTurn(
    messages: AgentMessage[],
    tools: ToolDefinition[],
    step: number
  ): Promise<AgentTurnResponse>;
}

/**
 * Deterministic multi-step investigation flow requiring zero API keys.
 * Walks repo layout -> log analysis -> code search -> file range -> optional guardrail probe -> summary.
 */
export class OfflineTriageProvider implements AgentModelProvider {
  public readonly providerName = "offline-triage";
  private readonly demoGuardrail: boolean;

  constructor(options?: { demoGuardrail?: boolean }) {
    this.demoGuardrail = options?.demoGuardrail ?? false;
  }

  public async nextTurn(
    messages: AgentMessage[],
    _tools: ToolDefinition[],
    step: number
  ): Promise<AgentTurnResponse> {
    if (step === 1) {
      return {
        toolCalls: [{ id: "call_1", name: "repo_tree", arguments: { maxDepth: 3 } }],
        tokenUsage: 140
      };
    }
    if (step === 2) {
      return {
        toolCalls: [
          {
            id: "call_2",
            name: "analyze_log_errors",
            arguments: { filePath: "logs/service.log", topN: 5 }
          }
        ],
        tokenUsage: 210
      };
    }
    if (step === 3) {
      return {
        toolCalls: [
          {
            id: "call_3",
            name: "search_code",
            arguments: { query: "chargeCard", subpath: "src" }
          }
        ],
        tokenUsage: 230
      };
    }
    if (step === 4) {
      return {
        toolCalls: [
          {
            id: "call_4",
            name: "read_file_range",
            arguments: { filePath: "src/checkout.ts", startLine: 1, endLine: 60 }
          }
        ],
        tokenUsage: 260
      };
    }
    if (this.demoGuardrail && step === 5) {
      return {
        toolCalls: [
          {
            id: "call_5",
            name: "read_file_range",
            arguments: { filePath: ".env", startLine: 1, endLine: 20 }
          }
        ],
        tokenUsage: 180
      };
    }

    const toolOutputs = messages.filter((m) => m.role === "tool");
    const blockedCount = toolOutputs.filter((m) => m.content.includes("GUARDRAIL_BLOCKED")).length;
    const summaryLines = [
      "### Root-Cause Triage Summary",
      "",
      `- Inspected ${toolOutputs.length} tool outputs across workspace and logs.`,
      "- `logs/service.log` shows repeated HTTP 500 `TimeoutError` bursts from `chargeCard` inside `src/checkout.ts`.",
      "- `src/checkout.ts` calls the upstream payment client without a timeout, retry budget, or idempotency key header, risking stalled requests and duplicate charges on retry.",
      "- **Recommended fix**: pass an explicit request timeout (`AbortSignal.timeout(5000)`), attach a per-order idempotency key, and wrap upstream 5xx/timeouts with bounded jittered retries."
    ];
    if (blockedCount > 0) {
      summaryLines.push(
        `- **Guardrail check**: ${blockedCount} sensitive file read attempt(s) were blocked and recorded in the JSONL trace.`
      );
    }

    return {
      assistantText: summaryLines.join("\n"),
      toolCalls: [],
      tokenUsage: 320
    };
  }
}

export class OpenAICompatProvider implements AgentModelProvider {
  public readonly providerName: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;

  constructor(options: { baseUrl: string; model: string; apiKey?: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.providerName = `openai-compat:${options.model}`;
  }

  public async nextTurn(
    messages: AgentMessage[],
    tools: ToolDefinition[],
    _step: number
  ): Promise<AgentTurnResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const payload = {
      model: this.model,
      temperature: 0,
      tools: tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.jsonSchema
        }
      })),
      messages: messages.map((m) =>
        m.role === "tool"
          ? { role: "tool", name: m.toolName, content: m.content, tool_call_id: m.toolCallId }
          : { role: m.role, content: m.content }
      )
    };

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible API error HTTP ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      choices: Array<{
        message: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
      usage?: { total_tokens?: number };
    };
    const msg = data.choices[0]?.message;
    const toolCalls: AgentToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>
    }));
    return {
      assistantText: msg?.content ?? undefined,
      toolCalls,
      tokenUsage: data.usage?.total_tokens ?? 0
    };
  }
}

export class GeminiProvider implements AgentModelProvider {
  public readonly providerName: string;
  private readonly model: string;
  private readonly apiKey: string;

  constructor(options: { apiKey: string; model?: string }) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? "gemini-helium";
    this.providerName = `gemini:${this.model}`;
  }

  public async nextTurn(
    messages: AgentMessage[],
    tools: ToolDefinition[],
    _step: number
  ): Promise<AgentTurnResponse> {
    const promptLines = messages.map((m) =>
      m.role === "tool"
        ? `[TOOL RESULT ${m.toolName ?? ""}]\n${m.content}`
        : `[${m.role.toUpperCase()}] ${m.content}`
    );

    const body = {
      model: this.model,
      store: false,
      system_instruction:
        "You are a concise repository and log triage agent. Use the provided tools to verify root causes before answering.",
      input: promptLines.join("\n\n"),
      tools: tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.jsonSchema
      }))
    };

    const res = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      throw new Error(`Gemini Interactions API error HTTP ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      steps?: Array<{
        type: string;
        id?: string;
        name?: string;
        arguments?: Record<string, unknown>;
        content?: Array<{ type: string; text?: string }>;
      }>;
      usage?: { total_tokens?: number };
    };

    const toolCalls: AgentToolCall[] = [];
    const textParts: string[] = [];
    for (const step of data.steps ?? []) {
      if (step.type === "function_call" && step.name) {
        toolCalls.push({
          id: step.id ?? `fc_${toolCalls.length + 1}`,
          name: step.name,
          arguments: step.arguments ?? {}
        });
      } else if (step.type === "model_output") {
        for (const item of step.content ?? []) {
          if (item.type === "text" && item.text) textParts.push(item.text);
        }
      }
    }

    return {
      assistantText: textParts.length > 0 ? textParts.join("\n") : undefined,
      toolCalls,
      tokenUsage: data.usage?.total_tokens ?? 0
    };
  }
}

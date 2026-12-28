import fs from "node:fs";
import path from "node:path";

export type TraceEventType =
  | "run_start"
  | "llm_turn"
  | "tool_call"
  | "tool_result"
  | "guardrail_block"
  | "run_end";

export interface TraceEvent {
  traceId: string;
  timestamp: string;
  eventType: TraceEventType;
  step?: number;
  toolName?: string;
  status?: "ok" | "error" | "blocked" | "completed" | "budget_exceeded";
  latencyMs?: number;
  bytesOut?: number;
  tokenUsage?: number;
  detail?: Record<string, unknown>;
}

export class TraceLogger {
  public readonly traceId: string;
  private readonly filePath?: string;
  private readonly events: TraceEvent[] = [];

  constructor(options?: { traceId?: string; filePath?: string }) {
    this.traceId = options?.traceId ?? `tr_${Date.now().toString(36)}`;
    this.filePath = options?.filePath;
    if (this.filePath) {
      fs.mkdirSync(path.dirname(path.resolve(this.filePath)), { recursive: true });
      fs.writeFileSync(this.filePath, "", "utf8");
    }
  }

  public emit(event: Omit<TraceEvent, "traceId" | "timestamp">): TraceEvent {
    const full: TraceEvent = {
      traceId: this.traceId,
      timestamp: new Date().toISOString(),
      ...event
    };
    this.events.push(full);
    if (this.filePath) {
      fs.appendFileSync(this.filePath, `${JSON.stringify(full)}\n`, "utf8");
    }
    return full;
  }

  public getEvents(): TraceEvent[] {
    return [...this.events];
  }
}

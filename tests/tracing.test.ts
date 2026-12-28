import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TraceLogger } from "../src/tracing/logger.js";
import {
  loadTraceEvents,
  renderHtmlReport,
  renderMarkdownReport,
  summarizeTrace
} from "../src/tracing/report.js";

describe("JSONL tracing and report generation", () => {
  it("writes JSONL events and renders Markdown and self-contained HTML reports", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "atm-trace-"));
    const traceFile = path.join(tmpDir, "run.jsonl");
    try {
      const logger = new TraceLogger({ traceId: "tr_unit", filePath: traceFile });
      logger.emit({ eventType: "run_start", detail: { goal: "debug" } });
      logger.emit({ eventType: "llm_turn", step: 1, tokenUsage: 150, latencyMs: 12.5 });
      logger.emit({ eventType: "tool_call", step: 1, toolName: "repo_tree" });
      logger.emit({
        eventType: "tool_result",
        step: 1,
        toolName: "repo_tree",
        status: "ok",
        latencyMs: 3.2,
        bytesOut: 120
      });
      logger.emit({
        eventType: "guardrail_block",
        step: 2,
        toolName: "read_file_range",
        status: "blocked",
        detail: { code: "SECRET_FILE_DENIED" }
      });
      logger.emit({ eventType: "run_end", status: "completed" });

      const events = loadTraceEvents(traceFile);
      expect(events).toHaveLength(6);

      const summary = summarizeTrace(events);
      expect(summary.traceId).toBe("tr_unit");
      expect(summary.steps).toBe(1);
      expect(summary.totalTokens).toBe(150);
      expect(summary.toolCalls).toBe(1);
      expect(summary.guardrailBlocks).toBe(1);
      expect(summary.finalStatus).toBe("completed");

      const md = renderMarkdownReport(summary);
      expect(md).toContain("| `repo_tree` | 1 | 0 | 0 |");
      expect(md).toContain("Guardrail Blocks: 1");

      const html = renderHtmlReport(summary, events);
      expect(html).toContain("<!doctype html>");
      expect(html).toContain("tr_unit");
      expect(html).toContain("SECRET_FILE_DENIED");
      expect(html).not.toContain("https://cdn");

      const quotedHtml = renderHtmlReport(summary, [
        { traceId: "tr'quote", timestamp: new Date().toISOString(), eventType: "run_start", detail: { msg: "it's <safe>" } }
      ]);
      expect(quotedHtml).toContain("&#39;");
      expect(quotedHtml).not.toContain("it's <safe>");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

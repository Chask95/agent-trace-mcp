import fs from "node:fs";
import type { TraceEvent } from "./logger.js";

export interface ToolStats {
  toolName: string;
  calls: number;
  errors: number;
  blocked: number;
  avgMs: number;
  maxMs: number;
  totalBytesOut: number;
}

export interface TraceSummary {
  traceId: string;
  totalEvents: number;
  steps: number;
  totalDurationMs: number;
  totalTokens: number;
  toolCalls: number;
  toolErrors: number;
  guardrailBlocks: number;
  finalStatus: string;
  tools: ToolStats[];
}

export function loadTraceEvents(jsonlPath: string): TraceEvent[] {
  const raw = fs.readFileSync(jsonlPath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as TraceEvent);
}

export function summarizeTrace(events: TraceEvent[]): TraceSummary {
  const traceId = events[0]?.traceId ?? "unknown";
  let steps = 0;
  let totalTokens = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let guardrailBlocks = 0;
  let finalStatus = "incomplete";

  const toolMap = new Map<string, { calls: number; errors: number; blocked: number; sumMs: number; maxMs: number; bytes: number }>();

  for (const ev of events) {
    if (ev.eventType === "llm_turn") {
      steps = Math.max(steps, ev.step ?? steps + 1);
      totalTokens += ev.tokenUsage ?? 0;
    } else if (ev.eventType === "tool_call") {
      toolCalls += 1;
    } else if (ev.eventType === "tool_result" && ev.toolName) {
      const entry = toolMap.get(ev.toolName) ?? { calls: 0, errors: 0, blocked: 0, sumMs: 0, maxMs: 0, bytes: 0 };
      entry.calls += 1;
      const ms = ev.latencyMs ?? 0;
      entry.sumMs += ms;
      entry.maxMs = Math.max(entry.maxMs, ms);
      entry.bytes += ev.bytesOut ?? 0;
      if (ev.status === "error") {
        entry.errors += 1;
        toolErrors += 1;
      }
      toolMap.set(ev.toolName, entry);
    } else if (ev.eventType === "guardrail_block") {
      guardrailBlocks += 1;
      if (ev.toolName) {
        const entry = toolMap.get(ev.toolName) ?? { calls: 0, errors: 0, blocked: 0, sumMs: 0, maxMs: 0, bytes: 0 };
        entry.blocked += 1;
        toolMap.set(ev.toolName, entry);
      }
    } else if (ev.eventType === "run_end") {
      finalStatus = ev.status ?? "completed";
    }
  }

  let totalDurationMs = 0;
  if (events.length >= 2) {
    const start = Date.parse(events[0]?.timestamp ?? "");
    const end = Date.parse(events[events.length - 1]?.timestamp ?? "");
    if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
      totalDurationMs = end - start;
    }
  }

  const tools: ToolStats[] = Array.from(toolMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([toolName, stat]) => ({
      toolName,
      calls: stat.calls,
      errors: stat.errors,
      blocked: stat.blocked,
      avgMs: stat.calls > 0 ? Number((stat.sumMs / stat.calls).toFixed(2)) : 0,
      maxMs: Number(stat.maxMs.toFixed(2)),
      totalBytesOut: stat.bytes
    }));

  return {
    traceId,
    totalEvents: events.length,
    steps,
    totalDurationMs,
    totalTokens,
    toolCalls,
    toolErrors,
    guardrailBlocks,
    finalStatus,
    tools
  };
}

export function renderMarkdownReport(summary: TraceSummary): string {
  const lines: string[] = [
    `Trace \`${summary.traceId}\` | Status: **${summary.finalStatus}** | Duration: ${summary.totalDurationMs} ms | Steps: ${summary.steps} | Tokens: ${summary.totalTokens} | Guardrail Blocks: ${summary.guardrailBlocks}`,
    "",
    "| Tool | Calls | Errors | Blocked | Avg (ms) | Max (ms) | Bytes Out |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"
  ];
  for (const t of summary.tools) {
    lines.push(
      `| \`${t.toolName}\` | ${t.calls} | ${t.errors} | ${t.blocked} | ${t.avgMs.toFixed(2)} | ${t.maxMs.toFixed(2)} | ${t.totalBytesOut} |`
    );
  }
  return lines.join("\n");
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderHtmlReport(summary: TraceSummary, events: TraceEvent[]): string {
  const toolRows = summary.tools
    .map(
      (t) =>
        `<tr><td><code>${escapeHtml(t.toolName)}</code></td><td>${t.calls}</td><td>${t.errors}</td><td>${t.blocked}</td><td>${t.avgMs.toFixed(2)}</td><td>${t.maxMs.toFixed(2)}</td><td>${t.totalBytesOut}</td></tr>`
    )
    .join("\n");

  const timelineItems = events
    .map((ev) => {
      const badgeClass =
        ev.eventType === "guardrail_block"
          ? "badge-block"
          : ev.status === "error"
            ? "badge-err"
            : "badge-ok";
      const detail = ev.detail ? escapeHtml(JSON.stringify(ev.detail)) : "";
      return `<li class="event">
        <div class="meta">
          <span class="badge ${badgeClass}">${escapeHtml(ev.eventType)}</span>
          ${ev.toolName ? `<code>${escapeHtml(ev.toolName)}</code>` : ""}
          ${ev.latencyMs !== undefined ? `<span class="lat">${ev.latencyMs.toFixed(2)} ms</span>` : ""}
          <span class="ts">${escapeHtml(ev.timestamp)}</span>
        </div>
        ${detail ? `<pre>${detail}</pre>` : ""}
      </li>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Trace Report — ${escapeHtml(summary.traceId)}</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { max-width: 960px; margin: 2rem auto; padding: 0 1rem; line-height: 1.45; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 0.75rem; margin: 1.25rem 0; }
    .card { border: 1px solid #8884; border-radius: 8px; padding: 0.75rem 1rem; }
    .label { font-size: 0.78rem; opacity: 0.7; }
    .val { font-size: 1.35rem; font-weight: 600; margin-top: 0.2rem; }
    table { width: 100%; border-collapse: collapse; margin: 1rem 0 2rem; font-size: 0.92rem; }
    th, td { border-bottom: 1px solid #8883; padding: 0.5rem 0.6rem; text-align: right; }
    th:first-child, td:first-child { text-align: left; }
    ul.timeline { list-style: none; padding: 0; margin: 0; }
    li.event { border-left: 3px solid #8885; padding: 0.4rem 0 0.4rem 0.9rem; margin-bottom: 0.7rem; }
    .meta { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; font-size: 0.85rem; }
    .badge { padding: 0.12rem 0.45rem; border-radius: 4px; font-weight: 600; font-size: 0.75rem; }
    .badge-ok { background: #22c55e22; color: #16a34a; }
    .badge-err { background: #ef444422; color: #dc2626; }
    .badge-block { background: #f59e0b22; color: #d97706; }
    .lat, .ts { opacity: 0.7; font-family: ui-monospace, monospace; font-size: 0.78rem; }
    pre { background: #8881; padding: 0.45rem 0.6rem; border-radius: 6px; overflow-x: auto; font-size: 0.78rem; margin: 0.35rem 0 0; }
  </style>
</head>
<body>
  <h1>Trace Report: <code>${escapeHtml(summary.traceId)}</code></h1>
  <div class="cards">
    <div class="card"><div class="label">Status</div><div class="val">${escapeHtml(summary.finalStatus)}</div></div>
    <div class="card"><div class="label">Duration</div><div class="val">${summary.totalDurationMs} ms</div></div>
    <div class="card"><div class="label">Steps</div><div class="val">${summary.steps}</div></div>
    <div class="card"><div class="label">Tokens</div><div class="val">${summary.totalTokens}</div></div>
    <div class="card"><div class="label">Tool Calls</div><div class="val">${summary.toolCalls}</div></div>
    <div class="card"><div class="label">Guardrail Blocks</div><div class="val">${summary.guardrailBlocks}</div></div>
  </div>
  <h2>Tool Breakdown</h2>
  <table>
    <thead><tr><th>Tool</th><th>Calls</th><th>Errors</th><th>Blocked</th><th>Avg (ms)</th><th>Max (ms)</th><th>Bytes Out</th></tr></thead>
    <tbody>${toolRows}</tbody>
  </table>
  <h2>Event Timeline</h2>
  <ul class="timeline">${timelineItems}</ul>
</body>
</html>`;
}

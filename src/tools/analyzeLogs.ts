import fs from "node:fs";
import { GuardrailViolationError, type PathSandbox } from "../security/guardrails.js";

export interface AnalyzeLogsInput {
  filePath: string;
  topN?: number;
}

interface SignatureStats {
  signature: string;
  level: string;
  count: number;
  firstLine: number;
  lastLine: number;
  sample: string;
}

const LEVEL_RE = /\b(ERROR|FATAL|CRITICAL|WARN|WARNING|INFO|DEBUG)\b/i;

function normalizeSignature(line: string): string {
  return line
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b(?:req|trace|order|user|tx)_[a-z0-9]+\b/gi, "<id>")
    .replace(/\b\d{2,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

export function runAnalyzeLogs(sandbox: PathSandbox, input: AnalyzeLogsInput): string {
  const target = sandbox.resolve(input.filePath);
  const stat = fs.statSync(target.absolutePath);
  if (!stat.isFile()) {
    throw new GuardrailViolationError("INVALID_INPUT", `Not a regular file: ${target.relativePath}`);
  }

  const lines = fs.readFileSync(target.absolutePath, "utf8").split(/\r?\n/);
  const topN = Math.min(Math.max(input.topN ?? 10, 1), 30);

  const levels: Record<string, number> = {};
  const signatures = new Map<string, SignatureStats>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;

    const match = LEVEL_RE.exec(line);
    const rawLevel = (match?.[1] ?? "UNKNOWN").toUpperCase();
    const level = rawLevel === "WARNING" ? "WARN" : rawLevel;
    levels[level] = (levels[level] ?? 0) + 1;

    if (level === "ERROR" || level === "FATAL" || level === "CRITICAL" || level === "WARN") {
      const sig = normalizeSignature(line);
      const existing = signatures.get(sig);
      if (existing) {
        existing.count += 1;
        existing.lastLine = i + 1;
      } else {
        signatures.set(sig, {
          signature: sig,
          level,
          count: 1,
          firstLine: i + 1,
          lastLine: i + 1,
          sample: line.slice(0, 160)
        });
      }
    }
  }

  const ranked = Array.from(signatures.values())
    .sort((a, b) => b.count - a.count || a.firstLine - b.firstLine)
    .slice(0, topN);

  const levelSummary = Object.entries(levels)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const out: string[] = [
    `Log Analysis: ${target.relativePath} (${lines.length} lines)`,
    `Levels: ${levelSummary || "none"}`
  ];

  if (ranked.length === 0) {
    out.push("No WARN/ERROR/FATAL signatures detected.");
    return out.join("\n");
  }

  out.push("Top Signatures:");
  for (const item of ranked) {
    out.push(
      `  - [${item.level} x${item.count}] lines ${item.firstLine}-${item.lastLine}: ${item.sample}`
    );
  }
  return out.join("\n");
}

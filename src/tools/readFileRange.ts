import fs from "node:fs";
import { GuardrailViolationError, type PathSandbox } from "../security/guardrails.js";

export interface ReadFileRangeInput {
  filePath: string;
  startLine?: number;
  endLine?: number;
}

const MAX_LINES_PER_READ = 200;

export function runReadFileRange(sandbox: PathSandbox, input: ReadFileRangeInput): string {
  const target = sandbox.resolve(input.filePath);
  const stat = fs.statSync(target.absolutePath);
  if (!stat.isFile()) {
    throw new GuardrailViolationError("INVALID_INPUT", `Not a regular file: ${target.relativePath}`);
  }

  const content = fs.readFileSync(target.absolutePath, "utf8");
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;

  const start = Math.max(1, input.startLine ?? 1);
  const requestedEnd = input.endLine ?? Math.min(totalLines, start + MAX_LINES_PER_READ - 1);
  const end = Math.min(totalLines, requestedEnd, start + MAX_LINES_PER_READ - 1);

  if (start > totalLines) {
    return `${target.relativePath} has ${totalLines} lines (requested startLine=${start}).`;
  }

  const out: string[] = [`# ${target.relativePath} (lines ${start}-${end} of ${totalLines})`];
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    out.push(`${lineNo}: ${lines[lineNo - 1] ?? ""}`);
  }
  if (requestedEnd > end && end < totalLines) {
    out.push(`... [line range capped at ${MAX_LINES_PER_READ} lines per call]`);
  }
  return out.join("\n");
}

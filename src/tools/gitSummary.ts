import { execFileSync } from "node:child_process";
import type { PathSandbox } from "../security/guardrails.js";

export interface GitSummaryInput {
  mode: "status" | "log" | "diff_stat";
  limit?: number;
}

export function runGitSummary(sandbox: PathSandbox, input: GitSummaryInput): string {
  let args: string[];
  switch (input.mode) {
    case "status":
      args = ["status", "--short"];
      break;
    case "log": {
      const n = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 30);
      args = ["log", `--max-count=${n}`, "--oneline"];
      break;
    }
    case "diff_stat":
      args = ["diff", "--stat"];
      break;
  }

  try {
    const out = execFileSync("git", args, {
      cwd: sandbox.rootReal,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    return out.length > 0 ? out : `(git ${input.mode}: clean / no output)`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Git inspection unavailable in workspace: ${message.split("\n")[0]}`;
  }
}

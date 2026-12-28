import fs from "node:fs";
import path from "node:path";
import { isSecretPath, type PathSandbox } from "../security/guardrails.js";

const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "dist", "__pycache__", ".pytest_cache"]);

export interface RepoTreeInput {
  subpath?: string;
  maxDepth?: number;
  maxEntries?: number;
}

export function runRepoTree(sandbox: PathSandbox, input: RepoTreeInput): string {
  const target = sandbox.resolve(input.subpath ?? ".");
  const maxDepth = Math.min(Math.max(input.maxDepth ?? 4, 1), 8);
  const maxEntries = Math.min(Math.max(input.maxEntries ?? 200, 1), 500);

  const lines: string[] = [];
  let truncated = false;

  const walk = (dirPath: string, depth: number): void => {
    if (depth > maxDepth || lines.length >= maxEntries) {
      if (lines.length >= maxEntries) truncated = true;
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (lines.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dirPath, entry.name);
      const rel = path.relative(sandbox.rootReal, full).split(path.sep).join("/");
      if (isSecretPath(rel)) {
        continue;
      }
      const suffix = entry.isDirectory() ? "/" : "";
      lines.push(`${rel}${suffix}`);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full, depth + 1);
      }
    }
  };

  if (fs.statSync(target.absolutePath).isFile()) {
    return target.relativePath;
  }

  walk(target.absolutePath, 1);
  if (truncated) {
    lines.push(`... [entry cap reached: ${maxEntries}]`);
  }
  return lines.length > 0 ? lines.join("\n") : "(empty directory)";
}

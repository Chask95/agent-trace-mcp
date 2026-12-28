import fs from "node:fs";
import path from "node:path";
import { GuardrailViolationError, isSecretPath, type PathSandbox } from "../security/guardrails.js";

const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "dist", "__pycache__", ".pytest_cache"]);

export interface SearchCodeInput {
  query: string;
  subpath?: string;
  isRegex?: boolean;
  maxMatches?: number;
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function runSearchCode(sandbox: PathSandbox, input: SearchCodeInput): string {
  const target = sandbox.resolve(input.subpath ?? ".");
  const maxMatches = Math.min(Math.max(input.maxMatches ?? 50, 1), 200);
  const query = input.query;
  if (!query) {
    throw new GuardrailViolationError("INVALID_INPUT", "Search query must be non-empty");
  }

  let matcher: RegExp;
  if (input.isRegex) {
    if (query.length > 200) {
      throw new GuardrailViolationError(
        "INVALID_INPUT",
        "Regex query exceeds maximum length of 200 characters"
      );
    }
    if (/(\+|\*|\{[^}]+\})\)[\+\*\{]/.test(query)) {
      throw new GuardrailViolationError(
        "INVALID_INPUT",
        "Regex pattern rejected due to nested quantifier ReDoS risk"
      );
    }
    try {
      matcher = new RegExp(query, "i");
    } catch (err) {
      throw new GuardrailViolationError(
        "INVALID_INPUT",
        `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(escaped, "i");
  }

  const hits: string[] = [];

  const searchFile = (filePath: string): void => {
    if (hits.length >= maxMatches) return;
    const rel = path.relative(sandbox.rootReal, filePath).split(path.sep).join("/");
    if (isSecretPath(rel)) return;

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576) return;

    const raw = fs.readFileSync(filePath);
    if (isLikelyBinary(raw)) return;

    const lines = raw.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (matcher.test(line)) {
        hits.push(`${rel}:${i + 1}: ${line.trim()}`);
        if (hits.length >= maxMatches) return;
      }
    }
  };

  const walk = (dirPath: string): void => {
    if (hits.length >= maxMatches) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (hits.length >= maxMatches) return;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        searchFile(full);
      }
    }
  };

  if (fs.statSync(target.absolutePath).isFile()) {
    searchFile(target.absolutePath);
  } else {
    walk(target.absolutePath);
  }

  return hits.length > 0 ? hits.join("\n") : `No matches found for "${query}".`;
}

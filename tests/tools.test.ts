import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathSandbox } from "../src/security/guardrails.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { TraceLogger } from "../src/tracing/logger.js";

describe("Developer tools and ToolRegistry", () => {
  let rootDir: string;
  let registry: ToolRegistry;
  let logger: TraceLogger;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "atm-tools-"));
    fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "logs"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "src", "main.ts"), "export function chargeCard() {\n  return 42;\n}\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x63]));
    fs.writeFileSync(path.join(rootDir, ".env"), "SECRET_KEY=placeholder\n", "utf8");
    fs.writeFileSync(
      path.join(rootDir, "logs", "app.log"),
      [
        "2026-12-20T10:00:00Z INFO startup complete",
        "2026-12-20T10:00:05Z ERROR req_1 TimeoutError calling upstream",
        "2026-12-20T10:00:07Z ERROR req_2 TimeoutError calling upstream",
        "2026-12-20T10:00:09Z WARN slow query 820ms"
      ].join("\n"),
      "utf8"
    );
    logger = new TraceLogger();
    registry = new ToolRegistry(new PathSandbox(rootDir), { logger });
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it("repo_tree hides secret files", () => {
    const res = registry.execute("repo_tree", { maxDepth: 3 });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/main.ts");
    expect(res.output).not.toContain(".env");
  });

  it("search_code finds literal matches and skips binary and secret files", () => {
    const res = registry.execute("search_code", { query: "chargeCard" });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/main.ts:1:");

    const secretHit = registry.execute("search_code", { query: "SECRET_KEY" });
    expect(secretHit.output).toContain("No matches found");
  });

  it("read_file_range returns numbered lines and blocks .env", () => {
    const ok = registry.execute("read_file_range", { filePath: "src/main.ts", startLine: 1, endLine: 2 });
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain("1: export function chargeCard()");
    expect(ok.output).toContain("2:   return 42;");

    const blocked = registry.execute("read_file_range", { filePath: ".env" });
    expect(blocked.ok).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.guardrailCode).toBe("SECRET_FILE_DENIED");
    expect(logger.getEvents().some((e) => e.eventType === "guardrail_block")).toBe(true);
  });

  it("analyze_log_errors normalizes and groups repeated errors", () => {
    const res = registry.execute("analyze_log_errors", { filePath: "logs/app.log" });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("[ERROR x2] lines 2-3");
    expect(res.output).toContain("WARN=1");
  });

  it("git_summary handles non-git directories gracefully and unknown tools error cleanly", () => {
    const gitRes = registry.execute("git_summary", { mode: "status" });
    expect(gitRes.ok).toBe(true);
    expect(gitRes.output).toContain("Git inspection unavailable");

    const unknown = registry.execute("nope_tool", {});
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain("Unknown tool");
  });

  it("search_code supports regex and blocks invalid regex patterns", () => {
    const ok = registry.execute("search_code", { query: "charge[A-Z]\\w+", isRegex: true });
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain("chargeCard");

    const bad = registry.execute("search_code", { query: "[unclosed", isRegex: true });
    expect(bad.ok).toBe(false);
    expect(bad.blocked).toBe(true);
    expect(bad.guardrailCode).toBe("INVALID_INPUT");

    const redos = registry.execute("search_code", { query: "(a+)+$", isRegex: true });
    expect(redos.ok).toBe(false);
    expect(redos.blocked).toBe(true);
    expect(redos.guardrailCode).toBe("INVALID_INPUT");

    const tooLong = registry.execute("search_code", { query: "a".repeat(201), isRegex: true });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.blocked).toBe(true);
    expect(tooLong.guardrailCode).toBe("INVALID_INPUT");
  });

  it("read_file_range caps output at 200 lines per call", () => {
    const longFile = Array.from({ length: 260 }, (_, i) => `row_${i + 1}`).join("\n");
    fs.writeFileSync(path.join(rootDir, "big.txt"), longFile, "utf8");
    const res = registry.execute("read_file_range", { filePath: "big.txt", startLine: 1, endLine: 260 });
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.output).toContain("[truncated:");
    expect(res.output).not.toContain("201: row_201");
  });

  it("read_file_range rejects directories and missing files via guardrails", () => {
    const dirRes = registry.execute("read_file_range", { filePath: "src" });
    expect(dirRes.ok).toBe(false);
    expect(dirRes.guardrailCode).toBe("INVALID_INPUT");

    const missingRes = registry.execute("read_file_range", { filePath: "does-not-exist.ts" });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.guardrailCode).toBe("NOT_FOUND");
  });
});

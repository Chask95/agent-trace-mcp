import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BudgetExceededError,
  BudgetTracker,
  GuardrailViolationError,
  PathSandbox,
  isSecretPath,
  truncateOutput
} from "../src/security/guardrails.js";

describe("PathSandbox and guardrails", () => {
  let rootDir: string;
  let outsideDir: string;
  let sandbox: PathSandbox;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "atm-root-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "atm-out-"));
    fs.writeFileSync(path.join(rootDir, "app.ts"), "export const ok = true;\n", "utf8");
    fs.writeFileSync(path.join(rootDir, ".env"), "PLACEHOLDER=not-real\n", "utf8");
    fs.writeFileSync(path.join(rootDir, ".env.example"), "API_KEY=your-api-key-here\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "server.key"), "dummy\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside\n", "utf8");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(rootDir, "escape-link.txt"));
    sandbox = new PathSandbox(rootDir);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("allows normal workspace files and .env.example", () => {
    expect(sandbox.resolve("app.ts").relativePath).toBe("app.ts");
    expect(sandbox.resolve(".env.example").relativePath).toBe(".env.example");
  });

  it("blocks path traversal outside workspace", () => {
    expect(() => sandbox.resolve("../etc/passwd")).toThrowError(GuardrailViolationError);
    try {
      sandbox.resolve("../etc/passwd");
    } catch (err) {
      expect((err as GuardrailViolationError).code).toBe("PATH_TRAVERSAL");
    }
  });

  it("blocks symlink escapes pointing outside workspace", () => {
    try {
      sandbox.resolve("escape-link.txt");
      throw new Error("Expected symlink escape block");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailViolationError);
      expect((err as GuardrailViolationError).code).toBe("SYMLINK_ESCAPE");
    }
  });

  it("blocks .env, private keys, and sensitive credential files", () => {
    expect(isSecretPath(".env")).toBe(true);
    expect(isSecretPath(".env.production")).toBe(true);
    expect(isSecretPath(".env.example")).toBe(false);
    expect(isSecretPath("certs/server.pem")).toBe(true);
    expect(isSecretPath(".git/config")).toBe(true);
    expect(() => sandbox.resolve(".env")).toThrowError(GuardrailViolationError);
    expect(() => sandbox.resolve("server.key")).toThrowError(GuardrailViolationError);
  });

  it("rejects null bytes and empty paths", () => {
    expect(() => sandbox.resolve("")).toThrowError(GuardrailViolationError);
    expect(() => sandbox.resolve("app.ts\0.txt")).toThrowError(GuardrailViolationError);
  });

  it("truncates output deterministically by lines and bytes", () => {
    const manyLines = Array.from({ length: 250 }, (_, i) => `line-${i}`).join("\n");
    const res = truncateOutput(manyLines, 16384, 50);
    expect(res.truncated).toBe(true);
    expect(res.originalLines).toBe(250);
    expect(res.text).toContain("[truncated:");

    const bigLine = "a".repeat(2000);
    const byteRes = truncateOutput(bigLine, 128, 200);
    expect(byteRes.truncated).toBe(true);
    expect(byteRes.originalBytes).toBe(2000);
  });

  it("enforces step, token, and tool error budgets", () => {
    const stepBudget = new BudgetTracker({ maxSteps: 1, maxTokens: 1000, maxToolErrors: 3 });
    stepBudget.beforeStep();
    expect(() => stepBudget.beforeStep()).toThrowError(BudgetExceededError);

    const tokenBudget = new BudgetTracker({ maxSteps: 5, maxTokens: 100, maxToolErrors: 3 });
    tokenBudget.recordTokens(120);
    expect(() => tokenBudget.beforeStep()).toThrowError(BudgetExceededError);

    const errBudget = new BudgetTracker({ maxSteps: 5, maxTokens: 1000, maxToolErrors: 2 });
    errBudget.recordToolError();
    errBudget.recordToolError();
    expect(() => errBudget.beforeStep()).toThrowError(BudgetExceededError);
  });
});

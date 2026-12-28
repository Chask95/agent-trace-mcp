import fs from "node:fs";
import path from "node:path";

export type GuardrailCode =
  | "PATH_TRAVERSAL"
  | "SYMLINK_ESCAPE"
  | "SECRET_FILE_DENIED"
  | "NOT_FOUND"
  | "INVALID_INPUT";

export class GuardrailViolationError extends Error {
  public readonly code: GuardrailCode;

  constructor(code: GuardrailCode, message: string) {
    super(message);
    this.name = "GuardrailViolationError";
    this.code = code;
  }
}

export class BudgetExceededError extends Error {
  public readonly budgetType: "steps" | "tokens" | "tool_errors";

  constructor(budgetType: "steps" | "tokens" | "tool_errors", message: string) {
    super(message);
    this.name = "BudgetExceededError";
    this.budgetType = budgetType;
  }
}

const SECRET_FILE_PATTERNS: RegExp[] = [
  /^\.env$/i,
  /^\.env\.(?!example$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /credentials.*\.json$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i
];

export function isSecretPath(relativePosixPath: string): boolean {
  const normalized = relativePosixPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized === ".git/config" || normalized.endsWith("/.git/config")) {
    return true;
  }
  const base = path.posix.basename(normalized);
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(base));
}

export class PathSandbox {
  public readonly rootReal: string;

  constructor(workspaceRoot: string) {
    const resolved = path.resolve(workspaceRoot);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Workspace root does not exist: ${resolved}`);
    }
    this.rootReal = fs.realpathSync(resolved);
  }

  private assertInsideRoot(candidateReal: string, requestedPath: string): void {
    const rel = path.relative(this.rootReal, candidateReal);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      const isOutside = requestedPath.includes("..") ? "PATH_TRAVERSAL" : "SYMLINK_ESCAPE";
      throw new GuardrailViolationError(
        isOutside,
        `Path escapes workspace sandbox: ${requestedPath}`
      );
    }
  }

  /**
   * Resolve a user/tool-supplied path strictly within the workspace root,
   * rejecting directory traversal, symlink escapes, and sensitive secret files.
   */
  public resolve(requestedPath: string, options?: { allowMissing?: boolean }): {
    absolutePath: string;
    relativePath: string;
  } {
    if (!requestedPath || requestedPath.includes("\0")) {
      throw new GuardrailViolationError("INVALID_INPUT", "Path must be a non-empty string without null bytes");
    }

    const joined = path.isAbsolute(requestedPath)
      ? path.resolve(requestedPath)
      : path.resolve(this.rootReal, requestedPath);

    // Lexical containment check before touching disk.
    const lexicalRel = path.relative(this.rootReal, joined);
    if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
      throw new GuardrailViolationError(
        "PATH_TRAVERSAL",
        `Path traversal blocked outside workspace: ${requestedPath}`
      );
    }

    const lexicalPosix = lexicalRel.split(path.sep).join("/");
    if (lexicalPosix && isSecretPath(lexicalPosix)) {
      throw new GuardrailViolationError(
        "SECRET_FILE_DENIED",
        `Access to sensitive file denied: ${lexicalPosix}`
      );
    }

    let realPath: string;
    if (fs.existsSync(joined)) {
      realPath = fs.realpathSync(joined);
      const relReal = path.relative(this.rootReal, realPath);
      if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
        throw new GuardrailViolationError(
          "SYMLINK_ESCAPE",
          `Symlink target escapes workspace sandbox: ${requestedPath}`
        );
      }
    } else if (options?.allowMissing) {
      // Walk up until an existing parent is found to guard against symlinked parent directories.
      let parent = path.dirname(joined);
      while (!fs.existsSync(parent)) {
        const nextParent = path.dirname(parent);
        if (nextParent === parent) break;
        parent = nextParent;
      }
      const realParent = fs.realpathSync(parent);
      this.assertInsideRoot(realParent, requestedPath);
      realPath = path.resolve(realParent, path.relative(parent, joined));
    } else {
      throw new GuardrailViolationError("NOT_FOUND", `Path not found in workspace: ${requestedPath}`);
    }

    const relPosix = path.relative(this.rootReal, realPath).split(path.sep).join("/") || ".";
    if (relPosix !== "." && isSecretPath(relPosix)) {
      throw new GuardrailViolationError(
        "SECRET_FILE_DENIED",
        `Access to sensitive file denied: ${relPosix}`
      );
    }

    return { absolutePath: realPath, relativePath: relPosix };
  }
}

export interface TruncationResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
  originalLines: number;
}

export function truncateOutput(
  text: string,
  maxBytes = 16384,
  maxLines = 200
): TruncationResult {
  const originalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split(/\r?\n/);
  const originalLines = lines.length;

  let truncated = false;
  let sliced = text;

  if (lines.length > maxLines) {
    sliced = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }

  if (Buffer.byteLength(sliced, "utf8") > maxBytes) {
    const buf = Buffer.from(sliced, "utf8");
    sliced = buf.subarray(0, maxBytes).toString("utf8");
    // Drop a potentially split trailing replacement character.
    if (sliced.endsWith("\uFFFD")) {
      sliced = sliced.slice(0, -1);
    }
    truncated = true;
  }

  if (truncated) {
    sliced = `${sliced}\n... [truncated: original ${originalLines} lines / ${originalBytes} bytes]`;
  }

  return { text: sliced, truncated, originalBytes, originalLines };
}

export interface BudgetConfig {
  maxSteps: number;
  maxTokens: number;
  maxToolErrors: number;
}

export interface BudgetSnapshot {
  stepsUsed: number;
  maxSteps: number;
  tokensUsed: number;
  maxTokens: number;
  toolErrors: number;
  maxToolErrors: number;
}

export class BudgetTracker {
  private stepsUsed = 0;
  private tokensUsed = 0;
  private toolErrors = 0;
  private readonly config: BudgetConfig;

  constructor(config: Partial<BudgetConfig> = {}) {
    this.config = {
      maxSteps: config.maxSteps ?? 12,
      maxTokens: config.maxTokens ?? 24000,
      maxToolErrors: config.maxToolErrors ?? 3
    };
  }

  public beforeStep(): void {
    if (this.stepsUsed >= this.config.maxSteps) {
      throw new BudgetExceededError(
        "steps",
        `Step budget exceeded (${this.stepsUsed}/${this.config.maxSteps})`
      );
    }
    if (this.tokensUsed >= this.config.maxTokens) {
      throw new BudgetExceededError(
        "tokens",
        `Token budget exceeded (${this.tokensUsed}/${this.config.maxTokens})`
      );
    }
    if (this.toolErrors >= this.config.maxToolErrors) {
      throw new BudgetExceededError(
        "tool_errors",
        `Tool error budget exceeded (${this.toolErrors}/${this.config.maxToolErrors})`
      );
    }
    this.stepsUsed += 1;
  }

  public recordTokens(tokens: number): void {
    if (tokens > 0) {
      this.tokensUsed += tokens;
    }
  }

  public recordToolError(): void {
    this.toolErrors += 1;
  }

  public snapshot(): BudgetSnapshot {
    return {
      stepsUsed: this.stepsUsed,
      maxSteps: this.config.maxSteps,
      tokensUsed: this.tokensUsed,
      maxTokens: this.config.maxTokens,
      toolErrors: this.toolErrors,
      maxToolErrors: this.config.maxToolErrors
    };
  }
}

# Architecture Overview

## Defense-in-Depth Guardrails

Tool-calling agents routinely process untrusted repository contents and log files. Rather than relying solely on prompt instructions, `agent-trace-mcp` enforces boundaries in code at the `ToolRegistry` layer so both the **MCP server** and the **autonomous agent runner** inherit identical protections:

1. **Path containment (`PathSandbox`)**: Applies lexical containment checks followed by `fs.realpathSync()` resolution to defeat both `../` traversal and symlink escapes pointing outside `workspaceRoot`.
2. **Secret denylist (`isSecretPath`)**: Denies reading, listing, or searching `.env` / `.env.*` (allowing `.env.example`), private keys (`*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`), `*credentials*.json`, `.git/config`, `.npmrc`, and `.pypirc`.
3. **No shell spawning**: `git_summary` runs `execFileSync("git", args)` with strictly allowlisted subcommands (`status`, `log`, `diff_stat`) and clamped integer limits.
4. **Output bounding (`truncateOutput`)**: Caps responses at 200 lines / 16 KiB UTF-8 with explicit truncation metadata to prevent context-window flooding.
5. **Budget enforcement (`BudgetTracker`)**: Enforces hard `maxSteps`, `maxTokens`, and `maxToolErrors` caps before every turn, terminating cleanly with `status: "budget_exceeded"`.

## Observability Model

Every call flows through `TraceLogger`, emitting append-only JSONL events:
- `run_start` / `run_end`
- `llm_turn` (step index, latency ms, token usage, requested tool names)
- `tool_call` / `tool_result` (latency ms, bytes emitted, truncation flag, error status)
- `guardrail_block` (guardrail code + reason without leaking file contents)

`report.ts` aggregates those logs offline into a Markdown summary table and a self-contained HTML timeline report with zero external CDN dependencies.

## Shared Registry Design

`ToolRegistry` defines each tool's Zod schema, JSON Schema (for function-calling APIs), and execution handler once. Both `createAgentTraceMcpServer()` (MCP `stdio` / `InMemoryTransport`) and `AgentRunner` invoke `registry.execute()`, keeping validation, security checks, and trace telemetry consistent across transports.

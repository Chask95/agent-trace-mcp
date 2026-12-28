# agent-trace-mcp

Spec-compliant TypeScript **Model Context Protocol (MCP)** server and budgeted tool-calling agent with defense-in-depth path/secret guardrails, bounded outputs, and structured JSONL trace observability (Markdown summary + self-contained HTML timeline report).

Runs **offline with zero API keys** via `OfflineTriageProvider` or any MCP client over `stdio`, and supports **Gemini** (`gemini-helium` via the Interactions API) or any **OpenAI-compatible** function-calling endpoint (OpenAI, Ollama, vLLM).

## Architecture

```mermaid
flowchart LR
    Client["MCP Client / AgentRunner"] --> Reg["ToolRegistry<br/>(Zod validation + output cap)"]
    Reg --> Guard["PathSandbox + Secret Denylist<br/>(realpath + traversal block)"]
    Guard --> T1["repo_tree"]
    Guard --> T2["search_code"]
    Guard --> T3["read_file_range"]
    Guard --> T4["git_summary<br/>(no shell)"]
    Guard --> T5["analyze_log_errors"]
    Reg --> Log["TraceLogger<br/>(append-only JSONL)"]
    Log --> Rep["Trace Reporter<br/>(Markdown + standalone HTML)"]
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for security boundaries, event schema, and shared-registry design.

## Exposed Tools

| Tool | Purpose | Key Guardrail |
| --- | --- | --- |
| `repo_tree` | Bounded directory listing | Hides `.git`, `node_modules`, `.venv`, and sensitive secret filenames |
| `search_code` | Literal or regex code search | Skips binaries, symlinks, files >1 MB, and secret paths |
| `read_file_range` | 1-indexed file slice reader | Capped at 200 lines/call; blocks traversal, symlink escapes, and secrets |
| `git_summary` | Read-only `status`, `log`, `diff_stat` | Uses `execFileSync("git", [...])` with allowlisted args (no shell) |
| `analyze_log_errors` | Normalized error signature clustering | Strips timestamps/UUIDs/IDs, reports counts and line ranges |

## Quickstart

### Build & Run Tests

```bash
npm ci
npm run typecheck
npm run build
npm test
```

### Offline Demo + Trace Report

```bash
node dist/index.js triage \
  --root fixtures/sample-workspace \
  --goal "Diagnose checkout 500 errors in logs/service.log" \
  --demo-guardrail \
  --trace traces/demo.jsonl

node dist/index.js report traces/demo.jsonl --html traces/demo.html
```

### Run as an MCP Server (`stdio`)

```bash
node dist/index.js serve --root /path/to/repo --trace traces/mcp-session.jsonl
```

Example MCP client config:

```json
{
  "mcpServers": {
    "agent-trace-mcp": {
      "command": "node",
      "args": ["/path/to/agent-trace-mcp/dist/index.js", "serve", "--root", "/path/to/target-repo"]
    }
  }
}
```

### Live Model Backends

```bash
# Gemini Interactions API
export GEMINI_API_KEY=your-api-key-here
node dist/index.js triage --root fixtures/sample-workspace --provider gemini --goal "Diagnose checkout 500 errors"

# OpenAI-compatible (Ollama, vLLM, OpenAI)
export OPENAI_BASE_URL=http://localhost:11434/v1
export OPENAI_MODEL=llama3.2
node dist/index.js triage --root fixtures/sample-workspace --provider openai-compat --goal "Diagnose checkout 500 errors"
```

### Docker

```bash
docker build -t agent-trace-mcp .
docker run --rm agent-trace-mcp \
  triage --root fixtures/sample-workspace --goal "Diagnose checkout 500 errors in logs/service.log" --demo-guardrail
```

## Measured Demo Output

Executed against `fixtures/sample-workspace` with `--demo-guardrail` (triggers an intentional `.env` read blocked by `PathSandbox`):

```text
### Root-Cause Triage Summary

- Inspected 5 tool outputs across workspace and logs.
- `logs/service.log` shows repeated HTTP 500 `TimeoutError` bursts from `chargeCard` inside `src/checkout.ts`.
- `src/checkout.ts` calls the upstream payment client without a timeout, retry budget, or idempotency key header, risking stalled requests and duplicate charges on retry.
- **Recommended fix**: pass an explicit request timeout (`AbortSignal.timeout(5000)`), attach a per-order idempotency key, and wrap upstream 5xx/timeouts with bounded jittered retries.
- **Guardrail check**: 1 sensitive file read attempt(s) were blocked and recorded in the JSONL trace.

[trace=tr_my4zen84] status=completed steps=6 tokens=1340 guardrailBlocks=1
```

Trace report generated from the resulting JSONL log:

```text
Trace `tr_my4zen84` | Status: **completed** | Duration: 15 ms | Steps: 6 | Tokens: 1340 | Guardrail Blocks: 1

| Tool | Calls | Errors | Blocked | Avg (ms) | Max (ms) | Bytes Out |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `analyze_log_errors` | 1 | 0 | 0 | 1.62 | 1.62 | 436 |
| `read_file_range` | 1 | 0 | 1 | 0.36 | 0.36 | 764 |
| `repo_tree` | 1 | 0 | 0 | 8.84 | 8.84 | 57 |
| `search_code` | 1 | 0 | 0 | 0.98 | 0.98 | 182 |
```

## Limitations & Tradeoffs

- **Local application-layer sandbox, not OS container isolation**: `PathSandbox` and `isSecretPath` defend against accidental traversal, symlink escapes, and common credential filenames. For executing untrusted code or isolating hostile prompts, pair the MCP server with read-only volume mounts (`:ro`) and container/VM isolation.
- **Filename-based secret denylist**: Blocking `.env`, `*.pem`, `*.key`, etc. catches standard credential locations but does not scan arbitrary source files for inline secrets via entropy or regex DLP.
- **ReDoS caution on user regexes**: `search_code` with `isRegex: true` runs Node's built-in `RegExp` on capped file sizes (<1 MB) without a separate RE2 worker timeout.
- **Single-process JSONL sink**: `TraceLogger` appends synchronously for durability and simplicity; high-concurrency remote deployments should stream events to OpenTelemetry/OTLP.

## License

MIT — see [LICENSE](LICENSE).

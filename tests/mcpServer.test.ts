import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createAgentTraceMcpServer } from "../src/mcp/server.js";

describe("MCP server integration", () => {
  it("lists all 5 tools, executes read/analysis calls, and enforces guardrails over MCP", async () => {
    const workspaceRoot = path.resolve("fixtures/sample-workspace");
    const { server } = createAgentTraceMcpServer({ workspaceRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "analyze_log_errors",
      "git_summary",
      "read_file_range",
      "repo_tree",
      "search_code"
    ]);

    const logRes = await client.callTool({
      name: "analyze_log_errors",
      arguments: { filePath: "logs/service.log", topN: 5 }
    });
    expect(logRes.isError).toBe(false);
    const logText = (logRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(logText).toContain("[ERROR x4]");

    const blocked = await client.callTool({
      name: "read_file_range",
      arguments: { filePath: "../package.json" }
    });
    expect(blocked.isError).toBe(true);
    const blockedText = (blocked.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(blockedText).toContain("GUARDRAIL_BLOCKED [PATH_TRAVERSAL]");

    await client.close();
    await server.close();
  });
});

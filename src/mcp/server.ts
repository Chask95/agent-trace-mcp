import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PathSandbox } from "../security/guardrails.js";
import { ToolRegistry } from "../tools/registry.js";
import { TraceLogger } from "../tracing/logger.js";

export interface McpServerOptions {
  workspaceRoot: string;
  tracePath?: string;
  serverName?: string;
  serverVersion?: string;
}

export function createAgentTraceMcpServer(options: McpServerOptions): {
  server: McpServer;
  registry: ToolRegistry;
  logger: TraceLogger;
} {
  const sandbox = new PathSandbox(options.workspaceRoot);
  const logger = new TraceLogger({ filePath: options.tracePath });
  const registry = new ToolRegistry(sandbox, { logger });

  const server = new McpServer({
    name: options.serverName ?? "agent-trace-mcp",
    version: options.serverVersion ?? "0.1.0"
  });

  for (const def of registry.listDefinitions()) {
    server.tool(def.name, def.description, def.inputShape, async (args) => {
      const result = registry.execute(def.name, args);
      return {
        content: [{ type: "text", text: result.output }],
        isError: !result.ok
      };
    });
  }

  return { server, registry, logger };
}

export async function serveStdio(options: McpServerOptions): Promise<void> {
  const { server, logger } = createAgentTraceMcpServer(options);
  logger.emit({
    eventType: "run_start",
    detail: { mode: "mcp_stdio", workspaceRoot: options.workspaceRoot }
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

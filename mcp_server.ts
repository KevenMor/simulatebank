import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./tools.ts";

const server = new McpServer({ name: "simulador-mcp", version: "0.1.0" });
registerTools(server);
await server.connect(new StdioServerTransport());

/** MCP de um banco via stdio. Uso: `tsx bank_stdio.ts <banco>` (ex.: c6). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildBank, registerBankTools } from "./core/bank_server.ts";

const id = process.argv[2] ?? process.env.BANK;
if (!id) {
  console.error("Uso: tsx bank_stdio.ts <banco>");
  process.exit(1);
}
const bank = buildBank(id);
const server = new McpServer({ name: `simulador-${id}`, version: "0.1.0" });
registerBankTools(server, bank);
await server.connect(new StdioServerTransport());

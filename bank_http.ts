/**
 * MCP de um banco via HTTP (Bearer). Uso: `tsx bank_http.ts <banco>`.
 * Token: MCP_API_TOKEN_<BANCO> (ex.: MCP_API_TOKEN_C6) ou MCP_API_TOKEN. Porta: PORT ou a do registro.
 */
import { timingSafeEqual } from "node:crypto";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildBank, registerBankTools } from "./core/bank_server.ts";

const id = process.argv[2] ?? process.env.BANK;
if (!id) {
  console.error("Uso: tsx bank_http.ts <banco>");
  process.exit(1);
}
const bank = buildBank(id); // já carrega o .env
const TOKEN = (process.env[`MCP_API_TOKEN_${id.toUpperCase()}`] ?? process.env.MCP_API_TOKEN)?.trim();
if (!TOKEN) {
  console.error(`Defina MCP_API_TOKEN_${id.toUpperCase()} ou MCP_API_TOKEN`);
  process.exit(1);
}

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => void res.json({ ok: true, banco: id }));

app.post("/mcp", async (req, res) => {
  const auth = req.header("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || !safeEq(auth.slice(7), TOKEN)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  // O orquestrador (cache, sessão e limites) é um só e compartilhado entre as requisições.
  const server = new McpServer({ name: `simulador-${id}`, version: "0.1.0" });
  registerBankTools(server, bank);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

const port = Number(process.env.PORT ?? bank.def.port);
app.listen(port, () => console.error(`simulador-${id} HTTP em :${port}/mcp`));

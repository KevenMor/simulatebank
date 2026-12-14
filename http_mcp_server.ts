import { timingSafeEqual } from "node:crypto";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadEnv } from "./env.ts";
import { buildOrchestrator, registerTools } from "./tools.ts";

loadEnv();
const TOKEN = process.env.MCP_API_TOKEN?.trim();
if (!TOKEN) {
  console.error("Defina MCP_API_TOKEN");
  process.exit(1);
}

// Um único orquestrador (cache, sessões e limites) compartilhado entre as requisições.
const shared = buildOrchestrator();

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => void res.json({ ok: true, portais: shared.orch.ids() }));

app.post("/mcp", async (req, res) => {
  const auth = req.header("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || !safeEq(auth.slice(7), TOKEN)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const server = new McpServer({ name: "simulador-mcp", version: "0.1.0" });
  registerTools(server, shared);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

const port = Number(process.env.PORT ?? 8790);
app.listen(port, () => console.error(`simulador-mcp HTTP em :${port}/mcp`));

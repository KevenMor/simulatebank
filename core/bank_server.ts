/**
 * Servidor MCP de um único banco. Tools: `<id>_simular`, `<id>_status` e as extras do registro.
 * Escopo: SOMENTE simulação (nada de proposta, efetivação, documentos, edição ou cancelamento).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadEnv } from "../env.ts";
import { BANKS, type BankDef, type RunTool } from "../banks/registry.ts";
import { Orchestrator } from "./orchestrator.ts";
import type { PortalAdapter } from "./types.ts";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
const run: RunTool = async (fn) => {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
};

const digits = (s: string) => s.replace(/\D/g, "");

const baseInput = {
  cpf: z.string().describe("CPF do cliente (com ou sem pontuação)").transform(digits).pipe(z.string().length(11, "CPF deve ter 11 dígitos")),
  telefone: z.string().describe("Telefone com DDD").transform(digits).pipe(z.string().min(10).max(11)),
  nascimento: z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/, "Use DD/MM/AAAA"),
  placa: z.string().min(7).max(8).describe("Placa do veículo"),
  anoModelo: z.string().regex(/^\d{4}$/).describe("Ano do modelo (AAAA)"),
  preco: z.number().positive().describe("Preço do veículo em R$"),
  entrada: z.number().min(0).describe("Entrada em R$"),
  uf: z.string().length(2).optional().describe("UF (padrão da configuração)"),
};

export interface BankRuntime {
  def: BankDef;
  adapter: PortalAdapter;
  orch: Orchestrator;
}

/** Cria o adapter e o orquestrador do banco. Falha com mensagem clara se faltar variável de ambiente. */
export function buildBank(id: string): BankRuntime {
  const def = BANKS[id];
  if (!def) throw new Error(`Banco desconhecido: "${id}". Disponíveis: ${Object.keys(BANKS).join(", ")}`);
  loadEnv();
  const adapter = def.make();
  const orch = new Orchestrator([adapter], def.timeoutMs ? { portalTimeoutMs: def.timeoutMs } : {});
  return { def, adapter, orch };
}

export function registerBankTools(server: McpServer, { def, adapter, orch }: BankRuntime) {
  const { id, title } = def;

  server.tool(
    `${id}_simular`,
    `Simula financiamento no ${title}. SOMENTE simulação; não cria proposta. Consulta o CPF real do cliente: use só com dados confirmados ou CPF de teste. Cache de 6 h e no máximo 1 consulta real por CPF a cada 60 s.${def.notes ? ` ${def.notes}` : ""}`,
    {
      ...baseInput,
      ...def.extraInput,
      refazer: z.boolean().optional().describe("Ignorar o cache de 6 h e consultar de novo"),
    },
    ({ refazer, ...req }) =>
      run(async () => {
        const r = await orch.simulate({ ...(req as any), placa: String(req.placa).toUpperCase() }, { fresh: refazer });
        return { cliente: r.cliente, ...r.portais[0] };
      }),
  );

  server.tool(`${id}_status`, `Estado da sessão (login/token) do ${title}, sem consultar CPF.`, {}, () => run(async () => (await orch.status())[0]));

  def.extras?.(server, adapter, run);
}

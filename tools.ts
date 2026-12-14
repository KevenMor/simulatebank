/** Tools do MCP. Escopo: SOMENTE simulação (nada de proposta, efetivação, documentos, edição ou cancelamento). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadEnv } from "./env.ts";
import { Orchestrator } from "./core/orchestrator.ts";
import type { PortalAdapter } from "./core/types.ts";
import { C6Adapter } from "./portals/c6auto/adapter.ts";
import { c6ConfigFromEnv } from "./portals/c6auto/client.ts";
import { BradescoAdapter } from "./portals/bradesco/adapter.ts";
import { bradescoConfigFromEnv } from "./portals/bradesco/client.ts";
import { SantanderAdapter } from "./portals/santander/adapter.ts";
import { santanderConfigFromEnv } from "./portals/santander/client.ts";
import { BancoVWAdapter } from "./portals/banco_vw/adapter.ts";
import { vwConfigFromEnv } from "./portals/banco_vw/client.ts";
import { BVAdapter } from "./portals/bv/adapter.ts";
import { bvConfigFromEnv } from "./portals/bv/client.ts";
import { PanAdapter } from "./portals/pan/adapter.ts";
import { panConfigFromEnv } from "./portals/pan/client.ts";
import { ItauAdapter } from "./portals/itau/adapter.ts";
import { itauConfigFromEnv } from "./portals/itau/client.ts";
import { OmniAdapter } from "./portals/omni/adapter.ts";
import { omniConfigFromEnv } from "./portals/omni/client.ts";
import { DaycovalAdapter } from "./portals/daycoval/adapter.ts";
import { daycovalConfigFromEnv } from "./portals/daycoval/client.ts";
import { CreditasAdapter } from "./portals/creditas/adapter.ts";
import { creditasConfigFromEnv } from "./portals/creditas/client.ts";
import { BANKS } from "./banks/registry.ts";

/** Timeout por portal (ex.: BV precisa de mais tempo pro auth-server) — mesma fonte usada no MCP por banco. */
const PORTAL_TIMEOUT_MS_BY_PORTAL: Record<string, number> = Object.fromEntries(
  Object.values(BANKS)
    .filter((b) => b.timeoutMs)
    .map((b) => [b.id, b.timeoutMs as number]),
);

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
const run = async (fn: () => Promise<unknown>) => {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
};

/** Monta os adaptadores cujas variáveis de ambiente estão completas; os demais ficam listados como indisponíveis. */
export function buildOrchestrator(): {
  orch: Orchestrator;
  indisponiveis: Record<string, string>;
  santander?: SantanderAdapter;
  bradesco?: BradescoAdapter;
  c6?: C6Adapter;
  bancoVW?: BancoVWAdapter;
} {
  loadEnv();
  const adapters: PortalAdapter[] = [];
  const indisponiveis: Record<string, string> = {};
  const tryAdd = (id: string, make: () => PortalAdapter) => {
    try {
      adapters.push(make());
    } catch (e) {
      indisponiveis[id] = (e as Error).message;
    }
  };
  let c6: C6Adapter | undefined;
  tryAdd("c6", () => (c6 = new C6Adapter(c6ConfigFromEnv())));
  let bradesco: BradescoAdapter | undefined;
  tryAdd("bradesco", () => (bradesco = new BradescoAdapter(bradescoConfigFromEnv())));
  let santander: SantanderAdapter | undefined;
  tryAdd("santander", () => (santander = new SantanderAdapter(santanderConfigFromEnv())));
  let bancoVW: BancoVWAdapter | undefined;
  tryAdd("banco_vw", () => (bancoVW = new BancoVWAdapter(vwConfigFromEnv())));
  tryAdd("bv", () => new BVAdapter(bvConfigFromEnv()));
  tryAdd("pan", () => new PanAdapter(panConfigFromEnv()));
  tryAdd("itau", () => new ItauAdapter(itauConfigFromEnv()));
  tryAdd("omni", () => new OmniAdapter(omniConfigFromEnv()));
  tryAdd("daycoval", () => new DaycovalAdapter(daycovalConfigFromEnv()));
  tryAdd("creditas", () => new CreditasAdapter(creditasConfigFromEnv()));
  return {
    orch: new Orchestrator(adapters, { portalTimeoutMsByPortal: PORTAL_TIMEOUT_MS_BY_PORTAL }),
    indisponiveis,
    santander,
    bradesco,
    c6,
    bancoVW,
  };
}

const digits = (s: string) => s.replace(/\D/g, "");

const simShape = {
  cpf: z.string().describe("CPF do cliente (com ou sem pontuação)").transform(digits).pipe(z.string().length(11, "CPF deve ter 11 dígitos")),
  telefone: z.string().describe("Telefone com DDD").transform(digits).pipe(z.string().min(10).max(11)),
  nascimento: z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/, "Use DD/MM/AAAA"),
  placa: z.string().min(7).max(8).describe("Placa do veículo"),
  anoModelo: z.string().regex(/^\d{4}$/).describe("Ano do modelo (AAAA)"),
  preco: z.number().positive().describe("Preço do veículo em R$"),
  entrada: z.number().min(0).describe("Entrada em R$"),
  uf: z.string().length(2).optional().describe("UF (padrão da configuração)"),
  // Campos extras exigidos pelo Banco VW
  nome: z.string().min(2).optional().describe("Nome completo do cliente (obrigatório para Banco VW)"),
  email: z.string().email().optional().describe("E-mail do cliente (obrigatório para Banco VW)"),
  anoFabricacao: z.number().int().min(2000).max(2030).optional().describe("Ano de fabricação do veículo (obrigatório para Banco VW; mínimo 2014)"),
  km: z.number().min(0).optional().describe("Quilometragem do veículo (obrigatório para Banco VW)"),
  garantiaFabrica: z.boolean().optional().describe("Garantia de fábrica vigente (Banco VW)"),
  // Campos extras exigidos pelo Daycoval (sem busca por placa)
  marcaTexto: z.string().optional().describe("Marca por extenso — OBRIGATÓRIO para Daycoval (sem busca por placa). Ex.: 'CHEVROLET', 'VOLKSWAGEN', 'HYUNDAI'"),
  modeloTexto: z.string().optional().describe("Modelo por extenso — OBRIGATÓRIO para Daycoval. Ex.: 'ONIX', 'GOL', 'HB20'. Daycoval só tem veículos ≥2020"),
  versaoTexto: z.string().optional().describe("Substring da versão (Daycoval; opcional — usa a primeira disponível se omitido)"),
};

export function registerTools(server: McpServer, ctx = buildOrchestrator()) {
  const { orch, indisponiveis, santander, bradesco, c6, bancoVW } = ctx;

  server.tool(
    "simular_financiamento",
    "Simula financiamento em paralelo em todos os portais configurados (C6, Bradesco, Santander, BancoVW, BV, Pan, Itaú, Omni, Daycoval, Creditas). Retorna aprovado/recusado, parcelas, taxas e sugestões. SOMENTE simulação; não cria proposta. Campos obrigatórios por portal: BancoVW → nome, email, anoFabricacao (≥2014), km; Daycoval → marcaTexto + modeloTexto (sem busca por placa, veículos ≥2020); Pan → telefone preenchido antes da placa, roda só na máquina do escritório (WAF bloqueia a VPS) via MCP stdio local; BV → reCAPTCHA via CapSolver; Omni → retorna recusado (acesso manual obrigatório).",
    {
      ...simShape,
      portais: z.array(z.string()).optional().describe("Limitar a estes portais (ex.: ['c6'])"),
      refazer: z.boolean().optional().describe("Ignorar cache de 6 h e consultar de novo"),
    },
    ({ portais, refazer, ...req }) =>
      run(async () => ({ ...(await orch.simulate({ ...req, placa: req.placa.toUpperCase() }, { portais, fresh: refazer })), portaisIndisponiveis: indisponiveis })),
  );

  if (santander) {
    const dia = z.string().regex(/^\d{2}-\d{2}-\d{4}$/, "Use DD-MM-AAAA");
    server.tool(
      "santander_listar_propostas",
      "Lista as propostas já feitas no portal Santander (somente leitura, login automático; não consulta CPF). Padrão: últimos 30 dias. Não devolve CPF do cliente.",
      {
        de: dia.optional().describe("Data inicial DD-MM-AAAA"),
        ate: dia.optional().describe("Data final DD-MM-AAAA"),
        busca: z.string().min(1).optional().describe("Texto de busca (nome, proposta)"),
        status: z.array(z.string()).optional().describe("Filtrar por status"),
        pagina: z.number().int().min(1).optional(),
        porPagina: z.number().int().min(1).max(100).optional(),
      },
      (o) => run(() => santander.listarPropostas(o)),
    );
  }

  if (bradesco) {
    const dia = z.string().regex(/^\d{2}-\d{2}-\d{4}$/, "Use DD-MM-AAAA");
    server.tool(
      "bradesco_listar_propostas",
      "Lista as propostas já feitas no portal Bradesco (somente leitura, login automático; não consulta CPF). Sem de/ate lista paginado (mais recentes primeiro); com de/ate percorre as páginas e filtra por data (máx. 30 páginas). A resposta inclui `etapas` (ids válidos para `status`). Não devolve CPF do cliente; o nome já vem mascarado pelo portal.",
      {
        de: dia.optional().describe("Data inicial DD-MM-AAAA"),
        ate: dia.optional().describe("Data final DD-MM-AAAA"),
        busca: z.string().min(1).optional().describe("Texto de busca (nome, proposta)"),
        status: z.array(z.number().int()).optional().describe("Ids de etapa (ver `etapas` na resposta)"),
        pagina: z.number().int().min(1).optional().describe("Página (1-based); ignorado quando de/ate são usados"),
        porPagina: z.number().int().min(1).max(9).optional().describe("O portal aceita 5 ou 9 por página (≤5 vira 5, senão 9)"),
      },
      (o) => run(() => bradesco.listarPropostas(o)),
    );
  }

  if (c6) {
    server.tool(
      "c6_resumo_propostas",
      "Totais de propostas por etapa no painel do C6 Auto (somente leitura, login automático; não consulta CPF). A listagem detalhada do C6 ainda não está mapeada (HTTP 500 na rota de lista), por isso só devolve contagens.",
      {},
      () => run(() => c6.resumoPropostas()),
    );
  }

  server.tool("status_portais", "Estado da sessão (login/token) de cada portal, sem consultar CPF.", {}, () =>
    run(async () => ({ portais: await orch.status(), indisponiveis })),
  );
}

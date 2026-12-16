/**
 * Registro dos bancos: um MCP por banco. Cada entrada declara como criar o adapter, o timeout,
 * os campos de entrada específicos do banco e as tools extras. Para ajustar um banco, mexa só aqui.
 * Escopo: SOMENTE simulação (e leituras que não consultam CPF).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
import type { PortalAdapter } from "../core/types.ts";
import { C6Adapter } from "../portals/c6auto/adapter.ts";
import { c6ConfigFromEnv } from "../portals/c6auto/client.ts";
import { BradescoAdapter } from "../portals/bradesco/adapter.ts";
import { bradescoConfigFromEnv } from "../portals/bradesco/client.ts";
import { SantanderAdapter } from "../portals/santander/adapter.ts";
import { santanderConfigFromEnv } from "../portals/santander/client.ts";
import { BancoVWAdapter } from "../portals/banco_vw/adapter.ts";
import { vwConfigFromEnv } from "../portals/banco_vw/client.ts";
import { BVAdapter } from "../portals/bv/adapter.ts";
import { bvConfigFromEnv } from "../portals/bv/client.ts";
import { PanAdapter } from "../portals/pan/adapter.ts";
import { panConfigFromEnv } from "../portals/pan/client.ts";
import { ItauAdapter } from "../portals/itau/adapter.ts";
import { itauConfigFromEnv } from "../portals/itau/client.ts";
import { OmniAdapter } from "../portals/omni/adapter.ts";
import { omniConfigFromEnv } from "../portals/omni/client.ts";
import { DaycovalAdapter } from "../portals/daycoval/adapter.ts";
import { daycovalConfigFromEnv } from "../portals/daycoval/client.ts";
import { CreditasAdapter } from "../portals/creditas/adapter.ts";
import { creditasConfigFromEnv } from "../portals/creditas/client.ts";
import { BbcAdapter } from "../portals/bbc/adapter.ts";

export type RunTool = (fn: () => Promise<unknown>) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

export interface BankDef<A extends PortalAdapter = PortalAdapter> {
  /** Id do adapter; também é o prefixo das tools (`<id>_simular`). */
  id: string;
  /** Nome para exibição e descrição do servidor MCP. */
  title: string;
  /** Porta HTTP padrão (`npm run mcp:http -- <id>`). */
  port: number;
  make: () => A;
  /** Timeout de uma simulação. Padrão do orquestrador: 90 s. */
  timeoutMs?: number;
  /** Campos de entrada além da base (cpf, telefone, nascimento, placa, anoModelo, preço, entrada, uf). */
  extraInput?: ZodRawShape;
  /** Texto acrescentado à descrição de `<id>_simular`: pré-requisitos e armadilhas do portal. */
  notes?: string;
  /** Tools específicas do banco (só leitura que não consulte CPF, ou o que o banco exigir dentro do escopo). */
  extras?: (server: McpServer, adapter: A, run: RunTool) => void;
}

const dia = z.string().regex(/^\d{2}-\d{2}-\d{4}$/, "Use DD-MM-AAAA");

const vwInput: ZodRawShape = {
  nome: z.string().min(2).describe("Nome completo do cliente (obrigatório)"),
  email: z.string().email().describe("E-mail do cliente (obrigatório)"),
  anoFabricacao: z.number().int().min(2014).max(2030).describe("Ano de fabricação (obrigatório; mínimo 2014)"),
  km: z.number().min(0).describe("Quilometragem (obrigatório)"),
  garantiaFabrica: z.boolean().optional().describe("Garantia de fábrica vigente"),
};

const santanderInput: ZodRawShape = {
  renda: z.number().positive().optional().describe("Renda mensal do cliente (R$); usada na pré-análise da proposta"),
  temCnh: z.boolean().optional().describe("Cliente possui CNH (default: o que o Santander já tem cadastrado para o CPF)"),
};

const daycovalInput: ZodRawShape = {
  marcaTexto: z.string().describe("Marca por extenso (obrigatório; sem busca por placa). Ex.: 'CHEVROLET'"),
  modeloTexto: z.string().describe("Modelo por extenso (obrigatório). Ex.: 'ONIX'. Só veículos ≥2020"),
  versaoTexto: z.string().optional().describe("Trecho da versão (opcional; usa a primeira disponível)"),
};

function def<A extends PortalAdapter>(d: BankDef<A>): BankDef {
  return d as unknown as BankDef;
}

export const BANKS: Record<string, BankDef> = Object.fromEntries(
  [
    def({
      id: "c6",
      title: "C6 Auto",
      port: 8791,
      make: () => new C6Adapter(c6ConfigFromEnv()),
      extras: (server, c6, run) =>
        server.tool(
          "c6_resumo_propostas",
          "Totais de propostas por etapa no painel do C6 Auto (somente leitura, login automático; não consulta CPF). A listagem detalhada ainda não está mapeada.",
          {},
          () => run(() => c6.resumoPropostas()),
        ),
    }),
    def({
      id: "bradesco",
      title: "Bradesco",
      port: 8792,
      make: () => new BradescoAdapter(bradescoConfigFromEnv()),
      timeoutMs: 240_000, // login com reCAPTCHA resolvido via CapSolver passa dos 90 s padrão
      notes: "reCAPTCHA exige IP local: rodar na máquina do escritório.",
      extras: (server, bradesco, run) =>
        server.tool(
          "bradesco_listar_propostas",
          "Lista as propostas já feitas no portal Bradesco (somente leitura, login automático; não consulta CPF). Sem de/ate lista paginado; com de/ate percorre as páginas e filtra por data (máx. 30). A resposta inclui `etapas` (ids válidos para `status`). Sem CPF; nome já mascarado pelo portal.",
          {
            de: dia.optional().describe("Data inicial DD-MM-AAAA"),
            ate: dia.optional().describe("Data final DD-MM-AAAA"),
            busca: z.string().min(1).optional().describe("Texto de busca (nome, proposta)"),
            status: z.array(z.number().int()).optional().describe("Ids de etapa (ver `etapas` na resposta)"),
            pagina: z.number().int().min(1).optional().describe("Página (1-based); ignorado com de/ate"),
            porPagina: z.number().int().min(1).max(9).optional().describe("O portal aceita 5 ou 9 por página"),
          },
          (o) => run(() => bradesco.listarPropostas(o)),
        ),
    }),
    def({
      id: "santander",
      title: "Santander",
      port: 8793,
      make: () => new SantanderAdapter(santanderConfigFromEnv()),
      extraInput: santanderInput,
      extras: (server, santander, run) =>
        server.tool(
          "santander_listar_propostas",
          "Lista as propostas já feitas no portal Santander (somente leitura, login automático; não consulta CPF). Padrão: últimos 30 dias. Não devolve CPF.",
          {
            de: dia.optional().describe("Data inicial DD-MM-AAAA"),
            ate: dia.optional().describe("Data final DD-MM-AAAA"),
            busca: z.string().min(1).optional().describe("Texto de busca (nome, proposta)"),
            status: z.array(z.string()).optional().describe("Filtrar por status"),
            pagina: z.number().int().min(1).optional(),
            porPagina: z.number().int().min(1).max(100).optional(),
          },
          (o) => run(() => santander.listarPropostas(o)),
        ),
    }),
    def({
      id: "banco_vw",
      title: "Banco VW",
      port: 8794,
      make: () => new BancoVWAdapter(vwConfigFromEnv()),
      extraInput: vwInput,
    }),
    def({
      id: "bv",
      title: "BV",
      port: 8795,
      make: () => new BVAdapter(bvConfigFromEnv()),
      timeoutMs: 240_000,
      notes: "Exige Chrome real com janela (servidor `bv-auth` no notebook do escritório; BV_AUTH_URL). Só financia até o valor de referência. Caso aprovado ainda não mapeado.",
    }),
    def({
      id: "pan",
      title: "Banco PAN",
      port: 8796,
      make: () => new PanAdapter(panConfigFromEnv()),
      notes: "O telefone é preenchido antes da placa. Bloqueado por WAF (Akamai, 403) a partir do IP da VPS: roda só na máquina do escritório, via MCP stdio local (ver scripts/simulacao/pan-local-mcp).",
    }),
    def({
      id: "itau",
      title: "Itaú",
      port: 8797,
      make: () => new ItauAdapter(itauConfigFromEnv()),
      notes: "Simulação ponta a ponta ainda não validada.",
    }),
    def({
      id: "omni",
      title: "Omni",
      port: 8798,
      make: () => new OmniAdapter(omniConfigFromEnv()),
      timeoutMs: 240_000, // simulação completa leva ~2 min (já era ajustado só no Mac do escritório)
      notes: "Simulação completa via Playwright (CPF, celular, placa, valor, retorno máximo). O passo Celular dispara WhatsApp ao cliente — autorizado permanentemente. Cada execução cria uma proposta em status 'Simulação' no painel.",
    }),
    def({
      id: "daycoval",
      title: "Daycoval",
      port: 8799,
      make: () => new DaycovalAdapter(daycovalConfigFromEnv()),
      extraInput: daycovalInput,
    }),
    def({
      id: "creditas",
      title: "Creditas",
      port: 8800,
      make: () => new CreditasAdapter(creditasConfigFromEnv()),
      notes: "Credenciais atuais inválidas até o Keven fornecer novas.",
    }),
    def({
      id: "bbc",
      title: "BBC Digital",
      port: 8801,
      make: () => new BbcAdapter(),
      notes: "Stub: portal ainda não mapeado; devolve erro explicativo.",
    }),
  ].map((b) => [b.id, b]),
);

/** Tipos compartilhados do MCP de simulação. Escopo: SOMENTE até a simulação (sem proposta/efetivação). */

export interface SimulacaoRequest {
  cpf: string; // só dígitos
  nome?: string;
  email?: string;
  telefone: string; // DDD+número, só dígitos
  nascimento: string; // DD/MM/AAAA
  placa: string;
  anoModelo: string;
  /** Ano de fabricação. Obrigatório no Banco VW. Se omitido, assume igual a anoModelo. */
  anoFabricacao?: number;
  preco: number; // R$
  entrada: number; // R$
  /** Quilometragem. Obrigatório no Banco VW. */
  km?: number;
  /** Garantia de fábrica vigente. Usado no Banco VW. */
  garantiaFabrica?: boolean;
  uf?: string;
}

export type StatusPortal = "simulado" | "recusado" | "resultado_desconhecido" | "erro";

export interface PrazoResultado {
  prazo: number;
  /** Entrada mínima (R$) exigida para este prazo. */
  entradaMinima?: number;
  /** Sugestão do portal; informativa. A entrada usada é a informada (ou o mínimo, se insuficiente). */
  entradaRecomendada?: number;
  /** A entrada informada cobre a mínima deste prazo? */
  entradaOk?: boolean;
  /** Entrada (R$) efetivamente usada no cálculo (a informada ou a mínima do banco). */
  entradaUsada?: number;
  /** true quando a entrada foi elevada automaticamente ao mínimo do banco. */
  entradaAjustada?: boolean;
  /** Valor financiado (R$) com a entrada usada. */
  valorFinanciado?: number;
  /** Parcela (R$) sem seguro. */
  parcela?: number;
  /** Parcela (R$) com seguros (padrão do portal), quando o portal calcula. */
  parcelaComSeguro?: number;
  /** Seguros separados, por parcela (R$). A Assistência Veicular é opcional e não entra em parcelaComSeguro. */
  seguros?: {
    protecaoFinanceira?: number;
    protecaoPremiada: { pacote: string; porParcela: number; parcelaComSeguros: number }[];
    assistenciaVeicular: { plano: string; porParcela: number }[];
  };
  /** Retorno (comissão do lojista) usado no cálculo, em %. */
  retornoPercent?: number;
  /** Retorno em R$ ao lojista. */
  retornoValor?: number;
  /** Valor liberado (R$). */
  valorLiberado?: number;
  /** Valor total financiado (R$), com IOF, tarifas e seguro. */
  totalFinanciado?: number;
  iof?: number;
  iofAdicional?: number;
  primeiraParcela?: string;
  ultimaParcela?: string;
  /** Total a pagar (R$) = parcela sem seguro × prazo (sem a entrada). */
  totalAPagar?: number;
  /** Tarifas (R$) embutidas no financiamento (cadastro, avaliação do bem, registro de contrato). */
  tarifas?: { cadastro: number; avaliacaoBem: number; registroContrato: number; total: number };
  /** Taxa mensal em % a.m. */
  taxaMensal?: number;
}

export interface PortalResultado {
  portal: string;
  status: StatusPortal;
  /** Texto curto, pronto para o usuário final. */
  motivo: string;
  valorFinanciado?: number;
  prazos?: PrazoResultado[];
  sugestoes?: string[];
  /** Dados brutos relevantes (sem credenciais). */
  detalhes?: Record<string, unknown>;
  duracaoMs: number;
}

export interface PortalAdapter {
  readonly id: string;
  /** Roda a simulação (ou lança erro). Nunca avança além da simulação. */
  simulate(req: SimulacaoRequest): Promise<Omit<PortalResultado, "portal" | "duracaoMs">>;
  /** Estado da sessão, sem consultar CPF. */
  health(): Promise<{ ok: boolean; detalhe?: string }>;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export const brl = (n: number): string =>
  n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

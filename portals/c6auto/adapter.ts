/** Adaptador C6 Auto: traduz a simulação do portal para o resultado digerido. Só simulação. */
import { brl, type PortalAdapter, type PortalResultado, type PrazoResultado, type SimulacaoRequest } from "../../core/types.ts";
import { C6AutoClient, type C6Config, type C6SimulationOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

const REFUSED_RE = /reprov|recus|negad|reject|nao\s*aprov|não\s*aprov/i;

export class C6Adapter implements PortalAdapter {
  readonly id = "c6";
  private readonly client: C6AutoClient;

  constructor(cfg: C6Config) {
    this.client = new C6AutoClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.ensureSession(); // login/renovação não consulta CPF
      const s = this.client.sessionInfo();
      return { ok: s.logged, detalhe: `token válido por ~${Math.round(s.expiresInSec / 60)} min` };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  /** Totais de propostas por etapa no painel do C6 (a listagem detalhada ainda não foi mapeada). Sem dados de cliente. */
  async resumoPropostas() {
    const etapas = await this.client.proposalStageSummary();
    return { etapas, total: etapas.reduce((n, e) => n + (e.total ?? 0), 0) };
  }

  async simulate(req: SimulacaoRequest): Promise<Digest> {
    const out = await this.client.simulate({
      cpf: req.cpf,
      phone: req.telefone,
      birthDate: req.nascimento,
      plate: req.placa.toUpperCase(),
      modelYear: req.anoModelo,
      price: req.preco,
      downPayment: req.entrada,
      uf: req.uf,
    });
    return digest(out, req);
  }
}

function refusalReason(pre: C6SimulationOutput["preAnalysis"]): string | undefined {
  const motivos = [pre.reasonCommercial, pre.reasonPartner].filter(Boolean).join(" / ");
  if (motivos) return `C6 reprovou a pré-análise: ${motivos}${pre.policyName ? ` (${pre.policyName})` : ""}.`;
  return pre.message ? `C6: ${pre.message}` : undefined;
}

export function digest(out: C6SimulationOutput, req: SimulacaoRequest): Digest {
  const pre = out.preAnalysis;
  const detalhes: Record<string, unknown> = {
    preAnalise: pre,
    retornoModo: process.env.C6_RETORNO && process.env.C6_RETORNO.toLowerCase() !== "max" ? "manual" : "maximo",
    veiculo: out.plate,
    avisos: out.warnings,
  };

  const refusedByStatus = pre.status && REFUSED_RE.test(pre.status);
  if (refusedByStatus || pre.maximumAmountToFinance <= 0 || !out.terms.length) {
    return {
      status: refusedByStatus || pre.maximumAmountToFinance <= 0 ? "recusado" : "resultado_desconhecido",
      motivo: refusalReason(pre) ?? (refusedByStatus ? `C6 recusou a pré-análise (${pre.status}).` : "C6 não devolveu prazos para esta simulação."),
      detalhes,
    };
  }

  const prazos: PrazoResultado[] = out.terms.map((t) => ({
    prazo: t.term,
    entradaMinima: t.minimumEntry,
    entradaRecomendada: t.recommendedEntry,
    entradaOk: t.entryOk,
    entradaUsada: t.entryUsed,
    entradaAjustada: t.entryAdjusted,
    valorFinanciado: t.financedAmount,
    parcela: t.installment,
    parcelaComSeguro: t.installmentWithInsurance,
    seguros: t.insurance && {
      protecaoFinanceira: t.insurance.protecaoFinanceira,
      protecaoPremiada: t.insurance.protecaoPremiada.map((p) => ({ pacote: p.pacote, porParcela: p.porParcela, parcelaComSeguros: p.parcelaComSeguros })),
      assistenciaVeicular: t.insurance.assistenciaVeicular.map((a) => ({ plano: a.plano, porParcela: a.porParcela })),
    },
    retornoPercent: t.returnPercent,
    retornoValor: t.commissionValue,
    valorLiberado: t.releasedAmount,
    totalFinanciado: t.totalFinanced,
    iof: t.iof,
    iofAdicional: t.iofAdicional,
    primeiraParcela: t.firstDueDate,
    ultimaParcela: t.lastDueDate,
    totalAPagar: t.totalToPay,
    tarifas: { cadastro: t.tariffs.registration, avaliacaoBem: t.tariffs.vehicleAppraisal, registroContrato: t.tariffs.contractRegistry, total: t.tariffs.total },
    taxaMensal: t.rateMonthly,
  }));
  const ajustados = prazos.filter((p) => p.entradaAjustada);
  const sugestoes = ajustados.map(
    (p) => `${p.prazo}x: entrada de ${brl(req.entrada)} insuficiente; simulado com o mínimo do C6 (${brl(p.entradaUsada!)}, financia ${brl(p.valorFinanciado!)}).`,
  );
  const prazosTxt = prazos.map((p) => `${p.prazo}x`).join(", ");
  const semParcela = prazos.every((p) => p.parcela == null);
  const base = ajustados.length
    ? `Pré-análise do C6 OK (simulação, não é crédito aprovado) em ${prazosTxt}; entrada ajustada ao mínimo do banco em ${ajustados.map((p) => `${p.prazo}x`).join(", ")}.`
    : `Pré-análise do C6 OK (simulação, não é crédito aprovado) com entrada de ${brl(req.entrada)} em ${prazosTxt}.`;
  const motivo = semParcela
    ? `${base} Atenção: o serviço de cálculo do C6 falhou (erro do banco) e as parcelas não foram calculadas; entrada mínima, valor financiado e taxa são reais.`
    : base;

  return {
    status: "simulado",
    motivo,
    valorFinanciado: prazos.find((p) => !p.entradaAjustada)?.valorFinanciado ?? out.financedAmount,
    prazos,
    sugestoes: sugestoes.length ? sugestoes : undefined,
    detalhes,
  };
}

/** Adaptador Santander: traduz o resultado da simulação do portal para o formato digerido. Só simulação. */
import { brl, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { SantanderClient, SantanderError, type SantanderConfig, type SantanderSimulationOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

const REFUSED_RE = /negad|recus|reprov|n[aã]o encontramos ofertas|n[aã]o aprov|crit[eé]rios internos/i;

export class SantanderAdapter implements PortalAdapter {
  readonly id = "santander";
  private readonly client: SantanderClient;

  constructor(cfg: SantanderConfig) {
    this.client = new SantanderClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.ensureSession(); // login/renovação não consulta CPF
      const s = this.client.sessionInfo();
      return { ok: s.logged, detalhe: `token válido por ~${Math.round(s.expiresInSec / 60)} min (loja ${s.store ?? "?"})` };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  /** Propostas já feitas na loja (somente leitura; não consulta CPF). Sem CPF/documento do cliente na saída. */
  async listarPropostas(o: { de?: string; ate?: string; busca?: string; status?: string[]; pagina?: number; porPagina?: number } = {}) {
    const r = await this.client.listProposals({ periodInit: o.de, periodEnd: o.ate, search: o.busca, status: o.status, page: o.pagina, perPage: o.porPagina });
    return {
      pagina: r.page,
      totalPaginas: r.totalPages,
      total: r.totalElements,
      propostas: r.content.map((p) => ({
        id: p.id,
        cliente: p.clientName ?? null,
        veiculo: p.model ?? null,
        valor: p.value ?? null,
        data: p.date ?? null,
        status: p.statusDescription ?? null,
        statusId: p.statusId ?? null,
        creditoCondicional: Boolean(p.conditionalCredit),
      })),
    };
  }

  async simulate(req: SimulacaoRequest & { renda?: number; temCnh?: boolean }): Promise<Digest> {
    const run = (entrada: number) =>
      this.client.simulate({
        cpf: req.cpf,
        birthDate: req.nascimento,
        plate: req.placa.toUpperCase(),
        modelYear: Number(String(req.anoModelo).split("/").pop()),
        price: req.preco,
        downPayment: entrada,
        uf: req.uf,
        email: req.email,
        phone: req.telefone,
        income: req.renda,
        hasCnh: req.temCnh,
      });
    let first: SantanderSimulationOutput;
    try {
      first = await run(req.entrada);
    } catch (e) {
      if (e instanceof SantanderError && /pré-análise do CPF/i.test(e.message)) {
        return {
          status: "recusado",
          motivo: `Santander recusou a pré-análise para este CPF/veículo${req.placa ? ` (${req.placa})` : ""}. Costuma ocorrer quando o mesmo CPF já foi analisado recentemente para esse veículo.`,
          detalhes: { erroOriginal: e.message },
        };
      }
      throw e;
    }
    // Entrada abaixo da recomendada não é recusa: refaz uma única vez com a entrada que o banco recomenda.
    const rec = recommendedEntry(first);
    if (rec != null && isRefused(first) && rec > req.entrada && rec < req.preco) {
      const second = await run(rec);
      return digest(second, req, { entradaInformada: req.entrada, entradaUsada: rec });
    }
    return digest(first, req);
  }
}

function messagesOf(out: SantanderSimulationOutput): Array<Record<string, any>> {
  return Array.isArray(out.conditions?.messages) ? out.conditions.messages : [];
}

function recommendedEntry(out: SantanderSimulationOutput): number | undefined {
  const n = Number(out.conditions?.entryValueRecommended ?? out.conditions?.calculatedOfferInputs?.entryValueRecommended);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function isRefused(out: SantanderSimulationOutput): boolean {
  return messagesOf(out).some((m) => m.errorType === "ERROR" || REFUSED_RE.test(`${m.title ?? ""} ${m.message ?? ""} ${m.description ?? ""}`));
}

export function digest(
  out: SantanderSimulationOutput,
  req: SimulacaoRequest,
  ajuste?: { entradaInformada: number; entradaUsada: number },
): Digest {
  const veiculo = [out.vehicle.brand, out.vehicle.model].filter(Boolean).join(" ") || out.vehicle.plate;
  const detalhes: Record<string, unknown> = {
    loja: out.store,
    veiculo: out.vehicle,
    propostaId: out.proposalId,
    retornoModo: out.commissionCode ? "maximo" : "nao-mapeado",
    comissaoCodigo: out.commissionCode,
    etapa: out.stage,
    statusSimulacao: out.simulationStatus,
  };
  if (out.timedOut) {
    return { status: "resultado_desconhecido", motivo: "Santander não concluiu a simulação a tempo. Tente novamente em instantes.", detalhes };
  }

  const entradaUsada = ajuste?.entradaUsada ?? req.entrada;
  const valorFinanciado = req.preco - entradaUsada;
  if (ajuste) Object.assign(detalhes, { entradaUsada, entradaAjustada: true, entradaInformada: ajuste.entradaInformada });
  const msgs = messagesOf(out);
  const texts = msgs.map((m) => [m.title, m.message, m.description].filter((x) => typeof x === "string" && x).join(" — ")).filter(Boolean);
  detalhes.mensagens = texts;

  const refused = msgs.find((m) => m.errorType === "ERROR" || REFUSED_RE.test(`${m.title ?? ""} ${m.message ?? ""} ${m.description ?? ""}`));
  if (refused) {
    const sugestoes: string[] = [];
    const rec = recommendedEntry(out);
    if (ajuste) sugestoes.push(`Recusa mantida mesmo com a entrada recomendada pelo Santander (${brl(entradaUsada)}); aumentar a entrada não altera o resultado.`);
    else if (rec != null && rec > req.entrada) sugestoes.push(`Entrada recomendada pelo Santander: ${brl(rec)}.`);
    return {
      status: "recusado",
      motivo: `Santander (${veiculo}): ${texts[0] ?? "simulação negada"}${ajuste ? ` (mesmo com a entrada ajustada para ${brl(entradaUsada)})` : ""}`.slice(0, 400),
      valorFinanciado,
      sugestoes: sugestoes.length ? sugestoes : undefined,
      detalhes,
    };
  }

  const offer = out.offers[0];
  const offerMsgs = Array.isArray(out.offerMessages) ? out.offerMessages : [];
  if (!offer) {
    const offerTexts = offerMsgs.map((m) => m.message).filter((x) => typeof x === "string" && x);
    return {
      status: "recusado",
      motivo: `Santander (${veiculo}): nenhuma oferta disponível${offerTexts[0] ? ` — ${offerTexts[0]}` : ""}.`.slice(0, 400),
      valorFinanciado,
      detalhes: { ...detalhes, mensagensOfertas: offerTexts },
    };
  }

  const prazos = (Array.isArray(offer.subOffers) ? offer.subOffers : [])
    .map((s: Record<string, any>) => ({
      prazo: s.term,
      parcelaComSeguro: s.installmentsValue,
      valorLiberado: s.releasedAmount,
      totalFinanciado: s.financedTotalValue,
      primeiraParcela: s.firstDueDate,
    }))
    .sort((a, b) => a.prazo - b.prazo);

  Object.assign(detalhes, { ofertaCodigo: offer.offerCode, ofertaNome: offer.offerName, minEntryValue: offer.minEntryValue, entryValueRecommended: offer.entryValueRecommended });
  return { status: "simulado", motivo: `Santander (${veiculo}): ${prazos.length} prazo(s) disponível(is), retorno máximo (${out.commissionCode}).`, valorFinanciado, prazos, detalhes };
}

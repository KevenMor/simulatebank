/** Adaptador Bradesco: traduz o resultado da análise do portal para o formato digerido. Só simulação. */
import { brl, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { BradescoClient, type BradescoConfig, type BradescoSimulationOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

const REFUSED_RE = /rejeit|reprov|recus|negad|reject|nao\s*aprov|não\s*aprov/i;
const APPROVED_RE = /^\s*aprovad|^\s*approved/i;

export class BradescoAdapter implements PortalAdapter {
  readonly id = "bradesco";
  private readonly client: BradescoClient;

  constructor(cfg: BradescoConfig) {
    this.client = new BradescoClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.ensureSession(); // login/renovação não consulta CPF
      const s = this.client.sessionInfo();
      return { ok: s.logged, detalhe: `token válido por ~${Math.round(s.expiresInSec / 60)} min (via ${s.via ?? "sessão ativa"})` };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  /** Propostas já feitas na loja (somente leitura; não consulta CPF). Sem documento do cliente; o nome já vem mascarado pelo portal. */
  async listarPropostas(o: { de?: string; ate?: string; busca?: string; status?: number[]; pagina?: number; porPagina?: number } = {}) {
    const iso = (d?: string) => (d ? d.split("-").reverse().join("-") : undefined); // DD-MM-AAAA → AAAA-MM-DD
    const [r, etapas] = await Promise.all([
      this.client.listProposals({ search: o.busca, status: o.status, page: o.pagina, perPage: o.porPagina, from: iso(o.de), to: iso(o.ate) }),
      this.client.proposalStages(),
    ]);
    return {
      pagina: r.page,
      totalPaginas: r.totalPages,
      total: r.totalElements,
      filtradoPorData: r.filtradoPorData,
      truncado: r.truncado,
      etapas, // ids válidos para o filtro `status`
      propostas: r.content.map((p) => ({
        id: p.idProposal,
        contrato: p.mafiContractNumber ?? null,
        cliente: p.clientName ?? null,
        data: p.proposalDate ?? null,
        etapa: p.stageChannelName ?? null,
        etapaId: p.stageChannelId ?? null,
        vendedor: p.nameCerifiedAgent ?? null,
        usuario: p.nameUser ?? null,
        canal: p.sourceChannelName ?? null,
      })),
    };
  }

  async simulate(req: SimulacaoRequest): Promise<Digest> {
    const run = (entrada: number) =>
      this.client.simulate({
        cpf: req.cpf,
        phone: req.telefone,
        birthDate: req.nascimento,
        plate: req.placa.toUpperCase(),
        modelYear: req.anoModelo,
        price: req.preco,
        downPayment: entrada,
        uf: req.uf,
      });
    const first = await run(req.entrada);
    const min = first.analysis?.entradaMinima;
    // Entrada abaixo do mínimo não é recusa: refaz uma única vez com a entrada mínima do banco.
    if (first.analysis && REFUSED_RE.test(first.analysis.resposta) && min != null && min > req.entrada && min < req.preco) {
      const second = await run(min);
      return digest(second, req, { entradaInformada: req.entrada, primeira: first.analysis });
    }
    return digest(first, req);
  }
}

export function digest(
  out: BradescoSimulationOutput,
  req: SimulacaoRequest,
  ajuste?: { entradaInformada: number; primeira: NonNullable<BradescoSimulationOutput["analysis"]> },
): Digest {
  const veiculo = [out.vehicle.brand, out.vehicle.model, out.vehicle.version].filter(Boolean).join(" ") || out.vehicle.plate;
  const detalhes: Record<string, unknown> = {
    loja: out.store,
    veiculo: out.vehicle,
    etapa: out.stage,
    uuid: out.uuid,
    retornoModo: "nao-mapeado",
    retornoNota: "Controle de retorno/comissão do Bradesco ainda não localizado; vale o padrão do portal.",
    avisos: out.warnings,
  };

  if (out.stage === "pre-check") {
    detalhes.preCheck = out.preCheck;
    return {
      status: "recusado",
      motivo: `Bradesco: cliente/veículo não elegível na pré-checagem (${veiculo}).`,
      detalhes,
    };
  }

  if (out.stage === "timeout" || !out.analysis) {
    return {
      status: "resultado_desconhecido",
      motivo: "Bradesco não devolveu o resultado da análise a tempo. Tente novamente em instantes.",
      detalhes,
    };
  }

  const a = out.analysis;
  detalhes.analise = {
    resposta: a.resposta,
    entradaMinima: a.entradaMinima,
    valorEntradaSugerido: a.valorEntradaSugerido,
    prazoMaximo: a.prazoMaximo,
    valorMaximoParcelaRegular: a.valorMaximoParcelaRegular,
    valorMaximoParcelaVariavel: a.valorMaximoParcelaVariavel,
    score: a.score,
  };
  const entradaUsada = ajuste ? (a.entradaMinima ?? ajuste.primeira.entradaMinima ?? req.entrada) : req.entrada;
  const valorFinanciado = req.preco - entradaUsada;

  if (REFUSED_RE.test(a.resposta)) {
    const partes: string[] = [];
    if (a.score != null) partes.push(`score ${a.score}`);
    if (a.valorMaximoParcelaRegular != null) partes.push(`teto de parcela ${brl(a.valorMaximoParcelaRegular)}`);
    const sugestoes: string[] = [];
    if (ajuste) {
      // Já reexecutado com a entrada mínima do banco: a recusa não é por entrada.
      sugestoes.push(`Recusa mantida mesmo com a entrada mínima do Bradesco (${brl(entradaUsada)}); aumentar a entrada não altera o resultado.`);
    } else {
      if (a.entradaMinima != null && a.entradaMinima > req.entrada) {
        sugestoes.push(`Subir a entrada para pelo menos ${brl(a.entradaMinima)} (faltam ${brl(a.entradaMinima - req.entrada)}).`);
      }
      if (a.valorEntradaSugerido != null && a.valorEntradaSugerido > req.entrada && a.valorEntradaSugerido !== a.entradaMinima) {
        sugestoes.push(`Entrada sugerida pelo Bradesco: ${brl(a.valorEntradaSugerido)}.`);
      }
    }
    return {
      status: "recusado",
      motivo: `Bradesco: recusado na análise de crédito${partes.length ? ` (${partes.join(", ")})` : ""}${ajuste ? `, mesmo com a entrada ajustada ao mínimo do banco (${brl(entradaUsada)})` : ""}.`,
      valorFinanciado,
      sugestoes: sugestoes.length ? sugestoes : undefined,
      detalhes,
    };
  }

  if (APPROVED_RE.test(a.resposta)) {
    const extras: string[] = [];
    if (a.prazoMaximo != null) extras.push(`prazo máximo ${a.prazoMaximo}x`);
    if (a.valorMaximoParcelaRegular != null) extras.push(`teto de parcela ${brl(a.valorMaximoParcelaRegular)}`);
    const ajustada = !!ajuste;
    const sugestoes = ajustada
      ? [`Entrada de ${brl(ajuste!.entradaInformada)} insuficiente; simulado com o mínimo do Bradesco (${brl(entradaUsada)}, financia ${brl(valorFinanciado)}).`]
      : undefined;
    return {
      status: "simulado",
      motivo: `Pré-análise do Bradesco OK (simulação, não é crédito aprovado) com entrada de ${brl(entradaUsada)}${ajustada ? " (ajustada ao mínimo do banco)" : ""}${extras.length ? ` (${extras.join(", ")})` : ""}. O portal só devolve prazo máximo e teto de parcela; a tabela de parcelas por prazo ainda não foi mapeada.`,
      valorFinanciado,
      sugestoes,
      detalhes: { ...detalhes, entradaUsada, entradaAjustada: ajustada },
    };
  }

  // Formato de resposta ainda não mapeado: devolve cru, sem inventar interpretação.
  detalhes.respostaBruta = a.raw;
  return {
    status: "resultado_desconhecido",
    motivo: `Bradesco devolveu uma resposta não mapeada (${a.resposta || "sem status"}).`,
    detalhes,
  };
}

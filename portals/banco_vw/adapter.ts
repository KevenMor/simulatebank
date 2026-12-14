/** Adaptador Banco VW: traduz o resultado da simulação para o formato digerido. Só simulação. */
import { brl, type PortalAdapter, type PortalResultado, type PrazoResultado, type SimulacaoRequest } from "../../core/types.ts";
import { VWClient, VWAgePolicyError, type VWConfig, type VWSimulateOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class BancoVWAdapter implements PortalAdapter {
  readonly id = "banco_vw";
  private readonly client: VWClient;

  constructor(cfg: VWConfig) {
    this.client = new VWClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.ensureSession();
      const s = this.client.sessionInfo();
      return { ok: s.logged, detalhe: `token válido por ~${Math.round(s.expiresInSec / 60)} min` };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  async simulate(req: SimulacaoRequest): Promise<Digest> {
    if (!req.nome) throw new Error("Banco VW exige nome do cliente (campo `nome` no request).");
    if (!req.email) throw new Error("Banco VW exige e-mail do cliente (campo `email` no request).");
    if (!req.km && req.km !== 0) throw new Error("Banco VW exige quilometragem do veículo (campo `km` no request).");

    let out: VWSimulateOutput;
    try {
      out = await this.client.simulate({
        cpf: req.cpf,
        nome: req.nome,
        email: req.email,
        nascimento: req.nascimento,
        celular: req.telefone,
        placa: req.placa.toUpperCase(),
        anoFabricacao: req.anoFabricacao ?? Number(req.anoModelo),
        anoModelo: Number(req.anoModelo),
        quilometragem: req.km,
        garantiaFabrica: req.garantiaFabrica,
        valorVeiculo: req.preco,
        entrada: req.entrada,
      });
    } catch (e) {
      if (e instanceof VWAgePolicyError) {
        return {
          status: "recusado",
          motivo: e.message,
          sugestoes: ["Utilizar veículo com ano de fabricação ≥ 2014."],
        };
      }
      throw e;
    }

    return digest(out, req);
  }
}

export function digest(out: VWSimulateOutput, req: SimulacaoRequest): Digest {
  const valorFinanciado = out.valorFinanciado;
  const detalhes: Record<string, unknown> = {
    retornoModo: "maximo",
    retornoNota: "Entre os Incentivos[] de cada faixa de prazo, usa o de maior Valor (retorno %). Com a tabela atual a API devolve um único incentivo por faixa (Valor=5); o Configurador Sob Medida ainda não foi mapeado.",
    idSimulacao: out.idSimulacao,
    codigoSimulacao: out.codigoSimulacao,
    tabela: out.tabela,
    nomeVeiculo: out.nomeVeiculo,
    molicar: out.molicar,
    tac: out.tac,
    tarifaAvaliacao: out.tarifaAvaliacao,
    sircof: out.sircof,
    preAnalise: {
      decisao: out.preAnaliseDecisao,
      aprovado: out.preAnaliseAprovado,
      regua: out.regua,
    },
    agregados: out.agregados,
    avisos: out.warnings,
  };

  // Tarifas embutidas no financiamento (já somadas ao valor financiado): TAC = cadastro,
  // tarifa de avaliação = avaliação do bem, SIRCOF = registro de contrato.
  const tarifas = {
    cadastro: out.tac,
    avaliacaoBem: out.tarifaAvaliacao,
    registroContrato: out.sircof,
    total: Math.round((out.tac + out.tarifaAvaliacao + out.sircof) * 100) / 100,
  };
  const prazos: PrazoResultado[] = out.prazos.map((p) => ({
    prazo: p.prazo,
    entradaUsada: out.entrada,
    valorFinanciado,
    parcela: p.valorParcela || undefined,
    parcelaComSeguro: p.valorParcelaComAgregados,
    iof: p.iof,
    tarifas,
    totalAPagar: p.valorParcela ? Math.round(p.valorParcela * p.prazo * 100) / 100 : undefined,
    taxaMensal: p.taxaMes,
    retornoPercent: p.retornoPercent,
  }));

  const prazosDisponiveis = out.prazos.filter((p) => p.valorParcela > 0);

  if (!prazosDisponiveis.length) {
    return {
      status: "resultado_desconhecido",
      motivo: "Banco VW não devolveu parcelas para esta simulação.",
      valorFinanciado,
      detalhes,
    };
  }

  const melhorPrazo = prazosDisponiveis.at(-1)!;
  const prazosStr = prazosDisponiveis.map((p) => `${p.prazo}x ${brl(p.valorParcelaComAgregados ?? p.valorParcela)}`).join(", ");

  return {
    status: "simulado",
    motivo: `Banco VW: simulação gerada (pré-análise: ${out.preAnaliseDecisao ?? "não realizada"}). Prazos: ${prazosStr}.`,
    valorFinanciado,
    prazos,
    sugestoes: out.observacao ? [out.observacao] : undefined,
    detalhes,
  };
}

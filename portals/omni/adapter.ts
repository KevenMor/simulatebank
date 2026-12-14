/**
 * Adaptador Omni: simulação completa (CPF → celular → placa → resultado) via Playwright.
 * Status é sempre pré-análise ("simulado"); "Condições sujeitas à análise de crédito".
 * ⚠️ Nunca clica no "Continuar" final (viraria proposta). WhatsApp do passo "Celular" é autorizado.
 */
import { brl, round2, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { OmniClient, type OmniConfig, type OmniSimulateOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class OmniAdapter implements PortalAdapter {
  readonly id = "omni";
  private readonly client: OmniClient;

  constructor(cfg: OmniConfig) {
    this.client = new OmniClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.checkLogin();
      return { ok: true, detalhe: "login Omni OK (a simulação cria uma proposta em status 'Simulação' no painel)" };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  async simulate(req: SimulacaoRequest): Promise<Digest> {
    const out = await this.client.simulate({
      cpf: req.cpf,
      telefone: req.telefone,
      placa: req.placa,
      preco: req.preco,
      entrada: req.entrada,
    });
    return digest(out, req);
  }
}

function digest(out: OmniSimulateOutput, req: SimulacaoRequest): Digest {
  const avisos = [...out.warnings];

  if (out.status !== "simulado") {
    return { status: out.status, motivo: out.motivo, sugestoes: avisos.length ? avisos : undefined };
  }

  const cot = out.cotacao ?? 0;
  const entrada = out.entradaPortal ?? 0;
  const desejado = round2(req.preco - req.entrada);
  const entradaAjustada = out.valorFinanciado !== undefined && Math.abs(out.valorFinanciado - desejado) > 0.01;

  if (cot && Math.abs(cot - req.preco) > 1) {
    avisos.push(`O Omni usa a cotação da placa (${brl(cot)}), não o preço de venda (${brl(req.preco)}); a entrada efetiva no portal é ${brl(entrada)}.`);
  }
  if (out.entradaRecomendada !== undefined && entrada < out.entradaRecomendada) {
    avisos.push(`Entrada abaixo de ${brl(out.entradaRecomendada)} (20% da cotação) reduz a chance de aprovação segundo o Omni.`);
  }
  if (out.mensagemPortal) avisos.push(`Portal: ${out.mensagemPortal}`);

  const prazos = out.parcelas.map((p) => ({
    prazo: p.prazo,
    parcela: p.parcela,
    entradaMinima: 0,
    entradaUsada: entrada,
    entradaAjustada,
    entradaOk: true,
    valorFinanciado: out.valorFinanciado,
    totalAPagar: round2(p.parcela * p.prazo),
  }));
  const mais = out.parcelas.at(-1)!;
  return {
    status: "simulado",
    motivo: `Omni (pré-análise, vencimento ${out.dias} dias): ${prazos.length} prazo(s). Mais longo: ${mais.prazo}x ${brl(mais.parcela)}. Condições sujeitas à análise de crédito.`,
    valorFinanciado: out.valorFinanciado,
    prazos,
    detalhes: {
      retornoModo: out.retorno?.escolhida !== undefined ? "maximo" : "padrao-portal",
      retornoEstrelas: out.retorno?.escolhida ?? out.retorno?.antes,
      retornoEstrelasPadraoPortal: out.retorno?.antes,
      retornoEstrelasDisponiveis: out.retorno?.opcoes,
      cotacao: out.cotacao,
      entradaPortal: out.entradaPortal,
      entradaRecomendada: out.entradaRecomendada,
      numeroProposta: out.numeroProposta,
      vencimentoPrimeiraParcelaDias: out.dias,
      parcelasPorVencimento: out.porDias,
    },
    sugestoes: avisos.length ? avisos : undefined,
  };
}

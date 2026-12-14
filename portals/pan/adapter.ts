/** Adaptador Pan: PortalAdapter wrapper. */
import { brl, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { PanClient, type PanConfig, type PanSimulateOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class PanAdapter implements PortalAdapter {
  readonly id = "pan";
  private readonly client: PanClient;

  constructor(cfg: PanConfig) {
    this.client = new PanClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.ensureSession();
      const s = this.client.sessionInfo();
      return { ok: s.logged, detalhe: `sessão válida por ~${Math.round(s.expiresInSec / 60)} min` };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  async simulate(req: SimulacaoRequest): Promise<Digest> {
    const out = await this.client.simulate({
      cpf: req.cpf,
      nascimento: req.nascimento,
      telefone: req.telefone,
      placa: req.placa.toUpperCase(),
      anoModelo: req.anoModelo,
      preco: req.preco,
      entrada: req.entrada,
      uf: req.uf,
    });
    return digest(out, req);
  }
}

export function digest(out: PanSimulateOutput, req: SimulacaoRequest): Digest {
  const detalhes: Record<string, unknown> = {
    retornoModo: "padrao-portal",
    retornoPercent: out.retornoPercent,
    retornoValor: out.retornoValor,
    retornoNota: "Pan não tem seletor de retorno (verificado no comparador, no detalhe da proposta e em Configurações): o retorno é fixo por loja (contrato). O MCP lê 'Retorno' e 'Taxa de retorno' do detalhe da proposta, só leitura.",
    propostaId: out.propostaId,
    fipe: out.fipe,
    entradaPercent: out.entradaPercent,
    avisos: out.warnings,
  };

  if (out.status === "recusado") {
    return {
      status: "recusado",
      motivo: `${out.motivo} O Pan não informa entrada mínima nem o motivo da recusa; a entrada não é ajustada automaticamente.`,
      sugestoes: [`Recusa com entrada de ${brl(req.entrada)} sobre venda de ${brl(req.preco)}. Testar entrada maior só se o caso justificar (cada consulta gera proposta e consulta SCR do CPF).`],
      detalhes,
    };
  }

  if (out.status !== "aprovado" || !out.prazos.length) {
    return {
      status: "resultado_desconhecido",
      motivo: out.motivo,
      sugestoes: out.warnings.length ? out.warnings : undefined,
      detalhes,
    };
  }

  // A entrada usada é a que o portal mostrou no cartão (igual à informada: o Pan não ajusta).
  const entradaUsada = out.entradaPortal ?? req.entrada;
  const valorFinanciado = out.valorFinanciado;
  const prazos = out.prazos.map((p) => ({
    prazo: p.prazo,
    parcela: p.parcela,
    entradaUsada,
    entradaAjustada: false,
    valorFinanciado,
    totalAPagar: Math.round(p.parcela * p.prazo * 100) / 100,
    taxaMensal: p.taxaMes,
  }));
  const maior = prazos.at(-1)!;
  const menor = prazos[0];
  return {
    status: "simulado",
    motivo: `Pan: pré-análise favorável (simulação, não é crédito aprovado) com entrada de ${brl(entradaUsada)}; financia ${valorFinanciado != null ? brl(valorFinanciado) : "?"}. Prazos ${prazos.map((p) => `${p.prazo}x`).join("/")}: de ${menor.prazo}x ${brl(menor.parcela!)} a ${maior.prazo}x ${brl(maior.parcela!)}. Retorno da loja fixo no portal (ver detalhes.retornoPercent).`,
    valorFinanciado,
    prazos,
    sugestoes: out.warnings.length ? out.warnings : undefined,
    detalhes: { ...detalhes, entradaUsada, entradaAjustada: false },
  };
}

/** Adaptador BV: traduz simulação do portal para o formato PortalAdapter. */
import { brl, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { BVClient, type BVConfig, type BVSimulateOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class BVAdapter implements PortalAdapter {
  readonly id = "bv";
  private readonly client: BVClient;

  constructor(cfg: BVConfig) {
    this.client = new BVClient(cfg);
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
      placa: req.placa.toUpperCase(),
      anoModelo: req.anoModelo,
      preco: req.preco,
      entrada: req.entrada,
      uf: req.uf,
      km: req.km,
    });
    return digest(out, req);
  }
}

function digest(out: BVSimulateOutput, req: SimulacaoRequest): Digest {
  if (out.status !== "aprovado" || !out.prazos.length) {
    return {
      status: out.status === "aprovado" ? "resultado_desconhecido" : out.status,
      motivo: out.motivo,
      sugestoes: out.warnings.length ? out.warnings : undefined,
      detalhes: out.detalhes,
    };
  }

  // O BV simula sempre com a entrada mínima dele (preço − valor de referência); não aceita entrada maior nesta chamada.
  const prazos = out.prazos.map((p) => {
    const min = p.entradaMinima;
    const ajustada = min != null && req.entrada < min;
    return {
      prazo: p.prazo,
      parcela: p.parcela,
      taxaMensal: p.taxaMes,
      entradaMinima: min,
      entradaOk: min != null ? req.entrada >= min : undefined,
      entradaUsada: min,
      entradaAjustada: min != null ? ajustada : undefined,
      valorFinanciado: p.valorFinanciado,
      valorLiberado: p.valorLiberado,
      totalAPagar: p.totalAPagar,
    };
  });
  const ajustados = prazos.filter((p) => p.entradaAjustada);
  const sugestoes = [
    ...ajustados.map((p) => `${p.prazo}x: entrada de ${brl(req.entrada)} insuficiente; simulado com o mínimo do BV (${brl(p.entradaUsada!)}).`),
    ...out.warnings,
  ];

  return {
    status: "simulado",
    motivo: `Pré-análise do BV OK (simulação, não é crédito aprovado) em ${out.prazos.length} prazo(s). Último: ${out.prazos.slice(-1)[0].prazo}x ${brl(out.prazos.slice(-1)[0].parcela)}.`,
    valorFinanciado: out.valorFinanciado,
    prazos,
    sugestoes: sugestoes.length ? sugestoes : undefined,
    detalhes: {
      retornoModo: "nao-mapeado",
      retornoNota: "Retorno máximo do BV depende do notebook (BV_AUTH_URL /simulate); o parâmetro ainda não é enviado, vale o padrão do portal.",
      ...out.detalhes,
    },
  };
}

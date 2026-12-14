/**
 * Adaptador Creditas Autofin: simulação completa (CPF → veículo → ofertas 24/36/48/60x) via Playwright.
 * Status é sempre pré-análise ("simulado"). ⚠️ Nunca clica em "Iniciar financiamento" (cria a proposta de verdade).
 * O passo do CPF já cria uma proposta LAP no painel — o orquestrador faz cache de 6 h por CPF.
 */
import { brl, round2, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { CreditasClient, type CreditasConfig, type CreditasSimulateOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class CreditasAdapter implements PortalAdapter {
  readonly id = "creditas";
  private readonly client: CreditasClient;

  constructor(cfg: CreditasConfig) {
    this.client = new CreditasClient(cfg);
  }

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    try {
      await this.client.checkLogin();
      return { ok: true, detalhe: "login Creditas OK (a simulação cria uma proposta LAP no painel)" };
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  async simulate(req: SimulacaoRequest): Promise<Digest> {
    const out = await this.client.simulate({
      cpf: req.cpf,
      placa: req.placa,
      preco: req.preco,
      entrada: req.entrada,
      uf: req.uf,
    });
    return digest(out, req);
  }
}

function digest(out: CreditasSimulateOutput, req: SimulacaoRequest): Digest {
  const avisos = [...out.warnings];

  if (out.status !== "simulado") {
    return { status: out.status, motivo: out.motivo, sugestoes: avisos.length ? avisos : undefined };
  }

  const minima = out.entradaMinima ?? 0;
  const entradaAjustada = req.entrada < minima - 0.01;
  const entradaUsada = entradaAjustada ? minima : req.entrada;
  if (entradaAjustada) {
    avisos.push(
      `Entrada pedida (${brl(req.entrada)}) abaixo do mínimo do Creditas (${brl(minima)}); a simulação usa o mínimo do portal. Para entrada menor, o Creditas não aceita (a tela reinicia).`,
    );
  }
  if (req.entrada > minima + 0.01) {
    avisos.push(`Entrada acima do mínimo não é aplicada pelo MCP (não testado no portal): valores calculados com a entrada mínima ${brl(minima)}.`);
  }
  if (!out.prazos.some((p) => p.prazo === 12)) {
    avisos.push("O Creditas não oferece 12x; prazos disponíveis: " + out.prazos.map((p) => p.prazo + "x").join(", ") + ".");
  }

  const prazos = out.prazos.map((p) => ({
    prazo: p.prazo,
    parcela: p.parcela,
    taxaMensal: p.taxaMes,
    entradaMinima: minima,
    entradaUsada: minima,
    entradaAjustada,
    entradaOk: true,
    valorFinanciado: out.valorSolicitado,
    totalAPagar: p.totalParcelas ?? round2(p.parcela * p.prazo),
  }));
  const mais = out.prazos.at(-1)!;
  return {
    status: "simulado",
    motivo: `Creditas (pré-análise): ${prazos.length} prazo(s). Mais longo: ${mais.prazo}x ${brl(mais.parcela)}. Condições sujeitas à análise de crédito.`,
    valorFinanciado: out.valorSolicitado,
    prazos,
    detalhes: {
      retornoModo: out.retorno?.modo ?? "nao-mapeado",
      retornoNivel: out.retorno?.aplicado,
      retornoNivelPadraoPortal: out.retorno?.padrao,
      retornoNiveisDisponiveis: out.retorno?.opcoes,
      retornoNota: "Retorno/comissão = dropdown 'Frota' da tela de ofertas (r_commission, níveis 0–5; padrão do portal 1). O MCP seleciona o máximo; mais retorno encarece a parcela.",
      entradaMinima: minima,
      entradaUsada,
      valorVenda: out.valorVenda,
      tarifas: out.tarifas,
      numeroProposta: out.numeroProposta,
      porPrazo: out.prazos.map((p) => ({
        prazo: p.prazo,
        cet: p.cet,
        taxaMes: p.taxaMes,
        totalFinanciado: p.totalFinanciado,
        iof: p.iof,
        seguroPrestamista: p.seguro,
        totalParcelas: p.totalParcelas,
      })),
    },
    sugestoes: avisos.length ? avisos : undefined,
  };
}

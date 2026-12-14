/** Adaptador Daycoval / Portal Financeira: PortalAdapter wrapper. */
import { brl, round2, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { DaycovalClient, type DaycovalConfig, type DaycovalSimulateOutput } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class DaycovalAdapter implements PortalAdapter {
  readonly id = "daycoval";
  private readonly client: DaycovalClient;

  constructor(cfg: DaycovalConfig) {
    this.client = new DaycovalClient(cfg);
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
    const r = req as SimulacaoRequest & { marcaTexto?: string; modeloTexto?: string; versaoTexto?: string };

    if (!r.marcaTexto || !r.modeloTexto) {
      // Falta de dado de entrada não é recusa de crédito: o Daycoval não busca por placa.
      return {
        status: "erro",
        motivo: "Daycoval não busca por placa. Informe marcaTexto e modeloTexto (ex: 'CHEVROLET' e 'ONIX').",
        sugestoes: ["Passe marcaTexto e modeloTexto na chamada. versaoTexto é opcional (padrão: primeira versão do catálogo)."],
      };
    }

    // Catálogo do Daycoval só tem veículos 2020+: não bloqueia, simula como 2020 e avisa.
    const anoNum = parseInt(req.anoModelo);
    const anoEfetivo = anoNum < 2020 ? "2020" : req.anoModelo;

    // A entrada mínima vem do portal (20% do valor, por tabela); o client ajusta a entrada para
    // cima quando insuficiente — nunca recusa por isso.
    const out = await this.client.simulate({
      nascimento: req.nascimento,
      anoModelo: anoEfetivo,
      marcaTexto: r.marcaTexto,
      modeloTexto: r.modeloTexto,
      versaoTexto: r.versaoTexto,
      preco: req.preco,
      entrada: req.entrada,
      uf: req.uf,
    });

    const warnings = anoNum < 2020
      ? [`anoModelo ${req.anoModelo} não disponível no Daycoval — simulado como 2020.`, ...out.warnings]
      : out.warnings;
    return digest({ ...out, warnings }, req);
  }
}

function digest(out: DaycovalSimulateOutput, req: SimulacaoRequest): Digest {
  const entradaUsada = out.entradaUsada ?? req.entrada;
  const entradaAjustada = out.entradaAjustada ?? false;
  const avisoEntrada = entradaAjustada
    ? `Entrada de ${brl(req.entrada)} insuficiente; simulado com o mínimo do Daycoval (${brl(entradaUsada)}).`
    : undefined;
  const sugestoes = [...(avisoEntrada ? [avisoEntrada] : []), ...out.warnings];

  if (out.status !== "aprovado" || !out.prazos.length) {
    return {
      status: out.status === "aprovado" ? "resultado_desconhecido" : out.status,
      motivo: out.motivo,
      sugestoes: sugestoes.length ? sugestoes : undefined,
    };
  }

  // Um prazo por linha: o maior retorno (maior parcela) entre todas as tabelas/produtos consultados.
  const prazos = out.prazos.map((p) => ({
    prazo: p.prazo,
    parcela: p.parcela,
    taxaMensal: p.taxaMes,
    entradaMinima: out.entradaMinima,
    entradaUsada,
    entradaAjustada,
    entradaOk: true,
    valorFinanciado: out.valorFinanciado,
    totalAPagar: round2(p.parcela * p.prazo),
  }));
  const melhor = out.prazos.at(-1)!;
  return {
    status: "simulado",
    motivo: `Daycoval: ${out.prazos.length} prazo(s). Mais longo: ${melhor.prazo}x ${brl(melhor.parcela)}.`,
    valorFinanciado: out.valorFinanciado,
    prazos,
    detalhes: {
      retornoModo: "maximo",
      retornoNota: "Testa todas as combinações Produto×Tabela e fica com a maior parcela (maior retorno) por prazo. Verificado ao vivo: cada Produto hoje só expõe 1 Tabela — o portal não tem seletor de retorno editável; o valor já é o único disponível.",
      valorMercado: out.valorMercado,
      entradaMinima: out.entradaMinima,
      entradaUsada,
      tabelas: out.tabelas?.map((t) => ({
        produto: t.produto,
        tabela: t.tabela,
        prazos: t.prazos.map((p) => ({ prazo: p.prazo, parcela: p.parcela, rendaMinima: p.rendaMinima })),
      })),
      prazoOrigem: out.prazos.map((p) => ({ prazo: p.prazo, produto: p.produto, tabela: p.tabela, rendaMinima: p.rendaMinima })),
    },
    sugestoes: sugestoes.length ? sugestoes : undefined,
  };
}

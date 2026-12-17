/**
 * Orquestrador: dispara a simulação em todos os portais em paralelo, com timeout por portal,
 * resultado parcial, cache e limite de 1 consulta real por CPF/portal a cada 60 s.
 * Escopo: SOMENTE simulação.
 */
import { brl, type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "./types.ts";

export const maskCpf = (cpf: string): string => (cpf.length === 11 ? `***.${cpf.slice(3, 6)}.***-**` : "***");

export interface OrchestratorOptions {
  portalTimeoutMs?: number; // padrão 90 s (login + análise)
  /** Timeout específico por portal (ex.: BV precisa de mais tempo); sobrepõe portalTimeoutMs para o id dado. */
  portalTimeoutMsByPortal?: Record<string, number>;
  cacheTtlMs?: number; // padrão 6 h
  minIntervalMs?: number; // padrão 60 s por CPF+portal
}

export interface ResultadoGeral {
  cliente: { cpf: string; placa: string; preco: number; entrada: number; valorFinanciado: number };
  resumo: string;
  simulados: string[];
  recusados: string[];
  outros: string[];
  portais: PortalResultado[];
}

export class Orchestrator {
  private readonly cache = new Map<string, { at: number; res: PortalResultado }>();
  private readonly lastReal = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<PortalResultado>>();
  private readonly portalTimeoutMs: number;
  private readonly portalTimeoutMsByPortal: Record<string, number>;
  private readonly cacheTtlMs: number;
  private readonly minIntervalMs: number;

  constructor(
    private readonly adapters: PortalAdapter[],
    opts: OrchestratorOptions = {},
  ) {
    this.portalTimeoutMs = opts.portalTimeoutMs ?? 90_000;
    this.portalTimeoutMsByPortal = opts.portalTimeoutMsByPortal ?? {};
    this.cacheTtlMs = opts.cacheTtlMs ?? 6 * 3600_000;
    this.minIntervalMs = opts.minIntervalMs ?? 60_000;
  }

  ids(): string[] {
    return this.adapters.map((a) => a.id);
  }

  async status(): Promise<Array<{ portal: string; ok: boolean; detalhe?: string }>> {
    return Promise.all(this.adapters.map(async (a) => ({ portal: a.id, ...(await a.health()) })));
  }

  private key(portal: string, r: SimulacaoRequest): string {
    return [portal, r.cpf, r.placa.toUpperCase(), r.anoModelo, r.preco, r.entrada].join("|");
  }

  private async runOne(a: PortalAdapter, req: SimulacaoRequest, fresh: boolean): Promise<PortalResultado> {
    const k = this.key(a.id, req);
    const hit = this.cache.get(k);
    if (!fresh && hit && Date.now() - hit.at < this.cacheTtlMs) {
      return { ...hit.res, detalhes: { ...hit.res.detalhes, cache: true, consultadoHa: `${Math.round((Date.now() - hit.at) / 60_000)} min` } };
    }
    const running = this.inflight.get(k);
    if (running) return running;

    const rl = `${a.id}|${req.cpf}`;
    const last = this.lastReal.get(rl);
    if (last && Date.now() - last < this.minIntervalMs) {
      return {
        portal: a.id,
        status: "erro",
        motivo: `Consulta recente para este CPF em ${a.id}; aguarde ${Math.ceil((this.minIntervalMs - (Date.now() - last)) / 1000)} s.`,
        duracaoMs: 0,
      };
    }
    this.lastReal.set(rl, Date.now());

    const t0 = Date.now();
    const timeoutMs = this.portalTimeoutMsByPortal[a.id] ?? this.portalTimeoutMs;
    const p = (async (): Promise<PortalResultado> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`Tempo esgotado (${timeoutMs / 1000}s) em ${a.id}.`)), timeoutMs);
        });
        const d = await Promise.race([a.simulate(req), timeout]);
        let res: PortalResultado = { portal: a.id, ...d, duracaoMs: Date.now() - t0 };
        res = validarCoerencia(res, req);
        if (res.status !== "erro") this.cache.set(k, { at: Date.now(), res });
        return res;
      } catch (e) {
        return { portal: a.id, status: "erro", motivo: (e as Error).message, duracaoMs: Date.now() - t0 };
      } finally {
        if (timer) clearTimeout(timer);
        this.inflight.delete(k);
      }
    })();
    this.inflight.set(k, p);
    return p;
  }

  async simulate(req: SimulacaoRequest, opts: { portais?: string[]; fresh?: boolean } = {}): Promise<ResultadoGeral> {
    const sel = opts.portais?.length ? this.adapters.filter((a) => opts.portais!.includes(a.id)) : this.adapters;
    if (!sel.length) throw new Error(`Nenhum portal disponível (configurados: ${this.ids().join(", ") || "nenhum"}).`);
    const portais = await Promise.all(sel.map((a) => this.runOne(a, req, !!opts.fresh)));

    const simulados = portais.filter((p) => p.status === "simulado").map((p) => p.portal);
    const recusados = portais.filter((p) => p.status === "recusado").map((p) => p.portal);
    const outros = portais.filter((p) => !simulados.includes(p.portal) && !recusados.includes(p.portal)).map((p) => p.portal);
    const linhas = portais.map((p) => `• ${p.portal}: ${p.status} — ${p.motivo}`);
    return {
      cliente: { cpf: maskCpf(req.cpf), placa: req.placa, preco: req.preco, entrada: req.entrada, valorFinanciado: req.preco - req.entrada },
      resumo: `${simulados.length} simulado(s) (pré-análise, não é aprovação de crédito), ${recusados.length} recusado(s), ${outros.length} sem resultado.\nPreço ${brl(req.preco)} · entrada ${brl(req.entrada)}\n${linhas.join("\n")}`,
      simulados,
      recusados,
      outros,
      portais,
    };
  }
}

/**
 * Trava de consistência: oferta cujo financiado passa muito de (preço − entrada pedida) não é deste pedido
 * (o portal simulou outro veículo/valor, ex.: Pan com FIPE errada). O teto de 25% cobre IOF, tarifas e seguro;
 * entrada elevada pelo banco só reduz o financiado, então não dispara. Vira "resultado_desconhecido", nunca oferta.
 */
function validarCoerencia(res: PortalResultado, req: SimulacaoRequest): PortalResultado {
  if (res.status !== "simulado" || res.valorFinanciado == null) return res;
  const esperado = req.preco - req.entrada;
  if (!(esperado > 0) || res.valorFinanciado <= esperado * 1.25) return res;
  return {
    ...res,
    status: "resultado_desconhecido",
    motivo:
      `${res.portal}: simulação descartada por inconsistência — financiou R$ ${res.valorFinanciado.toFixed(2)} ` +
      `para um pedido de R$ ${esperado.toFixed(2)} (preço R$ ${req.preco.toFixed(2)} − entrada R$ ${req.entrada.toFixed(2)}). ` +
      `O portal provavelmente simulou outro veículo/valor. Original: ${res.motivo}`,
    detalhes: { ...res.detalhes, descartadoPorInconsistencia: true },
    prazos: undefined,
  };
}

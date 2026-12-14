/** Adaptador BBC Digital — ainda sem mapeamento do portal (stub explícito, nunca inventa resultado). */
import { type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class BbcAdapter implements PortalAdapter {
  readonly id = "bbc";

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    const ok = !!(process.env.BBC_URL && process.env.BBC_CNPJ && process.env.BBC_USER && process.env.BBC_PASS);
    return { ok: false, detalhe: ok ? "Credenciais presentes, mas o fluxo do portal BBC ainda não foi mapeado." : "BBC_URL/BBC_CNPJ/BBC_USER/BBC_PASS não definidas e fluxo não mapeado." };
  }

  async simulate(_req: SimulacaoRequest): Promise<Digest> {
    return {
      status: "erro",
      motivo: "BBC Digital ainda não implementado (portal não mapeado).",
      sugestoes: [
        "Fornecer credenciais do Gestor Web (BBC_URL, BBC_CNPJ, BBC_USER, BBC_PASS) em ~/.config/simulador_mcp/credenciais.env.",
        "Depois mapear o fluxo de simulação (sem criar proposta) e substituir este stub.",
      ],
    };
  }
}

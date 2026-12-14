/**
 * Adaptador Itaú Credline: PortalAdapter wrapper.
 *
 * ⚠️ AUTOMAÇÃO BLOQUEADA: o portal usa Charon/Caronte (anti-bot proprietário Itaú) +
 * Keycloak OAuth2 que bloqueiam tanto headless quanto headed Playwright.
 * Simulação via MCP não está disponível — acesso manual obrigatório.
 * Situação revisável quando houver solução de proxy residencial ou cookie manual.
 */
import { type PortalAdapter, type PortalResultado, type SimulacaoRequest } from "../../core/types.ts";
import { type ItauConfig } from "./client.ts";

type Digest = Omit<PortalResultado, "portal" | "duracaoMs">;

export class ItauAdapter implements PortalAdapter {
  readonly id = "itau";

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  constructor(_cfg: ItauConfig) {}

  async health(): Promise<{ ok: boolean; detalhe?: string }> {
    return { ok: false, detalhe: "Itaú Credline: automação bloqueada por Charon/Keycloak — acesso manual obrigatório." };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async simulate(_req: SimulacaoRequest): Promise<Digest> {
    return {
      status: "erro",
      motivo:
        "Itaú Credline requer acesso manual ao portal (credlineitau.com.br). " +
        "O sistema anti-bot Charon/Keycloak do Itaú bloqueia automação. " +
        "Acesse manualmente para simular.",
    };
  }
}


/**
 * Cliente BV (parceiro.bv.com.br) — somente simulação via Playwright.
 * Auth: usuário + senha + reCAPTCHA Enterprise (token real do Google via browser).
 * Escopo: login → simulação → parcelas. NÃO cria proposta.
 *
 * Arquitetura:
 *   - Portal Angular protegido por Akamai Bot Manager + reCAPTCHA Enterprise
 *   - Akamai bloqueia IPs de datacenter silenciosamente (sem resposta HTTP)
 *   - REQUER proxy residencial via BV_PROXY (ex: socks5://100.124.68.37:3128)
 *   - Login: Angular faz reload do reCAPTCHA → token real do Google → POST /api/auth/v2/login
 *   - Headers do POST: codigo-parceiro-comercial (usuário) + g-recaptcha-response (token)
 *   - Body do POST: {"payload": "<senha criptografada RSA-OAEP>"}
 *   - Chave RSA pública obtida de /api/criptografia/publickey/obterchave antes de cada login
 *   - Campos de login: #mat-input-0 (usuário) e #mat-input-1 (senha) — Material Design
 *   - Cookie banner OneTrust: #onetrust-accept-btn-handler
 *   - Credenciais: BV_USER, BV_PASS, BV_PROXY via credenciais.env
 *
 * ⚠️ REQUER BV_PROXY com IP residencial — Akamai bloqueia datacenter silenciosamente.
 * ⚠️ Simulação pós-login (ng-gpar-proposta) ainda não totalmente mapeada.
 * ⚠️ NÃO usa CapSolver — reCAPTCHA é resolvido pelo browser real via Google.
 *
 * Segurança: credenciais vêm de BV_USER, BV_PASS, BV_PROXY.
 */
import { launchSession, type PlaywrightConfig } from "../../core/playwright_helper.ts";
import { round2 } from "../../core/types.ts";

const LOGIN_URL = "https://parceiro.bv.com.br/ng-gpar-base-login/";

export interface BVConfig {
  user: string;
  pass: string;
  capsolverKey: string;
  proxy?: string;
  /** URL do bv-auth-server no notebook Windows (Chrome real). Ex: http://100.124.68.37:3131 */
  authUrl?: string;
  timeoutMs?: number;
}

export function bvConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BVConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} não definida`); return v; };
  return {
    user: need("BV_USER"),
    pass: need("BV_PASS"),
    capsolverKey: env.CAPSOLVER_API_KEY ?? "",
    proxy: env.BV_PROXY || undefined,
    authUrl: env.BV_AUTH_URL || undefined,
    timeoutMs: env.BV_TIMEOUT_MS ? Number(env.BV_TIMEOUT_MS) : undefined,
  };
}

export interface BVPrazo {
  prazo: number;
  parcela: number;
  taxaMes?: number;
  /** CET mensal (% a.m.) informado pelo BV. */
  cetMes?: number;
  entradaMinima?: number;
  valorFinanciado?: number;
  valorLiberado?: number;
  totalAPagar?: number;
}

export interface BVSimulateOutput {
  status: "aprovado" | "recusado" | "resultado_desconhecido";
  motivo: string;
  valorFinanciado?: number;
  prazos: BVPrazo[];
  detalhes?: Record<string, unknown>;
  warnings: string[];
}

export interface BVSimulateInput {
  cpf: string;
  nascimento: string; // DD/MM/AAAA
  placa: string;
  anoModelo: string;
  preco: number;
  entrada: number;
  uf?: string;
  km?: number;
  /** Trecho do nome da versão para escolher entre as opções da placa (padrão: a primeira Completo). */
  versao?: string;
}

export class BVClient {
  private sessionCookies: string | null = null;
  private sessionExpires = 0;

  constructor(private readonly cfg: BVConfig) {}

  private get playwrightCfg(): PlaywrightConfig {
    return {
      proxy: this.cfg.proxy,
      timeoutMs: this.cfg.timeoutMs,
      capsolverKey: this.cfg.capsolverKey,
      
    };
  }

  sessionInfo() {
    return { logged: !!this.sessionCookies, expiresInSec: Math.max(0, Math.round((this.sessionExpires - Date.now()) / 1000)) };
  }

  async login(): Promise<void> {
    if (this.cfg.authUrl) {
      // Akamai bloqueia Chromium/Firefox automatizado; o Chrome real do notebook faz o login e devolve os cookies.
      console.log("[BV] Login via auth-server (Chrome real)...");
      const res = await fetch(`${this.cfg.authUrl.replace(/\/$/, "")}/login`, {
        method: "POST",
        signal: AbortSignal.timeout(150_000),
      });
      const data = (await res.json()) as { cookies?: string; expiresAt?: number; error?: string };
      if (!res.ok || !data.cookies) throw new Error(`BV auth-server: ${data.error ?? `HTTP ${res.status}`}`);
      this.sessionCookies = data.cookies;
      this.sessionExpires = data.expiresAt ?? Date.now() + 4 * 3600_000;
      return;
    }

    if (!this.cfg.proxy) {
      throw new Error("BV: BV_PROXY é obrigatório — Akamai bloqueia IPs de datacenter. Configure socks5://IP:PORT.");
    }

    console.log("[BV] Iniciando login com proxy...");
    const sess = await launchSession(this.playwrightCfg);
    try {
      const page = sess.page;

      // Carregar login — Angular bootstrapa e carrega reCAPTCHA Enterprise
      console.log("[BV] Navegando para login...");
      try {
        await page.goto(LOGIN_URL, { waitUntil: "networkidle", timeout: 60000 });
      } catch {
        await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForTimeout(5000);
      }
      await page.waitForTimeout(3000);
      console.log("[BV] URL:", page.url());

      // Aceitar banner de cookies (OneTrust)
      try {
        await page.click('#onetrust-accept-btn-handler', { timeout: 5000 });
        await page.waitForTimeout(1500);
      } catch {}

      // Aguardar campos de login (Material Design Angular)
      await page.waitForSelector('#mat-input-0', { timeout: 15000 });
      await page.waitForTimeout(1000);

      // Angular Material: keyboard.type dispara todos os eventos DOM (input, change, blur)
      await page.click('#mat-input-0');
      await page.keyboard.type(this.cfg.user, { delay: 80 });
      await page.waitForTimeout(600);
      await page.click('#mat-input-1');
      await page.keyboard.type(this.cfg.pass, { delay: 80 });
      // blur + Tab para confirmar valor no Angular model
      await page.keyboard.press("Tab");
      await page.waitForTimeout(3000);

      // Clicar Entrar — Angular chama grecaptcha.enterprise.execute() internamente
      // reCAPTCHA faz reload → obtém token real do Google → POST /api/auth/v2/login
      await page.locator('button:has-text("Entrar")').first().click();
      console.log("[BV] Aguardando resposta do login (reCAPTCHA real via Google)...");

      // Aguardar redirect pós-login (timeout generoso pois reCAPTCHA pode demorar)
      await page.waitForURL((url) => !url.href.includes("ng-gpar-base-login"), { timeout: 60000 });
      console.log("[BV] URL pós-login:", page.url());

      const cookies = await sess.context.cookies();
      this.sessionCookies = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      this.sessionExpires = Date.now() + 4 * 3600_000;
    } finally {
      await sess.close();
    }
  }

  async ensureSession(): Promise<void> {
    if (!this.sessionCookies || Date.now() >= this.sessionExpires - 5 * 60_000) {
      await this.login();
    }
  }

  async simulate(input: BVSimulateInput): Promise<BVSimulateOutput> {
    if (!this.cfg.authUrl) {
      return {
        status: "resultado_desconhecido",
        motivo: "BV: BV_AUTH_URL não configurada — a simulação exige o Chrome real do notebook (header x-client-validation).",
        prazos: [],
        warnings: ["Defina BV_AUTH_URL=http://<notebook>:3131"],
      };
    }
    try {
      // O header x-client-validation é gerado pelo front do BV (chamada direta recebe 403);
      // por isso o notebook dirige o Chrome real e devolve o JSON da API.
      const res = await fetch(`${this.cfg.authUrl.replace(/\/$/, "")}/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cpf: input.cpf.replace(/\D/g, ""),
          placa: input.placa,
          preco: input.preco,
          km: input.km ?? 0,
          uf: input.uf,
          versao: input.versao,
        }),
        signal: AbortSignal.timeout(240_000),
      });
      const data = (await res.json()) as BVServerResponse;
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      return mapBVResponse(data, input);
    } catch (e) {
      return {
        status: "resultado_desconhecido",
        motivo: `BV: erro durante simulação — ${(e as Error).message}`,
        prazos: [],
        warnings: [(e as Error).message],
      };
    }
  }
}

interface BVServerResponse {
  error?: string;
  versaoEscolhida?: string;
  opcoesVersao?: string[];
  nascimento?: string | null;
  simulacao?: {
    parcela?: {
      codigoSimulacao?: number;
      dadosFinanciamento?: { notaCliente?: number; probabilidadeAprovacao?: { motivoDecisao?: string } };
      listaDadosCalculoValorParcelaPorPrazo?: Array<{
        prazo: number;
        valorParcela: number;
        taxaPactuadaMensal?: number;
        taxaCetMensal?: number;
        valorEntrada?: number;
        valorFinanciado?: number;
        valorLiberado?: number;
        valorTotalAPagar?: number;
        mensageria?: { retorno?: string };
      }>;
    };
  } | null;
  tela?: string;
}

/** Converte o JSON de /v1/simulacao do BV. A API devolve a tabela de parcelas mesmo quando recusa. */
export function mapBVResponse(data: BVServerResponse, input: BVSimulateInput): BVSimulateOutput {
  const parcela = data.simulacao?.parcela;
  const lista = parcela?.listaDadosCalculoValorParcelaPorPrazo ?? [];
  const decisao = parcela?.dadosFinanciamento?.probabilidadeAprovacao?.motivoDecisao ?? "";
  const detalhes: Record<string, unknown> = {
    codigoSimulacao: parcela?.codigoSimulacao,
    decisao,
    notaCliente: parcela?.dadosFinanciamento?.notaCliente,
    versaoEscolhida: data.versaoEscolhida,
    opcoesVersao: data.opcoesVersao,
    tela: data.tela,
  };
  if (!lista.length) {
    return {
      status: "resultado_desconhecido",
      motivo: `BV: resposta sem tabela de parcelas. Tela: ${data.tela ?? "?"}`,
      prazos: [],
      detalhes,
      warnings: [],
    };
  }
  const recusado = /recus|negad|reprov/i.test(decisao) || lista.every((p) => /recus/i.test(p.mensageria?.retorno ?? ""));
  const prazos: BVPrazo[] = lista.map((p) => ({
    prazo: p.prazo,
    parcela: round2(p.valorParcela),
    taxaMes: p.taxaPactuadaMensal,
    cetMes: p.taxaCetMensal,
    entradaMinima: p.valorEntrada,
    valorFinanciado: p.valorFinanciado,
    valorLiberado: p.valorLiberado,
    totalAPagar: p.valorTotalAPagar,
  }));
  const warnings = [
    "BV calcula a entrada mínima sozinho (preço − valor de referência) na 1ª chamada; a entrada informada não foi enviada.",
  ];
  if (recusado) {
    // O BV devolve a tabela mesmo recusando; fica só em detalhes (não é oferta ao cliente).
    return {
      status: "recusado",
      motivo: "BV: crédito não autorizado para este CPF/veículo.",
      prazos: [],
      detalhes: { ...detalhes, tabelaReferencia: prazos },
      warnings,
    };
  }
  return {
    status: "aprovado",
    motivo: `BV: simulação com ${prazos.length} prazo(s).`,
    valorFinanciado: lista[0].valorFinanciado ?? round2(input.preco - input.entrada),
    prazos,
    detalhes,
    warnings,
  };
}

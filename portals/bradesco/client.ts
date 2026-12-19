/**
 * Cliente Bradesco (turbo.bradesco/originacaolojista) — somente consulta/simulação.
 * Escopo: login headless (sem Chrome), dados da loja, consulta de placa e análise de crédito assíncrona
 * (pré-análise + callback). NÃO implementa proposta, efetivação, documentos, edição ou cancelamento.
 *
 * Segurança: credenciais, client_secret e chave do CapSolver vêm de variáveis de ambiente; nada é logado.
 * Todas as chamadas passam por uma lista de caminhos permitidos (ALLOWED).
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { HttpSession, UA, WafBlockedError, looksLikeWaf, plainFetch } from "../../core/http.ts";
import { launchSession } from "../../core/playwright_helper.ts";
import { humanBrowse } from "../../core/human.ts";
import { BradescoCipher, CipherError, type RequestContext } from "./cipher.ts";

type Json = Record<string, any>;

const BASE = "https://turbo.bradesco";
const API = `${BASE}/cipherasymloj`;
const TOKEN_URL = `${API}/lgn/realms/bradescoauto/protocol/openid-connect/token`;
const LOGIN_PAGE = `${BASE}/originacaolojista/login`;
const CAPTCHA_SITEKEY = "6LdjHLYrAAAAAFitXimO6O8Onh3hogINT5Pb0b8c"; // pública (vem no bundle do portal)
const CLIENT_ID = "originacaolojista";
const CC_CLIENT_ID = "grant-client-credentials";
const REFRESH_SCOPE = "openid clie:escrita clie:leitura offline_access";

/** Caminhos que este cliente pode chamar (tudo fora disso é recusado). Só simulação. */
const ALLOWED: RegExp[] = [
  /^\/sign$/,
  /\/openid-connect\/token$/,
  /^\/login\/captcha\/validate$/,
  /^\/login\/clients\/login\/validation$/,
  /^\/login\/perfis\/usuario$/,
  /^\/simulation\/loja$/,
  /^\/simulation\/productFraming$/,
  /^\/simulation\/validate\/contactblocklist$/,
  /^\/simulation\/proposal\/vehicle-brand\/[\w-]+$/,
  /^\/formalization\/proposal\/validate-duplicates$/,
  /^\/pre-analysis\/api\/v1\/proposal\/cpf$/,
  /^\/pre-analysis\/api\/v1\/pre-analysis\/check$/,
  /^\/pre-analysis\/api\/v1\/plate-search$/,
  /^\/pre-analysis\/api\/v1\/pre-analysis-finish-async$/,
  /^\/pre-analysis\/api\/v1\/pre-analysis-finish-async\/callback$/,
  // consulta somente leitura do painel de propostas (nada de criar/editar/cancelar)
  /^\/merchant-panel\/proposals\/custom-paged$/,
  /^\/merchant-panel\/proposals\/stagechannel\/store$/,
];

// ───────────────────────── tipos ─────────────────────────
export interface BradescoConfig {
  user: string;
  pass: string;
  /** Opcional: sobrescreve a descoberta automática do client_secret (que vem do bundle público do portal). */
  clientSecret?: string;
  capsolverKey: string;
  storeCode: number;
  uf: string;
  proxy?: string;
  timeoutMs?: number;
  /** Arquivo (chmod 600, fora do repo) onde o refresh_token é guardado entre execuções; "" desliga. */
  stateFile?: string;
}

export function bradescoConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BradescoConfig {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`Variável de ambiente ${k} não definida.`);
    return v;
  };
  const storeCode = Number(env.BRADESCO_STORE_CODE || "60331");
  if (!Number.isFinite(storeCode)) throw new Error("BRADESCO_STORE_CODE inválido.");
  return {
    user: need("BRADESCO_USER"),
    pass: need("BRADESCO_PASS"),
    clientSecret: env.BRADESCO_CLIENT_SECRET || undefined,
    capsolverKey: need("CAPSOLVER_API_KEY"),
    storeCode,
    uf: env.BRADESCO_UF || "SP",
    proxy: env.BRADESCO_PROXY || undefined,
    stateFile: env.BRADESCO_STATE_FILE ?? join(homedir(), ".config", "simulador_mcp", "bradesco_session.json"),
  };
}

export class BradescoError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "BradescoError";
  }
}

export interface BradescoSimulateInput {
  cpf: string;
  phone: string;
  birthDate: string; // DD/MM/AAAA
  plate: string;
  modelYear: string;
  price: number;
  downPayment: number;
  uf?: string;
  /** Tempo máximo esperando o resultado da análise (ms). Padrão 45 s. */
  pollTimeoutMs?: number;
}

export interface BradescoAnalysis {
  resposta: string; // APROVADO | REJEITADO | ...
  entradaMinima?: number;
  valorEntradaSugerido?: number;
  prazoMaximo?: number;
  valorMaximoParcelaRegular?: number;
  valorMaximoParcelaVariavel?: number;
  score?: number;
  raw: Json;
}

export interface BradescoSimulationOutput {
  store: { code: number; name?: string; rating?: string };
  vehicle: { plate: string; brand?: string; model?: string; version?: string; fipeCode?: string; fipeValue?: number };
  /** pre-check = parou na elegibilidade; analisado = análise de crédito concluída; timeout = sem resposta a tempo */
  stage: "pre-check" | "analisado" | "timeout";
  elegivel: boolean;
  uuid?: string;
  analysis?: BradescoAnalysis;
  preCheck?: Json;
  warnings: string[];
}

interface CallOpts {
  method?: "GET" | "POST";
  body?: Json;
  /** "pre" = TOKEN_PRE_LOGIN, "access" = ACCESS_TOKEN, "none" = sem Authorization */
  auth?: "pre" | "access" | "none";
  headers?: Record<string, string>;
}

interface Reply {
  status: number;
  ok: boolean;
  data: any;
  url: string;
}

// ───────────────────────── auxiliares ─────────────────────────
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function detail(data: any): string {
  if (data == null) return "sem corpo";
  if (typeof data === "string") return data.slice(0, 300);
  const m = data.message ?? data.error_description ?? data.mensagem ?? data.error ?? data.detail;
  return typeof m === "string" ? m.slice(0, 300) : JSON.stringify(data).slice(0, 300);
}

function isoBirth(br: string): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(br);
  if (!m) throw new BradescoError(`Data de nascimento inválida (use DD/MM/AAAA): ${br}`);
  return `${m[3]}-${m[2]}-${m[1]}`;
}

const cap = (s?: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "");

/** Resolve reCAPTCHA v3 via browser Playwright (token gerado com o IP local — passa validação server-side do Bradesco). */
async function ensureChromeCdp(cdpUrl: string, port: number): Promise<void> {
  try {
    const r = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) return;
  } catch {
    /* abrir Chrome */
  }
  const script = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/chrome_cdp.sh");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("bash", [script, String(port), "chrome-bradesco"], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`chrome_cdp.sh exit ${code}`))));
  });
}

/** Sessão do browser: Chrome real via CDP (padrão; BRADESCO_USE_CHROME=0 desliga) com fallback para o Chromium do Playwright. */
async function openCaptchaSession(proxy?: string) {
  if (process.env.BRADESCO_USE_CHROME !== "0") {
    const port = Number(process.env.BRADESCO_CDP_PORT ?? 9223);
    const cdpUrl = process.env.BRADESCO_CDP_URL ?? `http://127.0.0.1:${port}`;
    try {
      try {
        await ensureChromeCdp(cdpUrl, port);
        return { sess: await launchSession({ cdpUrl, timeoutMs: 60_000 }), real: true };
      } catch (first) {
        // Chrome da porta travado/zumbi: derruba só o desta porta (perfil chrome-bradesco) e sobe de novo, uma vez.
        console.error(`[bradesco] Chrome real falhou (${(first as Error).message}); reiniciando a instância da porta ${port}`);
        await new Promise<void>((resolve) => {
          const k = spawn("pkill", ["-f", `remote-debugging-port=${port}`], { stdio: "ignore" });
          k.on("exit", () => resolve());
          k.on("error", () => resolve());
        });
        await sleep(2000);
        await ensureChromeCdp(cdpUrl, port);
        return { sess: await launchSession({ cdpUrl, timeoutMs: 60_000 }), real: true };
      }
    } catch (e) {
      console.error(`[bradesco] Chrome real indisponível (${(e as Error).message}); usando Chromium headless`);
    }
  }
  return { sess: await launchSession({ headless: true, proxy }), real: false };
}

async function solveRecaptchaV3Browser(proxy?: string): Promise<{ token: string; userAgent: string }> {
  const { sess, real } = await openCaptchaSession(proxy);
  try {
    const page = sess.page;
    let reloadToken = "";
    page.on('response', async res => {
      if (res.url().includes('recaptcha') && (res.url().includes('/reload') || res.url().includes('/anchor'))) {
        const body = await res.text().catch(() => "");
        const m = body.match(/"rresp","([^"]+)"/);
        if (m && m[1].length > 100) reloadToken = m[1];
      }
    });
    await page.goto(LOGIN_PAGE, { waitUntil: "domcontentloaded", timeout: 30000 });
    // Comportamento humano antes do token: reCAPTCHA v3 pontua mouse/rolagem/tempo na página.
    await humanBrowse(page, 3500 + Math.random() * 3000);
    // Executar grecaptcha.execute no browser
    const token = await page.evaluate(async (key) => {
      const w = window as any;
      if (!w.grecaptcha) return "";
      return new Promise<string>(resolve => {
        w.grecaptcha.ready(async () => {
          try { resolve(await w.grecaptcha.execute(key, { action: "login" })); }
          catch { resolve(""); }
        });
        setTimeout(() => resolve(""), 15000);
      });
    }, CAPTCHA_SITEKEY);
    const finalToken = token || reloadToken;
    if (!finalToken) throw new BradescoError("Não foi possível obter token reCAPTCHA via browser");
    // Com Chrome real o UA precisa ser o do próprio navegador (o token é atrelado a ele).
    const userAgent = real ? await page.evaluate(() => navigator.userAgent) : UA;
    return { token: finalToken, userAgent };
  } finally {
    await sess.close();
  }
}

async function solveRecaptchaV3(apiKey: string, timeoutMs = 90_000): Promise<{ token: string; userAgent?: string }> {
  const post = async (path: string, body: Json): Promise<Json> => {
    const res = await plainFetch(
      `https://api.capsolver.com/${path}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientKey: apiKey, ...body }) },
      { timeoutMs: 30_000 },
    );
    return (await res.json()) as Json;
  };
  const created = await post("createTask", {
    task: { type: process.env.BRADESCO_CAPTCHA_TASK || "ReCaptchaV3TaskProxyLess", websiteURL: LOGIN_PAGE, websiteKey: CAPTCHA_SITEKEY, pageAction: "login" },
  });
  if (created.errorId || !created.taskId) {
    throw new BradescoError(`CapSolver recusou a tarefa: ${created.errorCode ?? created.errorDescription ?? "erro desconhecido"}`);
  }
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    await sleep(2500);
    const r = await post("getTaskResult", { taskId: created.taskId });
    if (r.errorId) throw new BradescoError(`CapSolver falhou: ${r.errorCode ?? r.errorDescription ?? "erro"}`);
    if (r.status === "ready") {
      const token = r.solution?.gRecaptchaResponse ?? r.solution?.token;
      if (!token) throw new BradescoError("CapSolver não devolveu token de reCAPTCHA.");
      return { token: token as string, userAgent: r.solution?.userAgent as string | undefined };
    }
  }
  throw new BradescoError("CapSolver: tempo esgotado resolvendo o reCAPTCHA.");
}

// ───────────────────────── cliente ─────────────────────────
export class BradescoClient {
  private readonly http: HttpSession;
  private readonly cipher = new BradescoCipher();
  private preToken?: string;
  private token?: string;
  private refreshToken?: string;
  private accessExp = 0;
  private accessTtlMs = 0;
  private userCode?: string;
  private renewing?: Promise<void>;
  private keepAlive?: NodeJS.Timeout;
  private lastVia?: "refresh" | "login" | "refresh-falhou";
  private lastCaptchaAttempts?: number;

  constructor(private readonly cfg: BradescoConfig) {
    this.http = new HttpSession({ proxy: cfg.proxy, timeoutMs: cfg.timeoutMs ?? 30_000 });
  }

  // ---- sessão ----
  async ensureSession(): Promise<void> {
    const margin = Math.min(5 * 60_000, this.accessTtlMs * 0.2);
    if (!this.token || !this.cipher.ready || this.accessExp - Date.now() < margin) await this.renew();
  }

  sessionInfo(): { logged: boolean; expiresInSec: number; via?: "refresh" | "login" | "refresh-falhou"; captchaTentativas?: number } {
    return {
      logged: !!this.token,
      expiresInSec: Math.max(0, Math.round((this.accessExp - Date.now()) / 1000)),
      via: this.lastVia,
      captchaTentativas: this.lastCaptchaAttempts,
    };
  }

  private renew(): Promise<void> {
    this.renewing ??= (async () => {
      try {
        let ok = false;
        let via: "refresh" | "login" | "refresh-falhou" = "login";
        this.lastCaptchaAttempts = 0;
        this.refreshToken ??= this.loadState();
        if (this.refreshToken) {
          if (!this.cipher.ready) await this.handshake();
          let r = await this.tryRefresh();
          // falha transitória (rede/timeout): tenta de novo antes de gastar captcha
          if (r === "transient") {
            await new Promise((res) => setTimeout(res, 1500));
            r = await this.tryRefresh();
          }
          ok = r === "ok";
          if (!ok) via = "refresh-falhou";
        }
        if (!ok) await this.loginComRetentativas();
        else via = "refresh";
        this.lastVia = via;
        await this.validateLogin();
        this.startKeepAlive();
      } finally {
        this.renewing = undefined;
      }
    })();
    return this.renewing;
  }

  /** Guarda só o refresh_token (offline_access, longa duração) para evitar o captcha a cada partida. */
  private saveState(refreshExpiresInSec: number): void {
    const f = this.cfg.stateFile;
    if (!f || !this.refreshToken) return;
    try {
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      writeFileSync(f, JSON.stringify({ refreshToken: this.refreshToken, savedAt: Date.now(), refreshExpiresInSec }), { mode: 0o600 });
      chmodSync(f, 0o600);
    } catch {
      /* sem persistência: o login completo acontece na próxima partida */
    }
  }

  private loadState(): string | undefined {
    const f = this.cfg.stateFile;
    if (!f) return undefined;
    try {
      const j = JSON.parse(readFileSync(f, "utf8")) as { refreshToken?: string };
      return j.refreshToken || undefined;
    } catch {
      return undefined;
    }
  }

  /** Renova o access token em segundo plano, sem captcha, para manter o refresh_token vivo em servidores de longa duração. */
  startKeepAlive(everyMs = 10 * 60_000): void {
    if (this.keepAlive) return;
    this.keepAlive = setInterval(() => {
      // só refresh (sem captcha/CapSolver): se o refresh_token morreu, o próximo uso faz o login completo
      if (this.renewing || !this.refreshToken || !this.cipher.ready) return;
      this.renewing = this.tryRefresh()
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.renewing = undefined;
        });
    }, everyMs);
    this.keepAlive.unref();
  }

  private async handshake(): Promise<void> {
    this.cipher.reset();
    const { body, state } = this.cipher.startHandshake();
    const res = await this.http.raw(`${API}/sign`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/plain, */*", origin: BASE, referer: LOGIN_PAGE },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(`${API}/sign`, res.status);
    let parsed: Json = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      /* corpo não-JSON tratado abaixo */
    }
    if (!res.ok || typeof parsed.data !== "string") throw new BradescoError(`Handshake /sign falhou (HTTP ${res.status}): ${detail(parsed)}`, res.status);
    this.cipher.finishHandshake(state, parsed.data);
  }

  private storeTokens(r: Json): void {
    if (!r.access_token) throw new BradescoError("Resposta de token sem access_token.");
    this.token = r.access_token;
    if (r.refresh_token) {
      this.refreshToken = r.refresh_token;
      this.saveState(Number(r.refresh_expires_in ?? 0));
    }
    this.accessTtlMs = Number(r.expires_in ?? 1200) * 1000;
    this.accessExp = Date.now() + this.accessTtlMs;
  }

  private async tokenRequest(form: Record<string, string>, auth: CallOpts["auth"]): Promise<Json> {
    const r = await this.send(TOKEN_URL, { method: "POST", body: form, auth });
    if (!r.ok) throw new BradescoError(`Token recusado (HTTP ${r.status}): ${detail(r.data)}`, r.status);
    return r.data as Json;
  }

  /** "ok": renovado; "invalid": o portal recusou o refresh_token (descartado); "transient": falha de rede, o token é mantido. */
  private async tryRefresh(): Promise<"ok" | "invalid" | "transient"> {
    try {
      const r = await this.tokenRequest(
        { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: this.refreshToken!, scope: REFRESH_SCOPE },
        this.token ? "access" : "none",
      );
      this.storeTokens(r);
      return "ok";
    } catch (e) {
      if (e instanceof WafBlockedError) throw e;
      if (e instanceof BradescoError && e.status !== undefined && e.status >= 400 && e.status < 500) {
        this.refreshToken = undefined;
        return "invalid";
      }
      return "transient";
    }
  }

  /** Autônomo: nunca desiste na 1ª. Até 4 logins completos (Chrome humanizado → CapSolver), com espera crescente. */
  private async loginComRetentativas(): Promise<void> {
    const max = Number(process.env.BRADESCO_LOGIN_TENTATIVAS ?? 4);
    let last: unknown;
    for (let i = 1; i <= max; i++) {
      try {
        await this.login();
        return;
      } catch (e) {
        last = e;
        console.error(`[bradesco] login ${i}/${max} falhou: ${(e as Error).message}`);
        if (i < max) await sleep(Math.round((8_000 * i + Math.random() * 6_000)));
      }
    }
    throw new BradescoError(`Login no Bradesco falhou após ${max} tentativas humanizadas: ${(last as Error)?.message ?? last}`);
  }

  private async login(): Promise<void> {
    this.token = this.refreshToken = this.preToken = undefined;
    this.accessExp = 0;

    // 2) Resolver reCAPTCHA ANTES do handshake — token válido por ~2min, preToken por ~30s
    //    Browser Playwright usa IP local → passa validação server-side do Bradesco
    let browserCaptchaToken: { token: string; userAgent: string } | undefined;
    try {
      browserCaptchaToken = await solveRecaptchaV3Browser(this.cfg.proxy);
    } catch {
      // fallback para CapSolver abaixo
    }

    await this.handshake();

    // 1) token pré-login (client credentials)
    const pre = await this.tokenRequest(
      { grant_type: "client_credentials", client_id: CC_CLIENT_ID, client_secret: this.clientSecret() },
      "none",
    );
    if (!pre.access_token) throw new BradescoError("Token pré-login ausente.");
    this.preToken = pre.access_token as string;

    const xClientIp = await this.publicIp();
    let lastErr = "";
    let accepted = false;

    // Tentativa 1: browser Playwright (token gerado com IP local — passa validação server-side)
    if (browserCaptchaToken) {
      this.lastCaptchaAttempts = 1;
      const v = await this.send(`${API}/login/captcha/validate`, {
        method: "POST",
        auth: "pre",
        headers: { "user-agent": browserCaptchaToken.userAgent, "x-client-ip": xClientIp },
        body: { token: browserCaptchaToken.token, siteKey: CAPTCHA_SITEKEY, expectedAction: "login", userAgent: browserCaptchaToken.userAgent, xClientIp },
      });
      if (v.ok && v.data?.validIntegration === "SUCCESS") accepted = true;
      else lastErr = `browser: HTTP ${v.status}: ${detail(v.data)}`;
    }

    // Fallback: CapSolver (até 10 tentativas)
    if (!accepted) {
      for (let attempt = 1; attempt <= 10 && !accepted; attempt++) {
        this.lastCaptchaAttempts = attempt + 1;
        const solved = await solveRecaptchaV3(this.cfg.capsolverKey);
        const captchaUA = solved.userAgent || UA;
        const v = await this.send(`${API}/login/captcha/validate`, {
          method: "POST",
          auth: "pre",
          headers: { "user-agent": captchaUA, "x-client-ip": xClientIp },
          body: { token: solved.token, siteKey: CAPTCHA_SITEKEY, expectedAction: "login", userAgent: captchaUA, xClientIp },
        });
        if (v.ok && v.data?.validIntegration === "SUCCESS") accepted = true;
        else lastErr = `capsolver: HTTP ${v.status}: ${detail(v.data)}`;
      }
    }
    if (!accepted) throw new BradescoError(`reCAPTCHA não aceito pelo portal após tentativas (${lastErr})`);

    // 3) senha
    const t = await this.tokenRequest(
      { grant_type: "password", client_id: CLIENT_ID, username: this.cfg.user, password: this.cfg.pass },
      "pre",
    );
    this.storeTokens(t);
  }

  /** O client_secret do cliente `grant-client-credentials` vem do cofre (BRADESCO_CLIENT_SECRET); não há descoberta automática (bundle ofuscado). */
  private clientSecret(): string {
    if (!this.cfg.clientSecret) {
      throw new BradescoError("BRADESCO_CLIENT_SECRET é obrigatório (defina no credenciais.env).");
    }
    return this.cfg.clientSecret;
  }

  private async publicIp(): Promise<string> {
    try {
      const res = await plainFetch("https://api.ipify.org?format=json", {}, { proxy: this.cfg.proxy, timeoutMs: 10_000 });
      const j = (await res.json()) as { ip?: string };
      return j.ip ?? "";
    } catch {
      return "";
    }
  }

  private async validateLogin(): Promise<void> {
    const r = await this.send(`${API}/login/clients/login/validation`, { method: "POST", body: {}, auth: "access" });
    if (!r.ok || (r.data?.status && r.data.status !== "VALID")) {
      throw new BradescoError(`Validação de login falhou (HTTP ${r.status}): ${detail(r.data)}`, r.status);
    }
    this.userCode = r.data?.userCode;
  }

  // ---- transporte (cifrado) ----
  private async send(url: string, o: CallOpts = {}): Promise<Reply> {
    const path = new URL(url).pathname.replace(/^\/cipherasymloj/, "");
    if (!ALLOWED.some((re) => re.test(path))) throw new BradescoError(`Caminho fora do escopo de simulação: ${path}`);

    const method = o.method ?? "POST";
    const ctx: RequestContext = this.cipher.newContext();
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "content-type": "application/json",
      origin: BASE,
      referer: `${BASE}/originacaolojista/`,
      ...(o.headers ?? {}),
    };
    const bearer = o.auth === "none" ? undefined : o.auth === "pre" ? this.preToken : (this.token ?? this.preToken);
    if (bearer) headers.authorization = `Bearer ${bearer}`;

    let target = url;
    let body: string | undefined;
    if (method === "GET") {
      headers["x-content"] = this.cipher.xContent(ctx);
      if (o.body && Object.keys(o.body).length) target = `${url}?enc=${encodeURIComponent(this.cipher.enc(o.body, ctx))}`;
    } else {
      body = JSON.stringify({ enc: this.cipher.enc(o.body ?? {}, ctx) });
    }

    const res = await this.http.raw(target, { method, headers, body });
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(url, res.status);

    let data: any = text;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      /* mantém texto */
    }
    const enc = data?.enc ?? data?.error?.enc;
    if (typeof enc === "string") {
      try {
        data = this.cipher.decrypt(enc, ctx);
      } catch (e) {
        if (res.ok) throw e;
      }
    }
    return { status: res.status, ok: res.ok, data, url };
  }

  /** Chamada autenticada: renova a sessão se preciso e tenta de novo uma vez em 401/403 (exceto WAF). */
  private async call(path: string, o: CallOpts = {}): Promise<any> {
    await this.ensureSession();
    const url = `${API}${path}`;
    const attempt = async (): Promise<Reply> => this.send(url, { auth: "access", ...o });
    let r: Reply;
    try {
      r = await attempt();
    } catch (e) {
      if (!(e instanceof CipherError)) throw e;
      this.cipher.reset();
      await this.renew();
      r = await attempt();
    }
    if (r.status === 401 || r.status === 403) {
      this.token = undefined;
      await this.renew();
      r = await attempt();
    }
    if (!r.ok) throw new BradescoError(`${path} → HTTP ${r.status}: ${detail(r.data)}`, r.status);
    return r.data;
  }

  // ---- painel de propostas (somente leitura; não consulta CPF) ----
  /** Etapas do painel (id, nome, total) — usadas como filtro `status` em listProposals. */
  async proposalStages(): Promise<{ id: number; name: string; total: number }[]> {
    const r: Json = await this.call("/merchant-panel/proposals/stagechannel/store", { body: { storeCode: String(this.cfg.storeCode) } });
    return ((r?.stageChannels ?? []) as Json[]).map((s) => ({ id: s.id, name: s.name, total: s.totalProposals }));
  }

  /**
   * Lista propostas já feitas. Contrato verificado em captura real do portal:
   * POST /merchant-panel/proposals/custom-paged — página 0-based, perPage 5 ou 9, storeCode como string.
   * O portal não tem filtro por data (só `period`, um id de domínio); `de`/`ate` (AAAA-MM-DD) são aplicados aqui,
   * percorrendo as páginas (ordem decrescente de data) até passar de `de`, no máximo MAX_PAGES.
   * A saída NÃO inclui o documento do cliente.
   */
  async listProposals(
    o: { search?: string; status?: number[]; page?: number; perPage?: number; from?: string; to?: string } = {},
  ): Promise<{ page: number; totalPages: number; totalElements: number; filtradoPorData: boolean; truncado: boolean; content: Json[] }> {
    const MAX_PAGES = 30;
    const perPage = o.perPage && o.perPage <= 5 ? 5 : 9;
    const fetchPage = async (page: number): Promise<Json> =>
      this.call("/merchant-panel/proposals/custom-paged", {
        body: { status: o.status ?? [], action: null, period: null, search: o.search?.trim() || null, page, storeCode: String(this.cfg.storeCode), perPage },
      });
    const clean = (p: Json): Json => {
      const { clientDocument: _omit, ...rest } = p; // sem CPF/CNPJ do cliente
      return rest;
    };

    if (!o.from && !o.to) {
      const page = Math.max(0, (o.page ?? 1) - 1);
      const r = await fetchPage(page);
      return { page: page + 1, totalPages: r?.pageCount ?? 0, totalElements: r?.itemCount ?? 0, filtradoPorData: false, truncado: false, content: ((r?.resultList ?? []) as Json[]).map(clean) };
    }

    const inRange = (d?: string) => !!d && (!o.from || d >= o.from) && (!o.to || d <= o.to);
    const out: Json[] = [];
    let totalPages = 0;
    let truncado = false;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) {
        truncado = true;
        break;
      }
      const r = await fetchPage(page);
      totalPages = r?.pageCount ?? 0;
      const rows = (r?.resultList ?? []) as Json[];
      out.push(...rows.filter((p) => inRange(p.proposalDate)).map(clean));
      const oldest = rows.length ? rows[rows.length - 1].proposalDate : undefined;
      if (!rows.length || page + 1 >= totalPages || (o.from && oldest && oldest < o.from)) break;
    }
    return { page: 1, totalPages, totalElements: out.length, filtradoPorData: true, truncado, content: out };
  }

  // ---- simulação ----
  async simulate(input: BradescoSimulateInput): Promise<BradescoSimulationOutput> {
    const warnings: string[] = [];
    const uf = input.uf ?? this.cfg.uf;
    const storeCode = this.cfg.storeCode;
    const plate = input.plate.toUpperCase();
    await this.ensureSession();

    const store: Json = await this.call("/simulation/loja", { body: { codigoLoja: String(storeCode) } });
    const outStore = { code: storeCode, name: store.nomeFilial as string | undefined, rating: store.rating as string | undefined };

    // consultas de contexto do app (sem CPF); falhas aqui não impedem a simulação
    if (this.userCode) await this.call("/login/perfis/usuario", { body: { userCode: this.userCode } }).catch(() => warnings.push("perfis do usuário indisponíveis"));
    await this.call("/simulation/productFraming", {
      body: {
        cdProduto: "AUTO",
        tpPessoa: "PF",
        cdProdutoParam: [
          "preanalysis.taxi.flag",
          "preanalysis.adapted.vehicle",
          "product.group.secured.loan",
          "formalization.fg.busca.placa",
          "preanalysis.0km.vehicle.age",
          "preanalysis.max.vehicle.age",
          "toggle.product.matriz.param",
        ],
      },
    }).catch(() => warnings.push("enquadramento de produto indisponível"));

    // cliente
    // 404 aqui = CPF sem proposta existente (comportamento normal do portal), não falha.
    const cpfRes: Json =
      (await this.call("/pre-analysis/api/v1/proposal/cpf", {
        body: { document: input.cpf, codeStore: storeCode, codePage: 1, productGroupCode: "FIN" },
      }).catch((e) => {
        if (e instanceof BradescoError && e.status === 404) return undefined;
        throw e;
      })) ?? {};
    const initial: Json = cpfRes.initialData ?? cpfRes;
    await this.call("/simulation/validate/contactblocklist", { body: { tipo: "T", descricao: input.phone } });
    await this.call("/formalization/proposal/validate-duplicates", {
      body: { tipo: "T", descricao: input.phone, etapa: "simulacao", fgContinuar: "N", proposalId: null, cpf: input.cpf, cdLoja: String(storeCode) },
    });
    const check: Json = await this.call("/pre-analysis/api/v1/pre-analysis/check", {
      body: {
        cpf: input.cpf,
        nrLoja: storeCode,
        fgPcdIof: "N",
        fgCnh: "S",
        cellphone: input.phone,
        idProposta: null,
        dtNascimento: null,
        isNewSimulation: true,
      },
    });

    // veículo
    const plateRes: Json = await this.call("/pre-analysis/api/v1/plate-search", {
      body: { uf, placa: plate, loja: String(storeCode) },
    });
    const vd: Json = (Array.isArray(plateRes) ? plateRes[0] : (plateRes.vehicleData ?? plateRes)) ?? {};
    const fipeValue = Number(vd.valorCotacao ?? vd.valor) || undefined;
    const outVehicle = { plate, brand: vd.marca, model: vd.modelo, version: vd.versao, fipeCode: vd.codFipe, fipeValue };

    if (check.elegivel === false) {
      return { store: outStore, vehicle: outVehicle, stage: "pre-check", elegivel: false, preCheck: check, warnings };
    }

    let brandId: number | null = null;
    if (vd.idModelo != null || vd.modelId != null) {
      try {
        const b: Json = await this.call(`/simulation/proposal/vehicle-brand/${encodeURIComponent(String(vd.idModelo ?? vd.modelId))}`, { method: "GET" });
        brandId = b.id ?? vd.idMarca ?? null;
      } catch {
        warnings.push("marca do veículo não resolvida (seguiu sem brandId)");
      }
    }

    // análise de crédito (assíncrona)
    const years = String(input.modelYear).split("/");
    const yearModel = years[0];
    const fabYear = years[1] ?? vd.nuAnoFabricacao;
    const fuel = cap(vd.combustivel);
    const birth = initial.clientDataDeNascimento ? isoBirth(initial.clientDataDeNascimento) : (check.birthDate ?? isoBirth(input.birthDate));
    const quoted = fipeValue ?? input.price;
    const ipDevice = await this.publicIp();
    const entry = input.downPayment;
    const cd = (store.produto?.[0]?.complementData ?? {}) as Json;
    const body: Json = {
      acceptTermsConditions: true,
      acceptSCRAuthorization: true,
      cpfCnpj: initial.numeroDocumento ?? input.cpf,
      hierarquiaComercial: {
        codLoja: store.codigoParceiroNegocio,
        codOperador: store.codOperador,
        codPromotor: store.codPromotor,
        cpfAgente: store.cpfAgente,
        nomeDoAgente: store.nomeDoAgente,
        cpfVendedor: store.cpfVendedor,
        nomeDoVendedor: store.nomeDoVendedor,
        codFilial: store.codigoFilial,
        codPosto: store.codPosto,
        cdProduto: "AUTO",
      },
      dadosVeiculo: {
        chassi: vd.chassi,
        chassiTratado: vd.chassiTratado,
        origem: vd.origem,
        regiao: vd.regiao,
        pais: vd.pais,
        categoria: vd.categoria,
        marca: vd.marca,
        modelo: vd.modelo,
        versao: vd.versao,
        anoModelo: yearModel,
        tipoCarroceria: vd.tipoCarroceria,
        motor: vd.motor,
        cdCombustivel: vd.cdCombustivel,
        combustivel: fuel,
        localfabricacao: vd.localfabricacao,
        qtdPax: vd.qtdPax,
        cilindradas: vd.cilindradas,
        precificador:
          vd.codFipe || fipeValue
            ? [{ precificador: "Fipe", codigo: vd.codFipe, marca: vd.marca, modelo: vd.modelo, versao: vd.versao, combustivel: fuel, valor: fipeValue }]
            : null,
        dsPlaca: vd.dsPlaca ?? plate,
        nuMotor: vd.nuMotor,
        nuQtdPax: vd.nuQtdPax,
        nuCilindradas: vd.nuCilindradas,
        nuAnoFabricacao: fabYear,
        codMolicar: vd.codMolicar,
      },
      dadosAdicionais: { valor: input.price, entrada: entry, taxista: "N", motoristaApp: "N" },
      summaryRequest: {
        costumer: {
          gender: initial.gender ?? check.gender,
          personType: "PF",
          birthDate: birth,
          taxDocumentNumber: initial.numeroDocumento ?? input.cpf,
          telephoneNumber: initial.celular ?? input.phone,
          rating: store.rating,
          hasDriveLicense: initial.flagPossuiCNH === false ? "N" : "S",
          isTaxiDriver: "N",
        },
        vehicle: {
          flag0Km: "N",
          typeId: 1,
          type: "VEÍCULOS LEVES",
          brandId,
          brand: vd.marca,
          modelId: vd.idModelo ?? vd.modelId,
          model: vd.modelo,
          plateNumber: plate,
          yearModel,
          fuelModel: fuel,
          yearFuelModelId: yearModel,
          licensingLocation: uf,
          price: quoted,
          fipeCode: vd.codFipe,
          isAdaptedVehicle: "N",
          yearFuelAtribId: vd.idAnoCombustAtrib ?? vd.yearFuelAtribId,
          yearFuelId: vd.idAnoCombust ?? vd.yearFuelId,
          stateLicenseId: uf,
          fgWithoutCnh: "N",
          flagTaxi: "N",
          fgDriverApp: "N",
        },
        vehicleDetails: {
          codigoFipe: vd.codFipe,
          placa: plate,
          chassi: vd.chassi,
          marca: vd.marca,
          modelo: vd.modelo,
          anoModelo: yearModel,
          versao: vd.versao,
          combustivel: fuel,
          categoria: vd.categoria,
          tipoCarroceria: vd.tipoCarroceria,
          valor: fipeValue,
        },
        preAnalysisInputValue: entry,
        maximumAmountToFinance: String(input.price - entry),
        deviceInfo: {
          etapa: "Aceite termos de uso e privacidade",
          canal: "Lojista",
          ipDevice,
          sistemaOperacional: "Mac OS",
          marca: "Chrome",
          modelo: "158.0.0.0",
        },
        produto: { complementData: { maxFinancedValue: cd.maxFinancedValue, minFinancedValue: cd.minFinancedValue } },
        overpricingValue: 0,
        vehicleShellWarrantAdjusted: input.price,
      },
    };

    const started: Json = await this.call("/pre-analysis/api/v1/pre-analysis-finish-async", { body });
    const uuid = started.uuid as string | undefined;
    if (!uuid) throw new BradescoError(`Análise não iniciada: ${detail(started)}`);

    const deadline = Date.now() + (input.pollTimeoutMs ?? 45_000);
    while (Date.now() < deadline) {
      const r: Json = await this.call("/pre-analysis/api/v1/pre-analysis-finish-async/callback", { body: { uuid } });
      const rc = r?.respostaCredito;
      if (rc && typeof rc === "object" && Object.keys(rc).length) {
        const f: Json = rc.respostaFinanciamento ?? {};
        return {
          store: outStore,
          vehicle: outVehicle,
          stage: "analisado",
          elegivel: true,
          uuid,
          preCheck: check,
          warnings,
          analysis: {
            resposta: String(f.respostaAnalise ?? "").toUpperCase(),
            entradaMinima: f.entradaMinima,
            valorEntradaSugerido: f.valorEntradaSugerido,
            prazoMaximo: f.prazoMaximoRegularCalculado,
            valorMaximoParcelaRegular: f.valorMaximoParcelaRegular,
            valorMaximoParcelaVariavel: f.valorMaximoParcelaVariavel,
            score: f.totalScoreCalculado,
            raw: rc,
          },
        };
      }
      await sleep(1000);
    }
    return { store: outStore, vehicle: outVehicle, stage: "timeout", elegivel: true, uuid, preCheck: check, warnings };
  }
}

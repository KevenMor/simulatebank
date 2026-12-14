/**
 * Helpers Playwright compartilhados entre portais.
 * Sem estado global — cada portal cria seu próprio browser/context.
 *
 * Stealth: playwright-extra + puppeteer-extra-plugin-stealth ativado por padrão no Chromium.
 * Mascara navigator.webdriver, plugins, canvas fingerprint, etc.
 * Para portais com anti-bot agressivo (Itaú Charon, BV Akamai) combinar com proxy residencial:
 *   PORTAL_PROXY=http://user:pass@proxy.residencial.com:porta
 * Em VPS: configurar *_PROXY no credenciais.env apontando para proxy residencial BR.
 */
import { firefox, type Browser, type BrowserContext, type Page } from "playwright";
import { chromium as chromiumExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { plainFetch } from "./http.ts";

// Registrar stealth uma única vez no módulo
chromiumExtra.use(StealthPlugin());

export interface PlaywrightConfig {
  headless?: boolean;
  proxy?: string;
  timeoutMs?: number;
  capsolverKey?: string;
  /** Argumentos extras para o chromium.launch() — ex: ["--disable-http2"] */
  extraArgs?: string[];
  /** Usar Firefox em vez de Chromium — útil para contornar bloqueios Akamai TLS */
  useFirefox?: boolean;
  /** Desativar stealth (raro — apenas para portais que detectam o próprio stealth) */
  noStealth?: boolean;
  /** Usar Chrome/Edge instalado no sistema via channel — fingerprint real, burla Akamai */
  channel?: "chrome" | "msedge";
  /**
   * Conecta a um Chrome real já aberto com --remote-debugging-port (ex.: "http://127.0.0.1:9222").
   * Usado quando o antifraude do portal detecta o Chromium lançado pelo Playwright (Itaú Charon).
   * O browser NÃO é fechado no close(): só a aba criada é fechada.
   */
  cdpUrl?: string;
}

export interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

/**
 * Lança browser com stealth ativo por padrão (Chromium) ou Firefox.
 * Proxy: passar cfg.proxy como "http://user:pass@host:porta" ou "socks5://host:porta".
 * Em VPS sem display: headless é true por padrão — não alterar para false em produção.
 */
export async function launchSession(cfg: PlaywrightConfig = {}): Promise<BrowserSession> {
  const proxyOpts = cfg.proxy ? { server: cfg.proxy } : undefined;

  if (cfg.cdpUrl) {
    const { chromium } = await import("playwright");
    let cdpBrowser: Browser;
    try {
      cdpBrowser = await chromium.connectOverCDP(cfg.cdpUrl, { timeout: 10_000 });
    } catch (e) {
      throw new Error(
        `Não foi possível conectar ao Chrome em ${cfg.cdpUrl}. Abra-o antes com scripts/chrome_cdp.sh (${(e as Error).message})`,
      );
    }
    // Reaproveita o contexto padrão do Chrome real (perfil, cookies e fingerprint genuínos).
    const ctx = cdpBrowser.contexts()[0] ?? (await cdpBrowser.newContext());
    ctx.setDefaultTimeout(cfg.timeoutMs ?? 45_000);
    const tab = await ctx.newPage();
    return {
      browser: cdpBrowser,
      context: ctx,
      page: tab,
      async close() {
        await tab.close().catch(() => {});
        await cdpBrowser.close().catch(() => {}); // em CDP, apenas desconecta; o Chrome continua aberto
      },
    };
  }

  let browser: Browser;
  if (cfg.useFirefox) {
    browser = await firefox.launch({ headless: cfg.headless !== false, proxy: proxyOpts });
  } else if (cfg.channel) {
    // Chrome/Edge instalado no sistema — fingerprint genuíno, burla Akamai Bot Manager
    const { chromium } = await import("playwright");
    browser = await chromium.launch({
      headless: cfg.headless !== false,
      channel: cfg.channel,
      proxy: proxyOpts,
      args: [...(cfg.extraArgs ?? []), "--no-sandbox"],
    });
  } else {
    // Chromium com stealth — mascara fingerprints de automação
    browser = await (chromiumExtra as any).launch({
      headless: cfg.headless !== false,
      proxy: proxyOpts,
      args: [
        ...(cfg.extraArgs ?? []),
        "--no-sandbox",
        "--disable-blink-features=AutomationControlled",
      ],
    });
  }

  const context = await browser.newContext({
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });
  context.setDefaultTimeout(cfg.timeoutMs ?? 45_000);
  const page = await context.newPage();
  return {
    browser,
    context,
    page,
    async close() {
      await browser.close();
    },
  };
}

/** Resolve reCAPTCHA v2 via CapSolver. Retorna o token g-recaptcha-response. */
export async function solveRecaptchaV2(siteKey: string, pageUrl: string, capsolverKey: string): Promise<string> {
  const createRes = await plainFetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: capsolverKey,
      task: {
        type: "ReCaptchaV2TaskProxyless",
        websiteURL: pageUrl,
        websiteKey: siteKey,
      },
    }),
  });
  const create = (await createRes.json()) as any;
  if (create.errorCode) throw new Error(`CapSolver createTask error: ${create.errorDescription}`);
  const taskId: string = create.taskId;

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const getRes = await plainFetch("https://api.capsolver.com/getTaskResult", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientKey: capsolverKey, taskId }),
    });
    const result = (await getRes.json()) as any;
    if (result.status === "ready") return result.solution.gRecaptchaResponse as string;
    if (result.errorCode) throw new Error(`CapSolver error: ${result.errorDescription}`);
  }
  throw new Error("CapSolver timeout: captcha não resolvido em 120s");
}

/** Resolve reCAPTCHA Enterprise Invisible via CapSolver. Retorna token. */
export async function solveRecaptchaEnterprise(siteKey: string, pageUrl: string, capsolverKey: string): Promise<string> {
  const createRes = await plainFetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: capsolverKey,
      task: {
        type: "ReCaptchaV2EnterpriseTaskProxyless",
        websiteURL: pageUrl,
        websiteKey: siteKey,
        isInvisible: true,
      },
    }),
  });
  const create = (await createRes.json()) as any;
  if (create.errorCode) throw new Error(`CapSolver Enterprise createTask error: ${create.errorDescription}`);
  const taskId: string = create.taskId;

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const getRes = await plainFetch("https://api.capsolver.com/getTaskResult", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientKey: capsolverKey, taskId }),
    });
    const result = (await getRes.json()) as any;
    if (result.status === "ready") return result.solution.gRecaptchaResponse as string;
    if (result.errorCode) throw new Error(`CapSolver Enterprise error: ${result.errorDescription}`);
  }
  throw new Error("CapSolver timeout: Enterprise invisible captcha não resolvido em 120s");
}

/**
 * Resolve reCAPTCHA v3 Enterprise via CapSolver.
 * Usar para portais com reCAPTCHA Enterprise v3 (badge visível, mas sem checkbox).
 * Ex: parceiro.bv.com.br (sitekey 6Ld0obss... usa v3 Enterprise proxyless).
 * Retorna token gRecaptchaResponse para injetar via execute() override.
 */
export async function solveRecaptchaV3Enterprise(
  siteKey: string,
  pageUrl: string,
  capsolverKey: string,
  pageAction = "login",
): Promise<string> {
  const createRes = await plainFetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: capsolverKey,
      task: {
        type: "ReCaptchaV3EnterpriseTaskProxyless",
        websiteURL: pageUrl,
        websiteKey: siteKey,
        pageAction,
        minScore: 0.5,
      },
    }),
  });
  const create = (await createRes.json()) as any;
  if (create.errorCode) throw new Error(`CapSolver V3 Enterprise createTask error: ${create.errorDescription}`);
  const taskId: string = create.taskId;

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const getRes = await plainFetch("https://api.capsolver.com/getTaskResult", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientKey: capsolverKey, taskId }),
    });
    const result = (await getRes.json()) as any;
    if (result.status === "ready") return result.solution.gRecaptchaResponse as string;
    if (result.errorCode) throw new Error(`CapSolver V3 Enterprise error: ${result.errorDescription}`);
  }
  throw new Error("CapSolver timeout: V3 Enterprise captcha não resolvido em 180s");
}

/** Preenche um campo monetário limpando o valor anterior e digitando dígitos como reais (padrão Pan/Daycoval). */
export async function fillMoneyReal(page: Page, selector: string, value: number): Promise<void> {
  const el = page.locator(selector).first();
  await el.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  // Para Pan/Daycoval: digitar inteiros diretamente como reais (máscara inverte)
  const digits = Math.round(value).toString();
  for (const ch of digits) {
    await page.keyboard.type(ch, { delay: 50 });
  }
}

/** Preenche campo monetário estilo centavos (Itaú/C6): digita centavos. */
export async function fillMoneyCents(page: Page, selector: string, value: number): Promise<void> {
  const el = page.locator(selector).first();
  await el.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  const cents = Math.round(value * 100).toString();
  for (const ch of cents) {
    await page.keyboard.type(ch, { delay: 50 });
  }
}

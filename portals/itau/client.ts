/**
 * Cliente Itaú Credline (credlineitau.com.br) — somente simulação via Playwright.
 * Auth: e-mail + senha (tela principal, às vezes em iframe).
 * Fluxo: login → Novo Simulador PF → CPF → placa/veículo → condições → coletar prazos/parcelas.
 * Escopo: apenas simulação. NÃO envia proposta.
 *
 * Arquitetura (reverse-engineered do bundle chunk-313):
 *   - SPA Angular servida de CloudFront/S3 (sem Cloudflare — falha anterior "bot detection" era renderização SPA)
 *   - Auth: Keycloak OAuth2 authorization_code flow em accounts-vehicle.itau.com.br
 *     + "Charon" (Caronte): anti-bot/encryption layer proprietário Itaú via apicd.cloud.itau.com.br
 *     + Respostas de API encriptadas no lado do cliente (não é REST puro navegável)
 *   - API finance: https://financeapi-vehicle.itau.com.br
 *   - MFE simulator: https://mfe-simulation-credline.cloud.itau.com.br
 *   - Implementação como HTTP puro é INVIÁVEL: Charon exige JS do browser para decrypt
 *   - Solução: Playwright com headed (não headless) ou proxy residencial
 *   - Credenciais: ITAU_USER / ITAU_PASS via credenciais.env
 *
 * ⚠️ Entrada mínima pode ser maior que a solicitada → deve ser ajustada ao mínimo do banco (não é recusa).
 * ⚠️ Prazos exibidos em cartões na tela de condições.
 * ⚠️ Valor de entrada: usar centavos (Ctrl+A limpar, digitar centavos).
 * ⚠️ SPA não renderiza em headless puro — `headless: false` ou proxy residencial obrigatório.
 *
 * Segurança: credenciais vêm de ITAU_USER, ITAU_PASS.
 */
import { launchSession, fillMoneyCents, type PlaywrightConfig } from "../../core/playwright_helper.ts";
import { round2 } from "../../core/types.ts";

const LOGIN_URL = "https://www.credlineitau.com.br/";
const SIMULATOR_URL = "https://www.credlineitau.com.br/new-simulator";

export interface ItauConfig {
  user: string;
  pass: string;
  proxy?: string;
  timeoutMs?: number;
}

export function itauConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ItauConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} não definida`); return v; };
  return {
    user: need("ITAU_USER"),
    pass: need("ITAU_PASS"),
    proxy: env.ITAU_PROXY || undefined,
    timeoutMs: env.ITAU_TIMEOUT_MS ? Number(env.ITAU_TIMEOUT_MS) : undefined,
  };
}

export interface ItauPrazo {
  prazo: number;
  parcela: number;
  taxaMes?: number;
}

export interface ItauSimulateOutput {
  status: "aprovado" | "recusado" | "resultado_desconhecido";
  motivo: string;
  valorFinanciado?: number;
  entradaMinima?: number;
  prazos: ItauPrazo[];
  warnings: string[];
}

export interface ItauSimulateInput {
  cpf: string;
  placa: string;
  anoModelo: string;
  preco: number;
  entrada: number;
  uf?: string;
}

export class ItauClient {
  private sessionCookies: string | null = null;
  private sessionExpires = 0;

  constructor(private readonly cfg: ItauConfig) {}

  private get playwrightCfg(): PlaywrightConfig {
    return { proxy: this.cfg.proxy, timeoutMs: this.cfg.timeoutMs };
  }

  sessionInfo() {
    return { logged: !!this.sessionCookies, expiresInSec: Math.max(0, Math.round((this.sessionExpires - Date.now()) / 1000)) };
  }

  async login(): Promise<void> {
    const sess = await launchSession(this.playwrightCfg);
    try {
      const page = sess.page;
      // Itaú Credline é SPA com Charon (anti-bot Itaú) + Keycloak OAuth2 em iframe.
      // headless: false necessário para renderizar SPA e satisfazer Charon.
      try {
        await page.goto(LOGIN_URL, { waitUntil: "networkidle", timeout: 40000 });
      } catch {
        await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(5000);
      }

      // Aguardar iframe Keycloak (accounts-vehicle.itau.com.br)
      await page.waitForSelector('iframe', { timeout: 20000 });
      await page.waitForTimeout(2000); // aguardar iframe carregar conteúdo

      // Encontrar frame Keycloak
      const keycloakFrame = page.frames().find((f) => f.url().includes("accounts-vehicle.itau.com.br"));
      if (!keycloakFrame) {
        // Fallback: aguardar mais e tentar novamente
        await page.waitForTimeout(5000);
        const kf = page.frames().find((f) => f.url().includes("accounts-vehicle.itau.com.br") || f.url().includes("itau.com.br/auth"));
        if (!kf) throw new Error("Itaú: frame de login Keycloak não encontrado. Verificar se SPA renderizou.");
      }

      const kFrame = page.frames().find((f) => f.url().includes("accounts-vehicle.itau.com.br")) ?? page.frames()[1];

      // Aguardar campos no iframe Keycloak
      await kFrame.waitForSelector('#username, input[name="username"]', { timeout: 20000 });

      // Preencher credenciais no iframe
      await kFrame.fill('#username', this.cfg.user);
      await kFrame.fill('#password', this.cfg.pass);

      // Submeter via input#kc-login ou botão
      await kFrame.click('#kc-login, input[type="submit"], button[type="submit"]');

      // O login roda num iframe: a URL da página principal não muda. Sucesso = o iframe Keycloak
      // some e aparece o painel logado ("sair"). Credencial inválida mantém o iframe com mensagem de erro.
      try {
        await page.waitForFunction(
          () => !Array.from(document.querySelectorAll("iframe")).some((f) => (f as HTMLIFrameElement).src.includes("accounts-vehicle.itau.com.br")) &&
                /\bsair\b/i.test(document.body.innerText),
          undefined,
          { timeout: 30000 },
        );
      } catch {
        const erro = ((await kFrame.textContent("body").catch(() => "")) || "").replace(/\s+/g, " ").substring(0, 200);
        throw new Error(`Itaú: login não concluiu (credenciais inválidas ou bloqueio). ${erro}`);
      }

      const cookies = await sess.context.cookies();
      this.sessionCookies = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      this.sessionExpires = Date.now() + 4 * 3600_000;
      console.log("[Itaú] Login OK. URL pós-login:", page.url());
    } finally {
      await sess.close();
    }
  }

  async ensureSession(): Promise<void> {
    if (!this.sessionCookies || Date.now() >= this.sessionExpires - 5 * 60_000) await this.login();
  }

  async simulate(input: ItauSimulateInput): Promise<ItauSimulateOutput> {
    // Para Itaú, realizar login completo a cada simulação (Keycloak + Charon não suportam restore de sessão via cookies)
    const sess = await launchSession(this.playwrightCfg);
    const warnings: string[] = [];
    try {
      const page = sess.page;

      // Login completo + navegação para simulador na mesma sessão
      try {
        await page.goto(LOGIN_URL, { waitUntil: "networkidle", timeout: 40000 });
      } catch {
        await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(5000);
      }

      // Verificar se precisa fazer login
      const hasKeycloakFrame = page.frames().find((f) => f.url().includes("accounts-vehicle.itau.com.br"));
      if (hasKeycloakFrame) {
        await page.waitForTimeout(1000);
        const kFrame = page.frames().find((f) => f.url().includes("accounts-vehicle.itau.com.br"))!;
        await kFrame.waitForSelector('#username', { timeout: 15000 });
        await kFrame.fill('#username', this.cfg.user);
        await kFrame.fill('#password', this.cfg.pass);
        await kFrame.click('#kc-login');
        await page.waitForFunction(
          () => !Array.from(document.querySelectorAll("iframe")).some((f) => (f as HTMLIFrameElement).src.includes("accounts-vehicle.itau.com.br")) &&
                /\bsair\b/i.test(document.body.innerText),
          undefined,
          { timeout: 30000 },
        );
        console.log("[Itaú] Login OK para simulação. URL:", page.url());
        await page.waitForTimeout(1000);
      }

      // Navegar para simulador
      try {
        await page.goto(SIMULATOR_URL, { waitUntil: "networkidle", timeout: 30000 });
      } catch {
        await page.goto(SIMULATOR_URL, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(3000);
      }

      // Verificar se sessão expirou após navegar
      if (page.frames().find((f) => f.url().includes("accounts-vehicle.itau.com.br"))) {
        throw new Error("Sessão Itaú expirada após navegação para simulador.");
      }

      // Passo 1: CPF — campo formcontrolname="clientDocument" / id="ids-input-0"
      // (mat-input-0 e mat-input-1 são campos do menu/header, NÃO do formulário de simulação)
      await page.waitForSelector('#ids-input-0, input[formcontrolname="clientDocument"]', { timeout: 15000 });
      await page.click('#ids-input-0');
      await page.keyboard.type(input.cpf.replace(/\D/g, ""), { delay: 60 });
      await page.waitForTimeout(1000);

      await page.click('button:has-text("Continuar")');
      await page.waitForTimeout(5000); // aguardar próxima tela

      // Passo 2: Veículo e valores
      // Campos: vehicleModel (ids-input-3), vehicleValue (ids-input-1), entryValue (ids-input-2)
      // Radio zeroKm: selecionar "Usado"
      try {
        // Selecionar radio "Usado" (zeroKm=false)
        const radioUsado = page.locator('input[formcontrolname="zeroKm"][id="ids-radio-button-2"], label:has-text("Usado")').first();
        if (await radioUsado.isVisible({ timeout: 3000 })) await radioUsado.click();
      } catch {}

      // vehicleModel — campo de busca por modelo (procurar por texto do veículo baseado no preco/placa)
      // O Itaú não usa placa diretamente no formulário — usa modelo/FIPE. Tentar preencher com texto.
      // Por ora: deixar em branco e tentar preencher vehicleValue e entryValue
      try {
        const vehicleValueInput = page.locator('#ids-input-1, input[formcontrolname="vehicleValue"]').first();
        if (await vehicleValueInput.isVisible({ timeout: 5000 })) {
          await vehicleValueInput.click();
          await page.keyboard.press("Control+a");
          await page.keyboard.type(Math.round(input.preco).toString(), { delay: 50 });
        }
      } catch (e) {
        warnings.push(`Itaú: não foi possível preencher vehicleValue: ${(e as Error).message}`);
      }

      try {
        const entryInput = page.locator('#ids-input-2, input[formcontrolname="entryValue"]').first();
        if (await entryInput.isVisible({ timeout: 3000 })) {
          await entryInput.click();
          await page.keyboard.press("Control+a");
          await page.keyboard.type(Math.round(input.entrada).toString(), { delay: 50 });
        }
      } catch (e) {
        warnings.push(`Itaú: não foi possível preencher entryValue: ${(e as Error).message}`);
      }

      await page.waitForTimeout(1000);
      await page.click('button:has-text("Continuar"), button:has-text("Simular")');
      await page.waitForTimeout(5000);

      // Passo 3: Condições — extrair entrada mínima e prazos
      await page.waitForSelector('[class*="prazo"], [class*="parcela"], [class*="card"], h3:has-text("x")', { timeout: 20000 });

      // Detectar entrada mínima sugerida
      let entradaMinima: number | undefined;
      const entradaMinimaText = await page.locator('text=/[Vv]alor mínimo.*R\\$/, text=/entrada mínima/i').first().textContent({ timeout: 3000 }).catch(() => "");
      if (entradaMinimaText) {
        const m = entradaMinimaText.match(/R?\$?\s*([\d.]+,\d{2})/);
        if (m) entradaMinima = round2(parseFloat(m[1].replace(/\./g, "").replace(",", ".")));
      }

      if (entradaMinima && input.entrada < entradaMinima) {
        return {
          status: "resultado_desconhecido",
          motivo: `Itaú exige entrada mínima de R$ ${entradaMinima.toFixed(2).replace(".", ",")} (solicitado R$ ${input.entrada.toFixed(2).replace(".", ",")}); refazer a simulação com a entrada mínima (fluxo ainda não validado).`,
          entradaMinima,
          prazos: [],
          warnings,
        };
      }

      // Extrair prazos/parcelas dos cartões
      const prazos: ItauPrazo[] = [];
      const cards = await page.$$('[class*="prazo-card"], [class*="installment-card"], [class*="option-card"], [data-testid*="prazo"]');
      for (const card of cards) {
        const txt = await card.textContent() ?? "";
        const prazoMatch = txt.match(/(\d+)\s*[xX×]/);
        const valorMatch = txt.match(/R?\$?\s*([\d.]+,\d{2})/);
        const taxaMatch = txt.match(/([\d,]+)\s*%/);
        if (prazoMatch && valorMatch) {
          const prazo = parseInt(prazoMatch[1]);
          const parcela = round2(parseFloat(valorMatch[1].replace(/\./g, "").replace(",", ".")));
          const taxaMes = taxaMatch ? parseFloat(taxaMatch[1].replace(",", ".")) : undefined;
          if (prazo > 0 && parcela > 100) prazos.push({ prazo, parcela, taxaMes });
        }
      }

      // Fallback: regex na página
      if (!prazos.length) {
        const bodyText = await page.textContent("body") ?? "";
        const matches = [...bodyText.matchAll(/(\d+)x\s*R?\$?\s*([\d.]+,\d{2})\s*\(([\d,]+)%/g)];
        for (const m of matches) {
          const prazo = parseInt(m[1]);
          const parcela = round2(parseFloat(m[2].replace(/\./g, "").replace(",", ".")));
          const taxaMes = parseFloat(m[3].replace(",", "."));
          if (prazo >= 6 && prazo <= 60) prazos.push({ prazo, parcela, taxaMes });
        }
      }

      if (!prazos.length) {
        const bodyText = await page.textContent("body") ?? "";
        if (/recusad|negad|não aprovad/i.test(bodyText)) {
          return { status: "recusado", motivo: "Itaú recusou a simulação.", prazos: [], warnings };
        }
        return {
          status: "resultado_desconhecido",
          motivo: "Itaú: prazos não reconhecidos na tela de resultado.",
          prazos: [],
          warnings: [...warnings, "Necessário revisar seletores da tela de condições do Itaú Credline."],
        };
      }

      const valorFinanciado = round2(input.preco - input.entrada);
      return { status: "aprovado", motivo: `Itaú: ${prazos.length} prazo(s).`, valorFinanciado, prazos, warnings };
    } catch (e) {
      return {
        status: "resultado_desconhecido",
        motivo: `Itaú: erro — ${(e as Error).message}`,
        prazos: [],
        warnings: [...warnings, (e as Error).message],
      };
    } finally {
      await sess.close();
    }
  }
}

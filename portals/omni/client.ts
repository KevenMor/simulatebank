/**
 * Cliente Omni+ (omni-mais.omni.com.br) — simulação completa até a tela de resultado.
 *
 * Fluxo (Angular + CDK overlays; sem API pública, tudo via Playwright):
 *   login → fecha banner "Omni Vantagens" → Nova Simulação (Financiamento · PF · Automóveis)
 *   → CPF (~25 s de "Verificando os dados") → [negado | telefone] → placa → valor do veículo
 *   → tela de resultado (entrada, financiado, parcelas 12–60x, vencimento da 1ª parcela).
 *
 * ⚠️ NUNCA clica no "Continuar" laranja da tela de resultado (vira proposta) — o fluxo termina lendo a tela.
 * ⚠️ O passo "Celular" dispara um WhatsApp ao cliente (autorizado em caráter permanente pelo responsável).
 * ⚠️ Cada execução cria uma proposta em status "Simulação" no painel do Omni — minimize chamadas.
 *
 * Regras mapeadas ao vivo (14/12/2026):
 *   - O portal usa a COTAÇÃO da placa (não o preço de venda) para taxa e parcela.
 *   - Entrada mínima = R$ 0; máxima = cotação − R$ 2.000. Financiado máximo = cotação.
 *   - Campos de moeda concatenam com o valor anterior: usar fill("") + digitar centavos + Tab.
 *   - Vencimento da 1ª parcela: 15, 30 (padrão) ou 60 dias — muda a parcela.
 *
 * Segurança: credenciais vêm de OMNI_USER, OMNI_PASS (nunca no código).
 */
import type { Page } from "playwright";
import { launchSession, type PlaywrightConfig } from "../../core/playwright_helper.ts";

const LOGIN_URL = "https://omni-mais.omni.com.br/login";

export interface OmniConfig {
  user: string;
  pass: string;
  proxy?: string;
  timeoutMs?: number;
}

export function omniConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OmniConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} não definida`); return v; };
  return {
    user: need("OMNI_USER"),
    pass: need("OMNI_PASS"),
    proxy: env.OMNI_PROXY || undefined,
    timeoutMs: env.OMNI_TIMEOUT_MS ? Number(env.OMNI_TIMEOUT_MS) : undefined,
  };
}

export type OmniDias = 15 | 30 | 60;

export interface OmniSimulateInput {
  cpf: string;
  telefone: string;
  placa: string;
  /** Preço de venda (R$). Só serve para calcular o financiado desejado (preço − entrada). */
  preco: number;
  /** Entrada em dinheiro (R$). */
  entrada: number;
  /** Vencimento da 1ª parcela escolhido para o resultado principal. Padrão 30. */
  dias?: OmniDias;
}

export interface OmniParcela { prazo: number; parcela: number }

export interface OmniSimulateOutput {
  status: "simulado" | "recusado" | "resultado_desconhecido" | "erro";
  motivo: string;
  /** Cotação da placa usada pelo portal (R$). */
  cotacao?: number;
  /** Financiado efetivamente simulado (R$). */
  valorFinanciado?: number;
  /** Entrada efetivamente lançada no portal (cotação − financiado). */
  entradaPortal?: number;
  /** Entrada a partir da qual o portal diz "aumenta as chances de aprovação" (20% da cotação). */
  entradaRecomendada?: number;
  mensagemPortal?: string;
  /** Retorno (★) do lojista: opções vistas no portal e a escolhida (sempre a máxima). */
  retorno?: { opcoes: number[]; escolhida?: number; antes?: number };
  numeroProposta?: string;
  dias: OmniDias;
  parcelas: OmniParcela[];
  /** Parcelas por vencimento da 1ª parcela (mesma execução, sem criar nova proposta). */
  porDias: Partial<Record<OmniDias, OmniParcela[]>>;
  warnings: string[];
}

const parseBrl = (s: string): number => Number(s.replace(/[^\d,]/g, "").replace(",", "."));

async function closeOverlays(page: Page): Promise<void> {
  for (let i = 0; i < 4; i++) {
    if (!(await page.locator(".cdk-overlay-backdrop-showing").count())) break;
    try { await page.locator(".cdk-overlay-container button").first().click({ timeout: 3000 }); } catch { /* ignora */ }
    await page.waitForTimeout(1200);
  }
}

/** Lê os cards "NNx de R$ X" do carrossel, avançando a seta até aparecerem todos. */
async function readParcelas(page: Page): Promise<OmniParcela[]> {
  const seen = new Map<number, number>();
  for (let i = 0; i < 4; i++) {
    const txt: string[] = await page.$$eval("*", (els: any[]) =>
      els.filter((e) => e.children.length === 0 && /^\d+x de$/.test((e.innerText || "").trim()))
        .map((e) => (e.parentElement?.innerText || "").replace(/\s+/g, " ").trim()));
    for (const t of txt) {
      const m = t.match(/(\d+)x de R\$\s*([\d.]+,\d{2})/);
      if (m) seen.set(Number(m[1]), parseBrl(m[2]));
    }
    const clicked = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll("*")).filter((e: any) => e.children.length === 0 && /^\d+x de$/.test((e.innerText || "").trim())) as any[];
      if (!cards.length) return false;
      let p: any = cards[0];
      for (let k = 0; k < 6 && p; k++) { const b = p.parentElement?.querySelector?.("button"); if (b) { b.click(); return true; } p = p.parentElement; }
      return false;
    });
    if (!clicked) break;
    await page.waitForTimeout(500);
  }
  return [...seen.entries()].map(([prazo, parcela]) => ({ prazo, parcela })).sort((a, b) => a.prazo - b.prazo);
}

/** Campo de moeda do Omni: fill("") + dígitos em centavos + Tab (Meta+A concatena com o valor anterior). */

/**
 * Retorno do lojista = seletor "★ N" ao lado de "Parcelamento" (0–5). Regra PPL: sempre o máximo.
 * Abre o seletor, lê as opções (overlay) e clica a maior. Devolve as opções e a escolhida; melhor esforço.
 */
async function selecionarRetornoMaximo(page: Page): Promise<{ opcoes: number[]; escolhida?: number; antes?: number }> {
  const trigger = page.locator("text=/^\\s*\\d\\s*$/").locator("xpath=ancestor-or-self::*[self::button or self::div or self::span][.//*[local-name()='svg' or local-name()='mat-icon' or local-name()='i']][1]").first();
  const alvo = page.locator("xpath=//*[normalize-space(text())='Parcelamento']/following::*[(self::button or self::div or self::span) and string-length(normalize-space(.))=1 and number(normalize-space(.))=number(normalize-space(.))][1]").first();
  const el = (await alvo.count()) ? alvo : trigger;
  const antes = Number(((await el.innerText().catch(() => "")) || "").replace(/\D/g, "")) || 0;
  await el.click({ timeout: 5000 });
  await page.waitForTimeout(800);
  const opcoes: number[] = await page.$$eval(".cdk-overlay-container *", (els: any[]) =>
    Array.from(new Set(els.filter((e) => e.children.length === 0 && /^\s*[0-9]\s*$/.test(e.innerText || "")).map((e) => Number((e.innerText || "").trim())))).sort((a: number, b: number) => a - b));
  if (!opcoes.length) { await page.keyboard.press("Escape").catch(() => {}); return { opcoes, antes }; }
  const max = opcoes[opcoes.length - 1];
  await page.locator(".cdk-overlay-container").getByText(String(max), { exact: true }).first().click({ timeout: 5000 });
  await page.waitForTimeout(3500);
  return { opcoes, escolhida: max, antes };
}

async function setMoney(page: Page, fc: "downPayment" | "financedValue", valor: number): Promise<void> {
  const el = page.locator(`input[formcontrolname="${fc}"]`);
  await el.click();
  await el.fill("");
  await page.keyboard.type(String(Math.round(valor * 100)), { delay: 40 });
  await page.keyboard.press("Tab");
  await page.waitForTimeout(4000);
}

const readMoney = async (page: Page, fc: string): Promise<number> =>
  parseBrl(await page.locator(`input[formcontrolname="${fc}"]`).inputValue());

export class OmniClient {
  constructor(private readonly cfg: OmniConfig) {}

  private get playwrightCfg(): PlaywrightConfig {
    return { proxy: this.cfg.proxy, timeoutMs: this.cfg.timeoutMs ?? 45000 };
  }

  private async login(page: Page): Promise<void> {
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('input[type="text"]', { timeout: 20000 });
    await page.locator('input[type="text"]').first().fill(this.cfg.user);
    await page.locator('input[type="password"]').first().fill(this.cfg.pass);
    await page.waitForSelector('button:has-text("Continuar"):not([disabled])', { timeout: 10000 });
    await page.click('button:has-text("Continuar")');
    await page.waitForURL((u) => u.href.includes("rodas"), { timeout: 25000 });
    await page.waitForTimeout(3000);
    await closeOverlays(page);
  }

  /** Só valida o login (sem consultar CPF nem criar proposta). */
  async checkLogin(): Promise<void> {
    const sess = await launchSession(this.playwrightCfg);
    try { await this.login(sess.page); } finally { await sess.close(); }
  }

  async simulate(input: OmniSimulateInput): Promise<OmniSimulateOutput> {
    const dias: OmniDias = input.dias ?? 30;
    const out: OmniSimulateOutput = { status: "resultado_desconhecido", motivo: "", dias, parcelas: [], porDias: {}, warnings: [] };
    const sess = await launchSession(this.playwrightCfg);
    const page = sess.page;
    try {
      await this.login(page);

      // Nova Simulação → Financiamento · PF · Automóveis
      await page.getByText("Nova Simulação").first().click();
      await page.getByText("Financiamento", { exact: true }).first().click().catch(() => {});
      await page.getByText("PF", { exact: true }).first().click().catch(() => {});
      await page.getByText("Automóveis", { exact: true }).first().click();
      await page.waitForTimeout(500);
      await page.locator('button:has-text("Continuar")').last().click();
      await page.waitForURL((u) => u.href.includes("simulacao"), { timeout: 20000 });

      // CPF (a máscara exige digitação real)
      await page.locator("input:visible").first().click();
      await page.keyboard.type(input.cpf, { delay: 50 });
      await page.locator('button:has-text("Continuar"):not([disabled])').last().click();
      await page.waitForTimeout(25000);
      const nova = page.getByText("Iniciar nova simulação");
      if (await nova.count()) { await nova.first().click(); await page.waitForTimeout(25000); }

      if (page.url().includes("negado") || (await page.getByText("Infelizmente não temos uma oferta").count())) {
        out.status = "recusado";
        out.motivo = "Omni: pré-análise do CPF sem oferta de crédito no momento (\"Infelizmente não temos uma oferta de crédito no momento\").";
        return out;
      }
      if (!page.url().includes("telefone")) {
        out.motivo = `Omni: tela inesperada após o CPF (${new URL(page.url()).pathname}). Simulação não concluída.`;
        return out;
      }

      // Celular — dispara WhatsApp ao cliente (autorizado permanentemente)
      await page.locator("input:visible").first().click();
      await page.keyboard.type(input.telefone, { delay: 50 });
      await page.locator('button:has-text("Continuar"):not([disabled])').last().click();
      await page.waitForURL((u) => u.href.includes("dados-veiculo"), { timeout: 30000 });

      // Placa (rádio "plate" e UF SP já vêm marcados)
      await page.locator('input[formcontrolname="plate"]').click();
      await page.keyboard.type(input.placa, { delay: 60 });
      await page.waitForTimeout(1500);
      await page.locator('button:has-text("Continuar"):not([disabled])').last().click();
      await page.waitForURL((u) => u.href.includes("valor-veiculo"), { timeout: 40000 });
      await page.waitForTimeout(4000);

      // Valor do veículo: vem preenchido com a cotação; digitar outro valor NÃO surte efeito.
      out.cotacao = await readMoney(page, "vehicleValue");
      await page.locator('button:has-text("Continuar"):not([disabled])').last().click();
      await page.waitForURL((u) => u.href.includes("resultado-simulacao"), { timeout: 60000 });
      await page.waitForTimeout(8000);

      // Financiado desejado = preço − entrada, limitado a [R$ 2.000 ; cotação] (regras do portal).
      const cot = out.cotacao;
      const desejado = Math.round((input.preco - input.entrada) * 100) / 100;
      let financiado = desejado;
      if (financiado > cot) { financiado = cot; out.warnings.push(`Financiado desejado ${desejado.toFixed(2)} acima da cotação ${cot.toFixed(2)}; limitado à cotação (o Omni financia no máximo a cotação).`); }
      if (financiado < 2000) { financiado = 2000; out.warnings.push("Financiado mínimo do Omni é R$ 2.000,00 (entrada máxima = cotação − R$ 2.000); ajustado."); }
      await setMoney(page, "financedValue", financiado);

      out.valorFinanciado = await readMoney(page, "financedValue");
      out.entradaPortal = await readMoney(page, "downPayment");
      out.entradaRecomendada = Math.round(cot * 0.2 * 100) / 100;
      const body = (await page.textContent("body")) ?? "";
      out.mensagemPortal = body.match(/(Essa proposta[^.]*\.|Uma entrada a partir de R\$\s*[\d.]+,\d{2}[^.]*\.)/)?.[1]?.trim();
      out.numeroProposta = body.match(/Proposta n°\s*(\d+)/)?.[1];

      // Retorno máximo (regra PPL): seletor ★ 0–5 ao lado de "Parcelamento".
      try {
        const r = await selecionarRetornoMaximo(page);
        out.retorno = r;
        if (r.escolhida === undefined) out.warnings.push("Omni: seletor de retorno (★) não abriu/sem opções — parcelas no retorno padrão do portal (★ " + (r.antes ?? 0) + ").");
      } catch (e) {
        out.warnings.push(`Omni: não foi possível ajustar o retorno máximo (★) — ${(e as Error).message.split("\n")[0]}; parcelas no padrão do portal.`);
      }

      // Parcelas por vencimento (15/30/60) na mesma execução; o escolhido fica por último.
      const ordem: OmniDias[] = ([15, 30, 60] as OmniDias[]).filter((d) => d !== dias).concat(dias);
      for (const d of ordem) {
        await page.getByText(`${d} dias`, { exact: true }).first().click();
        await page.waitForTimeout(3500);
        out.porDias[d] = await readParcelas(page);
      }
      out.parcelas = out.porDias[dias] ?? [];

      if (!out.parcelas.length) {
        out.motivo = "Omni: tela de resultado carregada, mas nenhuma parcela disponível (ver mensagem do portal).";
        const msg = body.match(/(O valor de entrada[^.]*\.|Nenhuma parcela[^.]*)/)?.[1];
        if (msg) out.mensagemPortal = msg.trim();
        return out;
      }
      out.status = "simulado";
      out.motivo = "Omni: pré-análise com oferta; condições sujeitas à análise de crédito.";
      return out;
    } catch (e) {
      out.status = "erro";
      out.motivo = `Omni: falha no fluxo — ${(e as Error).message.split("\n")[0]}`;
      return out;
    } finally {
      await sess.close();
    }
  }
}

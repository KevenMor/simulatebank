/**
 * Cliente Creditas Autofin — simulação via Playwright (SPA React).
 * Portal: https://autofin.prod.creditas.io/sign-in  (e-mail + senha do portal; NÃO é a affiliate API).
 *
 * Fluxo mapeado ao vivo:
 *   login → /financiamento/nova-proposta (CPF) → /LAP-<uuid>/pre-qualificacao (veículo)
 *         → /LAP-<uuid>/simulacao (ofertas 24/36/48/60x).
 *
 * ⚠️ O passo do CPF já cria uma proposta LAP no painel (cada execução = 1 proposta). Minimize chamadas.
 * ⚠️ NUNCA clicar em "Iniciar financiamento" (cria a proposta de verdade). Só "Simular novamente" seria seguro e não é usado.
 * ⚠️ CPF recusado: "CPF não alcançou os requisitos para o financiamento." (Continuar fica desabilitado).
 * ⚠️ Pop-up NPS (botão "X") aparece após o login e após o CPF — fechar.
 * ⚠️ A entrada abaixo do mínimo do portal NÃO é aceita (a tela volta para nova-proposta); o MCP usa o mínimo do portal.
 *
 * Segurança: credenciais vêm de CREDITAS_USER, CREDITAS_PASS (credenciais.env).
 */
import type { Page } from "playwright";
import { launchSession, type PlaywrightConfig } from "../../core/playwright_helper.ts";
import { round2 } from "../../core/types.ts";

const LOGIN_URL = "https://autofin.prod.creditas.io/sign-in";
const NEW_SIM_URL = "https://autofin.prod.creditas.io/financiamento/nova-proposta";

const UF_NOME: Record<string, string> = {
  AC: "Acre", AL: "Alagoas", AP: "Amapá", AM: "Amazonas", BA: "Bahia", CE: "Ceará", DF: "Distrito Federal",
  ES: "Espírito Santo", GO: "Goiás", MA: "Maranhão", MT: "Mato Grosso", MS: "Mato Grosso do Sul",
  MG: "Minas Gerais", PA: "Pará", PB: "Paraíba", PR: "Paraná", PE: "Pernambuco", PI: "Piauí",
  RJ: "Rio de Janeiro", RN: "Rio Grande do Norte", RS: "Rio Grande do Sul", RO: "Rondônia", RR: "Roraima",
  SC: "Santa Catarina", SP: "São Paulo", SE: "Sergipe", TO: "Tocantins",
};

export interface CreditasConfig {
  user: string;
  pass: string;
  proxy?: string;
  timeoutMs?: number;
  /** Nível do dropdown "Frota" (retorno/comissão, 0–5). Ausente = máximo oferecido pelo portal. */
  retorno?: number;
}

export function creditasConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CreditasConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} não definida`); return v; };
  return {
    user: need("CREDITAS_USER"),
    pass: need("CREDITAS_PASS"),
    proxy: env.CREDITAS_PROXY || undefined,
    timeoutMs: env.CREDITAS_TIMEOUT_MS ? Number(env.CREDITAS_TIMEOUT_MS) : undefined,
    retorno: env.CREDITAS_RETORNO && /^\d+$/.test(env.CREDITAS_RETORNO) ? Number(env.CREDITAS_RETORNO) : undefined,
  };
}

export interface CreditasPrazo {
  prazo: number;
  parcela: number;
  taxaMes?: number;
  cet?: number;
  totalFinanciado?: number;
  iof?: number;
  seguro?: number;
  totalParcelas?: number;
}

export interface CreditasSimulateOutput {
  status: "simulado" | "recusado" | "resultado_desconhecido";
  motivo: string;
  valorSolicitado?: number;
  entradaMinima?: number;
  valorVenda?: number;
  tarifas?: { cadastro?: number; registro?: number; avaliacaoGarantia?: number };
  numeroProposta?: string;
  /** Dropdown "Frota" (r_commission): retorno/comissão da loja. */
  retorno?: { padrao?: number; aplicado?: number; opcoes: number[]; modo: "maximo" | "manual" | "padrao-portal" };
  prazos: CreditasPrazo[];
  warnings: string[];
}

export interface CreditasSimulateInput {
  cpf: string;
  placa: string;
  preco: number;
  entrada: number;
  uf?: string;
}

const num = (t: string | undefined): number | undefined =>
  t ? round2(parseFloat(t.replace(/\./g, "").replace(",", "."))) : undefined;
const money = (txt: string, label: RegExp): number | undefined => {
  const m = txt.match(new RegExp(label.source + "[^R%]{0,40}R\\$\\s*([\\d.]+,\\d{2})", "i"));
  return num(m?.[1]);
};
const pct = (txt: string, label: RegExp): number | undefined => {
  const m = txt.match(new RegExp(label.source + "\\s*([\\d.]+,\\d{1,4})\\s*%", "i"));
  return num(m?.[1]);
};

export class CreditasClient {
  constructor(private readonly cfg: CreditasConfig) {}

  private get playwrightCfg(): PlaywrightConfig {
    return { headless: true, proxy: this.cfg.proxy, timeoutMs: this.cfg.timeoutMs };
  }

  private async closeNps(page: Page): Promise<void> {
    await page.getByRole("button", { name: "X", exact: true }).click({ timeout: 2500 }).catch(() => {});
  }

  private async doLogin(page: Page): Promise<void> {
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('input[name="username"]', { timeout: 25000 });
    await page.locator('input[name="username"]').fill(this.cfg.user);
    await page.locator('input[type="password"]').first().fill(this.cfg.pass);
    await page.click('button[type="submit"], button:has-text("Continuar"), button:has-text("Entrar")');
    await page.waitForURL((u) => !u.href.includes("sign-in"), { timeout: 25000 });
    await page.waitForTimeout(2500);
    await this.closeNps(page);
  }

  /** Só faz login (não consulta CPF, não cria proposta). */
  async checkLogin(): Promise<void> {
    const sess = await launchSession(this.playwrightCfg);
    try {
      await this.doLogin(sess.page);
    } finally {
      await sess.close();
    }
  }

  private async readState(page: Page) {
    const body = ((await page.evaluate(() => document.body.innerText)) || "").replace(/\s+/g, " ");
    return body;
  }

  /** Abre "Mais detalhes" (drawer que cobre os radios), devolve o texto e fecha de novo. */
  private async readDetails(page: Page): Promise<string> {
    await page.getByText("Mais detalhes").first().click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const txt = await this.readState(page);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    if (await page.getByText("Entenda como chegamos").first().isVisible().catch(() => false)) {
      await page
        .getByText("Entenda como chegamos")
        .first()
        .locator("xpath=ancestor::*[.//button][1]")
        .locator("button")
        .first()
        .click({ timeout: 3000 })
        .catch(() => {});
      await page.waitForTimeout(500);
    }
    return txt;
  }

  /**
   * Dropdown "Frota" (chave `r_commission` do portal, `config.salesFee.rCommission`): é o retorno/comissão da loja.
   * Opções observadas 0–5 (padrão do portal = 1). Escolhe o máximo (ou `cfg.retorno`) e espera a re-simulação.
   */
  private async aplicarRetorno(page: Page, warnings: string[]): Promise<NonNullable<CreditasSimulateOutput["retorno"]>> {
    const dd = page.locator(".dropDownCommissions").first();
    const lerAtual = async () => {
      const t = (await dd.locator("[data-testid=dropdown-value-selected]").innerText().catch(() => "")).trim();
      return /^\d+$/.test(t) ? Number(t) : undefined;
    };
    const padrao = await lerAtual();
    try {
      await dd.click({ timeout: 8000 });
      await page.waitForTimeout(600);
      const itens = page.locator("[role=option], [role=listbox] li, ul li");
      const textos = await itens.allInnerTexts();
      const opcoes = [...new Set(textos.map((t) => t.trim()).filter((t) => /^\d+$/.test(t)).map(Number))].sort((a, b) => a - b);
      if (!opcoes.length) throw new Error("dropdown 'Frota' sem opções");
      const manual = this.cfg.retorno !== undefined;
      const alvo = manual ? (opcoes.includes(this.cfg.retorno!) ? this.cfg.retorno! : opcoes.at(-1)!) : opcoes.at(-1)!;
      if (manual && alvo !== this.cfg.retorno) warnings.push(`Creditas: retorno ${this.cfg.retorno} indisponível (opções ${opcoes.join(", ")}); usado ${alvo}.`);
      await itens.filter({ hasText: new RegExp(`^\\s*${alvo}\\s*$`) }).first().click({ timeout: 5000 });
      await page.waitForTimeout(1500);
      await page.waitForFunction(
        () => Array.from(document.querySelectorAll("input[name=installments]")).some((e: any) => !e.disabled),
        undefined,
        { timeout: 90000 },
      );
      await page.waitForTimeout(2500);
      const aplicado = await lerAtual();
      if (aplicado !== alvo) warnings.push(`Creditas: retorno pedido ${alvo}, mas o portal mostra ${aplicado ?? "?"}.`);
      return { padrao, aplicado, opcoes, modo: manual ? "manual" : "maximo" };
    } catch (e) {
      await page.keyboard.press("Escape").catch(() => {});
      warnings.push(`Creditas: não consegui ajustar o retorno (Frota): ${(e as Error).message}. Usando o padrão do portal.`);
      return { padrao, aplicado: padrao, opcoes: [], modo: "padrao-portal" };
    }
  }

  async simulate(input: CreditasSimulateInput): Promise<CreditasSimulateOutput> {
    const sess = await launchSession(this.playwrightCfg);
    const warnings: string[] = [];
    try {
      const page = sess.page;
      await this.doLogin(page);

      // 1) CPF
      await page.goto(NEW_SIM_URL, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("input#CPF", { timeout: 20000 });
      await page.locator("input#CPF").click();
      await page.keyboard.type(input.cpf.replace(/\D/g, ""), { delay: 50 });
      await page.waitForTimeout(1200);
      await page.getByRole("button", { name: "Continuar" }).click({ timeout: 10000 }).catch(() => {});
      await page.waitForURL((u) => u.href.includes("pre-qualificacao"), { timeout: 30000 }).catch(() => {});
      await this.closeNps(page);
      if (!page.url().includes("pre-qualificacao")) {
        const body = await this.readState(page);
        const m = body.match(/CPF n[ãa]o alcan[çc]ou os requisitos[^.]*\./i);
        if (m || /requisitos para o financiamento/i.test(body)) {
          return { status: "recusado", motivo: `Creditas: ${m ? m[0] : "CPF não alcançou os requisitos para o financiamento."}`, prazos: [], warnings };
        }
        return { status: "resultado_desconhecido", motivo: `Creditas: após o CPF a tela não avançou (${page.url()}).`, prazos: [], warnings: [...warnings, body.slice(0, 300)] };
      }
      const numeroProposta = page.url().match(/LAP-[0-9A-F-]+/i)?.[0];

      // 2) Veículo: placa (+Tab dispara a consulta), UF de licenciamento, valor, atividade remunerada
      await page.waitForSelector("input#plate", { timeout: 20000 });
      await page.locator("input#plate").click();
      await page.keyboard.type(input.placa.replace(/[^A-Za-z0-9]/g, "").toUpperCase(), { delay: 60 });
      await page.keyboard.press("Tab");
      await page.waitForTimeout(8000);

      // A consulta da placa nem sempre resolve o modelo (ex.: Gol 2012/2013 vem só com marca/anos):
      // sem modelo o "Continuar" nunca libera. Escolhe a 1ª opção da lista e registra a escolha.
      const modelo = page.locator('input[name="model"]').first();
      if (await modelo.count()) {
        const atual = (await modelo.inputValue().catch(() => "")).trim();
        if (!atual) {
          await modelo.click().catch(() => {});
          await page.waitForTimeout(1000);
          const opcoes = (await page.locator("[role=option]").allInnerTexts().catch(() => [] as string[]))
            .map((t) => t.trim())
            .filter(Boolean);
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
          await page.waitForTimeout(800);
          const escolhido = (await modelo.inputValue().catch(() => "")).trim();
          warnings.push(
            escolhido
              ? `Creditas: modelo não veio da placa; selecionado "${escolhido}" (opções: ${opcoes.slice(0, 8).join(" | ") || "?"}).`
              : `Creditas: modelo não veio da placa e não consegui selecionar (opções: ${opcoes.slice(0, 8).join(" | ") || "nenhuma"}).`,
          );
        }
      }

      const ufNome = UF_NOME[(input.uf || "SP").toUpperCase()] ?? "São Paulo";
      const uf = page.locator('input[name="licensingState"]');
      await uf.click();
      await page.keyboard.type(ufNome, { delay: 60 });
      await page.waitForTimeout(800);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(600);

      const preco = page.locator("input#priceField");
      await preco.click();
      await preco.fill("");
      await page.keyboard.type(String(Math.round(input.preco)), { delay: 50 }); // máscara: sem centavos
      await page.keyboard.press("Tab");
      await page.waitForTimeout(800);

      await page.locator("label[for=performsPaidActivityNo]").click({ force: true });
      await page.waitForTimeout(800);
      const cont = page.getByRole("button", { name: "Continuar" });
      // A consulta da placa pode terminar depois de digitarmos UF/valor e limpar/revalidar os campos:
      // espera o botão liberar e, se não liberar, reaplica o valor uma vez antes de desistir.
      const esperaLiberar = async (ms: number) => {
        const fim = Date.now() + ms;
        while (Date.now() < fim) {
          if (await cont.isEnabled().catch(() => false)) return true;
          await page.waitForTimeout(500);
        }
        return false;
      };
      let liberou = await esperaLiberar(15000);
      if (!liberou) {
        warnings.push("Creditas: 'Continuar' não liberou em 15s; reaplicando UF/valor.");
        const ufVal = await uf.inputValue().catch(() => "");
        if (!ufVal.trim()) {
          await uf.click();
          await page.keyboard.type(ufNome, { delay: 60 });
          await page.waitForTimeout(800);
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
          await page.waitForTimeout(600);
        }
        await preco.click();
        await preco.fill("");
        await page.keyboard.type(String(Math.round(input.preco)), { delay: 50 });
        await page.keyboard.press("Tab");
        await page.locator("label[for=performsPaidActivityNo]").click({ force: true }).catch(() => {});
        liberou = await esperaLiberar(20000);
      }
      if (!liberou) {
        const campos = await page
          .$$eval("input", (els: any[]) =>
            els
              .filter((e) => e.type !== "hidden")
              .map((e) => `${e.name || e.id || e.type}=${e.type === "radio" || e.type === "checkbox" ? (e.checked ? "on" : "off") : String(e.value).slice(0, 30)}${e.getAttribute("aria-invalid") === "true" ? "(inválido)" : ""}`)
              .join("; "),
          )
          .catch(() => "");
        const erros = await page
          .$$eval("[role=alert], [class*=error], [class*=Error], [class*=helper]", (els: any[]) =>
            els.map((e) => String(e.innerText || "").trim()).filter(Boolean).join(" | "),
          )
          .catch(() => "");
        return {
          status: "resultado_desconhecido",
          motivo: `Creditas: tela do veículo não liberou o 'Continuar'. Campos: ${campos.slice(0, 500)}${erros ? ` Erros do portal: ${erros.slice(0, 300)}` : ""}`,
          prazos: [],
          warnings,
          numeroProposta,
        };
      }
      // O widget NPS (rating) pode cobrir o botão: clique direto no DOM, sem depender de hit-testing.
      await this.closeNps(page);
      await cont.evaluate((el) => (el as HTMLElement).click());
      await page.waitForURL((u) => u.href.includes("/simulacao"), { timeout: 40000 });

      // 3) Ofertas: esperar skeleton sumir (radios habilitados)
      await page.waitForFunction(
        () => Array.from(document.querySelectorAll("input[name=installments]")).some((e: any) => !e.disabled),
        undefined,
        { timeout: 90000 },
      );
      await page.waitForTimeout(3000);

      const retorno = await this.aplicarRetorno(page, warnings);

      const entradaMin = num(((await page.locator("#currentDownValueField").inputValue().catch(() => "")) || "").replace(/[^\d,.]/g, ""));
      const prazosOferta: number[] = await page.$$eval("input[name=installments]", (els: any[]) =>
        els.filter((e) => !e.disabled).map((e) => Number(e.value)).filter((n) => n > 0));

      const prazos: CreditasPrazo[] = [];
      let tarifas: CreditasSimulateOutput["tarifas"];
      let valorSolicitado: number | undefined;
      let valorVenda: number | undefined;
      let ultimaParcela: number | undefined;
      for (const n of prazosOferta.sort((x, y) => x - y)) {
        await page.locator(`label[for=radio-installments-${n}]`).first().click({ force: true, timeout: 3000 })
          .catch(() => page.locator(`#radio-installments-${n}`).check({ force: true }));
        let txt = "";
        for (let i = 0; i < 12; i++) {
          await page.waitForTimeout(1500);
          txt = await this.readState(page);
          const parcela = money(txt, /Valor da parcela/);
          const prazoLido = txt.match(/Prazo\s*(\d+)\s*x/i)?.[1];
          if (parcela !== undefined && (prazoLido === undefined || Number(prazoLido) === n) && (parcela !== ultimaParcela || prazos.length === 0)) break;
        }
        const parcela = money(txt, /Valor da parcela/);
        const det = parcela === undefined ? "" : await this.readDetails(page);
        if (parcela === undefined) { warnings.push(`Creditas: parcela do prazo ${n}x não lida.`); continue; }
        ultimaParcela = parcela;
        valorSolicitado ??= money(txt, /Valor solicitado/);
        valorVenda ??= money(txt, /Valor de venda/);
        tarifas ??= {
          cadastro: money(det, /Tarifa de cadastro/),
          registro: money(det, /Despesas de registro/),
          avaliacaoGarantia: money(det, /Tarifa de Avalia[çc][ãa]o de Garantia/),
        };
        prazos.push({
          prazo: n,
          parcela,
          taxaMes: pct(txt, /Taxa mensal/),
          cet: pct(txt, /Custo Efetivo Total \(CET\)/),
          totalFinanciado: money(txt, /Valor total do financiamento/),
          iof: money(det, /IOF/),
          seguro: money(det, /Valor total do seguro/),
          totalParcelas: money(det, /Valor total das parcelas/),
        });
      }

      if (!prazos.length) {
        return { status: "resultado_desconhecido", motivo: "Creditas: tela de simulação abriu mas nenhuma parcela foi lida.", prazos: [], warnings, numeroProposta };
      }
      return {
        status: "simulado",
        motivo: `Creditas: ${prazos.length} prazo(s) (${prazos.map((p) => p.prazo + "x").join(", ")}).`,
        valorSolicitado,
        entradaMinima: entradaMin,
        valorVenda,
        tarifas,
        numeroProposta,
        retorno,
        prazos,
        warnings,
      };
    } catch (e) {
      const msg = (e as Error).message;
      if (process.env.CREDITAS_DEBUG) {
        await sess.page.screenshot({ path: "/tmp/creditas_dbg.png", fullPage: true }).catch(() => {});
        console.error("[creditas debug] url:", sess.page.url(), "ids:", await sess.page.$$eval("input[name=installments]", (els: any[]) => els.map((x) => `${x.id}|${x.value}|${x.disabled}`)).catch(() => "n/a"));
      }
      return { status: "resultado_desconhecido", motivo: `Creditas: erro — ${msg}`, prazos: [], warnings: [...warnings, msg] };
    } finally {
      await sess.close();
    }
  }
}

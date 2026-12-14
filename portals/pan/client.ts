/**
 * Cliente Banco Pan (veiculos.bancopan.com.br) — somente simulação via Playwright.
 * Auth: CPF + senha.
 * Fluxo: login → Nova Proposta (Financiamento) → CPF cliente → /comparador (placa + valores) → Simular.
 * Escopo: apenas simulação. NÃO cria proposta.
 *
 * ⚠️ Máscara monetária Pan: digitar REAIS (ex.: "36900"), não centavos.
 * ⚠️ Se aparecer "Não existem lojas disponíveis" → retorna recusado.
 * ⚠️ Cada simulação consulta o CPF do cliente no SCR.
 *
 * Segurança: credenciais vêm de PAN_USER, PAN_PASS.
 */
import type { Page } from "playwright";
import { launchSession, type PlaywrightConfig } from "../../core/playwright_helper.ts";
import { round2 } from "../../core/types.ts";

const LOGIN_URL = "https://veiculos.bancopan.com.br/login";
const HOME_URL = "https://veiculos.bancopan.com.br/captura/inicio";
// O banner OneTrust reaparece nas telas internas e intercepta cliques nos campos de valor.
const HIDE_CONSENT_CSS = "#onetrust-consent-sdk, .onetrust-pc-dark-filter { display: none !important; pointer-events: none !important; }";

export interface PanConfig {
  user: string;
  pass: string;
  proxy?: string;
  timeoutMs?: number;
}

export function panConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PanConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} não definida`); return v; };
  return {
    user: need("PAN_USER"),
    pass: need("PAN_PASS"),
    proxy: env.PAN_PROXY || undefined,
    timeoutMs: env.PAN_TIMEOUT_MS ? Number(env.PAN_TIMEOUT_MS) : undefined,
  };
}

export interface PanPrazo {
  prazo: number;
  parcela: number;
  taxaMes?: number;
}

export interface PanSimulateOutput {
  status: "aprovado" | "recusado" | "resultado_desconhecido";
  motivo: string;
  valorFinanciado?: number;
  /** Entrada em R$ lida do cartão da proposta (resumo "Entrada: R$ X"). */
  entradaPortal?: number;
  /** Entrada em % do valor de venda, como o portal exibe. */
  entradaPercent?: number;
  propostaId?: string;
  fipe?: number;
  /** Retorno (R$) e taxa de retorno (%) da loja, lidos do detalhe da proposta (somente leitura no portal). */
  retornoValor?: number;
  retornoPercent?: number;
  prazos: PanPrazo[];
  warnings: string[];
}

export interface PanSimulateInput {
  cpf: string;        // cliente
  nascimento?: string;
  telefone?: string;
  placa: string;
  marca?: string;     // ex: "HYUNDAI" — usado no preenchimento manual se placa não for encontrada
  modelo?: string;    // ex: "HB20"
  anoModelo: string;
  preco: number;
  entrada: number;
  uf?: string;
}

export class PanClient {
  private sessionCookies: string | null = null;
  private sessionExpires = 0;

  constructor(private readonly cfg: PanConfig) {}

  private get playwrightCfg(): PlaywrightConfig {
    return { proxy: this.cfg.proxy, timeoutMs: this.cfg.timeoutMs };
  }

  sessionInfo() {
    return {
      logged: !!this.sessionCookies,
      expiresInSec: Math.max(0, Math.round((this.sessionExpires - Date.now()) / 1000)),
    };
  }

  async login(): Promise<void> {
    const sess = await launchSession(this.playwrightCfg);
    try {
      const page = sess.page;
      await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });

      // Recusar cookies se banner aparecer
      try { await page.click('button:has-text("Recusar"), button:has-text("Rejeitar")', { timeout: 4000 }); } catch {}

      await page.waitForSelector('input[name="login"], input[id="login"]', { timeout: 30000 });

      // CPF do lojista
      const cpfField = page.locator('input[name="login"], input[id="login"]').first();
      await cpfField.fill(this.cfg.user);

      // O campo senha tem readonly="true" por padrão no Pan (Angular custom component).
      // Deve ser clicado antes de digitar para destravá-lo — clicar no container ou no botão de olho.
      const passField = page.locator('input[name="password"], input[id="password"]').first();
      // Clicar no elemento pai para abrir o campo (componente custom Pan)
      try {
        await page.click('.login__form__field__button, [class*="senha"] button, [class*="password"] button', { timeout: 3000 });
      } catch {}
      await passField.click();
      await page.waitForTimeout(500);
      // Usar keyboard.type em vez de fill para campos com readonly gerenciado por JS
      await passField.focus();
      await page.keyboard.type(this.cfg.pass, { delay: 50 });

      await page.click('button[type="submit"]:not([disabled]), pan-mahoe-button button[type="submit"]');

      await page.waitForURL((url) => !url.href.includes("login"), { timeout: 20000 });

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

  async simulate(input: PanSimulateInput): Promise<PanSimulateOutput> {
    // Pan usa tokens/sessão em localStorage → fazer login e simulação na mesma sessão
    const sess = await launchSession(this.playwrightCfg);
    const warnings: string[] = [];
    try {
      const page = sess.page;

      // Login direto nesta sessão
      await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
      try { await page.click('button:has-text("Rejeitar cookies"), button:has-text("Rejeitar")', { timeout: 4000 }); } catch {}
      await page.waitForSelector('input[name="login"], input[id="login"]', { timeout: 30000 });
      await page.fill('input[name="login"]', this.cfg.user);
      const passField = page.locator('input[name="password"]').first();
      await passField.click();
      await page.waitForTimeout(500);
      await passField.focus();
      await page.keyboard.type(this.cfg.pass, { delay: 50 });
      await page.waitForSelector('button[type="submit"]:not([disabled])', { timeout: 10000 });
      await page.click('button[type="submit"]:not([disabled])');
      try {
        await page.waitForURL((url) => !url.href.includes("login"), { timeout: 20000 });
      } catch (e) {
        const txt = ((await page.textContent("body").catch(() => "")) ?? "").replace(/\s+/g, " ").slice(0, 300);
        throw new Error(`Pan: login não concluiu (${(e as Error).message.split("\n")[0]}). Tela: ${txt}`);
      }

      // Verificar alerta de loja indisponível
      const bodyText0 = await page.textContent("body") ?? "";
      if (/não existem lojas disponíveis/i.test(bodyText0)) {
        return {
          status: "recusado",
          motivo: "Pan: loja sem disponibilidade para simulação — entre em contato com o operador Pan.",
          prazos: [],
          warnings: ["Alerta 'Não existem lojas disponíveis para realizar a simulação'."],
        };
      }

      // Pan: após login, /captura/inicio já está carregado com o form de CPF.
      // Sem "Nova proposta" necessário. Esperar SPA terminar de renderizar.
      await page.waitForTimeout(3000);

      // Selecionar Financiamento (radio - já vem selecionado por padrão, mas garantir)
      try {
        const finRadio = page.locator('input[type="radio"]').first();
        if (!(await finRadio.isChecked({ timeout: 2000 }))) await finRadio.click();
      } catch {}

      // Aguardar campo CPF do cliente — Pan usa id="combo__input", placeholder "000.000.000-00"
      await page.waitForSelector('input[id="combo__input"], input[placeholder="000.000.000-00"]', { timeout: 15000 });
      const cpfInput = page.locator('input[id="combo__input"], input[placeholder="000.000.000-00"]').first();
      await cpfInput.fill(input.cpf);
      await page.keyboard.press("Enter");

      // Aguardar /comparador
      await page.waitForURL((url) => url.href.includes("comparador"), { timeout: 20000 });
      await page.addStyleTag({ content: HIDE_CONSENT_CSS }).catch(() => {});
      await page.waitForTimeout(2000);

      // IMPORTANTE: o campo "placa" fica disabled até o celular ser preenchido.
      // Preencher celular PRIMEIRO para habilitar o campo de placa.
      const telInput = page.locator('input[type="tel"]').first();
      await telInput.waitFor({ timeout: 10000 });
      const telefoneValue = input.telefone ?? "11999999999";
      await telInput.fill(telefoneValue);
      await page.keyboard.press("Tab");
      await page.waitForTimeout(800);

      // Aguardar placa ficar habilitada (enableda após preenchimento do celular)
      await page.waitForSelector('input[id="combo__input"]:not([disabled])', { timeout: 10000 });

      // Tentar buscar por placa. Se "Sem veículo para esta placa", usar preenchimento manual.
      const placaInput = page.locator('input[id="combo__input"]').first();
      await placaInput.fill(input.placa);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(3000);

      // Verificar se placa foi encontrada
      const bodyAfterPlaca = await page.textContent("body") ?? "";
      if (/sem veículo para esta placa/i.test(bodyAfterPlaca)) {
        warnings.push(`Pan: placa ${input.placa} não encontrada — usando preenchimento manual.`);
        // Clicar "Preencher manualmente"
        await page.locator('span:has-text("Preencher manualmente"), button:has-text("Preencher manualmente")').first().click();
        await page.waitForTimeout(1500);

        // Cascata: Marca → Modelo → Ano → Versão
        // Todos usam input + dropdown com role="option"
        const pickOption = async (placeholder: string, typeTerm: string, selectTerm: string) => {
          const inp = page.locator(`input[placeholder="${placeholder}"]`).first();
          await inp.waitFor({ timeout: 15000 });
          await inp.click();
          await page.waitForTimeout(500);
          if (typeTerm) {
            await inp.type(typeTerm, { delay: 60 });
            await page.waitForTimeout(1500);
          } else {
            await page.waitForTimeout(1000);
          }
          const opt = page.locator(`[role="option"]:has-text("${selectTerm}")`).first();
          await opt.waitFor({ timeout: 10000 });
          await opt.click();
          await page.waitForTimeout(1500);
        };

        const marca = input.marca ?? "HYUNDAI";
        const modelo = input.modelo ?? "HB20";
        const ano = input.anoModelo ?? "2019";

        await pickOption("Marca", marca, marca.toUpperCase());
        await pickOption("Procure por modelo...", modelo, modelo.toUpperCase());
        // Ano: dropdown sem digitação
        await pickOption("Ano", "", ano);

        // Versão: selecionar primeira versão disponível com o nome do modelo
        const versaoInput = page.locator('input[placeholder*="versão"]').first();
        await versaoInput.waitFor({ timeout: 10000 });
        await versaoInput.click();
        await page.waitForTimeout(1000);
        // Selecionar primeiro option que contém o modelo
        const versaoOption = page.locator(`[role="option"]`).filter({ hasText: new RegExp(modelo, "i") }).first();
        if (await versaoOption.isVisible({ timeout: 5000 }).catch(() => false)) {
          await versaoOption.click();
        } else {
          // fallback: primeiro option visível
          const opts = page.locator('[role="option"]');
          const count = await opts.count();
          for (let i = 0; i < count; i++) {
            const opt = opts.nth(i);
            if (await opt.isVisible({ timeout: 500 }).catch(() => false)) {
              await opt.click();
              break;
            }
          }
        }
        await page.waitForTimeout(2000);
      }

      // Preencher valor de venda e entrada
      // Pan: campos com placeholder "R$ 0,00" (1º = valor venda, 2º = entrada)
      const valoresCampos = page.locator('input[placeholder="R$ 0,00"]');
      const campoCount = await valoresCampos.count();
      if (campoCount >= 1) {
        // Valor de venda
        const vendaField = valoresCampos.nth(0);
        await vendaField.click();
        await page.keyboard.press("Control+a");
        for (let i = 0; i < 20; i++) await page.keyboard.press("Backspace");
        await page.keyboard.type(Math.round(input.preco).toString(), { delay: 60 });
        await page.waitForTimeout(500);
      }
      if (campoCount >= 2) {
        // Valor de entrada
        const entradaField = valoresCampos.nth(1);
        await entradaField.click();
        await page.keyboard.press("Control+a");
        for (let i = 0; i < 20; i++) await page.keyboard.press("Backspace");
        await page.keyboard.type(Math.round(input.entrada).toString(), { delay: 60 });
        await page.waitForTimeout(500);
      }

      // UF se necessário
      if (input.uf) {
        try {
          const ufInput = page.locator('input[placeholder="UF"]').first();
          if (await ufInput.isVisible({ timeout: 2000 })) {
            await ufInput.fill(input.uf);
          }
        } catch {}
      }

      if (process.env.PAN_DEBUG) {
        const { writeFileSync } = await import("node:fs");
        const st = Date.now();
        writeFileSync(`/tmp/pan_form_${st}.txt`, (await page.locator("main, body").first().innerText().catch(() => "")) ?? "");
        await page.screenshot({ path: `/tmp/pan_form_${st}.png`, fullPage: true }).catch(() => {});
        warnings.push(`PAN_DEBUG form: /tmp/pan_form_${st}.{txt,png}`);
      }
      // Aguardar Simular ficar habilitado e clicar
      await page.locator('button:has-text("Simular"):not([disabled])').first().waitFor({ timeout: 10000 });
      await page.locator('button:has-text("Simular"):not([disabled])').first().click();

      // Aguardar o resultado: recusa (modal) ou ofertas no "Comparador de ofertas" (até ~45 s).
      let bodyResult = "";
      for (let i = 0; i < 15; i++) {
        await page.waitForTimeout(3000);
        bodyResult = (await page.textContent("body").catch(() => "")) ?? "";
        if (/Proposta recusada|Não conseguimos aprovar|não aprovad/i.test(bodyResult)) break;
        if (/\d+\s*x\s*(de\s*)?R\$\s*[\d.]+,\d{2}/i.test(bodyResult)) break;
      }
      const out = this._parseResult(bodyResult, input);
      if (out.status === "aprovado" && out.propostaId) {
        try {
          await this._readRetorno(page, input.cpf, out);
        } catch (e) {
          out.warnings.push(`Retorno do Pan não lido no detalhe da proposta: ${(e as Error).message}`);
        }
      }
      if (process.env.PAN_DEBUG) {
        const { writeFileSync } = await import("node:fs");
        const stamp = Date.now();
        writeFileSync(`/tmp/pan_resultado_${stamp}.txt`, bodyResult);
        writeFileSync(`/tmp/pan_resultado_${stamp}.html`, await page.content());
        await page.screenshot({ path: `/tmp/pan_resultado_${stamp}.png`, fullPage: true }).catch(() => {});
        warnings.push(`PAN_DEBUG: /tmp/pan_resultado_${stamp}.{txt,html,png}`);
      }
      if (out.status === "resultado_desconhecido") {
        const shot = `/tmp/pan_resultado_${Date.now()}.png`;
        await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
        out.warnings.push(`Screenshot: ${shot}`, `Texto da tela: ${bodyResult.replace(/\s+/g, " ").slice(0, 1500)}`);
      }
      return out;
    } catch (e) {
      return {
        status: "resultado_desconhecido",
        motivo: `Pan: erro durante simulação — ${(e as Error).message}`,
        prazos: [],
        warnings: [...warnings, (e as Error).message],
      };
    } finally {
      await sess.close();
    }
  }

  /**
   * O Pan não tem seletor de retorno (nem no comparador, nem no detalhe, nem em Configurações): o retorno é fixo
   * por loja (contrato) e só aparece no detalhe da proposta ("Retorno R$" e "Taxa de retorno %"). Leitura apenas.
   */
  private async _readRetorno(page: Page, cpf: string, out: PanSimulateOutput): Promise<void> {
    const d = cpf.replace(/\D/g, "").padStart(11, "0");
    const doc = `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
    await page.goto(`https://veiculos.bancopan.com.br/propostas;doc=${doc}/detalhes/${out.propostaId}?status=credito-aprovado`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(6000);
    const t = ((await page.locator("body").innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
    const v = t.match(/Retorno\s+R\$\s*([\d.]+,\d{2})/);
    const p = t.match(/Taxa de retorno\s+(\d+(?:,\d+)?)\s*%/);
    if (v) out.retornoValor = round2(parseFloat(v[1].replace(/\./g, "").replace(",", ".")));
    if (p) out.retornoPercent = parseFloat(p[1].replace(",", "."));
    if (!v && !p) out.warnings.push("Detalhe da proposta sem 'Retorno'/'Taxa de retorno'.");
  }

  /**
   * Lê o primeiro cartão do "Comparador de ofertas" (o mais recente = a simulação que acabamos de fazer).
   * Layout observado: "#<id> ... R$ <fipe> <placa> 24x R$ X Aprovado 36x R$ Y Aprovado ... Financiado: R$ Z Aprovado
   * Entrada: N% do valor de venda ... Entrada: R$ E Venda: R$ V Parcelas: ... Continuar".
   */
  private _parseResult(bodyText: string, input: PanSimulateInput): PanSimulateOutput {
    const brNum = (v: string) => round2(parseFloat(v.replace(/\./g, "").replace(",", ".")));
    const text = bodyText.replace(/\s+/g, " ");

    // Recusa só vale se não há cartão de oferta (o corpo da página também guarda textos de modais antigos).
    const start = text.search(/Comparador de ofertas/i);
    const area = start >= 0 ? text.slice(start) : text;
    const cardStart = area.search(/#\d{6,}/);
    const hasOffers = cardStart >= 0 && /\d+\s*x\s*R\$\s*[\d.]+,\d{2}/i.test(area.slice(cardStart));
    if (!hasOffers && /Proposta recusada|Não conseguimos aprovar|não aprovad/i.test(text)) {
      return { status: "recusado", motivo: "Pan: proposta recusada — condições não aprovadas pelo Pan.", prazos: [], warnings: [] };
    }
    if (!hasOffers) {
      return { status: "resultado_desconhecido", motivo: "Pan: resultado não reconhecido.", prazos: [], warnings: ["Tela de resultado sem cartão de oferta."] };
    }

    // Primeiro cartão, até o primeiro "Continuar" (nunca clicamos nele).
    let card = area.slice(cardStart);
    const end = card.search(/\bContinuar\b/);
    if (end > 0) card = card.slice(0, end);
    const propostaId = card.match(/#(\d{6,})/)?.[1];

    // Prazos do cartão, cada um seguido do seu status ("Aprovado", ...). Deduplica por prazo.
    const porPrazo = new Map<number, PanPrazo & { status: string }>();
    for (const m of card.matchAll(/(\d{1,3})\s*x\s*R\$\s*([\d.]+,\d{2})\s*([A-Za-zÀ-ú]+)?/g)) {
      const prazo = parseInt(m[1]);
      const parcela = brNum(m[2]);
      const status = (m[3] ?? "").trim();
      // A linha-resumo "Parcelas: 48x R$ ..." não traz status; só vale se o prazo ainda não apareceu.
      if (prazo < 6 || prazo > 96 || parcela <= 0) continue;
      const prev = porPrazo.get(prazo);
      if (!prev || (!prev.status && status)) porPrazo.set(prazo, { prazo, parcela, status });
    }
    const todos = [...porPrazo.values()].sort((a, b) => a.prazo - b.prazo);
    const aprovados = todos.filter((p) => !p.status || /^aprovad/i.test(p.status));
    const prazos: PanPrazo[] = aprovados.map(({ prazo, parcela }) => ({ prazo, parcela }));

    const fin = card.match(/Financiado:\s*R\$\s*([\d.]+(?:,\d{2})?)/i);
    const entR = card.match(/Entrada:\s*R\$\s*([\d.]+(?:,\d{2})?)/i);
    const entP = card.match(/Entrada:\s*(\d+(?:,\d+)?)\s*%/i);
    const fip = card.match(/R\$\s*([\d.]+)\s+[A-Z0-9]{7}\b/);
    const num = (v?: string) => (v ? brNum(v.includes(",") ? v : v + ",00") : undefined);

    if (!prazos.length) {
      return {
        status: "recusado",
        motivo: `Pan: nenhuma parcela aprovada no cartão da proposta${propostaId ? ` #${propostaId}` : ""} (${todos.map((p) => `${p.prazo}x ${p.status || "?"}`).join(", ") || "sem prazos"}).`,
        propostaId,
        prazos: [],
        warnings: [],
      };
    }

    return {
      status: "aprovado",
      motivo: `Pan: ${prazos.length} prazo(s) disponível(is).`,
      valorFinanciado: num(fin?.[1]) ?? round2(input.preco - input.entrada),
      entradaPortal: num(entR?.[1]),
      entradaPercent: entP ? parseFloat(entP[1].replace(",", ".")) : undefined,
      propostaId,
      fipe: num(fip?.[1]),
      prazos,
      warnings: [],
    };
  }
}

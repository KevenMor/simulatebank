/**
 * Cliente Daycoval / Portal Financeira Veículos (portalfinanceiraveiculos.com.br) — somente simulação.
 * Auth: usuário + senha (login básico sem captcha).
 * Fluxo: login → Nova Simulação → cascata (Ano→Marca→Modelo→Versão) → nascimento + UF → Recalcular.
 * Escopo: apenas simulação. NÃO aciona "Cadastrar Proposta".
 *
 * Sem busca por placa — resolve modelo/versão via anoModelo + modeloTexto.
 * Entrada mínima: 20% do valor de mercado (imposta pelo portal).
 * Vendedor fixo configurável via PORTALFIN_VENDEDOR (padrão: primeira opção disponível).
 *
 * Segurança: credenciais vêm de PORTALFIN_USER, PORTALFIN_PASS.
 */
import { launchSession, type PlaywrightConfig } from "../../core/playwright_helper.ts";
import { round2 } from "../../core/types.ts";

const LOGIN_URL = "https://portalfinanceiraveiculos.com.br/login";
const SIM_URL = "https://portalfinanceiraveiculos.com.br/simulacao/nova";

export interface DaycovalConfig {
  user: string;
  pass: string;
  vendedor?: string;
  proxy?: string;
  timeoutMs?: number;
}

export function daycovalConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DaycovalConfig {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`${k} não definida`); return v; };
  return {
    user: need("PORTALFIN_USER"),
    pass: need("PORTALFIN_PASS"),
    vendedor: env.PORTALFIN_VENDEDOR || "057100",
    proxy: env.PORTALFIN_PROXY || undefined,
    timeoutMs: env.PORTALFIN_TIMEOUT_MS ? Number(env.PORTALFIN_TIMEOUT_MS) : undefined,
  };
}

export interface DaycovalPrazo {
  prazo: number;
  parcela: number;
  taxaMes?: number;
  /** Renda mínima exigida pelo banco para este prazo (cartão "Renda mínima"). */
  rendaMinima?: number;
  produto?: string;
  tabela?: string;
}

export interface DaycovalTabelaResultado {
  produto: string;
  tabela: string;
  prazos: DaycovalPrazo[];
}

export interface DaycovalSimulateOutput {
  status: "aprovado" | "recusado" | "resultado_desconhecido";
  motivo: string;
  valorFinanciado?: number;
  valorMercado?: number;
  entradaMinima?: number;
  entradaUsada?: number;
  entradaAjustada?: boolean;
  /** Melhor parcela por prazo, entre todas as tabelas/produtos consultados. */
  prazos: DaycovalPrazo[];
  /** Resultado de cada combinação Produto × Tabela consultada. */
  tabelas?: DaycovalTabelaResultado[];
  warnings: string[];
}

export interface DaycovalSimulateInput {
  nascimento: string; // DD/MM/AAAA
  anoModelo: string;
  marcaTexto: string;  // ex: "Citroën", "Volkswagen"
  modeloTexto: string; // ex: "Prisma", "C4 Picasso"
  versaoTexto?: string; // substring da versão — se omitido, primeira disponível
  preco: number;
  entrada: number;
  uf?: string;
}

export class DaycovalClient {
  private sessionCookies: string | null = null;
  private sessionExpires = 0;

  constructor(private readonly cfg: DaycovalConfig) {}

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

      // Fechar popup se aparecer
      try { await page.click('[aria-label="close"], button:has-text("Fechar"), button:has-text("OK"), .close', { timeout: 4000 }); } catch {}

      // Portal Daycoval usa id="email" (login) e id="password" (senha)
      await page.waitForSelector('input[id="email"], input[placeholder*="Login"]', { timeout: 15000 });
      await page.fill('input[id="email"], input[placeholder*="Login"]', this.cfg.user);
      await page.fill('input[id="password"], input[placeholder*="senha"]', this.cfg.pass);
      await page.click('button[id="botao__login"], button:has-text("Entrar")');

      await page.waitForURL((url) => !url.href.includes("/login"), { timeout: 25000 });

      const cookies = await sess.context.cookies();
      this.sessionCookies = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      this.sessionExpires = Date.now() + 4 * 3600_000;
    } finally {
      await sess.close();
    }
  }

  async ensureSession(): Promise<void> {
    if (!this.sessionCookies || Date.now() >= this.sessionExpires - 5 * 60_000) await this.login();
  }

  /**
   * Helper: selecionar opção em el-select-autocomplete do Portal Daycoval.
   * Clica no componente, aguarda dropdown, procura label por texto e clica.
   */
  private async _selectElChip(page: import("playwright").Page, formcontrolname: string, labelText: string | undefined, firstIfNotFound = true): Promise<string> {
    const comp = page.locator(`el-select-autocomplete[formcontrolname="${formcontrolname}"]`).first();
    await comp.scrollIntoViewIfNeeded();
    await comp.click();
    await page.waitForTimeout(1000);
    // Aguardar opções carregarem
    await page.waitForSelector('.cdk-option', { timeout: 10000 });
    const opts = await page.$$eval('.cdk-option', (els) => els.map((e) => e.textContent?.trim() ?? ""));
    if (labelText) {
      const opt = opts.find((o) => o.toLowerCase().includes(labelText.toLowerCase()));
      if (opt) {
        await page.click(`.cdk-option:has-text("${opt.replace(/"/g, '\\"')}")`);
        await page.waitForTimeout(1500);
        return opt;
      }
      if (!firstIfNotFound) throw new Error(`"${labelText}" não encontrado. Opções: ${opts.slice(0, 8).join(", ")}`);
    }
    // Primeira opção real
    await page.click('.cdk-option:first-of-type');
    await page.waitForTimeout(1500);
    return opts[0] ?? "";
  }

  async simulate(input: DaycovalSimulateInput): Promise<DaycovalSimulateOutput> {
    // Portal Daycoval usa Angular + localStorage → login e simulação na mesma sessão.
    const warnings: string[] = [];

    const sess = await launchSession(this.playwrightCfg);
    try {
      const page = sess.page;

      // --- Login ---
      await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
      try { await page.click('[aria-label="close"], button:has-text("Fechar"), .close', { timeout: 3000 }); } catch {}
      await page.waitForSelector('input[id="email"], input[placeholder*="Login"]', { timeout: 15000 });
      await page.fill('input[id="email"], input[placeholder*="Login"]', this.cfg.user);
      await page.fill('input[id="password"], input[placeholder*="senha"]', this.cfg.pass);
      await page.click('button[id="botao__login"], button:has-text("Entrar")');
      await page.waitForURL((url) => !url.href.includes("/login"), { timeout: 25000 });

      // --- Nova Simulação ---
      await page.goto(SIM_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(5000); // SPA precisa de tempo para carregar

      // Fechar popup/comunicado
      try { await page.click('button:has-text("Fechar"), .modal-close, [aria-label="close"]', { timeout: 3000 }); } catch {}

      // 1. Origem: Vendedor (el-select-autocomplete)
      // Loja e Promotora são preenchidos automaticamente pela conta
      const vendedorNome = this.cfg.vendedor ?? undefined;
      try {
        const selectedVend = await this._selectElChip(page, "CodVendedor", vendedorNome, true);
        warnings.push(`Vendedor selecionado: ${selectedVend}`);
      } catch (e) { warnings.push(`Vendedor: ${(e as Error).message}`); }
      await page.waitForTimeout(2000);

      // 2. Operação: Pessoa Física → Financiamento → Leves (el-chips-item)
      // IMPORTANTE: usar filter para evitar match parcial ("Financiamento" vs "AutoFin")
      await page.waitForSelector('#el-chips-item_pf, el-chips-item', { timeout: 15000 });
      const pfEl = page.locator('el-chips-item').filter({ hasText: 'Pessoa Física' }).first();
      await pfEl.scrollIntoViewIfNeeded();
      await pfEl.click();
      await page.waitForTimeout(1000);

      await page.locator('el-chips-item').filter({ hasText: /^[^A-Z]*Financiamento/ }).first().click();
      await page.waitForTimeout(1000);

      await page.locator('el-chips-item').filter({ hasText: /^[^A-Z]*Leves/ }).first().click();
      await page.waitForTimeout(2000);

      // 3. Dados do Veículo (el-select-autocomplete — cascata AnoModelo→CodFabricante→CodModelo→CodVersao)
      await page.waitForSelector('el-select-autocomplete[formcontrolname="AnoModelo"]', { timeout: 15000 });

      // Ano Modelo (Daycoval disponibiliza apenas 2020+; ajustar se necessário)
      await this._selectElChip(page, "AnoModelo", input.anoModelo, true);

      // Marca
      await this._selectElChip(page, "CodFabricante", input.marcaTexto, true);

      // Modelo
      await this._selectElChip(page, "CodModelo", input.modeloTexto, true);

      // Versão (usar primeira se não especificada)
      await this._selectElChip(page, "CodVersao", input.versaoTexto, true);

      // Combustível (usar primeira opção)
      try {
        await this._selectElChip(page, "CodCombustivel", undefined, true);
      } catch {}

      await page.waitForTimeout(1000);

      // 4. Dados do Cliente — seção colapsada com CSS "not-allowed" mas clicável com force.
      // Clicar o botão de seta dentro de #el-card_dados-cliente .el-card__header com force: true
      const clienteBtn = page.locator('#el-card_dados-cliente .el-card__header button').first();
      if (await clienteBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        await clienteBtn.scrollIntoViewIfNeeded();
        await clienteBtn.click({ force: true });
        await page.waitForTimeout(2000);
      }

      // DataNascimento (formcontrolname="DataNascimento", tipo el-date-picker)
      const nascInput = page.locator('el-date-picker[formcontrolname="DataNascimento"] input, #el-date-picker_data-nascimento input').first();
      if (await nascInput.isVisible({ timeout: 5000 }).catch(() => false)) {
        await nascInput.fill(input.nascimento);
        await page.keyboard.press("Enter");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Tab");
        await page.waitForTimeout(1000);
      } else {
        warnings.push("DataNascimento não encontrado após expansão de Dados do Cliente.");
      }

      // UF (formcontrolname="CodUf")
      if (input.uf) {
        try {
          await this._selectElChip(page, "CodUf", input.uf, true);
        } catch { warnings.push("CodUf não selecionado."); }
      }
      await page.waitForTimeout(1000);

      // 5. Simule com as melhores condições — só expandir se estiver colapsado.
      // A seção Simule fica ABERTA automaticamente quando Dados do Cliente é preenchido.
      // Clicar o botão quando já aberta iria colapsá-la — verificar classe antes de clicar.
      const simuleCardClass = await page.$eval('#el-card_simulacao', (e) => e.className).catch(() => "collapsed");
      if (simuleCardClass.includes("collapsed")) {
        const simuleBtn = page.locator('#el-card_simulacao .el-card__header button').first();
        if (await simuleBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
          await simuleBtn.scrollIntoViewIfNeeded();
          await simuleBtn.click({ force: true });
          await page.waitForTimeout(2000);
        }
      }

      const readMoney = async (fc: string): Promise<number | undefined> => {
        const v = await page.locator(`input[formcontrolname="${fc}"]`).first().inputValue().catch(() => "");
        const m = v.match(/[\d.]+,\d{2}/);
        return m ? parseFloat(m[0].replace(/\./g, "").replace(",", ".")) : undefined;
      };
      // Campo monetário com máscara: fill("") limpa de verdade (Backspace/Ctrl+A não limpam e a
      // máscara concatena os dígitos ao valor pré-preenchido). Digita centavos e confere o valor lido.
      const fillMoney = async (fc: string, valorBRL: number) => {
        const inp = page.locator(`input[formcontrolname="${fc}"]`).first();
        if (!(await inp.isVisible({ timeout: 3000 }).catch(() => false))) return;
        await inp.scrollIntoViewIfNeeded();
        for (let t = 0; t < 3; t++) {
          await inp.fill("");
          await inp.click();
          await page.keyboard.type(Math.round(valorBRL * 100).toString(), { delay: 60 });
          await page.waitForTimeout(400);
          await page.keyboard.press("Tab");
          await page.waitForTimeout(600);
          if ((await readMoney(fc)) === round2(valorBRL)) return;
        }
      };
      const dumpInputs = async (tag: string) => {
        if (!process.env.PORTALFIN_DEBUG) return;
        const all = await page.$$eval("input[formcontrolname]", (els: any[]) => els.map((e) => `${e.getAttribute("formcontrolname")}=${e.value}`));
        console.error(`[daycoval] ${tag}: ${all.join(" | ")}`);
      };
      const listOptions = async (fc: string): Promise<string[]> => {
        const comp = page.locator(`el-select-autocomplete[formcontrolname="${fc}"]`).first();
        await comp.scrollIntoViewIfNeeded();
        await comp.click();
        await page.waitForTimeout(1000);
        await page.waitForSelector(".cdk-option", { timeout: 10000 }).catch(() => {});
        const opts = await page.$$eval(".cdk-option", (els) => els.map((e) => e.textContent?.trim() ?? ""));
        return opts;
      };
      const pickOption = async (fc: string, idx: number) => {
        // O dropdown já está aberto após listOptions; reabrir se necessário.
        if (!(await page.locator(".cdk-option").first().isVisible().catch(() => false))) {
          await page.locator(`el-select-autocomplete[formcontrolname="${fc}"]`).first().click();
          await page.waitForSelector(".cdk-option", { timeout: 10000 });
        }
        await page.locator(".cdk-option").nth(idx).click();
        await page.waitForTimeout(1500);
      };
      const closeDropdown = async () => {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
      };
      const extractPrazos = async (produto: string, tabela: string): Promise<DaycovalPrazo[]> => {
        const txt = (await page.innerText("body")).replace(/\s+/g, " ");
        if (process.env.PORTALFIN_DEBUG) {
          const ts = Date.now();
          const fs = await import("node:fs");
          fs.writeFileSync(`/tmp/daycoval_${ts}.txt`, txt);
          await page.screenshot({ path: `/tmp/daycoval_${ts}.png`, fullPage: true });
        }
        // Cartão: "24 x de R$ 2.164,68 Renda mínima: R$ 8.113,67"
        const re = /(\d+)\s*[xX×]\s*(?:de\s*)?R\$\s*([\d.]+,\d{2})(?:\s*Renda\s*m[ií]nima:?\s*R\$\s*([\d.]+,\d{2}))?/g;
        const num = (x: string) => parseFloat(x.replace(/\./g, "").replace(",", "."));
        const map = new Map<number, DaycovalPrazo>();
        for (const m of txt.matchAll(re)) {
          const prazo = parseInt(m[1]);
          const parcela = num(m[2]);
          if (prazo >= 6 && prazo <= 72 && parcela > 100 && !map.has(prazo)) {
            map.set(prazo, { prazo, parcela, rendaMinima: m[3] ? num(m[3]) : undefined, produto, tabela });
          }
        }
        return [...map.values()].sort((a, b) => a.prazo - b.prazo);
      };

      // Produto × Tabela: percorre todas as combinações (máx. MAX_COMBOS) para listar todos os prazos.
      const MAX_COMBOS = Number(process.env.PORTALFIN_MAX_COMBOS ?? 8);
      await page.waitForSelector('el-select-autocomplete[formcontrolname="CodTabelaProduto"]', { timeout: 8000 }).catch(() => {});
      const produtos = await listOptions("CodTabelaProduto");
      await closeDropdown();
      if (!produtos.length) warnings.push("Nenhum Produto disponível no portal.");

      const tabelasRes: DaycovalTabelaResultado[] = [];
      let combos = 0;
      let entradaMinima: number | undefined;
      let entradaUsada: number | undefined;
      let entradaAjustada = false;
      let valorFinanciado: number | undefined;
      let valorMercado: number | undefined;

      for (let pi = 0; pi < produtos.length && combos < MAX_COMBOS; pi++) {
        await pickOption("CodTabelaProduto", pi).catch(async () => {
          await listOptions("CodTabelaProduto");
          await pickOption("CodTabelaProduto", pi);
        });
        await page.waitForTimeout(2500); // Tabelas carregam depois do Produto
        const tabelas = await listOptions("CodTabelaFinanciamento");
        await closeDropdown();
        for (let ti = 0; ti < tabelas.length && combos < MAX_COMBOS; ti++) {
          combos++;
          try {
            await pickOption("CodTabelaFinanciamento", ti).catch(async () => {
              await listOptions("CodTabelaFinanciamento");
              await pickOption("CodTabelaFinanciamento", ti);
            });
            await page.waitForTimeout(1000);

            // Valor do veículo → o portal recalcula a entrada para o mínimo da tabela.
            if ((await readMoney("VeiculoValor")) !== round2(input.preco)) await fillMoney("VeiculoValor", input.preco);
            valorMercado = await readMoney("VlrMercado");
            const minPortal = await readMoney("VeiculoEntrada");
            if (minPortal !== undefined) entradaMinima = minPortal;
            const alvo = minPortal !== undefined && input.entrada < minPortal ? minPortal : input.entrada;
            entradaAjustada = alvo !== input.entrada;
            if ((await readMoney("VeiculoEntrada")) !== round2(alvo)) await fillMoney("VeiculoEntrada", alvo);
            entradaUsada = (await readMoney("VeiculoEntrada")) ?? alvo;
            valorFinanciado = (await readMoney("VlrFinanciado")) ?? round2(input.preco - entradaUsada);
            await dumpInputs(`${produtos[pi]} / ${tabelas[ti]}`);

            const recalcBtn = page.locator('button:has-text("Recalcular")').first();
            if (await recalcBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
              await recalcBtn.click();
              await page.waitForTimeout(5000);
            } else {
              warnings.push("Botão 'Recalcular parcela' não encontrado.");
            }
            const prazos = await extractPrazos(produtos[pi], tabelas[ti]);
            tabelasRes.push({ produto: produtos[pi], tabela: tabelas[ti], prazos });
          } catch (e) {
            warnings.push(`Tabela "${tabelas[ti]}" (${produtos[pi]}): ${(e as Error).message.split("\n")[0]}`);
          }
        }
      }
      if (produtos.length && combos >= MAX_COMBOS) warnings.push(`Limite de ${MAX_COMBOS} combinações Produto×Tabela atingido; defina PORTALFIN_MAX_COMBOS para ver mais.`);

      // Consolida: maior retorno por prazo entre todas as tabelas (maior parcela = maior comissão do
      // lojista, mesma lógica do Santander/C6/outros). Na prática cada Produto só expõe 1 Tabela
      // (sem seletor de retorno real); o máximo é mantido para o caso de alguma combinação expor mais.
      const maxRetornoPorPrazo = new Map<number, DaycovalPrazo>();
      for (const t of tabelasRes) for (const p of t.prazos) {
        const cur = maxRetornoPorPrazo.get(p.prazo);
        if (!cur || p.parcela > cur.parcela) maxRetornoPorPrazo.set(p.prazo, p);
      }
      const prazos = [...maxRetornoPorPrazo.values()].sort((a, b) => a.prazo - b.prazo);
      const base = {
        valorFinanciado: valorFinanciado ?? round2(input.preco - input.entrada),
        valorMercado,
        entradaMinima,
        entradaUsada,
        entradaAjustada,
        tabelas: tabelasRes,
      };

      if (prazos.length) {
        return { status: "aprovado", motivo: `Daycoval: ${prazos.length} prazo(s) em ${tabelasRes.filter((t) => t.prazos.length).length} tabela(s).`, ...base, prazos, warnings };
      }
      return {
        status: "resultado_desconhecido",
        motivo: "Daycoval: simulação executada mas parcelas não foram extraídas. Verificar seletores de resultado.",
        ...base,
        prazos: [],
        warnings: [...warnings, "Prazos não extraídos. Pode ser que o portal exija ação adicional ou que o perfil seja recusado."],
      };
    } finally {
      await sess.close();
    }
  }
}

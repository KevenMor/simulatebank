/**
 * bv-auth-server — Chrome real (CDP) para login e simulação BV.
 * Contrato: POST /login, POST /simulate, GET /health (porta BV_AUTH_SERVER_PORT ou 3131).
 */
import { spawn } from "node:child_process";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../../env.ts";
import { launchSession } from "../../core/playwright_helper.ts";

loadEnv();

const PORT = Number(process.env.BV_AUTH_SERVER_PORT ?? 3131);
const CDP_PORT = Number(process.env.BV_CDP_PORT ?? 9222);
const CDP_URL = process.env.BV_CDP_URL ?? `http://127.0.0.1:${CDP_PORT}`;
const LOGIN_URL = "https://parceiro.bv.com.br/ng-gpar-base-login/";
const DASHBOARD_URL = "https://parceiro.bv.com.br/ng-ppar-base-dashboard/dashboard";

let cachedCookies: string | null = null;
let sessionExpires = 0;
let loginBusy = false;

async function ensureChromeCdp(): Promise<void> {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) return;
  } catch {
    /* abrir Chrome */
  }
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/chrome_cdp.sh");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("bash", [script, String(CDP_PORT)], { stdio: "inherit" });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`chrome_cdp.sh exit ${code}`))));
  });
}

async function bvLoginViaCdp(): Promise<{ cookies: string; expiresAt: number }> {
  const user = process.env.BV_USER;
  const pass = process.env.BV_PASS;
  if (!user || !pass) throw new Error("BV_USER/BV_PASS não definidos");

  await ensureChromeCdp();
  const sess = await launchSession({ cdpUrl: CDP_URL, timeoutMs: 120_000 });
  try {
    const page = sess.page;
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(2000);
    try {
      await page.click("#onetrust-accept-btn-handler", { timeout: 5000 });
      await page.waitForTimeout(1000);
    } catch {
      /* banner opcional */
    }

    const onLogin = page.url().includes("ng-gpar-base-login");
    if (onLogin) {
      await page.waitForSelector("#mat-input-0", { timeout: 30_000 });
      await page.click("#mat-input-0");
      await page.keyboard.type(user, { delay: 80 });
      await page.waitForTimeout(400);
      await page.click("#mat-input-1");
      await page.keyboard.type(pass, { delay: 80 });
      await page.keyboard.press("Tab");
      await page.waitForTimeout(3000);
      await page.locator('button:has-text("Entrar")').first().click();
      await page.waitForURL((url) => !url.href.includes("ng-gpar-base-login"), { timeout: 120_000 });
    }

    const cookies = await sess.context.cookies();
    const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    if (!cookieStr) throw new Error("Login BV sem cookies");

    const expiresAt = Date.now() + 4 * 3600_000;
    cachedCookies = cookieStr;
    sessionExpires = expiresAt;
    return { cookies: cookieStr, expiresAt };
  } finally {
    await sess.close();
  }
}

async function ensureSession(): Promise<void> {
  if (cachedCookies && Date.now() < sessionExpires - 5 * 60_000) return;
  if (loginBusy) {
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (cachedCookies && Date.now() < sessionExpires - 5 * 60_000) return;
      if (!loginBusy) break;
    }
  }
  loginBusy = true;
  try {
    await bvLoginViaCdp();
  } finally {
    loginBusy = false;
  }
}

interface SimulateBody {
  cpf?: string;
  placa?: string;
  preco?: number;
  // km/uf: BV preenche "Até 120 mil"/UF da placa automaticamente; override ainda não mapeado.
  km?: number;
  uf?: string;
  versao?: string;
}

interface BuscaVeiculoItem {
  descricaoVersao?: string;
  descricaoModeloVersaoCompleta?: string;
  valorMercado?: number;
}

/** Navega no portal logado, preenche a simulação e captura a resposta real de /v1/simulacao. */
async function bvSimulateViaCdp(input: SimulateBody): Promise<unknown> {
  await ensureSession();
  await ensureChromeCdp();
  const sess = await launchSession({ cdpUrl: CDP_URL, timeoutMs: 240_000 });
  try {
    const page = sess.page;
    const cpf = (input.cpf ?? "").replace(/\D/g, "");
    const placa = (input.placa ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cpf || !placa) throw new Error("cpf e placa obrigatórios");

    await page.goto(DASHBOARD_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(2000);
    try {
      await page.click("#onetrust-accept-btn-handler", { timeout: 5000 });
      await page.waitForTimeout(1000);
    } catch {
      /* banner opcional */
    }

    if (page.url().includes("ng-gpar-base-login")) {
      cachedCookies = null;
      sessionExpires = 0;
      throw new Error("Sessão BV expirada — tente novamente");
    }

    await page.locator('text="Nova proposta"').first().click({ timeout: 30_000 });
    await page.waitForURL((url) => url.href.includes("ng15-ppar-base-portal/simulacao"), { timeout: 60_000 });
    await page.waitForTimeout(2000);

    // CPF/CNPJ — dispara geração do N.º da simulação no backend; o campo de placa
    // só habilita depois que o CPF é validado (blur) e o backend responde.
    const cpfInput = page.locator('input[formcontrolname="documentNumber"]');
    await cpfInput.click({ timeout: 15_000 });
    await page.keyboard.type(cpf, { delay: 60 });
    await page.keyboard.press("Tab");

    const placaInput = page.locator('input[formcontrolname="licensePlate"]');
    await placaInput.waitFor({ state: "visible", timeout: 15_000 });
    const esperaPlaca = async (tentativas: number) => {
      for (let i = 0; i < tentativas; i++) {
        if (!(await placaInput.isDisabled())) return true;
        await page.waitForTimeout(500);
      }
      return !(await placaInput.isDisabled());
    };
    let placaLiberada = await esperaPlaca(60);
    if (!placaLiberada) {
      // Backend do BV às vezes não responde ao primeiro blur do CPF: redigita uma vez e espera mais.
      console.log("[bv] placa não habilitou em 30 s; redigitando o CPF");
      await cpfInput.click({ clickCount: 3, timeout: 15_000 });
      await page.keyboard.press("Backspace");
      await page.keyboard.type(cpf, { delay: 60 });
      await page.keyboard.press("Tab");
      placaLiberada = await esperaPlaca(120);
    }
    if (!placaLiberada) throw new Error("Campo de placa não habilitou após CPF — CPF inválido ou sessão instável");
    // backend ainda está processando CPF (preenche UF/Km automaticamente) quando o campo habilita
    await page.waitForTimeout(3000);

    // Placa — dispara /v1/busca-veiculo (debounced) com as versões e valores de mercado
    await placaInput.click({ timeout: 15_000 });
    const buscaVeiculoPromise = page.waitForResponse(
      (res) => res.url().includes("/simulacao-cdcg-bff/v1/busca-veiculo") && res.request().method() === "POST",
      { timeout: 60_000 },
    );
    await page.keyboard.type(placa, { delay: 80 });
    await page.keyboard.press("Tab");
    await page.waitForTimeout(500);
    console.log("[bv] valor do campo placa após digitação:", await placaInput.inputValue());
    const buscaRes = await buscaVeiculoPromise;
    const buscaJson = (await buscaRes.json()) as { buscaPlaca?: { listaVeiculo?: BuscaVeiculoItem[] } };
    const lista = buscaJson.buscaPlaca?.listaVeiculo ?? [];
    if (!lista.length) throw new Error(`busca-veiculo não retornou versões para a placa ${placa}`);

    const versaoFiltro = (input.versao ?? "").trim().toLowerCase();
    const escolhida = versaoFiltro
      ? lista.find(
          (v) =>
            (v.descricaoVersao ?? "").toLowerCase().includes(versaoFiltro) ||
            (v.descricaoModeloVersaoCompleta ?? "").toLowerCase().includes(versaoFiltro),
        )
      : lista[0];
    if (!escolhida) throw new Error(`Versão "${input.versao}" não encontrada para a placa ${placa}`);

    // Dropdown "Marca, modelo e versão" — mat-select, não <select> nativo
    await page.locator('[data-cy="dropdown_versions_select"]').click({ timeout: 15_000 });
    await page.waitForTimeout(800);
    const options = page.locator("mat-option");
    const count = await options.count();
    let matchedIndex = -1;
    const alvo1 = (escolhida.descricaoVersao ?? "").toLowerCase();
    const alvo2 = (escolhida.descricaoModeloVersaoCompleta ?? "").toLowerCase();
    for (let i = 0; i < count; i++) {
      const text = (await options.nth(i).textContent())?.trim().toLowerCase() ?? "";
      if (text && ((alvo1 && text.includes(alvo1)) || (alvo2 && text.includes(alvo2)))) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex === -1) matchedIndex = count > 1 ? 1 : 0; // primeira opção costuma ser placeholder
    await options.nth(matchedIndex).click({ timeout: 10_000 });
    await page.waitForTimeout(1000);

    // Valor do veículo — campo currencymask (Angular). Click normal falha por mat-label
    // sobrepondo o input; foco via evaluate + Backspace + digitação de centavos é o que funciona.
    const preco = input.preco ?? Number(escolhida.valorMercado ?? 0);
    if (!preco) throw new Error("Não foi possível determinar o valor do veículo (informe preco ou versao válida)");
    const priceInput = page.locator('[data-cy="input_valorVei"]');
    await priceInput.evaluate((el: HTMLInputElement) => {
      el.focus();
      el.setSelectionRange(0, el.value.length);
    });
    await page.waitForTimeout(200);
    for (let i = 0; i < 30; i++) await page.keyboard.press("Backspace");
    await page.waitForTimeout(200);
    const cents = Math.round(preco * 100).toString();
    await page.keyboard.type(cents, { delay: 60 });
    await page.keyboard.press("Tab");
    await page.waitForTimeout(1500);

    const simularBtn = page.locator('button:has-text("Simular")').first();
    if (await simularBtn.isDisabled()) {
      throw new Error("Botão Simular permaneceu desabilitado — verifique CPF/placa/valor do veículo");
    }

    const simResponsePromise = page.waitForResponse(
      (res) => res.url().includes("/simulacao-cdcg-bff/v1/simulacao") && res.request().method() === "POST",
      { timeout: 60_000 },
    );
    await simularBtn.click({ timeout: 15_000 });
    const simRes = await simResponsePromise;
    const json = (await simRes.json().catch(async () => {
      const t = await simRes.text();
      throw new Error(`Resposta simulação não é JSON: ${t.slice(0, 200)}`);
    })) as { parcela?: unknown; condicoes?: unknown };

    return {
      versaoEscolhida: escolhida.descricaoVersao ?? escolhida.descricaoModeloVersaoCompleta,
      opcoesVersao: lista.map((v) => v.descricaoVersao ?? v.descricaoModeloVersaoCompleta ?? "").filter(Boolean),
      tela: "ng15-ppar-base-portal/simulacao",
      simulacao: { parcela: json.parcela },
    };
  } finally {
    await sess.close();
  }
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", async (_req, res) => {
  try {
    await ensureChromeCdp();
    res.json({ ok: true, cdp: CDP_URL });
  } catch (e) {
    res.status(503).json({ ok: false, error: (e as Error).message });
  }
});

app.post("/login", async (_req, res) => {
  try {
    const out = await bvLoginViaCdp();
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.post("/simulate", async (req, res) => {
  try {
    const data = await bvSimulateViaCdp(req.body as SimulateBody);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`[bv-auth-server] http://127.0.0.1:${PORT} (CDP ${CDP_URL})`);
});

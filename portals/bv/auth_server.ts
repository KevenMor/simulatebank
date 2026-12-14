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
  km?: number;
  uf?: string;
  versao?: string;
}

/** Automação mínima: navega no portal logado e captura resposta da API de simulação. */
async function bvSimulateViaCdp(input: SimulateBody): Promise<unknown> {
  await ensureSession();
  await ensureChromeCdp();
  const sess = await launchSession({ cdpUrl: CDP_URL, timeoutMs: 240_000 });
  try {
    const page = sess.page;
    // TODO: ng-gpar-proposta está desatualizado; a tela real de simulação fica em
    // ng15-ppar-base-portal/simulacao — corrigir quando o fluxo /simulate for fechado.
    await page.goto("https://parceiro.bv.com.br/ng-gpar-proposta/", { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(4000);

    if (page.url().includes("ng-gpar-base-login")) {
      cachedCookies = null;
      sessionExpires = 0;
      throw new Error("Sessão BV expirada — tente novamente");
    }

    const simResponse = page.waitForResponse(
      (res) => /simulac/i.test(res.url()) && res.request().method() === "POST" && res.status() < 500,
      { timeout: 240_000 },
    );

    // Heurística: preencher CPF e placa nos primeiros inputs visíveis do fluxo de proposta.
    const cpf = (input.cpf ?? "").replace(/\D/g, "");
    const placa = (input.placa ?? "").toUpperCase();
    if (!cpf || !placa) throw new Error("cpf e placa obrigatórios");

    const cpfInput = page.locator('input[formcontrolname="cpf"], input[placeholder*="CPF" i]').first();
    if (await cpfInput.count()) {
      await cpfInput.click();
      await cpfInput.fill("");
      await page.keyboard.type(cpf, { delay: 60 });
    }

    const placaInput = page.locator('input[formcontrolname="placa"], input[placeholder*="placa" i]').first();
    if (await placaInput.count()) {
      await placaInput.click();
      await placaInput.fill("");
      await page.keyboard.type(placa, { delay: 60 });
    }

    const avancar = page.locator('button:has-text("Avançar"), button:has-text("Continuar"), button:has-text("Simular")').first();
    if (await avancar.count()) await avancar.click({ timeout: 15_000 }).catch(() => {});

    const res = await simResponse;
    const json = await res.json().catch(async () => {
      const t = await res.text();
      throw new Error(`Resposta simulação não é JSON: ${t.slice(0, 200)}`);
    });
    return json;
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

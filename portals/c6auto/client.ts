/**
 * Cliente C6 Auto (originacaolojista) — somente consulta/simulação.
 * Escopo: login, dados da loja, consulta de placa/veículo, SIMULAR (pré-análise), entrada mínima,
 * taxas e parcelas. NÃO implementa proposta, efetivação, documentos, edição ou cancelamento.
 *
 * Segurança: usuário/senha vêm de variáveis de ambiente (C6_USER, C6_PASS); nada é logado.
 */
import crypto from "node:crypto";
import { HttpSession, WafBlockedError, looksLikeWaf } from "../../core/http.ts";
import { round2 } from "../../core/types.ts";
import { TARIFF_TAX_TEMPLATE } from "./templates.ts";

type Json = Record<string, any>;

const BASE = "https://c6auto.com.br";
const API = `${BASE}/ciphersym`;
const KC = `${BASE}/lgn/realms/brc6auto/protocol/openid-connect`;
const CLIENT_ID = "originacaolojista";
const REDIRECT_URI = `${BASE}/originacaolojista/login`;
const SCOPE = "openid clie:escrita clie:leitura";

// ───────────────────────── cifra do gateway (AES-128-OFB) ─────────────────────────
const AES_KEY = Buffer.from([3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]);
const AES_IV = Buffer.from(Array.from({ length: 16 }, (_, i) => 21 + i));

export function c6Encrypt(plain: string): string {
  const c = crypto.createCipheriv("aes-128-ofb", AES_KEY, AES_IV);
  const b64 = Buffer.from(encodeURI(plain), "latin1").toString("base64");
  return Buffer.concat([c.update(Buffer.from(b64, "latin1")), c.final()]).toString("hex");
}

export function c6Decrypt(hex: string): string {
  const d = crypto.createDecipheriv("aes-128-ofb", AES_KEY, AES_IV);
  const b = Buffer.concat([d.update(Buffer.from(hex, "hex")), d.final()]);
  return decodeURI(Buffer.from(b.toString("latin1"), "base64").toString("latin1"));
}

// ───────────────────────── tipos ─────────────────────────
export interface C6Config {
  user: string;
  pass: string;
  storeCode: number;
  uf: string;
  proxy?: string;
  timeoutMs?: number;
  /** Tarifa de cadastro (TC) cobrada pelo C6 nesta loja, em R$. O portal a embute no cálculo; a API não a informa. */
  registrationFee?: number;
  /** Retorno (comissão do lojista) em %. Omitido = o máximo que o C6 permite (`comissaoMaxima` do pricing); valores maiores são limitados ao máximo. */
  returnPercent?: number;
}

/** TC observada no portal (tela "Tarifa de cadastro R$ 890,00"); sobrescreva com C6_TARIFA_CADASTRO. */
const DEFAULT_REGISTRATION_FEE = 890;

export function c6ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): C6Config {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`Variável de ambiente ${k} não definida.`);
    return v;
  };
  const storeCode = Number(need("C6_STORE_CODE"));
  if (!Number.isFinite(storeCode)) throw new Error("C6_STORE_CODE inválido.");
  return {
    user: need("C6_USER"),
    pass: need("C6_PASS"),
    storeCode,
    uf: env.C6_UF || "SP",
    proxy: env.C6_PROXY || undefined,
    registrationFee: env.C6_TARIFA_CADASTRO ? Number(env.C6_TARIFA_CADASTRO) : DEFAULT_REGISTRATION_FEE,
    returnPercent: env.C6_RETORNO && env.C6_RETORNO.toLowerCase() !== "max" ? Number(env.C6_RETORNO) : undefined,
  };
}

export interface InstallmentReturn {
  installmentNumber: number;
  minimumInputValuePercentage: number;
  recommendedInputValuePercentage: number;
  parcelMaxAmount?: number;
}

export interface PreAnalysisResult {
  idPreAnalysis: number;
  uuid?: string;
  resultStatus?: string;
  message?: string;
  /** Preenchidos quando o C6 reprova a pré-análise (HTTP 400 com corpo de decisão). */
  policyName?: string;
  reasonCreditDecisionCommercial?: string;
  reasonCreditDecisionPartner?: string;
  clientRating: number;
  ratingClass?: string;
  maximumTermToFinance?: number;
  maximumAmountToFinance: number;
  overpricingValue?: number;
  installmentsReturn?: InstallmentReturn[];
  [k: string]: unknown;
}

export interface FipeVehicleOption {
  isBrandNew?: boolean;
  vehicleType?: number | string;
  fipeCode: string;
  brand?: string;
  model?: string;
  fuel: string;
}

export interface PlateInfo {
  chassi?: string;
  marca: string;
  modelo?: string;
  anoModelo?: string;
  combustivel?: string;
  cor?: string;
  codigoFipe?: string;
  vehicleFipeData: FipeVehicleOption[];
  [k: string]: unknown;
}

interface BrandOption {
  descricaoMarca: string;
  identificadorMarca: number | string;
}
interface YearOption {
  year: string;
  fuel: string;
}
interface ModelOption {
  descricaoModelo: string;
  codigoFipe: string;
  idModelo: number | string;
}
interface Pricing {
  tabelaEnquadrada?: string;
  comissaoMaxima?: number;
  taxas: { parcela: number; taxa: number }[];
}
interface ApPackage {
  nmInsuranceAp: string;
  pmtAp: number;
  pmtWithAp: number;
  grossPremiumAp?: number;
  coverageValue?: number;
  customerDraw?: number;
}
interface AssistancePlan {
  name: string;
  premium?: number;
  pmtAssistance: number;
  installmentIncludingInsuranceAmount?: number;
}
interface InstallmentOption {
  optionTermOutput: number;
  optionStatusCode?: string | number;
  maximumInstallmentAmount: number;
  installmentPMTInsuranceDifference?: number;
  firstDueDate?: string;
  lastDueDate?: string;
  releasedAmount?: number;
  commisionValue?: number;
  totalAmountFinanced?: number;
  totalAmountPaid?: number;
  calcContractFee?: number;
  totalApList?: ApPackage[];
  totalAssistanceList?: AssistancePlan[];
  totalTaxList?: { taxCode: string; taxTotalAmount: number }[];
  totalTariffList?: { tariffCode: string; tariffTotalAmount: number }[];
}
interface InstallmentsResponse {
  optionOutputList: InstallmentOption[];
}

/** Percentuais de entrada informados explicitamente (reuso de pré-análise). Fração: 0.5 = 50%. */
export interface C6EntryPercentages {
  [term: number]: { min: number; recommended?: number };
}

export interface C6SimulateInput {
  cpf: string;
  phone: string;
  birthDate: string; // DD/MM/AAAA
  plate: string;
  modelYear: string;
  price: number;
  downPayment: number;
  uf?: string;
  /**
   * Reaproveita uma pré-análise existente (NÃO cria registro novo / consulta de CPF).
   * Exige os dados da pré-análise original; sem eles o cálculo seria inventado.
   */
  reuse?: {
    preAnalysisId: number;
    maximumAmountToFinance: number;
    clientRating: string | number;
    percentages: C6EntryPercentages;
  };
}

export interface C6TermResult {
  term: number;
  minimumEntryPercent: number; // fração (0.5 = 50%)
  minimumEntry: number; // R$
  recommendedEntryPercent: number; // sugestão do portal (fração); informativa, não é imposta
  recommendedEntry: number; // R$
  entryOk: boolean; // a entrada informada cobre a mínima deste prazo?
  entryUsed: number; // entrada usada no cálculo (a informada ou a mínima do C6)
  entryAdjusted: boolean; // true quando a entrada foi elevada ao mínimo automaticamente
  financedAmount: number; // valor financiado com a entrada usada
  rateMonthly?: number; // % a.m.
  installment?: number;
  /** Parcela com Proteção Financeira + Proteção Premiada (Pacote 2), igual ao padrão "com seguros" do portal. */
  installmentWithInsurance?: number;
  insurance?: {
    protecaoFinanceira?: number; // por parcela (obrigatória no portal)
    protecaoPremiada: { pacote: string; porParcela: number; parcelaComSeguros: number; coberturaR$?: number; sorteioClienteR$?: number }[];
    assistenciaVeicular: { plano: string; porParcela: number; premioAnualR$?: number }[]; // opcional
  };
  firstDueDate?: string;
  lastDueDate?: string;
  releasedAmount?: number; // valor liberado (a vista ao lojista/cliente, sem tarifas financiadas)
  commissionValue?: number; // R$ de retorno ao lojista
  totalFinanced?: number; // valor total financiado (inclui IOF, tarifas e seguro)
  iof?: number;
  iofAdicional?: number;
  totalToPay?: number; // parcela × prazo (sem entrada, sem seguro)
  returnPercent: number; // retorno (comissão do lojista) aplicado no cálculo, em %
  tariffs: { registration: number; vehicleAppraisal: number; contractRegistry: number; total: number };
  optionStatus?: string | number;
}

export interface C6SimulationOutput {
  store: { code: number; name?: string; rating: string };
  plate: { plate: string; brand?: string; model?: string; fipeCode: string; fuel: string };
  preAnalysis: {
    id?: number;
    reused: boolean;
    status?: string;
    message?: string;
    policyName?: string;
    reasonCommercial?: string;
    reasonPartner?: string;
    rating: string;
    maximumAmountToFinance: number;
    maximumTermToFinance?: number;
    overpricingValue?: number;
  };
  financedAmount: number;
  terms: C6TermResult[];
  warnings: string[];
}

export class C6Error extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "C6Error";
  }
}

/** Normaliza percentual do portal: valores > 1 são tratados como porcentagem inteira (50 → 0.5). */
export function normalizePct(v: number): number {
  return v > 1 ? v / 100 : v;
}

// ───────────────────────── cliente ─────────────────────────
export class C6AutoClient {
  private readonly http: HttpSession;
  private token?: string;
  private refreshToken?: string;
  private accessExp = 0;
  private accessTtlMs = 0;
  private renewing?: Promise<void>;

  constructor(private readonly cfg: C6Config) {
    this.http = new HttpSession({ proxy: cfg.proxy, timeoutMs: cfg.timeoutMs ?? 30_000 });
  }

  // ---- sessão ----
  /** Garante token válido; renova preventivamente quando faltam poucos minutos (single-flight). */
  async ensureSession(): Promise<void> {
    const margin = Math.min(5 * 60_000, this.accessTtlMs * 0.2);
    if (!this.token || this.accessExp - Date.now() < margin) await this.renew();
  }

  /** Estado da sessão sem consultar CPF. */
  sessionInfo(): { logged: boolean; expiresInSec: number } {
    return { logged: !!this.token, expiresInSec: Math.max(0, Math.round((this.accessExp - Date.now()) / 1000)) };
  }

  private renew(): Promise<void> {
    this.renewing ??= (async () => {
      try {
        let ok = false;
        if (this.refreshToken) ok = await this.tryRefresh();
        if (!ok) await this.login();
        // Obrigatório após login/renovação: sem isso o 1º /simulation devolve 401.
        await this.validateLoginRaw();
      } finally {
        this.renewing = undefined;
      }
    })();
    return this.renewing;
  }

  private async tryRefresh(): Promise<boolean> {
    try {
      await this.tokenRequest({ grant_type: "refresh_token", refresh_token: this.refreshToken!, client_id: CLIENT_ID });
      return true;
    } catch (e) {
      if (e instanceof WafBlockedError) throw e;
      this.refreshToken = undefined;
      return false;
    }
  }

  private async tokenRequest(form: Record<string, string>): Promise<void> {
    const res = await this.http.raw(`${KC}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", origin: BASE },
      body: new URLSearchParams(form).toString(),
    });
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(`${KC}/token`, res.status);
    if (!res.ok) throw new C6Error(`Falha no token (HTTP ${res.status})`, res.status);
    const j = JSON.parse(text) as { access_token: string; refresh_token?: string; expires_in: number };
    this.token = j.access_token;
    this.refreshToken = j.refresh_token ?? this.refreshToken;
    this.accessTtlMs = j.expires_in * 1000;
    this.accessExp = Date.now() + this.accessTtlMs;
  }

  private async follow(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ res: Response; text: string }> {
    let cur = url;
    let cinit = init;
    for (let i = 0; i < 6; i++) {
      const res = await this.http.raw(cur, cinit);
      const text = await res.text();
      if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(cur, res.status);
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc && !loc.startsWith(REDIRECT_URI + "#") && !/[?#&]code=/.test(loc)) {
        cur = new URL(loc, BASE).toString();
        cinit = { headers: { accept: "text/html" } };
        continue;
      }
      return { res, text };
    }
    throw new C6Error("Redirecionamentos demais no login.");
  }

  /** Login Keycloak (authorization code + PKCE), sem navegador. */
  private async login(): Promise<void> {
    this.http.jar.clear();
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authUrl =
      `${KC}/auth?` +
      new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        state: crypto.randomBytes(24).toString("base64url"),
        nonce: crypto.randomBytes(24).toString("base64url"),
        response_mode: "fragment",
        response_type: "code",
        scope: SCOPE,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();

    const page = await this.follow(authUrl, { headers: { accept: "text/html" } });
    const m =
      page.text.match(/<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/) ?? page.text.match(/<form[^>]*action="([^"]+)"[^>]*>/);
    if (!m) throw new C6Error("Formulário de login do C6 não encontrado (layout mudou ou página de bloqueio).");
    const action = m[1].replace(/&amp;/g, "&");

    const res = await this.http.raw(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", origin: BASE },
      body: new URLSearchParams({ username: this.cfg.user, password: this.cfg.pass, credentialId: "" }).toString(),
    });
    const loc = res.headers.get("location");
    const body = loc ? "" : await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), body)) throw new WafBlockedError(action, res.status);
    if (!loc) throw new C6Error("Login C6 recusado (credenciais inválidas ou usuário bloqueado).", res.status);
    const u = new URL(loc, BASE);
    const code = u.searchParams.get("code") ?? new URLSearchParams(u.hash.replace(/^#/, "")).get("code");
    if (!code) throw new C6Error("Login C6 sem código de autorização.");
    await this.tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: CLIENT_ID });
  }

  // ---- transporte cifrado ----
  private qs(params?: Record<string, string | number>): string {
    if (!params) return "";
    const parts = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(c6Encrypt(String(v)))}`);
    return parts.length ? `?${parts.join("&")}` : "";
  }

  private async send(method: "GET" | "POST", path: string, body?: unknown, params?: Record<string, string | number>) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json, text/plain, */*",
      origin: BASE,
      referer: `${BASE}/`,
    };
    let payload: string | undefined;
    if (method === "POST") {
      headers["content-type"] = "application/json";
      payload = JSON.stringify({ enc: c6Encrypt(JSON.stringify(body ?? {})) });
    }
    const url = `${API}${path}${this.qs(params)}`;
    const res = await this.http.raw(url, { method, headers, body: payload });
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(url, res.status);
    return { status: res.status, ok: res.ok, text, url };
  }

  private parse(text: string): any {
    if (!text) return undefined;
    const j = JSON.parse(text);
    return j && typeof j.enc === "string" ? JSON.parse(c6Decrypt(j.enc)) : j;
  }

  private errorDetail(text: string): string {
    try {
      const j = JSON.parse(text);
      const inner = typeof j?.enc === "string" ? c6Decrypt(j.enc) : JSON.stringify(j);
      return inner.slice(0, 300);
    } catch {
      return text.slice(0, 200);
    }
  }

  private async call<T = any>(method: "GET" | "POST", path: string, body?: unknown, params?: Record<string, string | number>): Promise<T> {
    await this.ensureSession();
    let r = await this.send(method, path, body, params);
    if (r.status === 401 || r.status === 403) {
      await this.renew(); // WAF já foi tratado em send() (lança WafBlockedError, sem renovar)
      r = await this.send(method, path, body, params);
    }
    if (!r.ok) throw new C6Error(`C6 ${method} ${path} → HTTP ${r.status}: ${this.errorDetail(r.text)}`, r.status);
    const parsed = this.parse(r.text) as T;
    return parsed;
  }

  // ---- endpoints (somente leitura/simulação) ----
  private async validateLoginRaw(): Promise<void> {
    const r = await this.send("POST", "/login/clients/login/validation", {});
    if (!r.ok) throw new C6Error(`validateLogin → HTTP ${r.status}: ${this.errorDetail(r.text)}`, r.status);
  }

  getStore(code: number): Promise<Json> {
    return this.call("POST", "/simulation/loja", { codigoLoja: code });
  }

  /** Resumo do painel de propostas por etapa (id, nome, total). Somente leitura; não consulta CPF. */
  async proposalStageSummary(): Promise<{ id: number; name: string; total: number }[]> {
    const r: Json = await this.call("POST", "/merchant-panel/proposals/stagechannel/store", { storeCode: this.cfg.storeCode });
    return ((r?.stageChannels ?? []) as Json[]).map((x) => ({ id: x.id, name: x.name, total: x.totalProposals }));
  }

  productFraming(uf: string, product = "AUTO"): Promise<Json> {
    return this.call("POST", "/simulation/productFraming", {
      cdProduto: product,
      idUf: uf,
      tpPessoa: "F",
      cdProdutoParam: [
        "preanalysis.taxi.flag",
        "preanalysis.adapted.vehicle",
        "product.group.secured.loan",
        "preanalysis.max.vehicle.age",
        "formalization.fg.busca.placa",
        "toggle.product.matriz.param",
      ],
    });
  }

  checkCpf(cpf: string, storeCode: number): Promise<Json> {
    return this.call("POST", "/simulation/proposal/cpf", { document: cpf, codeStore: storeCode, codePage: 1, productGroupCode: "FIN" });
  }

  validPlate(plate: string): Promise<PlateInfo> {
    return this.call("POST", "/simulation/valid/plate", { plate, cdProductGroup: "FIN" });
  }

  getBrands(vehicleType = 1, product = "AUTO"): Promise<BrandOption[]> {
    return this.call("GET", "/simulation/minimaldata/brand", undefined, { identificadorTipoVeiculo: vehicleType, cdProduto: product });
  }

  getYears(brandId: number | string, uf: string, product = "AUTO"): Promise<YearOption[]> {
    return this.call("GET", "/simulation/minimaldata/year", undefined, { identificadorMarca: brandId, cdProduto: product, tpPessoa: "F", uf });
  }

  getModels(brandId: number | string, year: string, fuel: string): Promise<ModelOption[]> {
    return this.call("GET", "/simulation/minimaldata/model", undefined, { identificadorMarca: brandId, identificadorAno: year, identificadorCombustivel: fuel });
  }

  /** SIMULAR: cria pré-análise no portal e CONSULTA O CPF do cliente. Use com parcimônia. */
  async submitPreAnalysis(body: Json): Promise<PreAnalysisResult> {
    const path = "/simulation/client/pre-analysis/submission";
    await this.ensureSession();
    let r = await this.send("POST", path, body);
    if (r.status === 401 || r.status === 403) {
      await this.renew();
      r = await this.send("POST", path, body);
    }
    if (r.ok) {
      const parsed = this.parse(r.text) as PreAnalysisResult;
      return parsed;
    }
    // O C6 responde reprovação de crédito com HTTP 400 e o corpo da decisão: é resultado, não falha.
    if (r.status === 400) {
      try {
        const j = this.parse(r.text);
        if (j && typeof j.resultStatus === "string") {
          return { idPreAnalysis: 0, clientRating: 0, maximumAmountToFinance: 0, ...j } as PreAnalysisResult;
        }
      } catch {
        // corpo ilegível: cai no erro genérico abaixo
      }
    }
    throw new C6Error(`C6 POST ${path} → HTTP ${r.status}: ${this.errorDetail(r.text)}`, r.status);
  }

  private stateRegistrationFee(cpf: string): Promise<Json> {
    return this.call("POST", "/simulation/stateRegistrationFee/demandPayment", { cpf });
  }
  private inputCalculation(body: Json): Promise<Json> {
    return this.call("POST", "/simulation/minimaldata/inputcalculation", body);
  }
  private pricing(body: Json): Promise<Pricing> {
    return this.call("POST", "/simulation/pricing", body);
  }
  private installments(body: Json, term = 36, vehicleType = 1): Promise<InstallmentsResponse> {
    return this.call("POST", "/simulation/calculation/installments", body, { assistancePackage: 0, vehicleType, term });
  }
  private insuranceBundles(body: Json, storeCode: number, term = 36, vehicleType = 1): Promise<InstallmentsResponse> {
    return this.call("POST", "/simulation/calculation/insurance/bundles", body, { vehicleType, codigoLoja: storeCode, assistancePackage: 0, term });
  }

  /** Consulta de placa/FIPE (não cria pré-análise nem consulta CPF). */
  async lookupPlate(plate: string): Promise<PlateInfo> {
    return this.validPlate(plate.toUpperCase());
  }

  // ---- fluxo completo até a simulação ----
  async simulate(input: C6SimulateInput): Promise<C6SimulationOutput> {
    const { storeCode } = this.cfg;
    const uf = input.uf ?? this.cfg.uf;
    const warnings: string[] = [];

    const store = await this.getStore(storeCode);
    const autoProduct = (store.produto as Json[] | undefined)?.find((p) => p.codigoProduto === "AUTO");
    if (!autoProduct) throw new C6Error("Loja sem produto AUTO habilitado.");
    const ratingStore = String(autoProduct.vlRating);
    const branchCode = String(store.codigoFilial);

    await this.productFraming(uf);
    await this.checkCpf(input.cpf, storeCode);
    const plate = await this.validPlate(input.plate);

    // resolve marca / ano+combustível / modelo (prefere Flex)
    const fipeChoices = [...plate.vehicleFipeData].sort((a, b) => Number(b.fuel === "Flex") - Number(a.fuel === "Flex"));
    const brands = await this.getBrands();
    const brandName = (fipeChoices[0]?.brand ?? plate.marca).toLowerCase();
    const brand = brands.find((b) => b.descricaoMarca.toLowerCase() === brandName);
    if (!brand) throw new C6Error(`Marca não encontrada no C6: ${brandName}`);
    const years = await this.getYears(brand.identificadorMarca, uf);
    let chosen: { fipe: FipeVehicleOption; model: ModelOption; fuel: string } | undefined;
    for (const f of fipeChoices) {
      const yf = years.find((y) => y.year === input.modelYear && y.fuel.toLowerCase() === f.fuel.toLowerCase());
      if (!yf) continue;
      const models = await this.getModels(brand.identificadorMarca, input.modelYear, yf.fuel);
      const model = models.find((m) => m.codigoFipe === f.fipeCode);
      if (model) {
        chosen = { fipe: f, model, fuel: yf.fuel };
        break;
      }
    }
    if (!chosen) throw new C6Error("Modelo FIPE não localizado para a placa/ano informados.");
    const { fipe, model } = chosen;

    // SIMULAR (ou reaproveita pré-análise com dados explícitos)
    let idPre: number | undefined;
    let maxFin: number;
    let rating: string;
    let pre: PreAnalysisResult | undefined;
    let pct: Record<number, number>;
    if (input.reuse) {
      idPre = input.reuse.preAnalysisId;
      maxFin = input.reuse.maximumAmountToFinance;
      rating = String(input.reuse.clientRating);
      pct = Object.fromEntries(Object.entries(input.reuse.percentages).map(([t, v]) => [Number(t), normalizePct(v.min)]));
    } else {
      pre = await this.submitPreAnalysis({
        productCode: "AUTO",
        groupProductCode: "FIN",
        personType: "PF",
        documentNumber: input.cpf,
        birthDate: input.birthDate,
        telephoneNumber: input.phone,
        fipeCode: fipe.fipeCode,
        yearModel: input.modelYear,
        price: input.price,
        preAnalysisInputValue: input.downPayment,
        stateLicensing: uf,
        hasIndicativeDriverLicense: true,
        isAdaptedVehicle: false,
        isTaxDriver: false,
        storeCode,
        branchCode,
        ratingStore,
        flag0KM: false,
        vehicleType: "1",
        plateNumber: input.plate,
      });
      idPre = pre.idPreAnalysis || undefined;
      maxFin = pre.maximumAmountToFinance;
      rating = String(Math.round(pre.clientRating));
      pct = Object.fromEntries((pre.installmentsReturn ?? []).map((r) => [r.installmentNumber, normalizePct(r.minimumInputValuePercentage)]));
    }

    const recommended: Record<number, number> = input.reuse
      ? Object.fromEntries(Object.entries(input.reuse.percentages).map(([t, v]) => [Number(t), normalizePct(v.recommended ?? v.min)]))
      : Object.fromEntries((pre!.installmentsReturn ?? []).map((r) => [r.installmentNumber, normalizePct(r.recommendedInputValuePercentage)]));

    const terms = Object.keys(pct).map(Number).filter((t) => t > 0).sort((a, b) => a - b);
    const principal = round2(input.price - input.downPayment);
    const head = {
      store: { code: storeCode, name: (store.nomeLoja ?? store.razaoSocial) as string | undefined, rating: ratingStore },
      plate: { plate: input.plate, brand: fipe.brand ?? plate.marca, model: model.descricaoModelo, fipeCode: fipe.fipeCode, fuel: chosen.fuel },
      preAnalysis: {
        id: idPre,
        reused: !!input.reuse,
        status: pre?.resultStatus,
        message: pre?.message,
        policyName: pre?.policyName,
        reasonCommercial: pre?.reasonCreditDecisionCommercial,
        reasonPartner: pre?.reasonCreditDecisionPartner,
        rating,
        maximumAmountToFinance: maxFin,
        maximumTermToFinance: pre?.maximumTermToFinance,
        overpricingValue: pre?.overpricingValue,
      },
      financedAmount: principal,
    };
    if (!terms.length) {
      // Pré-análise sem prazos (ex.: recusa): devolve o que o C6 informou para o adaptador decidir.
      warnings.push("O C6 não devolveu prazos/percentuais de entrada (installmentsReturn vazio).");
      return { ...head, terms: [], warnings };
    }

    // A consulta de CPF já foi feita; se algo falhar daqui em diante, devolve os dados para reaproveitar (reuse) sem nova consulta.
    try {
      const regFee = (await this.stateRegistrationFee(input.cpf)) as { charge?: boolean };
      const chargeRegistration = regFee?.charge !== false; // o banco informa se cobra TC para este CPF
      await this.inputCalculation({
        codigoFipe: fipe.fipeCode,
        anoModelo: input.modelYear,
        valorVeiculo: input.price,
        valorMaximoFinanciavel: maxFin,
        parcelas: terms.map((n) => ({ numeroParcela: n, porcentagemMinima: pct[n], porcentagemRecomendada: recommended[n] ?? pct[n] })),
        cdProduto: "AUTO",
        grupoProduto: "FIN",
      });

      // Entrada efetiva por prazo: a informada ou, se insuficiente, a mínima do C6 (ajuste automático).
      const minEntry: Record<number, number> = {};
      for (const t of terms) minEntry[t] = round2(input.price - maxFin + maxFin * pct[t]);
      const groups = new Map<number, number[]>();
      for (const t of terms) {
        if (minEntry[t] >= input.price - 0.005) {
          warnings.push(`${t}x indisponível no C6 para este veículo/cliente (entrada mínima = 100% do preço).`);
          continue;
        }
        const entry = round2(Math.min(input.price, Math.max(input.downPayment, minEntry[t])));
        groups.set(entry, [...(groups.get(entry) ?? []), t]);
      }
      const out: C6TermResult[] = [];
      for (const [entry, ts] of [...groups].sort((x, y) => x[0] - y[0])) {
        out.push(
          ...(await this.quote({
            input, uf, storeCode, ratingStore, rating, maxFin, idPre, brand, model, fipe, pct, minEntry, warnings, entry, terms: ts, chargeRegistration, recommended,
          })),
        );
      }
      if (!out.length) throw new C6Error("O C6 não devolveu taxas para nenhum prazo.");
      out.sort((x, y) => x.term - y.term);

      return { ...head, terms: out, warnings };
    } catch (e) {
      if (e instanceof WafBlockedError || input.reuse || !(e instanceof Error)) throw e;
      const reuse = { preAnalysisId: idPre, maximumAmountToFinance: maxFin, clientRating: rating, percentages: Object.fromEntries(terms.map((t) => [t, { min: pct[t], recommended: recommended[t] }])) };
      throw new C6Error(`${e.message} [pré-análise já criada; reaproveitável via reuse=${JSON.stringify(reuse)}]`, e instanceof C6Error ? e.status : undefined);
    }
  }

  /** Repete uma vez chamadas de cálculo (sem consulta de CPF) quando o C6 responde erro 5xx transitório. */
  private async retry5xx<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof C6Error && e.status !== undefined && e.status >= 500) {
        await new Promise((r) => setTimeout(r, 1500));
        return fn();
      }
      throw e;
    }
  }

  /** Preço + parcelas (com e sem seguro) de um conjunto de prazos para uma entrada. Não consulta CPF. */
  private async quote(c: {
    input: C6SimulateInput;
    uf: string;
    storeCode: number;
    ratingStore: string;
    rating: string;
    maxFin: number;
    idPre: number | undefined;
    brand: BrandOption;
    model: ModelOption;
    fipe: FipeVehicleOption;
    pct: Record<number, number>;
    minEntry: Record<number, number>;
    warnings: string[];
    entry: number;
    terms: number[];
    chargeRegistration: boolean;
    recommended: Record<number, number>;
  }): Promise<C6TermResult[]> {
    const { input, uf, storeCode, ratingStore, rating, maxFin, idPre, brand, model, fipe, pct, minEntry, warnings, entry } = c;
    const principal = round2(input.price - entry);
    const pricingBody = (comissao: string | null): Json => ({
      ltv: 0,
      codigoProduto: "AUTO",
      codigoLoja: storeCode,
      segmentoLoja: ratingStore,
      codigoCupom: null,
      licensingUf: uf,
      plano49Flag: false,
      veiculo: { anoModelo: input.modelYear, marca: brand.identificadorMarca, modelo: model.idModelo, tipo: 1, fipe: fipe.fipeCode, brandNew: false },
      cliente: { cpf: input.cpf, dataNascimento: input.birthDate, rating, fgCliente: "S", fgCnh: "S" },
      financiamento: {
        formaPagamento: 1,
        valorEntrada: entry,
        valorComSuperfaturamento: round2(input.price - maxFin),
        valorComMola: maxFin,
        valorPrincipal: principal,
        percentualEntrada: Math.round((entry / input.price) * 100),
      },
      skipCommissionAdjustmentFactor: false,
      comissao,
      outroParcelamento: null,
    });
    // Retorno = comissão do lojista (0–comissaoMaxima %). Sempre o máximo, salvo C6_RETORNO menor.
    let priced = await this.retry5xx(() => this.pricing(pricingBody(null)));
    const maxReturn = Number(priced.comissaoMaxima ?? 0);
    const returnPercent = Math.max(0, Math.min(this.cfg.returnPercent ?? maxReturn, maxReturn));
    if (returnPercent > 0) priced = await this.retry5xx(() => this.pricing(pricingBody(String(returnPercent))));

    const priceable = c.terms.filter((t) => {
      const has = priced.taxas?.some((x) => x.parcela === t);
      if (!has) warnings.push(`Sem taxa para ${t}x no C6; prazo ignorado.`);
      return has;
    });
    if (!priceable.length) return [];

    const now = new Date();
    const day = (offset: number) => new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + offset)).toISOString().slice(0, 10);
    const optionsList = priceable.map((t) => {
      const rate = priced.taxas.find((x) => x.parcela === t)!.taxa;
      const cap = t > 48 ? 999999.9 : maxFin;
      return {
        subsidyindicator: true,
        failedOptionReturnIndicator: true,
        feeCodeType: "ME",
        flexInstallmentList: [],
        maximumApprovedAmount: cap,
        maximumPMT: cap,
        minimumPMT: 0,
        optionTerm: t,
        periodRateList: [{ contractFee: rate, returnFee: rate, finalDate: "2999-01-01", initialDate: "1900-01-01", shopkeeperLiabilityFee: 0 }],
        returnRateCodeList: ["AIRR360", "MIRR360", "MER", "AER", "DER"],
        coupon: false,
      };
    });
    const calcBody: Json = {
      productCode: "AUTO",
      storeCode,
      modelYear: Number(input.modelYear),
      rating,
      storeSegment: ratingStore,
      segment: "MULTIMARCA",
      licensingState: uf,
      principalAmount: principal,
      adjustsInterestFinalInstallment: true,
      amortizationSystem: "NST",
      ascPlan: false,
      base360MonthlyPlan: true,
      firstDueDate: day(30),
      baseInstallmentsDay: Number(day(30).slice(8, 10)),
      contractDate: day(0),
      days360Conversion: true,
      financingAmount: principal,
      firstFixedPeriod30: false,
      firstMonthOccurrenceOption: 0,
      frequencyOccurrence: 0,
      greaterFactor: 0,
      initialLinearProRataInterest: false,
      insuranceList: [],
      intervalInstallment: 1,
      lackInstallmentQuantity: 0,
      lackType: "AIQ",
      limitsInterestsFirstInstallment: false,
      listOccurrenceMonths: [],
      optionsList,
      standardQuotaFixedFactor: 1,
      tariffList: TARIFF_TAX_TEMPLATE.tariffList.map((t) =>
        t.tariffCode === "TC" ? { ...t, tariffAmount: c.chargeRegistration ? (this.cfg.registrationFee ?? DEFAULT_REGISTRATION_FEE) : 0 } : t,
      ),
      taxList: TARIFF_TAX_TEMPLATE.taxList.map((t) => (t.taxCode === "COMISSAO" && returnPercent > 0 ? { ...t, taxAliquot: returnPercent, commission: true } : t)),
      typePeriodicityPlan: "M",
      coupon: false,
      idPreAnalysis: idPre,
      brandNew: false,
    };
    let inst: InstallmentsResponse | undefined;
    try {
      inst = await this.retry5xx(() => this.installments(calcBody, 36));
    } catch (e) {
      // pré-análise e taxas vieram do C6; só o cálculo da parcela falhou no backend — não inventamos valores.
      if (!(e instanceof C6Error) || (e.status ?? 0) < 500) throw e;
      warnings.push(`O C6 falhou ao calcular as parcelas (HTTP ${e.status}) para ${priceable.map((t) => `${t}x`).join(", ")}; entrada mínima e taxa estão confirmadas, parcela indisponível.`);
    }
    const bundleOptions = optionsList.map((o) => ({
      ...o,
      periodRateList: o.periodRateList.map((p) => ({ ...p, contractFeeIsurance: null, returnFeeInsurance: null })),
      installmentPMTAmount: inst?.optionOutputList.find((x) => x.optionTermOutput === o.optionTerm)?.maximumInstallmentAmount,
    }));
    // O portal consulta os seguros com o prazo selecionado (term=N); a Assistência só vem para o prazo consultado.
    const bundleByTerm = new Map<number, InstallmentOption>();
    if (inst) {
      const bundleBody = { ...calcBody, optionsList: bundleOptions, entryValue: entry, dateOfBirth: input.birthDate.split("/").reverse().join("-"), documentNumber: input.cpf };
      for (const t of priceable) {
        try {
          const r = await this.insuranceBundles(bundleBody, storeCode, t);
          const opt = r.optionOutputList.find((x) => x.optionTermOutput === t);
          if (opt) bundleByTerm.set(t, opt);
        } catch (e) {
          if (e instanceof WafBlockedError) throw e;
          warnings.push(`Parcela com seguro indisponível no C6 para ${t}x nesta consulta.`);
        }
      }
    }

    const fee = (code: string) => (calcBody.tariffList as { tariffCode: string; tariffAmount: number }[]).find((x) => x.tariffCode === code)?.tariffAmount ?? 0;
    const tariffs = { registration: fee("TC"), vehicleAppraisal: fee("TAB"), contractRegistry: fee("REGISTROCONTRATO"), total: 0 };
    tariffs.total = round2(tariffs.registration + tariffs.vehicleAppraisal + tariffs.contractRegistry);

    return priceable.map((t) => {
      const i = inst?.optionOutputList.find((x) => x.optionTermOutput === t);
      const b = bundleByTerm.get(t);
      const taxOf = (code: string) => b?.totalTaxList?.find((x) => x.taxCode === code)?.taxTotalAmount;
      const premiada = (b?.totalApList ?? []).map((p) => ({
        pacote: p.nmInsuranceAp,
        porParcela: p.pmtAp,
        parcelaComSeguros: p.pmtWithAp,
        "coberturaR$": p.coverageValue,
        "sorteioClienteR$": p.customerDraw,
      }));
      const defaultAp = (b?.totalApList ?? []).find((p) => p.nmInsuranceAp === "Pacote 2") ?? b?.totalApList?.[0];
      return {
        term: t,
        minimumEntryPercent: pct[t],
        minimumEntry: minEntry[t],
        recommendedEntryPercent: c.recommended[t] ?? pct[t],
        recommendedEntry: round2(input.price * (c.recommended[t] ?? pct[t])),
        entryOk: input.downPayment + 0.005 >= minEntry[t],
        entryUsed: entry,
        entryAdjusted: entry > input.downPayment + 0.005,
        financedAmount: principal,
        rateMonthly: priced.taxas.find((x) => x.parcela === t)?.taxa,
        installment: i?.maximumInstallmentAmount,
        installmentWithInsurance: defaultAp ? defaultAp.pmtWithAp : b?.maximumInstallmentAmount,
        insurance: b
          ? {
              protecaoFinanceira: b.installmentPMTInsuranceDifference,
              protecaoPremiada: premiada,
              assistenciaVeicular: (b.totalAssistanceList ?? []).map((a) => ({ plano: a.name, porParcela: a.pmtAssistance, "premioAnualR$": a.premium })),
            }
          : undefined,
        firstDueDate: b?.firstDueDate,
        lastDueDate: b?.lastDueDate,
        releasedAmount: b?.releasedAmount,
        commissionValue: b?.commisionValue,
        totalFinanced: b?.totalAmountFinanced,
        iof: taxOf("IOF"),
        iofAdicional: taxOf("IOFAD"),
        returnPercent,
        totalToPay: i ? round2(i.maximumInstallmentAmount * t) : undefined,
        tariffs,
        optionStatus: i?.optionStatusCode,
      };
    });
  }
}

/**
 * Cliente Santander (brpioneer.accenture.com/originacao-auto) — somente simulação.
 * Escopo: login headless, loja/produto, consulta de placa, criação da pré-proposta de simulação e leitura do resultado.
 * NÃO implementa efetivação, documentos, edição ou cancelamento. Todas as chamadas passam por ALLOWED.
 *
 * Segurança: usuário/senha e os identificadores públicos do app vêm de variáveis de ambiente; nada é logado.
 * Sessão só em memória: token de 6 h; ao expirar, novo login (sem captcha, ~8 s). Uma falha de senha NÃO é repetida
 * (evita bloquear a conta): fica em quarentena por LOGIN_COOLDOWN_MS.
 */
import { HttpSession, WafBlockedError, looksLikeWaf } from "../../core/http.ts";
import { SantanderCipher, CipherError, type RequestContext } from "./cipher.ts";

type Json = Record<string, any>;

const BASE = "https://brpioneer.accenture.com";
const API = `${BASE}/cipherasym`;
const TOKEN_URL = `${API}/lgn/realms/brpioneer/protocol/openid-connect/token`;
const REFERER = `${BASE}/originacao-auto/`;
const LOGIN_COOLDOWN_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 1500;

/** Caminhos que este cliente pode chamar (relativos a /cipherasym). Só simulação. */
const ALLOWED: RegExp[] = [
  /^\/sign$/,
  /\/openid-connect\/token$/,
  /^\/auto-login\/auto\/login\/stores$/,
  /^\/autouserprofile\/stores\/\d+\/products$/,
  /^\/auto-simulation\/vehicle\/plate-code\/[A-Z0-9]{7}$/,
  /^\/auto-simulation\/client\/document$/,
  /^\/auto-simulation\/simulation\/parameters$/,
  /^\/auto-simulation\/proposal$/,
  /^\/auto-simulation\/vehicle\/proposal-history$/,
  /^\/auto-proposalpanel\/(1\.0\.0\/)?listProposals\/?$/,
  /^\/auto-simulation\/simulation\/\d+$/,
  /^\/auto-register\/proposal\/stage$/,
  /^\/auto-simulation\/simulation\/conditions$/,
  /^\/auto-simulation\/simulation\/offers$/,
];

export interface SantanderConfig {
  user: string;
  pass: string;
  /** Authorization: Basic do visitante (valor SEM o prefixo "Basic "). Identificador público do app. */
  apiRefVisit: string;
  visitorSecret: string;
  /** Opcional: código da loja (10 dígitos) quando o usuário tem mais de uma. */
  storeCode?: string;
  proxy?: string;
  timeoutMs?: number;
}

export function santanderConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SantanderConfig {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`Variável de ambiente ${k} não definida.`);
    return v;
  };
  return {
    user: need("SANTANDER_USER"),
    pass: need("SANTANDER_PASS"),
    apiRefVisit: need("SANTANDER_APIREF_VISIT"),
    visitorSecret: need("SANTANDER_VISITOR_SECRET"),
    storeCode: env.SANTANDER_STORE_CODE || undefined,
    proxy: env.SANTANDER_PROXY || undefined,
  };
}

export class SantanderError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SantanderError";
  }
}

export interface SantanderSimulationInput {
  cpf: string;
  /** DD/MM/AAAA (o portal usa esse formato). */
  birthDate: string;
  plate: string;
  modelYear: number;
  price: number;
  downPayment: number;
  uf?: string;
  email?: string;
  /** DDD+número, só dígitos. */
  phone?: string;
  /** Renda mensal (R$). */
  income?: number;
  /** Cliente possui CNH. Default: true (maioria dos casos). */
  hasCnh?: boolean;
}

export interface SantanderSimulationOutput {
  store: { code: string; name?: string };
  vehicle: { plate: string; brand?: string; model?: string; manufactureYear?: number; modelYear?: number; fipePrice?: number };
  proposalId: number;
  stage?: string;
  simulationStatus?: string;
  conditions: Json;
  offers: Json[];
  offerMessages: Json[];
  commissionCode?: string;
  timedOut: boolean;
}

interface Reply { status: number; ok: boolean; data: any }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const digits = (s: string) => s.replace(/\D/g, "");

function detail(data: any): string {
  if (data == null) return "sem corpo";
  if (typeof data === "string") return data.slice(0, 900);
  const m = data.message ?? data.error_description ?? data.mensagem ?? data.error ?? data.detail;
  return typeof m === "string" ? m.slice(0, 900) : JSON.stringify(data).slice(0, 900);
}

export class SantanderClient {
  private readonly http: HttpSession;
  private readonly cipher = new SantanderCipher();
  /** Tokens candidatos a Bearer/X-JWT-Assertion, do mais provável ao menos. */
  private tokens: string[] = [];
  private bearerIdx = 0;
  private expAt = 0;
  private store?: { code: string; name?: string; id?: number };
  private subSegmentId?: number;
  private renewing?: Promise<void>;
  private loginFailedAt = 0;

  constructor(private readonly cfg: SantanderConfig) {
    this.http = new HttpSession({ proxy: cfg.proxy, timeoutMs: cfg.timeoutMs ?? 30_000 });
  }

  // ---- sessão ----
  async ensureSession(): Promise<void> {
    if (!this.tokens.length || !this.cipher.ready || this.expAt - Date.now() < 10 * 60_000 || !this.store) await this.renew();
  }

  sessionInfo(): { logged: boolean; expiresInSec: number; store?: string } {
    return { logged: this.tokens.length > 0, expiresInSec: Math.max(0, Math.round((this.expAt - Date.now()) / 1000)), store: this.store?.code };
  }

  private renew(): Promise<void> {
    this.renewing ??= (async () => {
      try {
        if (Date.now() - this.loginFailedAt < LOGIN_COOLDOWN_MS) {
          throw new SantanderError("Login Santander em quarentena após falha recente (evita bloqueio da conta). Tente mais tarde.");
        }
        try {
          await this.login();
        } catch (e) {
          if (e instanceof SantanderError && (e.status === 400 || e.status === 401)) this.loginFailedAt = Date.now();
          throw e;
        }
      } finally {
        this.renewing = undefined;
      }
    })();
    return this.renewing;
  }

  private async handshake(): Promise<void> {
    this.cipher.reset();
    const { body, state } = this.cipher.startHandshake();
    const res = await this.http.raw(`${API}/sign`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/plain, */*", "channel-orig": "AUTO", origin: BASE, referer: REFERER },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(`${API}/sign`, res.status);
    let parsed: Json = {};
    try { parsed = JSON.parse(text); } catch { /* corpo não-JSON */ }
    if (!res.ok || typeof parsed.data !== "string") throw new SantanderError(`Handshake /sign falhou (HTTP ${res.status}): ${detail(parsed)}`, res.status);
    this.cipher.finishHandshake(state, parsed.data);
  }

  private async tokenCall(body: Json, basic?: string): Promise<Json> {
    const r = await this.send(TOKEN_URL, { method: "POST", body, headers: basic ? { authorization: `Basic ${basic}` } : {}, bearer: null });
    if (!r.ok || typeof r.data?.access_token !== "string") throw new SantanderError(`Token Santander recusado (HTTP ${r.status}): ${detail(r.data)}`, r.status);
    return r.data;
  }

  private async login(): Promise<void> {
    await this.handshake();
    this.tokens = [];
    this.store = undefined;
    const visitor = await this.tokenCall({
      grant_type: "client_credentials",
      client_id: "portal-auto-visitor",
      client_secret: this.cfg.visitorSecret,
      "x-client-id": "portal-auto",
    }, this.cfg.apiRefVisit);
    const pwBase = {
      grant_type: "password",
      username: this.cfg.user,
      password: this.cfg.pass,
      businessCode: "2",
      loginTypeId: "6",
      client_id: "portal-auto",
      "x-client-id": "portal-auto",
      enableLoggingRequestDetails: "false",
    };
    const first = await this.tokenCall(pwBase);
    this.tokens = [first.access_token, visitor.access_token];
    this.bearerIdx = 0;

    const st = await this.call("/auto-login/auto/login/stores", {
      method: "POST",
      body: { username: this.cfg.user, password: this.cfg.pass, businessCode: "2", loginTypeId: 6, enableLoggingRequestDetails: false },
    });
    const stores: Json[] = (st.stores ?? []).filter((s: Json) => s.statusCode === "A");
    const chosen = this.cfg.storeCode ? stores.find((s) => String(s.code) === this.cfg.storeCode) : stores[0];
    if (!chosen) throw new SantanderError("Nenhuma loja ativa encontrada para o usuário Santander.");
    const sid = Number(chosen.id ?? chosen.supplierId);
    this.store = { code: String(chosen.code), name: chosen.name, id: Number.isFinite(sid) ? sid : undefined };

    const second = await this.tokenCall({ ...pwBase, storeId: this.store.code });
    this.tokens = [second.access_token, first.access_token, visitor.access_token];
    this.bearerIdx = 0;
    this.expAt = Date.now() + (Number(second.expires_in) || 21600) * 1000;

    const prods = await this.call(`/autouserprofile/stores/${this.store.code}/products`, { method: "GET" });
    const list: Json[] = Array.isArray(prods) ? prods : prods?.products ?? prods?.content ?? [];
    const auto = list.find((p) => p.code === "AUTO") ?? list[0];
    const sub = auto?.subsegment?.id;
    if (typeof sub !== "number") throw new SantanderError("Produto AUTO/subsegmento não encontrado para a loja Santander.");
    this.subSegmentId = sub;
  }

  // ---- transporte cifrado ----
  private async send(url: string, o: { method?: "GET" | "POST"; body?: Json; headers?: Record<string, string>; bearer?: string | null }): Promise<Reply> {
    const path = url.replace(API, "");
    if (!ALLOWED.some((re) => re.test(path))) throw new SantanderError(`Caminho fora do escopo de simulação: ${path}`);
    const method = o.method ?? "POST";
    const ctx: RequestContext = this.cipher.newContext();
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "content-type": "application/json",
      "channel-orig": "AUTO",
      origin: BASE,
      referer: REFERER,
      ...(o.headers ?? {}),
    };
    if (o.bearer) {
      headers.authorization = `Bearer ${o.bearer}`;
      headers["x-jwt-assertion"] = o.bearer;
    }
    let target = url;
    let body: string | undefined;
    if (method === "GET") {
      headers["x-content"] = this.cipher.xContent(ctx);
      if (o.body) target = `${url}?enc=${encodeURIComponent(this.cipher.enc(o.body, ctx))}`;
    } else {
      body = JSON.stringify({ enc: this.cipher.enc(o.body ?? {}, ctx) });
    }
    const res = await this.http.raw(target, { method, headers, body });
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) throw new WafBlockedError(url, res.status);
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* texto */ }
    const enc = data?.enc ?? data?.error?.enc;
    if (typeof enc === "string") {
      try {
        data = this.cipher.decrypt(enc, ctx);
      } catch (e) {
        if (res.ok) throw e;
      }
    }
    return { status: res.status, ok: res.ok, data };
  }

  /** Chamada autenticada: tenta os tokens candidatos em 401/403 e lembra o que funcionou; relogin 1x se todos falharem. */
  private async call(path: string, o: { method?: "GET" | "POST"; body?: Json } = {}): Promise<any> {
    const url = `${API}${path}`;
    const attempt = async (): Promise<Reply> => {
      let last: Reply | undefined;
      for (let k = 0; k < this.tokens.length; k++) {
        const i = (this.bearerIdx + k) % this.tokens.length;
        last = await this.send(url, { ...o, bearer: this.tokens[i] });
        if (last.status !== 401 && last.status !== 403) {
          this.bearerIdx = i;
          return last;
        }
      }
      return last as Reply;
    };
    let r: Reply;
    try {
      r = await attempt();
    } catch (e) {
      if (!(e instanceof CipherError)) throw e;
      await this.renew();
      r = await attempt();
    }
    if ((r.status === 401 || r.status === 403) && this.expAt > 0 && path !== "/auto-login/auto/login/stores") {
      this.tokens = [];
      await this.renew();
      r = await attempt();
    }
    if (!r.ok) {
      const msg = detail(r.data);
      if (path === "/auto-simulation/proposal" && /Pre analysis was not possible/i.test(msg)) {
        throw new SantanderError(
          "Santander não conseguiu a pré-análise do CPF/veículo (HTTP 400). Costuma ocorrer quando o mesmo CPF já foi analisado/negado para esse veículo ou os dados não batem com o cadastro; não repetir em sequência.",
          r.status,
        );
      }
      throw new SantanderError(`${path} → HTTP ${r.status}: ${msg}`, r.status);
    }
    return r.data;
  }

  /** Histórico de propostas do CPF nesta loja (somente leitura; não é consulta de crédito). */
  async proposalHistory(cpf: string): Promise<{ totalPages: number; content: Json[] }> {
    await this.ensureSession();
    const r = await this.call("/auto-simulation/vehicle/proposal-history", {
      method: "POST",
      body: {
        documentNumber: digits(cpf),
        loggedUserId: this.cfg.user,
        companyCode: "2",
        documentType: "1",
        origChannelCode: "AUTO",
        supplierChannelCode: this.store!.code,
      },
    });
    return { totalPages: Number(r?.totalPages) || 0, content: Array.isArray(r?.content) ? r.content : [] };
  }

  /** Confirma/valida o documento do cliente (CNH, LGPD) antes da criação da proposta. Parte obrigatória do fluxo real. */
  private async clientDocument(cpf: string, email: string): Promise<{ enabledToDrive: boolean; enabledCheckLGPD: boolean }> {
    const r = await this.call("/auto-simulation/client/document", {
      method: "POST",
      body: {
        documentNumber: digits(cpf),
        documentType: "1",
        emailUser: email,
        supplierChannelId: this.store!.id,
        businessCode: "2",
        companyIdLGPD: "2",
      },
    });
    return { enabledToDrive: Boolean(r?.enabledToDrive), enabledCheckLGPD: Boolean(r?.enabledCheckLGPD) };
  }

  /**
   * Lista as propostas já feitas na loja (painel de propostas; somente leitura, não consulta CPF).
   * Datas no formato dd-MM-aaaa; padrão = últimos 30 dias.
   */
  async listProposals(o: { periodInit?: string; periodEnd?: string; search?: string; status?: string[]; page?: number; perPage?: number } = {}): Promise<{ page: number; totalPages: number; totalElements: number; statusCount: Json; content: Json[] }> {
    await this.ensureSession();
    const fmt = (d: Date) => `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 86_400_000);
    const filter: Json = { periodInit: o.periodInit ?? fmt(start), periodEnd: o.periodEnd ?? fmt(end) };
    if (o.search) filter.search = o.search;
    if (o.status?.length) filter.status = o.status;
    const r = await this.call("/auto-proposalpanel/listProposals/", {
      method: "POST",
      body: {
        shopId: this.store!.id ?? Number(this.store!.code),
        ...filter,
        paymentPanel: false,
        pageable: { page: o.page ?? 1, perPage: o.perPage ?? 20, sort: "" },
      },
    });
    return {
      page: Number(r?.page) || 1,
      totalPages: Number(r?.totalPages) || 0,
      totalElements: Number(r?.totalElements) || 0,
      statusCount: r?.statusCount ?? {},
      content: Array.isArray(r?.content) ? r.content : [],
    };
  }

  /** Maior código de comissão (retorno do lojista) disponível numa lista "R0".."Rn". Padrão do portal: sempre o máximo. */
  private maxCommissionCode(commissions: Json[]): string | undefined {
    let best: { code: string; n: number } | undefined;
    for (const c of commissions ?? []) {
      const m = /^R(\d+)$/i.exec(String(c?.code ?? ""));
      if (!m) continue;
      const n = Number(m[1]);
      if (!best || n > best.n) best = { code: String(c.code), n };
    }
    return best?.code;
  }

  /** Ofertas (parcelas/prazos) de uma proposta, sempre com o maior retorno/comissão disponível ao lojista. */
  private async offers(proposalId: number, entryValue: number): Promise<{ offers: Json[]; messages: Json[]; commissionCode?: string }> {
    const first = await this.call("/auto-simulation/simulation/offers", {
      method: "POST",
      body: { proposalId, entryValue, paymentFormCode: "CA" },
    });
    const offers0: Json[] = Array.isArray(first?.offers) ? first.offers : [];
    const messages0: Json[] = Array.isArray(first?.messages) ? first.messages : [];
    if (!offers0.length) return { offers: offers0, messages: messages0 };

    const commissions = offers0[0]?.subOffers?.[0]?.commissions ?? [];
    const maxCode = this.maxCommissionCode(commissions);
    if (!maxCode) return { offers: offers0, messages: messages0 };

    const second = await this.call("/auto-simulation/simulation/offers", {
      method: "POST",
      body: { proposalId, entryValue, paymentFormCode: "CA", commissionCode: maxCode },
    });
    const offers1: Json[] = Array.isArray(second?.offers) ? second.offers : offers0;
    const messages1: Json[] = Array.isArray(second?.messages) ? second.messages : messages0;
    return { offers: offers1, messages: messages1, commissionCode: maxCode };
  }

  /** Lê o resultado de uma proposta de simulação JÁ criada (somente leitura; não consulta o CPF de novo). */
  async readProposal(proposalId: number): Promise<{ stage?: string; simulationStatus?: string; conditions: Json; timedOut: boolean }> {
    await this.ensureSession();
    let simulationStatus: string | undefined;
    let timedOut = true;
    for (const deadline = Date.now() + 45_000; Date.now() < deadline;) {
      const s = await this.call(`/auto-simulation/simulation/${proposalId}`, { method: "GET" });
      simulationStatus = typeof s?.status === "string" ? s.status : undefined;
      if (simulationStatus !== "PROCESSING") { timedOut = false; break; }
      await sleep(POLL_INTERVAL_MS);
    }
    let stage: string | undefined;
    try {
      const st = await this.call("/auto-register/proposal/stage", { method: "POST", body: { proposalId } });
      stage = st?.proposalStatus?.code;
    } catch { /* melhor esforço: o resultado vem de conditions */ }
    const conditions = await this.call("/auto-simulation/simulation/conditions", { method: "POST", body: { proposalId } });
    return { stage, simulationStatus, conditions, timedOut };
  }

  // ---- simulação ----
  async simulate(i: SantanderSimulationInput): Promise<SantanderSimulationOutput> {
    await this.ensureSession();
    const store = this.store!;
    const plate = i.plate.toUpperCase();
    const lookup = await this.call(`/auto-simulation/vehicle/plate-code/${plate}`, { method: "GET" }).catch((e) => {
      // Placa fora da base do Santander (ex.: elétrico importado) → HTTP 500 "Index 0 out of bounds for length 0".
      if (/HTTP 500/.test(String(e?.message)) && /Index 0 out of bounds/.test(String(e?.message))) {
        throw new SantanderError(`Santander não encontrou o veículo da placa ${plate} na base do banco (veículo não cadastrado).`, 500);
      }
      throw e;
    });
    const cands: Json[] = lookup.vehicles ?? [];
    const v = cands.find((x) => Number(x.fuelYear) === i.modelYear) ?? cands[0];
    if (!v) throw new SantanderError(`Santander não encontrou o veículo da placa ${plate}.`);
    if (v.brandId == null || v.modelId == null || v.fuelYearId == null) {
      throw new SantanderError(
        `Santander devolveu o veículo da placa ${plate} sem identificação completa (brandId/modelId/fuelYearId); resposta ambígua da FIPE: ${detail(v)}`,
      );
    }

    const email = i.email || "";
    // Parte obrigatória do fluxo real (login→CPF→placa→proposta): sem isso o backend recusa a proposta.
    const doc = await this.clientDocument(i.cpf, email);
    const history = await this.proposalHistory(i.cpf);

    // Evita reanalisar o mesmo CPF+veículo: o Santander bloqueia pré-análises repetidas em sequência.
    // Se já existe uma proposta em simulação para esse veículo, reaproveita a mais recente (a entrada é
    // reaplicada depois via offers(), que atualiza o entryValue da proposta — não precisa bater de início).
    const existing = history.content
      .filter((p) => p.cdStep === "Proposta em simulacao" && String(p.modelName ?? "").trim().toUpperCase() === String(v.fipeModel ?? "").trim().toUpperCase())
      .sort((a, b) => Number(b.id) - Number(a.id))[0];

    let proposalId: number;
    if (existing && Number.isFinite(Number(existing.id))) {
      proposalId = Number(existing.id);
    } else {
      const created = await this.call("/auto-simulation/proposal", {
        method: "POST",
        body: {
          productCode: "AUTO",
          companyCode: "2",
          storeCode: store.code,
          channelAccessCode: "AUTO",
          requestedAmount: i.price,
          subSegmentId: this.subSegmentId,
          buyerType: "F",
          originchannel: "AUTO",
          financedObjectCode: "AU",
          installmentAmount: null,
          entryValue: i.downPayment,
          financedValue: 0,
          termUse: null,
          termUseActDate: "",
          cupom: "",
          persons: [{
            personType: "F",
            clientType: "C",
            income: i.income ?? 0,
            documents: [{ documentType: "1", documentCode: digits(i.cpf) }],
            email,
            phoneIntCode: i.phone ? "55" : "0",
            phoneRegCode: i.phone ? digits(i.phone).slice(0, 2) : "",
            phoneNumber: i.phone ? digits(i.phone).slice(2) : "",
            personDetails: { birthDate: i.birthDate, enabledToDrive: i.hasCnh ?? doc.enabledToDrive },
          }],
          vehicle: {
            vehicleType: { id: 1 },
            brand: { id: v.brandId },
            fuelYear: { id: v.fuelYearId },
            model: { id: v.modelId },
            adaptationIndicator: "N",
            taxiIndicator: "N",
            driverAppFlag: "N",
            newIndicator: "N",
            manufactureYear: lookup.manufactureYear,
            vehicleValue: i.price,
            cnhIndicator: i.hasCnh ?? doc.enabledToDrive,
            cnhRadioButtonEnabled: true,
            differential: [],
            goal: { id: 1 },
            licensingStateCode: i.uf || "SP",
            goalList: [{ id: 1 }],
            board: plate,
            color: lookup.color,
            chassi: lookup.chassis,
            findPlateFlag: "S",
          },
          suppliers: [],
        },
      });
      proposalId = Number(created?.id);
      if (!Number.isFinite(proposalId)) throw new SantanderError(`Santander não devolveu o id da proposta: ${detail(created)}`);
    }

    const { stage, simulationStatus: simStatus, conditions, timedOut } = await this.readProposal(proposalId);
    const { offers, messages: offerMessages, commissionCode } = timedOut
      ? { offers: [] as Json[], messages: [] as Json[], commissionCode: undefined as string | undefined }
      : await this.offers(proposalId, i.downPayment);
    return {
      store,
      vehicle: {
        plate,
        brand: lookup.brandDescription,
        model: lookup.modelDescription,
        manufactureYear: lookup.manufactureYear,
        modelYear: lookup.modelYear,
        fipePrice: v.fipePrice,
      },
      proposalId,
      stage,
      simulationStatus: simStatus,
      conditions,
      offers,
      offerMessages,
      commissionCode,
      timedOut,
    };
  }
}

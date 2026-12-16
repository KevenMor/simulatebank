/**
 * Cliente Banco VW (digital.bancovw.com.br/WsFrontEndSystemApi) — somente simulação.
 * Escopo: login, tabela de taxas, cálculo de parcelas, pacote de agregados e gravação da simulação.
 * NÃO implementa proposta, efetivação, documentos, edição ou cancelamento.
 *
 * Auth: POST /api/v2/token/ → JWT HS256; Bearer em todas as chamadas da API.
 * Sem cookies. Sem captcha/2FA (não observado no portal).
 *
 * Segurança: credenciais vêm de variáveis de ambiente (VW_USER, VW_PASS).
 * Nada é logado (nem CPF, nem token, nem senha).
 *
 * Fonte: dossiê técnico Banco VW (08/12/2026) + capturas nlo0-vwpa e fc88.
 */
import { HttpSession, WafBlockedError, looksLikeWaf } from "../../core/http.ts";
import { round2 } from "../../core/types.ts";

type Json = Record<string, any>;

const BASE = "https://digital.bancovw.com.br/WsFrontEndSystemApi";
const MONTADORA = 55;
const CONCESSIONARIA = 68317;
const Q = `CodigoMontadora=${MONTADORA}&CodigoConcessionaria=${CONCESSIONARIA}`;

/** Tempo (ms) antes do exp do JWT em que fazemos refresh proativo. */
const TOKEN_REFRESH_BUFFER_MS = 5 * 60_000;

/** Política de idade: só aceita fabricação ≥ 2014. */
const ANO_FABRICACAO_MIN = 2014;

// ───────────────────────── tipos públicos ─────────────────────────

export interface VWConfig {
  user: string;
  pass: string;
  storeCode?: number;
  proxy?: string;
  timeoutMs?: number;
}

export function vwConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VWConfig {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`Variável de ambiente ${k} não definida.`);
    return v;
  };
  return {
    user: need("VW_USER"),
    pass: need("VW_PASS"),
    storeCode: env.VW_STORE_CODE ? Number(env.VW_STORE_CODE) : CONCESSIONARIA,
    proxy: env.VW_PROXY || undefined,
    timeoutMs: env.VW_TIMEOUT_MS ? Number(env.VW_TIMEOUT_MS) : undefined,
  };
}

export class VWError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "VWError";
  }
}

export class VWAgePolicyError extends VWError {
  constructor(readonly anoFabricacao: number) {
    super(`Banco VW não financia veículo com fabricação anterior a ${ANO_FABRICACAO_MIN} (informado: ${anoFabricacao}).`);
    this.name = "VWAgePolicyError";
  }
}

export interface VWSimulateInput {
  /** CPF só dígitos (11). */
  cpf: string;
  nome: string;
  email: string;
  /** DD/MM/AAAA */
  nascimento: string;
  /** DDD + número, só dígitos. */
  celular: string;
  placa: string;
  /** Código Molicar (ex.: "01710542-0") — obtido via /api/v1/autorizador/veicular/{placa}. */
  molicar?: string;
  codigoMarca?: number;
  codigoModelo?: number;
  nomeVeiculo?: string;
  anoFabricacao: number;
  anoModelo: number;
  quilometragem: number;
  garantiaFabrica?: boolean;
  /** Valor de venda do veículo (R$). */
  valorVeiculo: number;
  /** Entrada em R$ (0 = sem entrada). */
  entrada?: number;
  /** Prazos a simular. Se omitido, usa [12, 24, 36, 42, 48, 60]. */
  prazos?: number[];
  carencia?: number;
}

export interface PrazoSimulado {
  prazo: number;
  /** Parcela base sem agregados (da API). */
  valorParcela: number;
  /** Parcela com agregados padrão da loja (SPF Plus + AutoReparo Plus). */
  valorParcelaComAgregados?: number;
  taxaMes: number;
  taxaAno: number;
  /** Retorno (%) do incentivo escolhido para o prazo (o máximo oferecido pela tabela). */
  retornoPercent?: number;
  cet?: number;
  iof?: number;
}

export interface VWSimulateOutput {
  idSimulacao: number;
  codigoSimulacao: string;
  tabela: string;
  codigoTabela: number;
  placa: string;
  molicar: string;
  nomeVeiculo: string;
  anoFabricacao: number;
  anoModelo: number;
  valorVeiculo: number;
  entrada: number;
  valorFinanciado: number;
  prazos: PrazoSimulado[];
  /** Texto da pré-análise / régua (ex.: "Sujeito à análise"). */
  preAnaliseDecisao?: string;
  /** false = pendente ou regua só aberta; true = confirmado pelo portal. */
  preAnaliseAprovado: boolean;
  regua?: { baixaProbabilidade: number; sujeitoAprovacao: number; creditoPreAprovado: number };
  idPacote?: number;
  nomePacote?: string;
  tac: number;
  tarifaAvaliacao: number;
  sircof: number;
  agregados?: Json[];
  /** Aviso sobre SPF Plus / AutoReparo Plus incluídos nas parcelas. */
  observacao?: string;
  warnings: string[];
}

// ───────────────────────── cliente ─────────────────────────

export class VWClient {
  private readonly sess: HttpSession;
  private token: string | null = null;
  private tokenExp = 0; // epoch ms
  private vendedorNome: string = ""; // unique_name do JWT

  constructor(private readonly cfg: VWConfig) {
    this.sess = new HttpSession({ proxy: cfg.proxy, timeoutMs: cfg.timeoutMs });
  }

  // ── autenticação ──

  private async login(): Promise<void> {
    const body = JSON.stringify({ Usuario: this.cfg.user, Senha: this.cfg.pass });
    const res = await this.sess.raw(`${BASE}/api/v2/token/`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
    });
    const data = await this.parseJson(res, `${BASE}/api/v2/token/`);
    if (!data.Token && !data.token) {
      throw new VWError("Login falhou: resposta do token sem campo Token/token.");
    }
    const raw: string = data.Token ?? data.token;
    this.token = raw;
    // Decodificar claims do JWT (segunda parte, base64url)
    try {
      const payload = JSON.parse(Buffer.from(raw.split(".")[1], "base64url").toString("utf8"));
      this.tokenExp = (payload.exp ?? 0) * 1000;
      if (payload.unique_name) this.vendedorNome = payload.unique_name;
    } catch {
      this.tokenExp = Date.now() + 6 * 3600_000; // fallback: 6h
    }
  }

  private async parseJson(res: Response, url: string): Promise<Json> {
    const text = await res.text();
    if (looksLikeWaf(res.status, res.headers.get("content-type"), text)) {
      throw new WafBlockedError(url, res.status);
    }
    if (res.status === 204) return {};
    if (!res.ok && res.status !== 201) {
      throw new VWError(`HTTP ${res.status} em ${new URL(url).pathname}: ${text.slice(0, 200)}`, res.status);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new VWError(`Resposta não-JSON (${res.status}) em ${new URL(url).pathname}: ${text.slice(0, 200)}`);
    }
  }

  async ensureSession(): Promise<void> {
    if (!this.token || Date.now() >= this.tokenExp - TOKEN_REFRESH_BUFFER_MS) {
      await this.login();
    }
  }

  sessionInfo() {
    return {
      logged: !!this.token,
      expiresInSec: this.token ? Math.max(0, Math.round((this.tokenExp - Date.now()) / 1000)) : 0,
    };
  }

  // ── request helpers ──

  private authHeaders(): Record<string, string> {
    if (!this.token) throw new VWError("Sem token; chame ensureSession() antes.");
    return {
      "Authorization": `Bearer ${this.token}`,
      "Accept": "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "Referer": "https://digital.bancovw.com.br/",
    };
  }

  private async get(path: string): Promise<Json> {
    await this.ensureSession();
    const url = `${BASE}${path}`;
    const res = await this.sess.raw(url, { headers: this.authHeaders() });
    return this.parseJson(res, url);
  }

  private async post(path: string, body: unknown): Promise<Json> {
    await this.ensureSession();
    const url = `${BASE}${path}`;
    const res = await this.sess.raw(url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: this.authHeaders(),
    });
    return this.parseJson(res, url);
  }

  // ── veículo ──

  /** Busca dados do veículo pela placa. Retorna Molicar, Marca, Modelo, Versão e valor de referência. */
  async vehicleByPlate(placa: string): Promise<Json> {
    const p = placa.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    return this.get(`/api/v1/autorizador/veicular/${p}?${Q}`);
  }

  /** Busca modelos de uma marca + ano. */
  async vehicleModels(codigoMarca: number, anoModelo: number): Promise<Json[]> {
    const r = await this.get(`/api/v1/veiculos/usados/modelos/standalone/${codigoMarca}/${anoModelo}?CategoriaVeiculo=1&${Q}`);
    return Array.isArray(r) ? r : (r.data ?? []);
  }

  /** Busca versões de um modelo. */
  async vehicleVersions(codigoMarca: number, codigoModelo: number, anoModelo: number): Promise<Json[]> {
    const r = await this.get(`/api/v1/veiculos/usados/versao/standalone/${codigoMarca}/${codigoModelo}/${anoModelo}?CategoriaVeiculo=1&${Q}`);
    return Array.isArray(r) ? r : (r.data ?? []);
  }

  // ── tabela e cálculo ──

  /**
   * Busca a tabela de taxas (tabela/regular).
   * Retorna o objeto completo com Codigo, Nome, taxas por faixa de prazo etc.
   */
  async getTabela(input: {
    molicar: string;
    anoFabricacao: number;
    anoModelo: number;
    percentualEntrada: number;
    prazo: number;
    carencia?: number;
  }): Promise<Json> {
    return this.post(`/api/tabela/regular?${Q}`, {
      EstadoUso: "ESTD_USO_SMNOVO",
      TipoBem: "AUTOMOVEIS",
      Concessionaria: this.cfg.storeCode ?? CONCESSIONARIA,
      TipoPessoa: "FISICA",
      Segmento: "SEGM_RETAIL",
      Carencia: input.carencia ?? 30,
      Molicar: input.molicar,
      Marca: "MULTIMARCAS",
      AnoFabricacao: input.anoFabricacao,
      AnoModelo: input.anoModelo,
      PercentualEntrada: input.percentualEntrada,
      Prazo: input.prazo,
    });
  }

  /**
   * Calcula PMT para uma lista de {prazo, taxaAno, valorFinanciado}.
   * Retorna [{ValorIOF, ValorPMT}] na mesma ordem.
   */
  async calcPmt(items: Array<{ prazo: number; taxaAno: number; valorFinanciado: number; carencia?: number }>): Promise<Array<{ ValorIOF: number; ValorPMT: number }>> {
    const today = new Date().toISOString().slice(0, 10);
    const body = items.map((i) => ({
      Produto: "CDC",
      DataContrato: today,
      Carencia: i.carencia ?? 30,
      IncluirIof: true,
      PercentualIofAnual: 0.03,
      PercentualIofAdicional: 0.0038,
      QuantidadeParcelas: i.prazo,
      TaxaAnual: i.taxaAno,
      ValorFinanciado: i.valorFinanciado,
      ListaBalao: [],
    }));
    const r = await this.post(`/api/calculo/novo/pmt?${Q}`, body);
    return (Array.isArray(r) ? r : [r]) as Array<{ ValorIOF: number; ValorPMT: number }>;
  }

  /**
   * Busca pacote de agregados (SPF Plus, AutoReparo Plus) padrão da loja.
   * Retorna o objeto completo.
   */
  async getAgregados(input: {
    molicar: string;
    anoFabricacao: number;
    anoModelo: number;
    valorVeiculo: number;
    valorFinanciado: number;
    quilometragem: number;
    placa: string;
    garantiaVigente: boolean;
    prazo: number;
    codigoTabela: number;
    carencia?: number;
  }): Promise<Json> {
    return this.post(`/api/v2/agregados/pacotes?${Q}`, {
      Origem: "NovaOferta",
      AnoFabricacao: input.anoFabricacao,
      AnoModelo: input.anoModelo,
      ValorVeiculo: input.valorVeiculo,
      Concessionaria: this.cfg.storeCode ?? CONCESSIONARIA,
      Tabela: input.codigoTabela,
      EstadoUso: "Usado",
      KmInicial: 0,
      KmFinal: 0,
      Molicar: input.molicar,
      QuantidadeParcelas: input.prazo,
      ValorFinanciado: input.valorFinanciado,
      Quilometragem: input.quilometragem,
      PlacaVeiculo: input.placa,
      GarantiaVigente: input.garantiaVigente ? "S" : "N",
      TipoPessoa: "FISICA",
      FiltrarTaylormadePlus: false,
      Carencia: input.carencia ?? 30,
    });
  }

  /**
   * Grava a simulação no portal (POST /api/v1/simulacao → 201).
   * Nunca cria proposta — `EnviarFichaCadastral` e `EnviarEmail` ficam false.
   */
  async gravarSimulacao(input: {
    cpf: string;
    nome: string;
    email: string;
    nascimento: string; // DD/MM/AAAA
    celular: string;
    placa: string;
    molicar: string;
    codigoMarca: number;
    codigoModelo: number;
    nomeVeiculo: string;
    anoFabricacao: number;
    anoModelo: number;
    quilometragem: number;
    garantiaVigente: boolean;
    valorVeiculo: number;
    valorEntrada: number;
    percentualEntrada: number;
    prazo: number;
    taxaMes: number;
    taxaAno: number;
    valorParcela: number;
    codigoTabela: number;
    idPacote: number;
    valorTac: number;
    valorTarifaAvaliacao: number;
    valorSircof: number;
    agregados: Array<{ AgregadoItem: number; Valor: number; ValorParcela: number; TaxaBaseJurosMes: number; TaxaBaseJurosAno: number; KmInicial: number; KmFinal: number; CodigoAgregado: number }>;
    carencia?: number;
    valorFinanciado: number;
  }): Promise<Json> {
    const body: Json = {
      AnoFabricacao: input.anoFabricacao,
      AnoModelo: input.anoModelo,
      BalaoFinal: 0,
      BalaoInicial: 0,
      Carencia: input.carencia ?? 30,
      CodigoMarca: input.codigoMarca,
      CodigoModelo: input.codigoModelo,
      CodigoTabela: input.codigoTabela,
      Concessionaria: this.cfg.storeCode ?? CONCESSIONARIA,
      EnviarEmail: false,
      EnviarFichaCadastral: false,
      Especial: "N",
      GarantiaVigente: input.garantiaVigente ? "S" : "N",
      IdMontadora: MONTADORA,
      IdPacote: input.idPacote,
      IdSimulacao: null,
      IdSimulacaoCategoria: 10,
      ImagemVeiculo: "assets/img/veiculos/nova-oferta-multimarcas/sedan.jpg",
      Leads: {
        NomeCliente: input.nome,
        EmailCliente: input.email,
        CdCpfCnpj: input.cpf,
        // Portal exige ISO 8601 (AAAA-MM-DD); entrada pode vir como DD/MM/AAAA
        DataNascimento: input.nascimento.includes("/")
          ? input.nascimento.split("/").reverse().join("-")
          : input.nascimento,
        Telefone: input.celular,
      },
      ListaItemAgregados: input.agregados,
      Molicar: input.molicar,
      NomeVeiculo: input.nomeVeiculo,
      PercentualEntrada: input.percentualEntrada,
      PercentualIofAdicional: 0.0038,
      PercentualIofAnual: 0.03,
      Prazo: input.prazo,
      QuantidadeBalao: 0,
      QuantidadeParcelas: input.prazo,
      Quilometragem: input.quilometragem,
      PlacaVeiculo: input.placa,
      RevisoesKm: 0,
      RevisoesPrazo: 0,
      RevisoesQtde: 0,
      TaxaClienteMes: input.taxaMes,
      TaxaClienteAno: input.taxaAno,
      TaxaBaseMes: input.taxaMes,
      TaxaBaseAno: input.taxaAno,
      TipoFinanciamento: "regular",
      TipoPessoa: "FISICA",
      Upselling: null,
      ValorBalao: 0,
      ValorEntrada: input.valorEntrada,
      ValorImplemento: 0,
      ValorParcela: round2(input.valorParcela),
      ValorPrincipal: input.valorVeiculo,
      ValorTAC: input.valorTac,
      ValorTarifaAvaliacao: input.valorTarifaAvaliacao,
      ValorSircof: input.valorSircof,
      IdCotacaoSeguroCasco: null,
      CotacaoSeguroCasco: null,
      TaylorMade: "N",
      Baloes: [],
      CategoriaVeiculo: 1,
      PreAnaliseAtivo: true,
      Vendedor: this.vendedorNome || this.cfg.user,
    };
    return this.post(`/api/v1/simulacao?${Q}`, body);
  }

  // ── config padrão ──

  async getConfigPadrao(): Promise<Json> {
    return this.get(`/api/v2/config/padrao?${Q}`);
  }

  // ── simulação completa ──

  /**
   * Fluxo completo: busca dados do veículo (opcional) → tabela → PMT por prazo → agregados →
   * grava simulação → retorna resultado consolidado.
   *
   * Nunca cria proposta. Nunca clica em "Eu quero esse".
   */
  async simulate(input: VWSimulateInput): Promise<VWSimulateOutput> {
    if (input.anoFabricacao < ANO_FABRICACAO_MIN) {
      throw new VWAgePolicyError(input.anoFabricacao);
    }

    await this.ensureSession();
    const warnings: string[] = [];
    const prazos = input.prazos ?? [12, 24, 36, 42, 48, 60];
    const entrada = input.entrada ?? 0;
    const percentualEntrada = input.valorVeiculo > 0 ? round2((entrada / input.valorVeiculo) * 100) : 0;
    const carencia = input.carencia ?? 30;

    // 1. Dados do veículo pela placa (se Molicar/codigomarca não fornecidos)
    let molicar = input.molicar ?? "";
    let codigoMarca = input.codigoMarca ?? 0;
    let codigoModelo = input.codigoModelo ?? 0;
    let nomeVeiculo = input.nomeVeiculo ?? "";

    if (!molicar || !codigoMarca) {
      let veicData: Json = {};
      try {
        veicData = await this.vehicleByPlate(input.placa);
      } catch (e) {
        warnings.push(`Falha ao buscar placa ${input.placa}: ${(e as Error).message}. Prosseguindo sem Molicar.`);
      }
      // `Molicar` pode vir composto ("0160-4/0161-0") quando a placa tem mais de uma versão (ex.: F-150 Lightning
      // Básico/Blindado) — a tabela rejeita o composto (HTTP 400 "Informe corretamente os valores dos campos").
      const codigos: string[] = Array.isArray(veicData.ListaCodigoMolicar) && veicData.ListaCodigoMolicar.length
        ? veicData.ListaCodigoMolicar
        : String(veicData.Molicar ?? veicData.codigoMolicar ?? "").split("/").map((x) => x.trim()).filter(Boolean);
      if (codigos.length > 1) {
        warnings.push(
          `Placa com ${codigos.length} versões Molicar (${(veicData.ListaDescricaoMolicar ?? codigos).join(" | ")}); usando a primeira (${codigos[0]}).`,
        );
      }
      molicar = molicar || (codigos[0] ?? "");
      codigoMarca = codigoMarca || (veicData.Marca ?? veicData.CodigoMarca ?? veicData.codigoMarca ?? 0);
      codigoModelo = codigoModelo || (veicData.Modelo ?? veicData.CodigoModelo ?? veicData.codigoModelo ?? 0);
      nomeVeiculo = nomeVeiculo || (veicData.ListaDescricaoMolicar?.[0] ?? veicData.NomeVeiculo ?? veicData.nomeModelo ?? input.placa);
    }

    if (!molicar) {
      warnings.push("Código Molicar não disponível — cálculo de agregados pode falhar.");
    }

    // 2. Tabela de taxas (usa prazo médio 48 como referência para buscar a tabela)
    const prazoBuscaTabela = prazos.includes(48) ? 48 : prazos[Math.floor(prazos.length / 2)];
    const tabela = await this.getTabela({
      molicar,
      anoFabricacao: input.anoFabricacao,
      anoModelo: input.anoModelo,
      percentualEntrada,
      prazo: prazoBuscaTabela,
      carencia,
    });

    const codigoTabela: number = tabela.Codigo ?? 0;
    const nomeTabela: string = `${codigoTabela} - ${(tabela.Nome ?? "").trim()}`;

    // Monta mapa de taxa por prazo a partir de OutrosPrazos
    const taxaMap = new Map<number, { mes: number; ano: number }>();
    const retornoPorPrazo = new Map<number, number>();
    const faixas: Array<{ Inicio: number; Fim: number; Incentivos: Array<{ Valor?: number; TaxaClienteMes?: number; TaxaClienteAno?: number; TaxaBaseMes?: number; TaxaBaseAno?: number }> }> = [
      ...(tabela.OutrosPrazos ?? []),
      { Inicio: tabela.Prazo?.Inicio ?? 37, Fim: tabela.Prazo?.Fim ?? 48, Incentivos: tabela.Prazo?.Incentivos ?? [] },
    ];
    for (const faixa of faixas) {
      for (let p = faixa.Inicio; p <= faixa.Fim; p++) {
        // Retorno máximo: entre os incentivos da faixa, o de maior Valor (retorno %); empate → menor taxa ao cliente.
        const inc = [...(faixa.Incentivos ?? [])].sort(
          (a, b) => (b.Valor ?? 0) - (a.Valor ?? 0) || (a.TaxaClienteMes ?? a.TaxaBaseMes ?? 0) - (b.TaxaClienteMes ?? b.TaxaBaseMes ?? 0),
        )[0];
        if (inc) {
          retornoPorPrazo.set(p, inc.Valor ?? 0);
          const mes = inc.TaxaClienteMes ?? inc.TaxaBaseMes ?? 0;
          const ano = inc.TaxaClienteAno ?? inc.TaxaBaseAno ?? round2(mes * 12);
          taxaMap.set(p, { mes, ano });
        }
      }
    }

    // 3. Calcula PMT para todos os prazos de uma vez
    const valorFinanciado = round2(input.valorVeiculo - entrada + (tabela.ValorTAC ?? 0) + (tabela.ValorTarifaAvaliacao ?? 0) + (tabela.ValorSircof ?? 0));

    // TAC, tarifa e SIRCOF vêm de config/padrao ou dos defaults capturados
    // Valores da tabela quando o portal os devolve; senão os defaults capturados do portal.
    const tac = Number(tabela.ValorTAC) > 0 ? Number(tabela.ValorTAC) : 1199;
    const tarifaAvaliacao = Number(tabela.ValorTarifaAvaliacao) > 0 ? Number(tabela.ValorTarifaAvaliacao) : 699;
    const sircof = Number(tabela.ValorSircof) > 0 ? Number(tabela.ValorSircof) : 295.4;
    const valorFinanciadoReal = round2(input.valorVeiculo - entrada + tac + tarifaAvaliacao + sircof);

    const DEFAULT_TAXA = { mes: 2.63, ano: 36.55 };
    const pmtItems = prazos.map((p) => ({
      prazo: p,
      taxaAno: (taxaMap.get(p) ?? taxaMap.get(prazoBuscaTabela) ?? DEFAULT_TAXA).ano,
      valorFinanciado: valorFinanciadoReal,
      carencia,
    }));

    let pmtResults: Array<{ ValorIOF: number; ValorPMT: number }> = [];
    try {
      pmtResults = await this.calcPmt(pmtItems);
    } catch (e) {
      warnings.push(`Falha no cálculo PMT: ${(e as Error).message}`);
    }

    // 4. Agregados (pacote da loja: SPF Plus + AutoReparo Plus)
    let idPacote = 45004;
    let nomePacote = "OFERTA - 68317";
    let agregadosBody: Json[] = [];
    let parcelaAgregados = 0;

    if (molicar && codigoTabela) {
      try {
        const agRes = await this.getAgregados({
          molicar,
          anoFabricacao: input.anoFabricacao,
          anoModelo: input.anoModelo,
          valorVeiculo: input.valorVeiculo,
          valorFinanciado: valorFinanciadoReal,
          quilometragem: input.quilometragem,
          placa: input.placa,
          garantiaVigente: input.garantiaFabrica ?? false,
          prazo: prazoBuscaTabela,
          codigoTabela,
          carencia,
        });

        const pacote = Array.isArray(agRes) ? agRes[0] : agRes;
        if (pacote?.Codigo) idPacote = pacote.Codigo;
        if (pacote?.Nome) nomePacote = pacote.Nome;

        // Estrutura real: pacote.Agregados[].Itens[]; Valor = % sobre valorFinanciado (TipoPremio "P")
        const { mes: taxaMes, ano: taxaAno } = taxaMap.get(prazoBuscaTabela) ?? DEFAULT_TAXA;
        for (const agregado of pacote?.Agregados ?? []) {
          for (const item of agregado.Itens ?? []) {
            if (item.Marcado) {
              // TipoPremio "P" = % sobre valorFinanciado; qualquer outro (null, "V") = valor fixo R$.
              const valorTotal = item.TipoPremio === "P"
                ? round2((item.Valor ?? 0) / 100 * valorFinanciadoReal)
                : (item.Valor ?? 0);
              const valorParcelaItem = round2(valorTotal / prazoBuscaTabela);
              agregadosBody.push({
                AgregadoItem: item.Codigo,
                Valor: valorTotal,
                ValorParcela: valorParcelaItem,
                TaxaBaseJurosMes: taxaMes,
                TaxaBaseJurosAno: taxaAno,
                KmInicial: 0,
                KmFinal: 0,
                CodigoAgregado: agregado.Codigo ?? 0,
              });
              parcelaAgregados += valorParcelaItem;
            }
          }
        }
      } catch (e) {
        warnings.push(`Falha ao buscar agregados: ${(e as Error).message}. Usando defaults conhecidos.`);
        // Defaults dos agregados capturados (SPF Plus + AutoReparo Plus 36m)
        const { mes: taxaMes, ano: taxaAno } = taxaMap.get(prazoBuscaTabela) ?? DEFAULT_TAXA;
        agregadosBody = [
          { AgregadoItem: 3,  Valor: 3991.03, ValorParcela: round2(3991.03 / prazoBuscaTabela), TaxaBaseJurosMes: taxaMes, TaxaBaseJurosAno: taxaAno, KmInicial: 0, KmFinal: 0, CodigoAgregado: 1 },
          { AgregadoItem: 73, Valor: 1599,    ValorParcela: round2(1599 / prazoBuscaTabela),    TaxaBaseJurosMes: taxaMes, TaxaBaseJurosAno: taxaAno, KmInicial: 0, KmFinal: 0, CodigoAgregado: 8 },
        ];
        parcelaAgregados = round2(3991.03 / prazoBuscaTabela) + round2(1599 / prazoBuscaTabela);
      }
    }

    if (parcelaAgregados > 0) {
      warnings.push(`Parcela inclui SPF Plus + AutoReparo Plus 36m (agregados padrão da loja, sem opção de remover no portal). Parcela base + agregados = parcela exibida no portal.`);
    }

    // 5. Grava simulação com o prazo de referência (maior prazo disponível, normalmente 48 ou 60)
    const prazoPrincipal = prazos[prazos.length - 1];
    const pmtPrincipal = pmtResults[prazos.indexOf(prazoPrincipal)] ?? pmtResults[pmtResults.length - 1];
    const { mes: taxaMesPrincipal, ano: taxaAnoPrincipal } = taxaMap.get(prazoPrincipal) ?? DEFAULT_TAXA;

    let simResponse: Json = {};
    try {
      simResponse = await this.gravarSimulacao({
        cpf: input.cpf,
        nome: input.nome,
        email: input.email,
        nascimento: input.nascimento,
        celular: input.celular,
        placa: input.placa,
        molicar,
        codigoMarca,
        codigoModelo,
        nomeVeiculo,
        anoFabricacao: input.anoFabricacao,
        anoModelo: input.anoModelo,
        quilometragem: input.quilometragem,
        garantiaVigente: input.garantiaFabrica ?? false,
        valorVeiculo: input.valorVeiculo,
        valorEntrada: entrada,
        percentualEntrada,
        prazo: prazoPrincipal,
        taxaMes: taxaMesPrincipal,
        taxaAno: taxaAnoPrincipal,
        valorParcela: pmtPrincipal?.ValorPMT ?? 0,
        codigoTabela,
        idPacote,
        valorTac: tac,
        valorTarifaAvaliacao: tarifaAvaliacao,
        valorSircof: sircof,
        agregados: agregadosBody as Array<{ AgregadoItem: number; Valor: number; ValorParcela: number; TaxaBaseJurosMes: number; TaxaBaseJurosAno: number; KmInicial: number; KmFinal: number; CodigoAgregado: number }>,
        carencia,
        valorFinanciado: valorFinanciadoReal,
      });
    } catch (e) {
      warnings.push(`Falha ao gravar simulação: ${(e as Error).message}`);
    }

    // 6. Monta resultado por prazo
    const prazosResult: PrazoSimulado[] = prazos.map((p, i) => {
      const pmt = pmtResults[i];
      const { mes: taxaMes, ano: taxaAno } = taxaMap.get(p) ?? DEFAULT_TAXA;
      return {
        prazo: p,
        valorParcela: pmt ? round2(pmt.ValorPMT) : 0,
        valorParcelaComAgregados: pmt ? round2(pmt.ValorPMT + parcelaAgregados) : undefined,
        taxaMes,
        taxaAno,
        retornoPercent: retornoPorPrazo.get(p),
        iof: pmt ? round2(pmt.ValorIOF) : undefined,
        cet: simResponse.PercentualCET ?? undefined,
      };
    });

    // 7. Pré-análise (vem no retorno da simulação)
    const preAnaliseDecisao: string | undefined =
      simResponse.Regua?.ValorCreditoPreAprovado > 0 ? "Pré-aprovado" :
      simResponse.Regua ? "Sujeito à análise" : undefined;
    const preAnaliseAprovado = (simResponse.FlagPreAprovado as boolean) ?? false;
    const regua = simResponse.Regua
      ? {
          baixaProbabilidade: simResponse.Regua.ValorBaixaProbabilidade ?? 0,
          sujeitoAprovacao: simResponse.Regua.ValorSujeitoAprovacao ?? 0,
          creditoPreAprovado: simResponse.Regua.ValorCreditoPreAprovado ?? 0,
        }
      : undefined;

    return {
      idSimulacao: simResponse.IdSimulacao ?? 0,
      codigoSimulacao: simResponse.CodigoSimulacao ?? "",
      tabela: nomeTabela,
      codigoTabela,
      placa: input.placa,
      molicar,
      nomeVeiculo: simResponse.NomeVeiculo ?? nomeVeiculo,
      anoFabricacao: input.anoFabricacao,
      anoModelo: input.anoModelo,
      valorVeiculo: input.valorVeiculo,
      entrada,
      valorFinanciado: valorFinanciadoReal,
      prazos: prazosResult,
      preAnaliseDecisao,
      preAnaliseAprovado,
      regua,
      idPacote: simResponse.IdPacote ?? idPacote,
      nomePacote: simResponse.NomePacote ?? nomePacote,
      tac: simResponse.ValorTAC ?? tac,
      tarifaAvaliacao: simResponse.ValorTarifaAvaliacao ?? tarifaAvaliacao,
      sircof: simResponse.ValorSircof ?? sircof,
      agregados: simResponse.Agregados ?? [],
      observacao: parcelaAgregados > 0 ? "Parcela exibida no portal inclui SPF Plus + AutoReparo/Protege Plus 36 meses (padrão da loja, sem opção de remover). Use valorParcelaComAgregados para o valor real cobrado." : undefined,
      warnings,
    };
  }
}

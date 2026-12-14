import { fetch as ufetch, ProxyAgent } from "undici";

export const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const agents = new Map<string, ProxyAgent>();
function agentFor(proxy?: string): ProxyAgent | undefined {
  if (!proxy) return undefined;
  let a = agents.get(proxy);
  if (!a) agents.set(proxy, (a = new ProxyAgent(proxy)));
  return a;
}

export class WafBlockedError extends Error {
  constructor(public readonly url: string, public readonly status: number) {
    super(`Bloqueio de WAF/Cloudflare (HTTP ${status}) em ${new URL(url).host}. Use um proxy residencial (variável *_PROXY).`);
    this.name = "WafBlockedError";
  }
}

/** true se a resposta parece uma página de bloqueio do Cloudflare (e não um 401/403 de API). */
export function looksLikeWaf(status: number, contentType: string | null, body: string): boolean {
  if (status !== 403 && status !== 429 && status !== 503) return false;
  return /text\/html/i.test(contentType ?? "") && /cloudflare|attention required|just a moment|cf-ray/i.test(body);
}

export interface HttpOptions {
  proxy?: string;
  timeoutMs?: number;
}

type Init = { method?: string; headers?: Record<string, string>; body?: string };

/** Sessão HTTP com cookie jar mínimo, UA fixo, proxy opcional e timeout. Sem redirect automático. */
export class HttpSession {
  readonly jar = new Map<string, string>();
  constructor(private readonly opts: HttpOptions = {}) {}

  private store(res: { headers: { getSetCookie?: () => string[] } }): void {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair] = sc.split(";");
      const i = pair.indexOf("=");
      if (i > 0) this.jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }

  cookieHeader(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async raw(url: string, init: Init = {}): Promise<Response> {
    const res = await ufetch(url, {
      method: init.method,
      body: init.body,
      redirect: "manual",
      dispatcher: agentFor(this.opts.proxy),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      headers: {
        "user-agent": UA,
        "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
        ...(this.jar.size ? { cookie: this.cookieHeader() } : {}),
        ...(init.headers ?? {}),
      },
    } as any);
    this.store(res as any);
    return res as unknown as Response;
  }
}

/** Fetch avulso (sem jar) com proxy/timeout — para APIs externas como CapSolver. */
export async function plainFetch(url: string, init: Init = {}, opts: HttpOptions = {}): Promise<Response> {
  return (await ufetch(url, {
    ...init,
    dispatcher: agentFor(opts.proxy),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  } as any)) as unknown as Response;
}

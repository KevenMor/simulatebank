/**
 * Camada de cifra do gateway do portal Bradesco (/cipherasymloj). Só criptografia, sem I/O.
 *
 * Protocolo (tweetnacl box + sign sobre uma troca de chaves embrulhada em RSA):
 *  1. start(): gera par box (bk) e par sign (sk). `fem` = RSA(b64(sk.secretKey)), `zxw` = RSA(b64(bk.publicKey)),
 *     ambos em encodeURIComponent. POST /sign {fem, zxw} (sem cifra).
 *  2. A resposta (`data`) vem assinada com sk: decodeURIComponent → b64 → sign.open(sk.publicKey) →
 *     {key, cypher, nonce}. `key` = chave pública box do servidor; `cypher` abre com box(key, bk.secretKey) e traz
 *     {s, p}: `s` = chave secreta para ASSINAR requisições; `p` = chave pública para ABRIR respostas.
 *  3. Cada requisição usa um par box novo + nonce novo: {cypher, publicKey, nonce} assinado com `s`,
 *     em b64 + encodeURIComponent → campo `enc`. Resposta: {enc} → sign.open(p) → {cypher, nonce} → box.open.
 *
 * A chave RSA abaixo é PÚBLICA (vem no bundle do portal) e pode ficar no código.
 */
import nacl from "tweetnacl";
import { constants, publicEncrypt } from "node:crypto";

export const BRADESCO_RSA_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCj2rPS4VEec3RK4kgpKktmWbtg
1/A7gKggd7iOUOaHiji6ClUWIUzzNo0z1je3a+pv1jpwE8mz1emYg/WXeFW7jaiW
xBSUOPM5LKOkHsaebIsy96uLL8TzcGTOi1LKrNCCr8VJnhQeFxJ+FoUU5rb/ZLOT
q00b3I6gHJYwwAU2ywIDAQAB
-----END PUBLIC KEY-----`;

const b64 = (u: Uint8Array): string => Buffer.from(u).toString("base64");
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64"));
const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "utf8"));
const str = (u: Uint8Array): string => Buffer.from(u).toString("utf8");

export class CipherError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "CipherError";
  }
}

export interface HandshakeState {
  bk: nacl.BoxKeyPair;
  sk: nacl.SignKeyPair;
}

/** Contexto de UMA requisição: par box novo + nonce novo. Necessário também para abrir a resposta. */
export interface RequestContext {
  keys: nacl.BoxKeyPair;
  nonce: Uint8Array;
}

export class BradescoCipher {
  private backendKey?: Uint8Array;
  private signSecret?: Uint8Array;
  private openPublic?: Uint8Array;

  constructor(private readonly rsaPem: string = BRADESCO_RSA_PUBLIC_PEM) {}

  get ready(): boolean {
    return !!(this.backendKey && this.signSecret && this.openPublic);
  }

  reset(): void {
    this.backendKey = this.signSecret = this.openPublic = undefined;
  }

  private rsa(text: string): string {
    const enc = publicEncrypt({ key: this.rsaPem, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(text, "utf8"));
    return enc.toString("base64");
  }

  /** Passo 1: corpo do POST /sign (JSON, sem cifra) + estado para concluir o handshake. */
  startHandshake(): { body: { fem: string; zxw: string }; state: HandshakeState } {
    const bk = nacl.box.keyPair();
    const sk = nacl.sign.keyPair();
    return {
      body: {
        fem: encodeURIComponent(this.rsa(b64(sk.secretKey))),
        zxw: encodeURIComponent(this.rsa(b64(bk.publicKey))),
      },
      state: { bk, sk },
    };
  }

  /** Passo 2: processa o `data` devolvido por /sign. */
  finishHandshake(state: HandshakeState, data: string): void {
    const opened = nacl.sign.open(unb64(decodeURIComponent(data)), state.sk.publicKey);
    if (!opened) throw new CipherError("Resposta do /sign com assinatura inválida.");
    const { key, cypher, nonce } = JSON.parse(str(opened)) as { key: string; cypher: string; nonce: string };
    const backendKey = unb64(key);
    const plain = nacl.box.open.after(unb64(cypher), unb64(nonce), nacl.box.before(backendKey, state.bk.secretKey));
    if (!plain) throw new CipherError("Não foi possível abrir o segredo do /sign.");
    const { s, p } = JSON.parse(str(plain)) as { s: string; p: string };
    this.backendKey = backendKey;
    this.signSecret = unb64(s);
    this.openPublic = unb64(p);
  }

  private need(): { backendKey: Uint8Array; signSecret: Uint8Array; openPublic: Uint8Array } {
    if (!this.backendKey || !this.signSecret || !this.openPublic) throw new CipherError("Handshake /sign não realizado.");
    return { backendKey: this.backendKey, signSecret: this.signSecret, openPublic: this.openPublic };
  }

  newContext(): RequestContext {
    return { keys: nacl.box.keyPair(), nonce: nacl.randomBytes(nacl.box.nonceLength) };
  }

  private envelope(ctx: RequestContext, payload: unknown): string {
    const { backendKey } = this.need();
    const shared = nacl.box.before(backendKey, ctx.keys.secretKey);
    const cypher = nacl.box.after(utf8(JSON.stringify(payload)), ctx.nonce, shared);
    return JSON.stringify({ cypher: b64(cypher), publicKey: b64(ctx.keys.publicKey), nonce: b64(ctx.nonce) });
  }

  private sign(envelope: string): string {
    return encodeURIComponent(b64(nacl.sign(utf8(envelope), this.need().signSecret)));
  }

  /** Valor do campo `enc` para um corpo/consulta. */
  enc(payload: unknown, ctx: RequestContext): string {
    return this.sign(this.envelope(ctx, payload));
  }

  /** Cabeçalho `x-content` (só nas GET): envelope da chave pública da requisição. */
  xContent(ctx: RequestContext): string {
    return this.sign(this.envelope(ctx, b64(ctx.keys.publicKey)));
  }

  /** Abre `{enc}` da resposta (sucesso ou erro). */
  decrypt<T = unknown>(enc: string, ctx: RequestContext): T {
    const { backendKey, openPublic } = this.need();
    const opened = nacl.sign.open(unb64(decodeURIComponent(enc)), openPublic);
    if (!opened) throw new CipherError("Assinatura da resposta inválida.");
    const { cypher, nonce } = JSON.parse(str(opened)) as { cypher: string; nonce: string };
    const plain = nacl.box.open.after(unb64(cypher), unb64(nonce), nacl.box.before(backendKey, ctx.keys.secretKey));
    if (!plain) throw new CipherError("Não foi possível abrir a resposta cifrada.");
    return JSON.parse(str(plain)) as T;
  }
}

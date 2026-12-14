/**
 * A cifra do gateway Santander (/cipherasym) é a mesma do Bradesco (/cipherasymloj): tweetnacl box/sign sobre uma
 * troca de chaves RSA-PKCS1 com a MESMA chave pública RSA 1024 (pública, vem no bundle). Reaproveitada sem cópia.
 */
export {
  BradescoCipher as SantanderCipher,
  CipherError,
  BRADESCO_RSA_PUBLIC_PEM,
  type RequestContext,
  type HandshakeState,
} from "../bradesco/cipher.ts";

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export const PEER_SIGNATURE_CONTEXT = "opencode-panda-peer-v1" as const

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url")
}

export function randomId(prefix: string, bytes = 16): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

export function hashPairingToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

export function secureEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export interface PeerSignatureInput {
  readonly secret: string
  readonly method: string
  readonly path: string
  readonly peerId: string
  readonly timestamp: string
  readonly nonce: string
  readonly bodyHash: string
}

export function peerSignaturePayload(input: Omit<PeerSignatureInput, "secret">): string {
  return [
    PEER_SIGNATURE_CONTEXT,
    input.method.toUpperCase(),
    input.path,
    input.peerId,
    input.timestamp,
    input.nonce,
    input.bodyHash,
  ].join("\n")
}

export function signPeerRequest(input: PeerSignatureInput): string {
  const key = Buffer.from(input.secret, "base64url")
  if (key.length < 32) throw new Error("Peer secret is invalid")
  return createHmac("sha256", key).update(peerSignaturePayload(input)).digest("base64url")
}

export function verifyPeerSignature(input: PeerSignatureInput & { readonly signature: string }): boolean {
  let expected: string
  try {
    expected = signPeerRequest(input)
  } catch {
    return false
  }
  return secureEqual(input.signature, expected)
}

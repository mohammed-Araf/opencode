import { describe, expect, test } from "bun:test"
import { randomToken, sha256Hex, signPeerRequest, verifyPeerSignature } from "../src/crypto.js"
import { PEER_PAIRING_TOKEN_PREFIX, PEER_PROTOCOL_VERSION } from "../src/protocol.js"

describe("Panda peer request signing", () => {
  test("signs and verifies a canonical peer request", () => {
    const secret = randomToken(32)
    const input = {
      secret,
      method: "POST",
      path: "/api/panda-peer/v1/prompt",
      peerId: "peer_aaaaaaaaaaaaaaaaaaaaaa",
      timestamp: "1700000000000",
      nonce: "nonce_aaaaaaaaaaaaaaaaaaaa",
      bodyHash: sha256Hex("hello"),
    }
    const signature = signPeerRequest(input)
    expect(verifyPeerSignature({ ...input, signature })).toBe(true)
    expect(verifyPeerSignature({ ...input, signature, bodyHash: sha256Hex("hello!") })).toBe(false)
    expect(verifyPeerSignature({ ...input, signature, path: "/api/panda-peer/v1/files" })).toBe(false)
    expect(verifyPeerSignature({ ...input, signature, method: "GET" })).toBe(false)
    expect(verifyPeerSignature({ ...input, signature, secret: randomToken(32) })).toBe(false)
  })

  test("rejects weak secrets and keeps peer pairing tokens in their own namespace", () => {
    const token = `${PEER_PAIRING_TOKEN_PREFIX}${randomToken(32)}`
    expect(token.startsWith("ocpeer_pair_")).toBe(true)
    expect(token.length).toBeGreaterThan(50)
    const base = {
      secret: randomToken(16),
      method: "GET",
      path: "/api/panda-peer/v1/status",
      peerId: "peer_aaaaaaaaaaaaaaaaaaaaaa",
      timestamp: "1700000000000",
      nonce: "nonce_aaaaaaaaaaaaaaaaaaaa",
      bodyHash: sha256Hex(""),
    }
    expect(() => signPeerRequest(base)).toThrow()
    expect(PEER_PROTOCOL_VERSION).toBe(1)
  })
})

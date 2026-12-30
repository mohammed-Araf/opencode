import { describe, expect, test } from "bun:test"
import {
  assertEndpointAllowed,
  DEFAULT_ALLOWED_HOSTS,
  hostAllowed,
  hostMatches,
  normalizeEndpoint,
  peerUrl,
  validateAllowedHosts,
} from "../src/allowlist.js"
import { PeerError } from "../src/protocol.js"

describe("Panda peer endpoint allowlist", () => {
  test("matches exact hosts, subdomain wildcards, CIDR ranges, and rejects near misses", () => {
    expect(hostMatches("localhost", "localhost")).toBe(true)
    expect(hostMatches("LOCALHOST.", "localhost")).toBe(true)
    expect(hostMatches("[::1]", "::1")).toBe(true)
    expect(hostMatches("api.example.com", "*.example.com")).toBe(true)
    expect(hostMatches("deep.api.example.com", "*.example.com")).toBe(true)
    expect(hostMatches("example.com", "*.example.com")).toBe(false)
    expect(hostMatches("badexample.com", "*.example.com")).toBe(false)
    expect(hostMatches("192.168.1.42", "192.168.1.0/24")).toBe(true)
    expect(hostMatches("192.168.2.42", "192.168.1.0/24")).toBe(false)
    expect(hostMatches("10.0.0.255", "10.0.0.0/24")).toBe(true)
    expect(hostMatches("10.0.1.0", "10.0.0.0/24")).toBe(false)
    expect(hostMatches("anything.example", "*")).toBe(true)
  })

  test("defaults to loopback only", () => {
    expect(hostAllowed("127.0.0.1", DEFAULT_ALLOWED_HOSTS)).toBe(true)
    expect(hostAllowed("127.8.9.10", DEFAULT_ALLOWED_HOSTS)).toBe(true)
    expect(hostAllowed("localhost", DEFAULT_ALLOWED_HOSTS)).toBe(true)
    expect(hostAllowed("::1", DEFAULT_ALLOWED_HOSTS)).toBe(true)
    expect(hostAllowed("192.168.1.10", DEFAULT_ALLOWED_HOSTS)).toBe(false)
    expect(hostAllowed("example.com", DEFAULT_ALLOWED_HOSTS)).toBe(false)
  })

  test("normalizes peer endpoints and rejects unsafe URLs", () => {
    expect(normalizeEndpoint("http://127.0.0.1:4096/")).toBe("http://127.0.0.1:4096")
    expect(normalizeEndpoint("https://peer.example/opencode///")).toBe("https://peer.example/opencode")
    expect(peerUrl("https://peer.example/opencode", "/api/panda-peer/v1/status")).toBe(
      "https://peer.example/opencode/api/panda-peer/v1/status",
    )
    expect(() => normalizeEndpoint("ftp://example.com")).toThrow(PeerError)
    expect(() => normalizeEndpoint("http://user:pass@example.com")).toThrow(PeerError)
    expect(() => normalizeEndpoint("http://example.com/?x=1")).toThrow(PeerError)
    expect(() => normalizeEndpoint("http://example.com/#frag")).toThrow(PeerError)
    expect(() => normalizeEndpoint("http://example.com/a/../b")).not.toThrow()
  })

  test("enforces the allowlist before any network request", () => {
    expect(assertEndpointAllowed("http://127.0.0.1:1234", DEFAULT_ALLOWED_HOSTS)).toBe("http://127.0.0.1:1234")
    expect(() => assertEndpointAllowed("http://192.168.1.5:4096", DEFAULT_ALLOWED_HOSTS)).toThrow(PeerError)
    try {
      assertEndpointAllowed("http://192.168.1.5:4096", DEFAULT_ALLOWED_HOSTS)
    } catch (error) {
      expect(error).toMatchObject({ code: "allowlist_denied", status: 403 })
    }
    expect(assertEndpointAllowed("https://box.example/opencode/", ["box.example"])).toBe("https://box.example/opencode")
  })

  test("validates allowlist configuration", () => {
    expect(validateAllowedHosts(["localhost", "10.0.0.0/8"])).toEqual(["localhost", "10.0.0.0/8"])
    expect(() => validateAllowedHosts([])).toThrow()
    expect(() => validateAllowedHosts([""])).toThrow()
    expect(() => validateAllowedHosts(["10.0.0.0/33"])).toThrow()
    expect(() => validateAllowedHosts(["not-an-ip/24"])).toThrow()
  })
})

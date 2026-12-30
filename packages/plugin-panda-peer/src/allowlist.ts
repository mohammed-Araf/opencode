import { PEER_DEFAULTS, PeerError } from "./protocol.js"

/** Loopback only by default. Remote hosts must be explicitly allowlisted. */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ["localhost", "127.0.0.0/8", "::1"]

export function normalizeHost(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
}

function ipv4Number(host: string): number | undefined {
  const parts = host.split(".")
  if (parts.length !== 4) return undefined
  let result = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    result = result * 256 + value
  }
  return result >>> 0
}

/** Exact host, `*.suffix` wildcard (subdomains only), IPv4 CIDR, or `*`. */
export function hostMatches(host: string, pattern: string): boolean {
  const normalizedHost = normalizeHost(host)
  const normalizedPattern = normalizeHost(pattern)
  if (!normalizedHost || !normalizedPattern) return false
  if (normalizedPattern === "*") return true
  const slash = normalizedPattern.indexOf("/")
  if (slash !== -1) {
    const network = ipv4Number(normalizedPattern.slice(0, slash))
    const bits = Number(normalizedPattern.slice(slash + 1))
    const address = ipv4Number(normalizedHost)
    if (network === undefined || address === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (network & mask) === (address & mask)
  }
  if (normalizedPattern.startsWith("*.")) {
    const suffix = normalizedPattern.slice(1)
    return normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length
  }
  return normalizedHost === normalizedPattern
}

export function hostAllowed(host: string, allowedHosts: readonly string[]): boolean {
  return allowedHosts.some((pattern) => hostMatches(host, pattern))
}

export function validateAllowedHosts(patterns: readonly string[]): readonly string[] {
  if (patterns.length === 0) throw new Error("Peer host allowlist cannot be empty")
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || !pattern.trim())
      throw new Error("Peer host allowlist entries must be non-empty strings")
    const slash = pattern.indexOf("/")
    if (slash !== -1) {
      const address = pattern.slice(0, slash)
      const bits = Number(pattern.slice(slash + 1))
      if (ipv4Number(address) === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32)
        throw new Error(`Invalid peer host allowlist CIDR: ${pattern}`)
    }
  }
  return patterns.map((pattern) => pattern.trim())
}

/**
 * Canonical peer origin/base URL. Only http(s), no credentials, no query or fragment, no trailing slash. A path may be
 * present so a peer can sit behind a reverse proxy mounted under a prefix.
 */
export function normalizeEndpoint(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > PEER_DEFAULTS.maxEndpointLength)
    throw new PeerError(400, "invalid_request", "Peer endpoint is missing or too long")
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new PeerError(400, "invalid_request", "Peer endpoint is not a valid URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new PeerError(400, "invalid_request", "Peer endpoint must use http or https")
  if (url.username || url.password)
    throw new PeerError(400, "invalid_request", "Peer endpoint cannot contain credentials")
  if (url.search || url.hash)
    throw new PeerError(400, "invalid_request", "Peer endpoint cannot contain a query or fragment")
  const pathname = url.pathname.replace(/\/+$/, "")
  return `${url.protocol}//${url.host}${pathname}`
}

export function endpointHost(endpoint: string): string {
  return normalizeHost(new URL(endpoint).hostname)
}

/** Validates the URL and checks its hostname against the allowlist. Returns the canonical endpoint. */
export function assertEndpointAllowed(value: string, allowedHosts: readonly string[]): string {
  const endpoint = normalizeEndpoint(value)
  const host = endpointHost(endpoint)
  if (!hostAllowed(host, allowedHosts))
    throw new PeerError(403, "allowlist_denied", `Peer host "${host}" is not in the peer allowlist`)
  return endpoint
}

/** Joins a peer base endpoint (which may include a mount path) with a protocol path beginning with `/api/...`. */
export function peerUrl(endpoint: string, path: string): string {
  return `${normalizeEndpoint(endpoint)}${path.startsWith("/") ? path : `/${path}`}`
}

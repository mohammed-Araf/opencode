/**
 * Wire contract for OpenCode-to-OpenCode peer pairing. This protocol is deliberately separate from the server's
 * phone pairing (`ServerPairing`) and remote tunnel handlers: it has its own token namespace, state directory, routes,
 * and per-peer credentials.
 */

export const PEER_PROTOCOL_VERSION = 1 as const
export const PEER_BASE_PATH = "/api/panda-peer/v1" as const
export const PEER_PAIR_PATH = `${PEER_BASE_PATH}/pair` as const
export const PEER_STATUS_PATH = `${PEER_BASE_PATH}/status` as const
export const PEER_PROMPT_PATH = `${PEER_BASE_PATH}/prompt` as const
export const PEER_FILES_PATH = `${PEER_BASE_PATH}/files` as const

/** Prefix reserved for peer pairing tokens. Phone pairing codes use a different, unrelated format. */
/** Exact wire namespace check used by server middleware gates before routing. */
export function isPeerWirePath(pathname: string): boolean {
  return pathname === PEER_BASE_PATH || pathname.startsWith(`${PEER_BASE_PATH}/`)
}

export const PEER_PAIRING_TOKEN_PREFIX = "ocpeer_pair_" as const
export const PEER_ID_PREFIX = "peer_" as const
export const PEER_REQUEST_ID_PREFIX = "req_" as const
export const PEER_FILE_ID_PREFIX = "file_" as const

export const PEER_HEADERS = {
  peerId: "x-opencode-peer-id",
  timestamp: "x-opencode-peer-timestamp",
  nonce: "x-opencode-peer-nonce",
  signature: "x-opencode-peer-signature",
  fileName: "x-opencode-file-name",
  fileMime: "x-opencode-file-mime",
} as const

export const PEER_DEFAULTS = {
  pairingTtlMs: 5 * 60_000,
  authSkewMs: 2 * 60_000,
  onlineWindowMs: 2 * 60_000,
  requestTimeoutMs: 15_000,
  maxFileBytes: 5 * 1024 * 1024,
  maxPromptChars: 100_000,
  maxJsonBytes: 256 * 1024,
  maxNameLength: 80,
  maxEndpointLength: 2048,
  maxNonceCache: 10_000,
  maxPromptCache: 1_000,
} as const

export const PEER_CAPABILITIES = ["prompt", "files"] as const

export type PeerErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "too_large"
  | "allowlist_denied"
  | "peer_unreachable"
  | "remote_error"
  | "delivery_unavailable"
  | "delivery_failed"

export class PeerError extends Error {
  readonly code: PeerErrorCode
  readonly status: number

  constructor(status: number, code: PeerErrorCode, message: string) {
    super(message)
    this.name = "PeerError"
    this.status = status
    this.code = code
  }
}

export interface PeerPermissions {
  readonly prompt: boolean
  readonly files: boolean
}

export const DEFAULT_PEER_PERMISSIONS: PeerPermissions = { prompt: true, files: true }

export interface PeerNodeInfo {
  readonly id: string
  readonly name: string
  readonly endpoint?: string
  readonly protocol: typeof PEER_PROTOCOL_VERSION
}

export type PeerPresence = "online" | "offline"

export interface PeerInfo {
  readonly id: string
  readonly name: string
  readonly endpoint: string
  readonly allowed: boolean
  readonly permissions: PeerPermissions
  readonly status: PeerPresence
  readonly pairedAt: number
  readonly lastSeenAt?: number
  readonly lastError?: string
}

export interface PairingToken {
  readonly token: string
  readonly expiresAt: number
  readonly node: PeerNodeInfo
  readonly permissions: PeerPermissions
}

export interface PeerStatus {
  readonly node: PeerNodeInfo
  readonly protocol: typeof PEER_PROTOCOL_VERSION
  readonly pendingPairings: number
  readonly peers: number
  readonly files: number
}

export interface RemotePeerStatus {
  readonly node: PeerNodeInfo
  readonly protocol: typeof PEER_PROTOCOL_VERSION
  readonly capabilities: readonly string[]
}

export interface PromptReceipt {
  readonly requestId: string
  readonly sessionID: string
  readonly messageID?: string
  readonly accepted: true
  readonly deliveredAt: number
}

export interface ReceivedFileInfo {
  readonly id: string
  readonly fromPeerId: string
  readonly fromPeerName: string
  readonly name: string
  readonly mime: string
  readonly bytes: number
  readonly sha256: string
  readonly receivedAt: number
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function cleanName(value: unknown, field = "name"): string {
  if (typeof value !== "string") throw new PeerError(400, "invalid_request", `${field} must be a string`)
  // Strip control characters and collapse whitespace so names stay safe in prompts and logs.
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
  if (!cleaned) throw new PeerError(400, "invalid_request", `${field} cannot be empty`)
  if (cleaned.length > PEER_DEFAULTS.maxNameLength) throw new PeerError(400, "invalid_request", `${field} is too long`)
  return cleaned
}

export function cleanFileName(value: unknown): string {
  if (typeof value !== "string") throw new PeerError(400, "invalid_request", "File name must be a string")
  const base = value.replace(/\\/g, "/").split("/").pop() ?? ""
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .replace(/^\.+$/, "")
    .slice(0, 255)
  if (!cleaned) throw new PeerError(400, "invalid_request", "File name is invalid")
  return cleaned
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/
const PEER_ID = /^peer_[A-Za-z0-9_-]{16,80}$/
const FILE_ID = /^file_[A-Za-z0-9_-]{16,80}$/
const REQUEST_ID = /^req_[A-Za-z0-9_-]{8,80}$/
const NONCE = /^[A-Za-z0-9_-]{16,96}$/
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/

export function isPeerId(value: unknown): value is string {
  return typeof value === "string" && PEER_ID.test(value)
}

export function isFileId(value: unknown): value is string {
  return typeof value === "string" && FILE_ID.test(value)
}

export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID.test(value)
}

export function isNonce(value: unknown): value is string {
  return typeof value === "string" && NONCE.test(value)
}

export function cleanSessionID(value: unknown): string {
  if (typeof value !== "string" || !SESSION_ID.test(value))
    throw new PeerError(400, "invalid_request", "sessionID is invalid")
  return value
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0)
    throw new PeerError(400, "invalid_request", "Prompt text cannot be empty")
  if (value.length > max) throw new PeerError(413, "too_large", `Prompt exceeds ${max} characters`)
  return value
}

export function cleanMetadata(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new PeerError(400, "invalid_request", "metadata must be an object")
  let encoded: string
  try {
    encoded = JSON.stringify(value)
  } catch {
    throw new PeerError(400, "invalid_request", "metadata must be JSON serializable")
  }
  if (encoded.length > PEER_DEFAULTS.maxJsonBytes) throw new PeerError(413, "too_large", "metadata is too large")
  return value
}

export function cleanPermissions(value: unknown, base: PeerPermissions = DEFAULT_PEER_PERMISSIONS): PeerPermissions {
  if (value === undefined) return base
  if (!isRecord(value)) throw new PeerError(400, "invalid_request", "permissions must be an object")
  const prompt = value.prompt === undefined ? base.prompt : value.prompt
  const files = value.files === undefined ? base.files : value.files
  if (typeof prompt !== "boolean" || typeof files !== "boolean")
    throw new PeerError(400, "invalid_request", "permissions.prompt and permissions.files must be booleans")
  return { prompt, files }
}

export function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value)
}

export function errorBody(code: string, message: string) {
  return { error: { code, message } }
}

export function validateNodeInfo(value: unknown): PeerNodeInfo {
  if (!isRecord(value) || !isPeerId(value.id))
    throw new PeerError(502, "remote_error", "Remote peer sent an invalid identity")
  let name: string
  try {
    name = cleanName(value.name, "Remote peer name")
  } catch {
    throw new PeerError(502, "remote_error", "Remote peer sent an invalid name")
  }
  if (value.protocol !== PEER_PROTOCOL_VERSION)
    throw new PeerError(502, "remote_error", "Remote peer speaks an unsupported peer protocol")
  if (value.endpoint !== undefined && typeof value.endpoint !== "string")
    throw new PeerError(502, "remote_error", "Remote peer sent an invalid endpoint")
  return {
    id: value.id,
    name,
    ...(typeof value.endpoint === "string" ? { endpoint: value.endpoint } : {}),
    protocol: PEER_PROTOCOL_VERSION,
  }
}

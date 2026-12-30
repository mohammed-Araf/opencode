export * as PandaPeerBackend from "./backend.js"

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import path from "node:path"
import {
  assertEndpointAllowed,
  DEFAULT_ALLOWED_HOSTS,
  normalizeEndpoint,
  peerUrl,
  validateAllowedHosts,
} from "./allowlist.js"
import {
  hashPairingToken,
  randomId,
  randomToken,
  secureEqual,
  sha256Hex,
  signPeerRequest,
  verifyPeerSignature,
} from "./crypto.js"
import {
  cleanFileName,
  cleanMetadata,
  cleanName,
  cleanPermissions,
  cleanSessionID,
  cleanText,
  DEFAULT_PEER_PERMISSIONS,
  errorBody,
  isFileId,
  isNonce,
  isPeerId,
  isRecord,
  isRequestId,
  PEER_CAPABILITIES,
  PEER_DEFAULTS,
  PEER_FILES_PATH,
  PEER_HEADERS,
  PEER_PAIR_PATH,
  PEER_PAIRING_TOKEN_PREFIX,
  PEER_PROMPT_PATH,
  PEER_PROTOCOL_VERSION,
  PEER_REQUEST_ID_PREFIX,
  PEER_STATUS_PATH,
  PeerError,
  type PairingToken,
  type PeerErrorCode,
  type PeerInfo,
  type PeerNodeInfo,
  type PeerPermissions,
  type PeerStatus,
  type PromptReceipt,
  type ReceivedFileInfo,
  type RemotePeerStatus,
  validateNodeInfo,
} from "./protocol.js"

export type PeerFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface PeerPromptInbound {
  readonly peer: { readonly id: string; readonly name: string }
  readonly requestId: string
  readonly sessionID: string
  readonly text: string
  readonly metadata?: Record<string, unknown>
}

export interface PeerPromptAccepted {
  readonly sessionID: string
  readonly messageID?: string
  readonly accepted: true
}

export type PeerPromptHandler = (input: PeerPromptInbound) => PeerPromptAccepted | Promise<PeerPromptAccepted>

export interface PeerRequestContext {
  /** Delivers an authenticated incoming prompt to a local session. Overrides the backend's default handler. */
  readonly onPrompt?: PeerPromptHandler
}

export interface PeerBackendOptions {
  /** Directory holding `state.json` and `inbox/`. Created with owner-only permissions. */
  readonly directory: string
  readonly name?: string
  /** This peer's reachable base URL, advertised during pairing. Required to pair with other peers. */
  readonly endpoint?: string
  /** Host allowlist for outgoing peer endpoints and advertised endpoints accepted during pairing. */
  readonly allowedHosts?: readonly string[]
  readonly fetch?: PeerFetch
  readonly now?: () => number
  readonly onPrompt?: PeerPromptHandler
  readonly pairingTtlMs?: number
  readonly authSkewMs?: number
  readonly onlineWindowMs?: number
  readonly requestTimeoutMs?: number
  readonly maxFileBytes?: number
  readonly maxPromptChars?: number
}

export interface PairInput {
  readonly endpoint: string
  readonly token: string
  readonly name?: string
}

export interface PairResult {
  readonly peer: PeerInfo
  readonly node: PeerNodeInfo
}

export interface PromptInput {
  readonly sessionID: string
  readonly text: string
  readonly metadata?: Record<string, unknown>
  readonly requestId?: string
}

export interface SendFileInput {
  readonly name: string
  readonly mime?: string
  readonly data: Uint8Array
}

export interface FetchedFile {
  readonly file: ReceivedFileInfo
  readonly data: Uint8Array
}

export interface UpdatePeerInput {
  readonly allowed?: boolean
  readonly permissions?: Partial<PeerPermissions>
}

export interface CreatePairingTokenInput {
  readonly label?: string
  readonly permissions?: Partial<PeerPermissions>
  readonly ttlMs?: number
}

interface StoredNode {
  id: string
  name: string
  createdAt: number
}

interface StoredPeer {
  id: string
  name: string
  endpoint: string
  secret: string
  allowed: boolean
  permissions: PeerPermissions
  pairedAt: number
  lastSeenAt?: number
  lastError?: string
}

interface StoredPairing {
  tokenHash: string
  label?: string
  createdAt: number
  expiresAt: number
  permissions: PeerPermissions
}

interface StoredState {
  version: 1
  node: StoredNode
  peers: StoredPeer[]
  pairings: StoredPairing[]
  files: ReceivedFileInfo[]
}

const MAX_PAIRING_TTL_MS = 24 * 60 * 60_000
const MAX_TOKEN_LENGTH = 256
const MAX_ZERO_BODY = 0

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new PeerError(400, "invalid_request", "Request body must be valid JSON")
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

function sanitizeMime(value: unknown): string {
  if (typeof value !== "string") return "application/octet-stream"
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f\s]/g, "")
    .trim()
    .slice(0, 120)
  return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(cleaned) ? cleaned : "application/octet-stream"
}

function decodeFileNameHeader(value: string | null): string {
  if (value === null) throw new PeerError(400, "invalid_request", `Missing ${PEER_HEADERS.fileName} header`)
  try {
    return cleanFileName(decodeURIComponent(value))
  } catch (error) {
    if (error instanceof PeerError) throw error
    throw new PeerError(400, "invalid_request", "Invalid encoded file name")
  }
}

function decodeMimeHeader(value: string | null): string {
  if (value === null) return "application/octet-stream"
  try {
    return sanitizeMime(decodeURIComponent(value))
  } catch {
    throw new PeerError(400, "invalid_request", "Invalid encoded MIME type")
  }
}

async function readStreamLimited(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  label: string,
): Promise<Uint8Array> {
  if (!stream) return new Uint8Array()
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new PeerError(413, "too_large", `${label} exceeds ${limit} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

async function readBodyLimited(request: Request, limit: number, label = "Request body"): Promise<Uint8Array> {
  const declared = request.headers.get("content-length")
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > limit)
      throw new PeerError(413, "too_large", `${label} exceeds ${limit} bytes`)
  }
  return readStreamLimited(request.body, limit, label)
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<PeerErrorCode>([
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "too_large",
  "allowlist_denied",
  "peer_unreachable",
  "remote_error",
  "delivery_unavailable",
  "delivery_failed",
])

function remoteErrorCode(status: number, code: unknown): PeerErrorCode {
  if (typeof code === "string" && KNOWN_ERROR_CODES.has(code)) return code as PeerErrorCode
  if (status === 400) return "invalid_request"
  if (status === 401) return "unauthorized"
  if (status === 403) return "forbidden"
  if (status === 404) return "not_found"
  if (status === 409) return "conflict"
  if (status === 413) return "too_large"
  return "remote_error"
}

async function remoteError(response: Response): Promise<PeerError> {
  let code: PeerErrorCode = remoteErrorCode(response.status, undefined)
  let message = `Peer request failed (HTTP ${response.status})`
  try {
    const text = (await response.text()).slice(0, PEER_DEFAULTS.maxJsonBytes)
    const parsed = JSON.parse(text)
    if (isRecord(parsed) && isRecord(parsed.error)) {
      code = remoteErrorCode(response.status, parsed.error.code)
      if (typeof parsed.error.message === "string" && parsed.error.message.trim())
        message = parsed.error.message.slice(0, 500)
    }
  } catch {
    // Keep the generic status-based error.
  }
  return new PeerError(response.status >= 400 ? response.status : 502, code, message)
}

function validateFileInfo(value: unknown): ReceivedFileInfo {
  if (
    !isRecord(value) ||
    !isFileId(value.id) ||
    !isPeerId(value.fromPeerId) ||
    typeof value.fromPeerName !== "string" ||
    typeof value.name !== "string" ||
    typeof value.mime !== "string" ||
    typeof value.bytes !== "number" ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 0 ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    typeof value.receivedAt !== "number" ||
    !Number.isFinite(value.receivedAt)
  )
    throw new PeerError(502, "remote_error", "Remote peer sent invalid file metadata")
  return {
    id: value.id,
    fromPeerId: value.fromPeerId,
    fromPeerName: cleanName(value.fromPeerName, "Remote peer name"),
    name: cleanFileName(value.name),
    mime: sanitizeMime(value.mime),
    bytes: value.bytes,
    sha256: value.sha256,
    receivedAt: value.receivedAt,
  }
}

function validatePromptReceipt(value: unknown, requestId: string, sessionID: string): PromptReceipt {
  if (
    !isRecord(value) ||
    value.accepted !== true ||
    value.requestId !== requestId ||
    typeof value.sessionID !== "string" ||
    value.sessionID !== sessionID ||
    (value.messageID !== undefined && typeof value.messageID !== "string") ||
    typeof value.deliveredAt !== "number" ||
    !Number.isFinite(value.deliveredAt)
  )
    throw new PeerError(502, "remote_error", "Remote peer sent an invalid prompt receipt")
  return {
    requestId,
    sessionID,
    accepted: true,
    ...(typeof value.messageID === "string" ? { messageID: value.messageID } : {}),
    deliveredAt: value.deliveredAt,
  }
}

function validateRemoteStatus(value: unknown): RemotePeerStatus {
  if (!isRecord(value)) throw new PeerError(502, "remote_error", "Remote peer sent an invalid status")
  const node = validateNodeInfo(value.node)
  if (value.protocol !== PEER_PROTOCOL_VERSION)
    throw new PeerError(502, "remote_error", "Remote peer protocol mismatch")
  if (!Array.isArray(value.capabilities) || !value.capabilities.every((item) => typeof item === "string"))
    throw new PeerError(502, "remote_error", "Remote peer sent invalid capabilities")
  return { node, protocol: PEER_PROTOCOL_VERSION, capabilities: value.capabilities.slice(0, 16) }
}

function isStoredPeer(value: unknown): value is StoredPeer {
  return (
    isRecord(value) &&
    isPeerId(value.id) &&
    typeof value.name === "string" &&
    typeof value.endpoint === "string" &&
    typeof value.secret === "string" &&
    value.secret.length >= 32 &&
    typeof value.allowed === "boolean" &&
    isRecord(value.permissions) &&
    typeof value.permissions.prompt === "boolean" &&
    typeof value.permissions.files === "boolean" &&
    typeof value.pairedAt === "number" &&
    (value.lastSeenAt === undefined || typeof value.lastSeenAt === "number") &&
    (value.lastError === undefined || typeof value.lastError === "string")
  )
}

function isStoredPairing(value: unknown): value is StoredPairing {
  return (
    isRecord(value) &&
    typeof value.tokenHash === "string" &&
    /^[a-f0-9]{64}$/.test(value.tokenHash) &&
    (value.label === undefined || typeof value.label === "string") &&
    typeof value.createdAt === "number" &&
    typeof value.expiresAt === "number" &&
    isRecord(value.permissions) &&
    typeof value.permissions.prompt === "boolean" &&
    typeof value.permissions.files === "boolean"
  )
}

function parseState(raw: string, file: string): StoredState {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Panda peer state is not valid JSON: ${file}`)
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.node) || !isPeerId(parsed.node.id))
    throw new Error(`Panda peer state has an unsupported format: ${file}`)
  if (typeof parsed.node.name !== "string" || typeof parsed.node.createdAt !== "number")
    throw new Error(`Panda peer state has an invalid node record: ${file}`)
  const peers = Array.isArray(parsed.peers) ? parsed.peers.filter(isStoredPeer) : []
  const pairings = Array.isArray(parsed.pairings) ? parsed.pairings.filter(isStoredPairing) : []
  const files: ReceivedFileInfo[] = []
  if (Array.isArray(parsed.files)) {
    for (const item of parsed.files) {
      try {
        files.push(validateFileInfo(item))
      } catch {
        // Skip malformed inbox records on load.
      }
    }
  }
  return {
    version: 1,
    node: { id: parsed.node.id, name: parsed.node.name, createdAt: parsed.node.createdAt },
    peers,
    pairings,
    files,
  }
}

interface PromptCacheEntry {
  readonly fingerprint: string
  readonly receipt: PromptReceipt
}

export class PeerBackend {
  readonly directory: string
  private readonly endpoint: string | undefined
  private readonly allowedHosts: readonly string[]
  private readonly fetchImpl: PeerFetch
  private readonly now: () => number
  private readonly onPrompt: PeerPromptHandler | undefined
  private readonly pairingTtlMs: number
  private readonly authSkewMs: number
  private readonly onlineWindowMs: number
  private readonly requestTimeoutMs: number
  private readonly maxFileBytes: number
  private readonly maxPromptChars: number
  private readonly inboxDirectory: string
  private readonly stateFile: string
  private state: StoredState
  private tail: Promise<void> = Promise.resolve()
  private readonly seenNonces = new Map<string, number>()
  private readonly promptCache = new Map<string, PromptCacheEntry>()

  private constructor(options: PeerBackendOptions, state: StoredState) {
    this.directory = path.resolve(options.directory)
    this.inboxDirectory = path.join(this.directory, "inbox")
    this.stateFile = path.join(this.directory, "state.json")
    this.state = state
    this.allowedHosts = validateAllowedHosts(options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS)
    this.endpoint = options.endpoint === undefined ? undefined : normalizeEndpoint(options.endpoint)
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? (() => Date.now())
    this.onPrompt = options.onPrompt
    this.pairingTtlMs = options.pairingTtlMs ?? PEER_DEFAULTS.pairingTtlMs
    this.authSkewMs = options.authSkewMs ?? PEER_DEFAULTS.authSkewMs
    this.onlineWindowMs = options.onlineWindowMs ?? PEER_DEFAULTS.onlineWindowMs
    this.requestTimeoutMs = options.requestTimeoutMs ?? PEER_DEFAULTS.requestTimeoutMs
    this.maxFileBytes = options.maxFileBytes ?? PEER_DEFAULTS.maxFileBytes
    this.maxPromptChars = options.maxPromptChars ?? PEER_DEFAULTS.maxPromptChars
    if (options.name !== undefined) this.state.node.name = cleanName(options.name)
  }

  static async open(options: PeerBackendOptions): Promise<PeerBackend> {
    const directory = path.resolve(options.directory)
    const stateFile = path.join(directory, "state.json")
    const inboxDirectory = path.join(directory, "inbox")
    await mkdir(inboxDirectory, { recursive: true, mode: 0o700 })
    let state: StoredState
    try {
      state = parseState(await readFile(stateFile, "utf8"), stateFile)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT") throw error
      const now = options.now ?? (() => Date.now())
      state = {
        version: 1,
        node: {
          id: randomId("peer_", 16),
          name: options.name === undefined ? hostname() || "OpenCode" : options.name,
          createdAt: now(),
        },
        peers: [],
        pairings: [],
        files: [],
      }
    }
    const backend = new PeerBackend({ ...options, directory }, state)
    if (options.name !== undefined) await backend.persist()
    return backend
  }

  private async persist(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const temporary = `${this.stateFile}.${process.pid}.${randomToken(6)}.tmp`
    await writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600 })
    await chmod(temporary, 0o600).catch(() => undefined)
    await rename(temporary, this.stateFile)
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private mutate<T>(work: () => T | Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const result = await work()
      await this.persist()
      return result
    })
  }

  private async settled(): Promise<void> {
    await this.tail
  }

  private nodeInfo(): PeerNodeInfo {
    return {
      id: this.state.node.id,
      name: this.state.node.name,
      ...(this.endpoint === undefined ? {} : { endpoint: this.endpoint }),
      protocol: PEER_PROTOCOL_VERSION,
    }
  }

  private peerInfo(peer: StoredPeer): PeerInfo {
    const now = this.now()
    const online = peer.lastSeenAt !== undefined && peer.lastSeenAt >= now - this.onlineWindowMs
    return {
      id: peer.id,
      name: peer.name,
      endpoint: peer.endpoint,
      allowed: peer.allowed,
      permissions: { ...peer.permissions },
      status: online ? "online" : "offline",
      pairedAt: peer.pairedAt,
      ...(peer.lastSeenAt === undefined ? {} : { lastSeenAt: peer.lastSeenAt }),
      ...(peer.lastError === undefined ? {} : { lastError: peer.lastError }),
    }
  }

  private prunePairings(now: number): void {
    this.state.pairings = this.state.pairings.filter((pairing) => pairing.expiresAt > now)
  }

  private requirePeer(peerID: string): StoredPeer {
    const peer = this.state.peers.find((candidate) => candidate.id === peerID)
    if (!peer) throw new PeerError(404, "not_found", `Unknown peer: ${peerID}`)
    return peer
  }

  status(): Promise<PeerStatus> {
    return this.exclusive(async () => {
      const now = this.now()
      return {
        node: this.nodeInfo(),
        protocol: PEER_PROTOCOL_VERSION,
        pendingPairings: this.state.pairings.filter((pairing) => pairing.expiresAt > now).length,
        peers: this.state.peers.length,
        files: this.state.files.length,
      }
    })
  }

  async flush(): Promise<void> {
    await this.settled()
  }

  createPairingToken(input: CreatePairingTokenInput = {}): Promise<PairingToken> {
    const label = input.label === undefined || input.label === "" ? undefined : cleanName(input.label, "label")
    const permissions = cleanPermissions(input.permissions)
    const now = this.now()
    const ttl = input.ttlMs === undefined ? this.pairingTtlMs : input.ttlMs
    if (!Number.isFinite(ttl) || ttl <= 0) throw new PeerError(400, "invalid_request", "ttlMs must be positive")
    const expiresAt = now + Math.min(ttl, MAX_PAIRING_TTL_MS)
    const token = `${PEER_PAIRING_TOKEN_PREFIX}${randomToken(32)}`
    return this.mutate(() => {
      this.prunePairings(now)
      this.state.pairings.push({
        tokenHash: hashPairingToken(token),
        ...(label === undefined ? {} : { label }),
        createdAt: now,
        expiresAt,
        permissions,
      })
      return { token, expiresAt, node: this.nodeInfo(), permissions }
    })
  }

  async pair(input: PairInput): Promise<PairResult> {
    if (this.endpoint === undefined)
      throw new PeerError(
        400,
        "invalid_request",
        "Set this peer's endpoint before pairing (OPENCODE_PANDA_PEER_ENDPOINT or the endpoint option).",
      )
    const hostEndpoint = assertEndpointAllowed(input.endpoint, this.allowedHosts)
    if (
      typeof input.token !== "string" ||
      !input.token.startsWith(PEER_PAIRING_TOKEN_PREFIX) ||
      input.token.length > MAX_TOKEN_LENGTH
    )
      throw new PeerError(400, "invalid_request", "Pairing token is invalid")
    const name = input.name === undefined ? this.state.node.name : cleanName(input.name)
    const response = await this.safeFetch(peerUrl(hostEndpoint, PEER_PAIR_PATH), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        token: input.token,
        peer: { id: this.state.node.id, name, endpoint: this.endpoint },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
    if (!response.ok) throw await remoteError(response)
    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new PeerError(502, "remote_error", "Remote peer sent an invalid pairing response")
    }
    if (!isRecord(data)) throw new PeerError(502, "remote_error", "Remote peer sent an invalid pairing response")
    const remoteNode = validateNodeInfo(data.peer)
    if (remoteNode.id === this.state.node.id) throw new PeerError(502, "remote_error", "Cannot pair a peer with itself")
    if (typeof data.secret !== "string" || Buffer.from(data.secret, "base64url").length < 32)
      throw new PeerError(502, "remote_error", "Remote peer sent an invalid peer secret")
    const secret = data.secret
    const now = this.now()
    const peer = await this.mutate<PeerInfo>(() => {
      this.state.node.name = name
      // The inviter's pairing token restricts what the inviter grants the joiner. The joiner grants the inviter
      // the default permissions locally and can narrow them later with updatePeer.
      let stored = this.state.peers.find((candidate) => candidate.id === remoteNode.id)
      if (stored) {
        stored.name = remoteNode.name
        stored.endpoint = hostEndpoint
        stored.secret = secret
        stored.permissions = { ...DEFAULT_PEER_PERMISSIONS }
        stored.pairedAt = now
        stored.lastSeenAt = now
        delete stored.lastError
      } else {
        stored = {
          id: remoteNode.id,
          name: remoteNode.name,
          endpoint: hostEndpoint,
          secret,
          allowed: true,
          permissions: { ...DEFAULT_PEER_PERMISSIONS },
          pairedAt: now,
          lastSeenAt: now,
        }
        this.state.peers.push(stored)
      }
      return this.peerInfo(stored)
    })
    return {
      peer,
      node: { ...remoteNode, endpoint: hostEndpoint },
    }
  }

  listPeers(): Promise<PeerInfo[]> {
    return this.exclusive(async () =>
      this.state.peers
        .map((peer) => this.peerInfo(peer))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    )
  }

  async getPeer(peerID: string): Promise<PeerInfo> {
    await this.settled()
    return this.peerInfo(this.requirePeer(peerID))
  }

  updatePeer(peerID: string, patch: UpdatePeerInput): Promise<PeerInfo> {
    if (patch.allowed !== undefined && typeof patch.allowed !== "boolean")
      throw new PeerError(400, "invalid_request", "allowed must be a boolean")
    return this.mutate(() => {
      const peer = this.requirePeer(peerID)
      if (patch.allowed !== undefined) peer.allowed = patch.allowed
      if (patch.permissions !== undefined) peer.permissions = cleanPermissions(patch.permissions, peer.permissions)
      return this.peerInfo(peer)
    })
  }

  removePeer(peerID: string): Promise<{ readonly removed: true }> {
    return this.mutate(() => {
      const index = this.state.peers.findIndex((peer) => peer.id === peerID)
      if (index === -1) throw new PeerError(404, "not_found", `Unknown peer: ${peerID}`)
      this.state.peers.splice(index, 1)
      return { removed: true as const }
    })
  }

  private async safeFetch(input: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(input, init)
    } catch (error) {
      if (error instanceof PeerError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new PeerError(502, "peer_unreachable", `Could not reach peer: ${message}`)
    }
  }

  private async markSeen(peerID: string, error?: string): Promise<void> {
    await this.mutate(() => {
      const peer = this.state.peers.find((candidate) => candidate.id === peerID)
      if (!peer) return
      if (error === undefined) {
        peer.lastSeenAt = this.now()
        delete peer.lastError
      } else {
        peer.lastError = error.slice(0, 300)
      }
    })
  }

  private async signedRequest(
    peerID: string,
    method: "GET" | "POST",
    route: string,
    options: { readonly body?: Uint8Array; readonly headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const peer = this.requirePeer(peerID)
    if (!peer.allowed) throw new PeerError(403, "forbidden", `Peer is disabled locally: ${peer.name} (${peer.id})`)
    const endpoint = assertEndpointAllowed(peer.endpoint, this.allowedHosts)
    const body = options.body ?? new Uint8Array()
    const timestamp = String(this.now())
    const nonce = randomToken(18)
    const signature = signPeerRequest({
      secret: peer.secret,
      method,
      path: route,
      peerId: this.state.node.id,
      timestamp,
      nonce,
      bodyHash: sha256Hex(body),
    })
    const headers: Record<string, string> = {
      accept: "application/json",
      [PEER_HEADERS.peerId]: this.state.node.id,
      [PEER_HEADERS.timestamp]: timestamp,
      [PEER_HEADERS.nonce]: nonce,
      [PEER_HEADERS.signature]: signature,
      ...options.headers,
    }
    if (options.body !== undefined && headers["content-type"] === undefined)
      headers["content-type"] = "application/octet-stream"
    return this.safeFetch(peerUrl(endpoint, route), {
      method,
      headers,
      body: options.body === undefined ? undefined : (Buffer.from(options.body) as RequestInit["body"]),
      redirect: "error",
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
  }

  async pingPeer(peerID: string): Promise<{ readonly peer: PeerInfo; readonly remote: RemotePeerStatus }> {
    try {
      const response = await this.signedRequest(peerID, "GET", PEER_STATUS_PATH)
      if (!response.ok) throw await remoteError(response)
      let data: unknown
      try {
        data = await response.json()
      } catch {
        throw new PeerError(502, "remote_error", "Remote peer sent invalid status JSON")
      }
      const remote = validateRemoteStatus(data)
      await this.markSeen(peerID)
      return { peer: await this.getPeer(peerID), remote }
    } catch (error) {
      await this.markSeen(peerID, error instanceof Error ? error.message : String(error)).catch(() => undefined)
      throw error
    }
  }

  async sendPrompt(peerID: string, input: PromptInput): Promise<PromptReceipt> {
    const sessionID = cleanSessionID(input.sessionID)
    const text = cleanText(input.text, this.maxPromptChars)
    const metadata = cleanMetadata(input.metadata)
    const requestId = input.requestId === undefined ? randomId(PEER_REQUEST_ID_PREFIX, 12) : input.requestId
    if (!isRequestId(requestId)) throw new PeerError(400, "invalid_request", "requestId is invalid")
    const body = encode({
      requestId,
      sessionID,
      text,
      ...(metadata === undefined ? {} : { metadata }),
    })
    if (body.byteLength > PEER_DEFAULTS.maxJsonBytes)
      throw new PeerError(413, "too_large", "Prompt request is too large")
    try {
      const response = await this.signedRequest(peerID, "POST", PEER_PROMPT_PATH, {
        body,
        headers: { "content-type": "application/json" },
      })
      if (!response.ok) throw await remoteError(response)
      let data: unknown
      try {
        data = await response.json()
      } catch {
        throw new PeerError(502, "remote_error", "Remote peer sent invalid prompt JSON")
      }
      const receipt = validatePromptReceipt(isRecord(data) ? data.prompt : undefined, requestId, sessionID)
      await this.markSeen(peerID)
      return receipt
    } catch (error) {
      await this.markSeen(peerID, error instanceof Error ? error.message : String(error)).catch(() => undefined)
      throw error
    }
  }

  async sendFile(peerID: string, input: SendFileInput): Promise<ReceivedFileInfo> {
    const name = cleanFileName(input.name)
    const mime = sanitizeMime(input.mime)
    if (!(input.data instanceof Uint8Array)) throw new PeerError(400, "invalid_request", "File data must be bytes")
    if (input.data.byteLength > this.maxFileBytes)
      throw new PeerError(413, "too_large", `File exceeds ${this.maxFileBytes} bytes`)
    const body = new Uint8Array(input.data)
    try {
      const response = await this.signedRequest(peerID, "POST", PEER_FILES_PATH, {
        body,
        headers: {
          "content-type": "application/octet-stream",
          [PEER_HEADERS.fileName]: encodeURIComponent(name),
          [PEER_HEADERS.fileMime]: encodeURIComponent(mime),
        },
      })
      if (!response.ok) throw await remoteError(response)
      let data: unknown
      try {
        data = await response.json()
      } catch {
        throw new PeerError(502, "remote_error", "Remote peer sent invalid file JSON")
      }
      const file = validateFileInfo(isRecord(data) ? data.file : undefined)
      if (file.sha256 !== sha256Hex(body) || file.bytes !== body.byteLength)
        throw new PeerError(502, "remote_error", "Remote peer stored a different file than was sent")
      await this.markSeen(peerID)
      return file
    } catch (error) {
      await this.markSeen(peerID, error instanceof Error ? error.message : String(error)).catch(() => undefined)
      throw error
    }
  }

  async fetchFile(peerID: string, fileID: string): Promise<FetchedFile> {
    if (!isFileId(fileID)) throw new PeerError(400, "invalid_request", "fileID is invalid")
    try {
      const response = await this.signedRequest(peerID, "GET", `${PEER_FILES_PATH}/${fileID}`)
      if (!response.ok) throw await remoteError(response)
      const data = await readStreamLimited(response.body, this.maxFileBytes, "Remote file")
      const sha256 = response.headers.get("x-opencode-file-sha256") ?? ""
      const declaredBytes = Number(response.headers.get("x-opencode-file-bytes"))
      if (sha256 !== sha256Hex(data) || declaredBytes !== data.byteLength)
        throw new PeerError(502, "remote_error", "Remote file failed integrity checks")
      const rawName = response.headers.get(PEER_HEADERS.fileName)
      let name: string
      try {
        name = cleanFileName(rawName === null ? fileID : decodeURIComponent(rawName))
      } catch {
        throw new PeerError(502, "remote_error", "Remote file name is invalid")
      }
      const mime = sanitizeMime(response.headers.get("content-type"))
      const receivedAtHeader = Number(response.headers.get("x-opencode-file-received-at"))
      const file: ReceivedFileInfo = {
        id: fileID,
        fromPeerId: peerID,
        fromPeerName: (await this.getPeer(peerID)).name,
        name,
        mime,
        bytes: data.byteLength,
        sha256,
        receivedAt: Number.isFinite(receivedAtHeader) ? receivedAtHeader : this.now(),
      }
      await this.markSeen(peerID)
      return { file, data }
    } catch (error) {
      await this.markSeen(peerID, error instanceof Error ? error.message : String(error)).catch(() => undefined)
      throw error
    }
  }

  async listFiles(filter: { readonly peerID?: string } = {}): Promise<ReceivedFileInfo[]> {
    await this.settled()
    return this.state.files
      .filter((file) => filter.peerID === undefined || file.fromPeerId === filter.peerID)
      .slice()
      .sort((a, b) => b.receivedAt - a.receivedAt || a.id.localeCompare(b.id))
  }

  async getFile(fileID: string): Promise<FetchedFile> {
    if (!isFileId(fileID)) throw new PeerError(400, "invalid_request", "fileID is invalid")
    await this.settled()
    const file = this.state.files.find((candidate) => candidate.id === fileID)
    if (!file) throw new PeerError(404, "not_found", `Unknown file: ${fileID}`)
    let data: Buffer
    try {
      data = await readFile(path.join(this.inboxDirectory, file.id))
    } catch {
      throw new PeerError(404, "not_found", `File contents are no longer available: ${fileID}`)
    }
    return { file: { ...file }, data: new Uint8Array(data) }
  }

  private async authenticate(request: Request, url: URL, body: Uint8Array): Promise<StoredPeer> {
    const peerID = request.headers.get(PEER_HEADERS.peerId)?.trim() ?? ""
    const timestamp = request.headers.get(PEER_HEADERS.timestamp)?.trim() ?? ""
    const nonce = request.headers.get(PEER_HEADERS.nonce)?.trim() ?? ""
    const signature = request.headers.get(PEER_HEADERS.signature)?.trim() ?? ""
    if (!isPeerId(peerID) || !/^\d{1,16}$/.test(timestamp) || !isNonce(nonce) || !signature)
      throw new PeerError(401, "unauthorized", "Missing or malformed peer authentication")
    const now = this.now()
    const sentAt = Number(timestamp)
    if (!Number.isSafeInteger(sentAt) || Math.abs(now - sentAt) > this.authSkewMs)
      throw new PeerError(401, "unauthorized", "Peer request timestamp is outside the allowed window")
    const peer = this.state.peers.find((candidate) => candidate.id === peerID)
    if (!peer) throw new PeerError(401, "unauthorized", "Unknown peer")
    if (!peer.allowed) throw new PeerError(403, "forbidden", "Peer is not on the local allowlist")
    const valid = verifyPeerSignature({
      secret: peer.secret,
      method: request.method,
      path: url.pathname,
      peerId: peerID,
      timestamp,
      nonce,
      bodyHash: sha256Hex(body),
      signature,
    })
    if (!valid) throw new PeerError(401, "unauthorized", "Invalid peer signature")
    for (const [key, expiresAt] of this.seenNonces) {
      if (expiresAt <= now) this.seenNonces.delete(key)
    }
    const replayKey = `${peerID}:${nonce}`
    if (this.seenNonces.has(replayKey)) throw new PeerError(401, "unauthorized", "Replayed peer request")
    this.seenNonces.set(replayKey, Math.max(now, sentAt) + this.authSkewMs + 1_000)
    while (this.seenNonces.size > PEER_DEFAULTS.maxNonceCache) {
      const oldest = this.seenNonces.keys().next().value
      if (oldest === undefined) break
      this.seenNonces.delete(oldest)
    }
    await this.mutate(() => {
      peer.lastSeenAt = now
      delete peer.lastError
    })
    return peer
  }

  private async handlePair(request: Request): Promise<Response> {
    const raw = decodeJson(await readBodyLimited(request, PEER_DEFAULTS.maxJsonBytes))
    if (!isRecord(raw) || !isRecord(raw.peer))
      throw new PeerError(400, "invalid_request", "Pairing request is malformed")
    if (
      typeof raw.token !== "string" ||
      !raw.token.startsWith(PEER_PAIRING_TOKEN_PREFIX) ||
      raw.token.length > MAX_TOKEN_LENGTH
    )
      throw new PeerError(401, "unauthorized", "Pairing token is invalid or expired")
    if (!isPeerId(raw.peer.id)) throw new PeerError(400, "invalid_request", "Peer id is invalid")
    const peerID = raw.peer.id
    if (peerID === this.state.node.id) throw new PeerError(400, "invalid_request", "Cannot pair a peer with itself")
    const name = cleanName(raw.peer.name, "Peer name")
    const endpoint = assertEndpointAllowed(String(raw.peer.endpoint ?? ""), this.allowedHosts)
    const tokenHash = hashPairingToken(raw.token)
    const now = this.now()
    const paired = await this.mutate(() => {
      const index = this.state.pairings.findIndex((pairing) => secureEqual(pairing.tokenHash, tokenHash))
      if (index === -1) throw new PeerError(401, "unauthorized", "Pairing token is invalid or expired")
      const pairing = this.state.pairings[index]!
      if (pairing.expiresAt <= now) {
        this.state.pairings.splice(index, 1)
        throw new PeerError(401, "unauthorized", "Pairing token is invalid or expired")
      }
      this.state.pairings.splice(index, 1)
      const secret = randomToken(32)
      const existing = this.state.peers.find((candidate) => candidate.id === peerID)
      if (existing) {
        existing.name = name
        existing.endpoint = endpoint
        existing.secret = secret
        existing.allowed = true
        existing.permissions = { ...pairing.permissions }
        existing.pairedAt = now
        existing.lastSeenAt = now
        delete existing.lastError
      } else {
        this.state.peers.push({
          id: peerID,
          name,
          endpoint,
          secret,
          allowed: true,
          permissions: { ...pairing.permissions },
          pairedAt: now,
          lastSeenAt: now,
        })
      }
      return { secret }
    })
    return jsonResponse({ peer: this.nodeInfo(), secret: paired.secret })
  }

  private async handleStatus(request: Request, url: URL): Promise<Response> {
    const body = await readBodyLimited(request, MAX_ZERO_BODY)
    await this.authenticate(request, url, body)
    const remote: RemotePeerStatus = {
      node: this.nodeInfo(),
      protocol: PEER_PROTOCOL_VERSION,
      capabilities: [...PEER_CAPABILITIES],
    }
    return jsonResponse(remote)
  }

  private async handlePrompt(request: Request, url: URL, context: PeerRequestContext): Promise<Response> {
    const body = await readBodyLimited(request, PEER_DEFAULTS.maxJsonBytes)
    const peer = await this.authenticate(request, url, body)
    if (!peer.permissions.prompt) throw new PeerError(403, "forbidden", "Peer is not allowed to send prompts")
    const raw = decodeJson(body)
    if (!isRecord(raw)) throw new PeerError(400, "invalid_request", "Prompt request is malformed")
    if (!isRequestId(raw.requestId)) throw new PeerError(400, "invalid_request", "requestId is invalid")
    const sessionID = cleanSessionID(raw.sessionID)
    const text = cleanText(raw.text, this.maxPromptChars)
    const metadata = cleanMetadata(raw.metadata)
    const key = `${peer.id}:${raw.requestId}`
    const fingerprint = sha256Hex(body)
    const cached = this.promptCache.get(key)
    if (cached) {
      if (cached.fingerprint !== fingerprint)
        throw new PeerError(409, "conflict", "requestId was already used with a different prompt")
      return jsonResponse({ prompt: cached.receipt })
    }
    const handler = context.onPrompt ?? this.onPrompt
    if (!handler) throw new PeerError(503, "delivery_unavailable", "This peer has no prompt delivery handler")
    let result: unknown
    try {
      result = await handler({
        peer: { id: peer.id, name: peer.name },
        requestId: raw.requestId,
        sessionID,
        text,
        ...(metadata === undefined ? {} : { metadata }),
      })
    } catch (error) {
      if (error instanceof PeerError) throw error
      throw new PeerError(502, "delivery_failed", "Remote prompt delivery failed")
    }
    if (!isRecord(result) || result.accepted !== true)
      throw new PeerError(502, "delivery_failed", "Prompt handler did not accept the prompt")
    const receipt: PromptReceipt = {
      requestId: raw.requestId,
      sessionID: typeof result.sessionID === "string" ? result.sessionID : sessionID,
      ...(typeof result.messageID === "string" ? { messageID: result.messageID } : {}),
      accepted: true,
      deliveredAt: this.now(),
    }
    this.promptCache.set(key, { fingerprint, receipt })
    while (this.promptCache.size > PEER_DEFAULTS.maxPromptCache) {
      const oldest = this.promptCache.keys().next().value
      if (oldest === undefined) break
      this.promptCache.delete(oldest)
    }
    return jsonResponse({ prompt: receipt })
  }

  private async handleUpload(request: Request, url: URL): Promise<Response> {
    const body = await readBodyLimited(request, this.maxFileBytes, "File upload")
    const peer = await this.authenticate(request, url, body)
    if (!peer.permissions.files) throw new PeerError(403, "forbidden", "Peer is not allowed to transfer files")
    const name = decodeFileNameHeader(request.headers.get(PEER_HEADERS.fileName))
    const mime = decodeMimeHeader(request.headers.get(PEER_HEADERS.fileMime))
    const id = randomId("file_", 16)
    const sha256 = sha256Hex(body)
    const receivedAt = this.now()
    await mkdir(this.inboxDirectory, { recursive: true, mode: 0o700 })
    const target = path.join(this.inboxDirectory, id)
    await writeFile(target, body, { mode: 0o600 })
    await chmod(target, 0o600).catch(() => undefined)
    const file: ReceivedFileInfo = {
      id,
      fromPeerId: peer.id,
      fromPeerName: peer.name,
      name,
      mime,
      bytes: body.byteLength,
      sha256,
      receivedAt,
    }
    await this.mutate(() => {
      this.state.files.push(file)
    })
    return jsonResponse({ file })
  }

  private async handleDownload(request: Request, url: URL, fileID: string): Promise<Response> {
    const body = await readBodyLimited(request, MAX_ZERO_BODY)
    const peer = await this.authenticate(request, url, body)
    if (!peer.permissions.files) throw new PeerError(403, "forbidden", "Peer is not allowed to transfer files")
    const file = this.state.files.find((candidate) => candidate.id === fileID && candidate.fromPeerId === peer.id)
    if (!file) throw new PeerError(404, "not_found", "Unknown file")
    let data: Buffer
    try {
      data = await readFile(path.join(this.inboxDirectory, file.id))
    } catch {
      throw new PeerError(404, "not_found", "File contents are no longer available")
    }
    return new Response(Buffer.from(data), {
      status: 200,
      headers: {
        "content-type": file.mime,
        "content-length": String(data.byteLength),
        [PEER_HEADERS.fileName]: encodeURIComponent(file.name),
        "x-opencode-file-id": file.id,
        "x-opencode-file-sha256": file.sha256,
        "x-opencode-file-bytes": String(file.bytes),
        "x-opencode-file-received-at": String(file.receivedAt),
        "cache-control": "no-store",
      },
    })
  }

  /** Web-standard handler for the peer wire protocol. Mount at the origin root; paths already include PEER_BASE_PATH. */
  async fetch(request: Request, context: PeerRequestContext = {}): Promise<Response> {
    try {
      const url = new URL(request.url)
      if (url.search) throw new PeerError(400, "invalid_request", "Peer endpoints do not accept query strings")
      const method = request.method.toUpperCase()
      const pathname = url.pathname
      if (pathname === PEER_PAIR_PATH) {
        if (method !== "POST") throw new PeerError(404, "not_found", "Unknown peer route")
        return await this.handlePair(request)
      }
      if (pathname === PEER_STATUS_PATH) {
        if (method !== "GET") throw new PeerError(404, "not_found", "Unknown peer route")
        return await this.handleStatus(request, url)
      }
      if (pathname === PEER_PROMPT_PATH) {
        if (method !== "POST") throw new PeerError(404, "not_found", "Unknown peer route")
        return await this.handlePrompt(request, url, context)
      }
      if (pathname === PEER_FILES_PATH) {
        if (method !== "POST") throw new PeerError(404, "not_found", "Unknown peer route")
        return await this.handleUpload(request, url)
      }
      const prefix = `${PEER_FILES_PATH}/`
      if (pathname.startsWith(prefix)) {
        const fileID = pathname.slice(prefix.length)
        if (!isFileId(fileID) || method !== "GET") throw new PeerError(404, "not_found", "Unknown peer route")
        return await this.handleDownload(request, url, fileID)
      }
      throw new PeerError(404, "not_found", "Unknown peer route")
    } catch (error) {
      if (error instanceof PeerError) return jsonResponse(errorBody(error.code, error.message), error.status)
      return jsonResponse(errorBody("internal", "Peer request failed"), 500)
    }
  }
}

const shared = new Map<string, Promise<PeerBackend>>()

function envList(name: string): string[] {
  const raw = process.env[name]
  if (!raw) return []
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
}

/** Options derived from OPENCODE_PANDA_PEER_ENDPOINT, _NAME, and _ALLOWED_HOSTS for the shared backend. */
export function peerEnvironmentOptions(directory: string): PeerBackendOptions {
  const extraHosts = envList("OPENCODE_PANDA_PEER_ALLOWED_HOSTS")
  const endpoint = process.env.OPENCODE_PANDA_PEER_ENDPOINT?.trim()
  const name = process.env.OPENCODE_PANDA_PEER_NAME?.trim()
  return {
    directory,
    ...(endpoint ? { endpoint } : {}),
    ...(name ? { name } : {}),
    ...(extraHosts.length > 0 ? { allowedHosts: [...DEFAULT_ALLOWED_HOSTS, ...extraHosts] } : {}),
  }
}

/**
 * Process-wide peer backend keyed by state directory. The server route and plugin share this instance so local RPC
 * calls and incoming peer traffic operate on the same peers, tokens, and inbox.
 */
export function sharedPeerBackend(directory: string, options?: PeerBackendOptions): Promise<PeerBackend> {
  const key = path.resolve(directory)
  const existing = shared.get(key)
  if (existing) return existing
  const opened = PeerBackend.open(options ?? peerEnvironmentOptions(key)).catch((error) => {
    shared.delete(key)
    throw error
  })
  shared.set(key, opened)
  return opened
}

export async function resetSharedPeerBackendsForTests(): Promise<void> {
  const pending = [...shared.values()]
  shared.clear()
  await Promise.allSettled(pending)
}

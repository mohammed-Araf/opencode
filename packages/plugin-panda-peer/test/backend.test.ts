import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PeerBackend, type PeerBackendOptions, type PeerPromptInbound } from "../src/backend.js"
import { randomId, sha256Hex, signPeerRequest, randomToken } from "../src/crypto.js"
import {
  PEER_BASE_PATH,
  PEER_HEADERS,
  PEER_PAIRING_TOKEN_PREFIX,
  PEER_PROMPT_PATH,
  PeerError,
} from "../src/protocol.js"

interface RunningPeer {
  readonly backend: PeerBackend
  readonly endpoint: string
  readonly directory: string
  stop(): void
}

const cleanup: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item()
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "panda-peer-test-"))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  return root
}

async function startPeer(
  root: string,
  name: string,
  options: Omit<PeerBackendOptions, "directory" | "name" | "endpoint"> = {},
): Promise<RunningPeer> {
  const directory = path.join(root, name.toLowerCase())
  let backend: PeerBackend | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      if (!backend) return new Response("peer is starting", { status: 503 })
      return backend.fetch(request)
    },
  })
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    server.stop(true)
  }
  cleanup.push(stop)
  const endpoint = `http://127.0.0.1:${server.port}`
  backend = await PeerBackend.open({ ...options, directory, name, endpoint })
  return { backend, endpoint, directory, stop }
}

async function failure(work: () => Promise<unknown>): Promise<PeerError> {
  try {
    await work()
  } catch (error) {
    if (error instanceof PeerError) return error
    throw error
  }
  throw new Error("Expected a PeerError, but the call succeeded")
}

async function paired(
  setup: {
    a?: Partial<PeerBackendOptions>
    b?: Partial<PeerBackendOptions>
  } = {},
) {
  const root = await tempRoot()
  const a = await startPeer(root, "A", setup.a)
  const b = await startPeer(root, "B", setup.b)
  const token = await a.backend.createPairingToken({ label: "B laptop" })
  const result = await b.backend.pair({ endpoint: a.endpoint, token: token.token })
  return { root, a, b, token, result }
}

describe("Panda peer pairing and authentication", () => {
  test("pairs mutually with a single-use token, lists online status, and rejects reuse", async () => {
    const { a, b, token, result } = await paired()
    const statusA = await a.backend.status()
    const statusB = await b.backend.status()
    expect(token.token.startsWith(PEER_PAIRING_TOKEN_PREFIX)).toBe(true)
    expect(token.token).not.toBe(statusA.node.id)
    expect(token.node.id).toBe(statusA.node.id)
    expect(result.peer.id).toBe(statusA.node.id)
    expect(result.peer.allowed).toBe(true)
    expect(result.peer.status).toBe("online")
    expect(result.node.id).toBe(statusA.node.id)

    const peersA = await a.backend.listPeers()
    const peersB = await b.backend.listPeers()
    expect(peersA).toHaveLength(1)
    expect(peersA[0]).toMatchObject({
      id: statusB.node.id,
      name: "B",
      endpoint: expect.stringContaining("127.0.0.1"),
      allowed: true,
      status: "online",
      permissions: { prompt: true, files: true },
    })
    expect(peersB).toHaveLength(1)
    expect(peersB[0]).toMatchObject({
      id: statusA.node.id,
      name: "A",
      status: "online",
      permissions: { prompt: true, files: true },
    })
    expect(JSON.stringify(peersA)).not.toContain("secret")

    const reused = await failure(() => b.backend.pair({ endpoint: a.endpoint, token: token.token }))
    expect(reused).toMatchObject({ status: 401, code: "unauthorized" })
    expect(await b.backend.listPeers()).toHaveLength(1)
  })

  test("pairing tokens expire, are stored hashed, and are not phone pairing codes", async () => {
    const clock = { now: 1_000_000 }
    const root = await tempRoot()
    const a = await startPeer(root, "A", { now: () => clock.now, pairingTtlMs: 1_000 })
    const b = await startPeer(root, "B", { now: () => clock.now })
    const issued = await a.backend.createPairingToken({ ttlMs: 1_000 })
    const rawState = await readFile(path.join(a.directory, "state.json"), "utf8")
    expect(rawState).not.toContain(issued.token)
    expect(rawState).toContain(sha256Hex(issued.token))
    clock.now += 1_001
    const expired = await failure(() => b.backend.pair({ endpoint: a.endpoint, token: issued.token }))
    expect(expired).toMatchObject({ status: 401, code: "unauthorized" })
    expect(issued.token.startsWith("ocpeer_pair_")).toBe(true)
    expect((await b.backend.status()).node.id).not.toBe((await a.backend.status()).node.id)
  })

  test("requires this peer's endpoint and blocks endpoints outside the allowlist", async () => {
    const root = await tempRoot()
    const noEndpoint = await PeerBackend.open({ directory: path.join(root, "solo"), name: "Solo" })
    const missing = await failure(() => noEndpoint.pair({ endpoint: "http://127.0.0.1:1", token: "ocpeer_pair_x" }))
    expect(missing).toMatchObject({ status: 400, code: "invalid_request" })

    const a = await startPeer(root, "A")
    const b = await startPeer(root, "B")
    const token = await a.backend.createPairingToken()
    const denied = await failure(() => b.backend.pair({ endpoint: "http://example.com:4096", token: token.token }))
    expect(denied).toMatchObject({ status: 403, code: "allowlist_denied" })
    // The failed attempt never reached A, so the token is still usable.
    const ok = await b.backend.pair({ endpoint: a.endpoint, token: token.token })
    expect(ok.peer.name).toBe("A")
    expect(await a.backend.listPeers()).toHaveLength(1)
  })

  test("host-side allowlist rejects an unlisted peer endpoint during pair redeem", async () => {
    const root = await tempRoot()
    const a = await startPeer(root, "A", { allowedHosts: ["localhost"] })
    const b = await startPeer(root, "B")
    const token = await a.backend.createPairingToken()
    const denied = await failure(() => b.backend.pair({ endpoint: a.endpoint, token: token.token }))
    expect(denied).toMatchObject({ status: 403, code: "allowlist_denied" })
    expect(await a.backend.listPeers()).toHaveLength(0)
  })

  test("pings refresh status, and peers go offline when the window passes", async () => {
    const clock = { now: 10_000_000 }
    const { a, b } = await paired({
      a: { now: () => clock.now, onlineWindowMs: 1_000 },
      b: { now: () => clock.now, onlineWindowMs: 1_000 },
    })
    const aID = (await a.backend.status()).node.id
    clock.now += 5_000
    expect((await b.backend.listPeers())[0]?.status).toBe("offline")
    const pinged = await b.backend.pingPeer(aID)
    expect(pinged.remote.node.id).toBe(aID)
    expect(pinged.remote.capabilities).toEqual(["prompt", "files"])
    expect(pinged.peer.status).toBe("online")
    expect((await a.backend.listPeers())[0]?.status).toBe("online")
  })

  test("rejects unauthenticated, tampered, replayed, and revoked requests", async () => {
    const captured: Array<{ url: string; init: RequestInit }> = []
    const root = await tempRoot()
    const a = await startPeer(root, "A", {
      onPrompt: (input) => ({ sessionID: input.sessionID, messageID: "msg_replay", accepted: true }),
    })
    const b = await startPeer(root, "B", {
      fetch: async (url, init) => {
        captured.push({ url, init: init ?? {} })
        return fetch(url, init)
      },
    })
    const token = await a.backend.createPairingToken()
    const paired = await b.backend.pair({ endpoint: a.endpoint, token: token.token })
    const aID = paired.peer.id
    const bID = (await b.backend.status()).node.id
    captured.length = 0

    const noAuth = await fetch(`${a.endpoint}${PEER_PROMPT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(noAuth.status).toBe(401)
    expect(await noAuth.json()).toMatchObject({ error: { code: "unauthorized" } })

    const receipt = await b.backend.sendPrompt(aID, { sessionID: "ses_test", text: "hello" })
    expect(receipt.accepted).toBe(true)
    expect(captured).toHaveLength(1)
    const first = captured[0]!
    // Exact replay of a signed request is refused by the nonce cache.
    const replay = await fetch(first.url, first.init)
    expect(replay.status).toBe(401)
    expect(await replay.json()).toMatchObject({ error: { code: "unauthorized" } })
    // Changing the body while keeping the old signature fails body-hash verification.
    const tamperedInit: RequestInit = {
      ...first.init,
      body: JSON.stringify({ requestId: randomId("req_", 12), sessionID: "ses_test", text: "tampered" }),
    }
    const tampered = await fetch(first.url, tamperedInit)
    expect(tampered.status).toBe(401)
    expect(await tampered.text()).toContain("unauthorized")

    // A request signed by a peer that was never paired is rejected as unknown.
    const stateB = JSON.parse(await readFile(path.join(b.directory, "state.json"), "utf8"))
    const secretB = stateB.peers.find((peer: { id: string }) => peer.id === aID).secret
    const nonce = randomToken(18)
    const timestamp = String(Date.now())
    const pathname = `${PEER_BASE_PATH}/status`
    const signature = signPeerRequest({
      secret: secretB,
      method: "GET",
      path: pathname,
      peerId: bID,
      timestamp,
      nonce,
      bodyHash: sha256Hex(""),
    })
    const signed = await fetch(`${a.endpoint}${pathname}`, {
      headers: {
        [PEER_HEADERS.peerId]: bID,
        [PEER_HEADERS.timestamp]: timestamp,
        [PEER_HEADERS.nonce]: nonce,
        [PEER_HEADERS.signature]: signature,
      },
    })
    expect(signed.status).toBe(200)
    // Once A removes B, requests B signs with its old stored secret are rejected as unknown.
    await a.backend.removePeer(bID)
    const revoked = await failure(() => b.backend.sendPrompt(aID, { sessionID: "ses_test", text: "after revoke" }))
    expect(revoked).toMatchObject({ status: 401, code: "unauthorized" })
  })

  test("a peer with a forged identity cannot authenticate", async () => {
    const root = await tempRoot()
    const a = await startPeer(root, "A")
    const timestamp = String(Date.now())
    const nonce = randomToken(18)
    const pathname = `${PEER_BASE_PATH}/status`
    const fakeId = randomId("peer_", 16)
    const signature = signPeerRequest({
      secret: randomToken(32),
      method: "GET",
      path: pathname,
      peerId: fakeId,
      timestamp,
      nonce,
      bodyHash: sha256Hex(""),
    })
    const response = await fetch(`${a.endpoint}${pathname}`, {
      headers: {
        [PEER_HEADERS.peerId]: fakeId,
        [PEER_HEADERS.timestamp]: timestamp,
        [PEER_HEADERS.nonce]: nonce,
        [PEER_HEADERS.signature]: signature,
      },
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } })
  })
})

describe("Panda peer prompts, permissions, and files", () => {
  test("sends prompts to the remote deliverer, deduplicates retries, and reports remote delivery errors", async () => {
    const received: PeerPromptInbound[] = []
    const { a, b } = await paired({
      a: {
        onPrompt: (input) => {
          received.push(input)
          if (input.text === "missing")
            throw new PeerError(404, "not_found", "Remote session was not found on this peer")
          return { sessionID: input.sessionID, messageID: "msg_remote_1", accepted: true }
        },
      },
    })
    const aID = (await a.backend.status()).node.id
    const bID = (await b.backend.status()).node.id
    const requestId = "req_retry_0001"
    const receipt = await b.backend.sendPrompt(aID, {
      sessionID: "ses_remote_1",
      text: "check the build",
      metadata: { priority: "high" },
      requestId,
    })
    expect(receipt).toMatchObject({
      requestId,
      sessionID: "ses_remote_1",
      messageID: "msg_remote_1",
      accepted: true,
    })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      peer: { id: bID, name: "B" },
      requestId,
      sessionID: "ses_remote_1",
      text: "check the build",
      metadata: { priority: "high" },
    })

    const retried = await b.backend.sendPrompt(aID, {
      sessionID: "ses_remote_1",
      text: "check the build",
      metadata: { priority: "high" },
      requestId,
    })
    expect(retried.messageID).toBe("msg_remote_1")
    expect(received).toHaveLength(1)

    const conflict = await failure(() =>
      b.backend.sendPrompt(aID, {
        sessionID: "ses_remote_1",
        text: "different prompt",
        metadata: { priority: "high" },
        requestId,
      }),
    )
    expect(conflict).toMatchObject({ status: 409, code: "conflict" })

    const missing = await failure(() => b.backend.sendPrompt(aID, { sessionID: "ses_missing", text: "missing" }))
    expect(missing).toMatchObject({ status: 404, code: "not_found" })
    expect(received).toHaveLength(2)
  })

  test("pairing token permissions restrict the joiner on the host while the joiner grants defaults", async () => {
    const root = await tempRoot()
    const a = await startPeer(root, "A")
    const b = await startPeer(root, "B")
    const token = await a.backend.createPairingToken({ permissions: { prompt: true, files: false } })
    await b.backend.pair({ endpoint: a.endpoint, token: token.token })
    const aID = (await a.backend.status()).node.id
    expect((await a.backend.listPeers())[0]?.permissions).toEqual({ prompt: true, files: false })
    expect((await b.backend.listPeers())[0]?.permissions).toEqual({ prompt: true, files: true })
    const denied = await failure(() =>
      b.backend.sendFile(aID, { name: "denied.txt", data: new TextEncoder().encode("no") }),
    )
    expect(denied).toMatchObject({ status: 403, code: "forbidden" })
  })

  test("enforces local and remote allowlists and per-peer permissions", async () => {
    const { a, b } = await paired()
    const aID = (await a.backend.status()).node.id
    const bID = (await b.backend.status()).node.id

    await b.backend.updatePeer(aID, { allowed: false })
    expect((await failure(() => b.backend.sendPrompt(aID, { sessionID: "ses_x", text: "blocked" }))).code).toBe(
      "forbidden",
    )
    await b.backend.updatePeer(aID, { allowed: true })

    await a.backend.updatePeer(bID, { allowed: false })
    expect((await failure(() => b.backend.sendPrompt(aID, { sessionID: "ses_x", text: "blocked" }))).status).toBe(403)
    await a.backend.updatePeer(bID, { allowed: true })

    await a.backend.updatePeer(bID, { permissions: { prompt: false } })
    const deniedPrompt = await failure(() => b.backend.sendPrompt(aID, { sessionID: "ses_x", text: "nope" }))
    expect(deniedPrompt).toMatchObject({ status: 403, code: "forbidden" })
    const file = await b.backend.sendFile(aID, {
      name: "still-allowed.txt",
      mime: "text/plain",
      data: new TextEncoder().encode("ok"),
    })
    expect(file.name).toBe("still-allowed.txt")

    await a.backend.updatePeer(bID, { permissions: { files: false } })
    const deniedFile = await failure(() =>
      b.backend.sendFile(aID, { name: "blocked.txt", data: new TextEncoder().encode("no") }),
    )
    expect(deniedFile).toMatchObject({ status: 403, code: "forbidden" })

    await a.backend.updatePeer(bID, { permissions: { prompt: true, files: true }, allowed: true })
    expect((await a.backend.listPeers())[0]).toMatchObject({
      allowed: true,
      permissions: { prompt: true, files: true },
    })
  })

  test("sends, lists, gets, and fetches files, keeping the inbox scoped to the uploader", async () => {
    const { root, a, b } = await paired()
    const aID = (await a.backend.status()).node.id
    const bID = (await b.backend.status()).node.id
    const data = new TextEncoder().encode("panda peer file contents\n")
    const stored = await b.backend.sendFile(aID, { name: "../../notes/report.txt", mime: "text/plain", data })
    expect(stored).toMatchObject({
      name: "report.txt",
      mime: "text/plain",
      bytes: data.byteLength,
      sha256: sha256Hex(data),
      fromPeerId: bID,
      fromPeerName: "B",
    })
    const listed = await a.backend.listFiles()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id: stored.id, name: "report.txt" })
    expect(await a.backend.listFiles({ peerID: bID })).toHaveLength(1)
    expect(await a.backend.listFiles({ peerID: aID })).toHaveLength(0)

    const got = await a.backend.getFile(stored.id)
    expect(got.file).toMatchObject({ id: stored.id, name: "report.txt", mime: "text/plain" })
    expect(Buffer.from(got.data).toString("utf8")).toBe("panda peer file contents\n")

    const fetched = await b.backend.fetchFile(aID, stored.id)
    expect(fetched.file).toMatchObject({ id: stored.id, name: "report.txt", bytes: data.byteLength })
    expect(Array.from(fetched.data)).toEqual(Array.from(data))

    const c = await startPeer(root, "C")
    const token = await a.backend.createPairingToken()
    await c.backend.pair({ endpoint: a.endpoint, token: token.token })
    const cID = (await c.backend.status()).node.id
    // C is paired with A but did not upload this file, so it cannot fetch it.
    expect((await failure(() => c.backend.fetchFile(aID, stored.id))).status).toBe(404)
    // A's local inbox is not readable by C's file.get.
    expect((await failure(() => c.backend.getFile(stored.id))).code).toBe("not_found")
    expect(await a.backend.listFiles({ peerID: cID })).toHaveLength(0)
  })

  test("enforces file size limits on both sender and receiver", async () => {
    const { a, b } = await paired({ a: { maxFileBytes: 16 } })
    const aID = (await a.backend.status()).node.id
    const tooBigOnHost = await failure(() =>
      b.backend.sendFile(aID, { name: "big.bin", data: new Uint8Array(32).fill(7) }),
    )
    expect(tooBigOnHost).toMatchObject({ status: 413, code: "too_large" })
    const empty = await b.backend.sendFile(aID, { name: "empty.txt", data: new Uint8Array() })
    expect(empty.bytes).toBe(0)

    const localRoot = await tempRoot()
    const sender = await startPeer(localRoot, "Sender", { maxFileBytes: 8 })
    const receiver = await startPeer(localRoot, "Receiver")
    const token = await receiver.backend.createPairingToken()
    await sender.backend.pair({ endpoint: receiver.endpoint, token: token.token })
    const receiverID = (await receiver.backend.status()).node.id
    const tooBigLocally = await failure(() =>
      sender.backend.sendFile(receiverID, { name: "big.bin", data: new Uint8Array(9) }),
    )
    expect(tooBigLocally).toMatchObject({ status: 413, code: "too_large" })
  })

  test("persists identity, peers, pending tokens, and inbox files across reopen", async () => {
    const { root, a, b } = await paired()
    const aID = (await a.backend.status()).node.id
    const bID = (await b.backend.status()).node.id
    const stored = await b.backend.sendFile(aID, {
      name: "persist.txt",
      mime: "text/plain",
      data: new TextEncoder().encode("durable"),
    })
    const pending = await a.backend.createPairingToken()
    a.stop()
    let reopened: PeerBackend | undefined
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        if (!reopened) return new Response("peer is starting", { status: 503 })
        return reopened.fetch(request)
      },
    })
    cleanup.push(() => {
      server.stop(true)
    })
    const reopenedEndpoint = `http://127.0.0.1:${server.port}`
    reopened = await PeerBackend.open({ directory: a.directory, name: "A", endpoint: reopenedEndpoint })
    const status = await reopened.status()
    expect(status.node.id).toBe(aID)
    expect(status.pendingPairings).toBe(1)
    expect(await reopened.listPeers()).toMatchObject([{ id: bID, name: "B" }])
    const files = await reopened.listFiles()
    expect(files).toMatchObject([{ id: stored.id, name: "persist.txt" }])
    expect(Buffer.from((await reopened.getFile(stored.id)).data).toString("utf8")).toBe("durable")
    const state = await readFile(path.join(a.directory, "state.json"), "utf8")
    expect(state).not.toContain(pending.token)
    expect(state).toContain(bID)

    // The pending token issued before the restart is still redeemable afterwards.
    const c = await startPeer(root, "C")
    const cID = (await c.backend.status()).node.id
    await c.backend.pair({ endpoint: reopenedEndpoint, token: pending.token })
    expect((await reopened.status()).pendingPairings).toBe(0)
    expect((await reopened.listPeers()).map((peer) => peer.id).sort()).toEqual([bID, cID].sort())
  })
})

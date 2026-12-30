import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import {
  PEER_BASE_PATH,
  PEER_HEADERS,
  PEER_PAIR_PATH,
  PEER_PROMPT_PATH,
  PandaPeer,
  randomToken,
  resetSharedPeerBackendsForTests,
  sha256Hex,
  signPeerRequest,
} from "@opencode/plugin-panda-peer"
import { AbsolutePath } from "@opencode/schema/schema"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

it.live(
  "mounts the isolated peer wire route and protected management RPC against the same shared backend",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped("opencode-panda-peer-")).path
      const previousEndpoint = process.env.OPENCODE_PANDA_PEER_ENDPOINT
      process.env.OPENCODE_PANDA_PEER_ENDPOINT = "http://127.0.0.1:45999"
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (previousEndpoint === undefined) delete process.env.OPENCODE_PANDA_PEER_ENDPOINT
          else process.env.OPENCODE_PANDA_PEER_ENDPOINT = previousEndpoint
          await resetSharedPeerBackendsForTests()
        }),
      )
      const server = yield* ServerProcess.start<never, never>({
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test-version" },
        database: { path: ":memory:" },
        models: { fetch: false },
        // Incoming prompts wake a real Session; keep its background model request off the network.
        fetch: async () => new Response("model calls are disabled in this test", { status: 503 }),
        fs: { filewatcher: false },
        config: { directory, project: false, content: "{}" },
      })
      const base = HttpServer.formatAddress(server.address)
      const authHeader = `Basic ${btoa("opencode:secret")}`
      const client = OpenCode.make({ baseUrl: base, headers: { authorization: authHeader } })
      const location = { directory: AbsolutePath.make(directory) }
      yield* Effect.promise(async () => {
        for (let attempt = 0; attempt < 200; attempt++) {
          const plugins = await client.plugin.list({ location })
          if (plugins.data.some((plugin) => plugin.id === "opencode.panda-peer")) return
          await Bun.sleep(25)
        }
        throw new Error("opencode.panda-peer plugin did not load")
      })
      const rpc = client.rpc(PandaPeer.Definition)

      const status = yield* Effect.promise(() => rpc.status({}, { location }))
      expect(status.protocol).toBe(1)
      expect(status.node.endpoint).toBe("http://127.0.0.1:45999")
      expect(status).toMatchObject({ peers: 0, pendingPairings: 0, files: 0 })

      const issued = yield* Effect.promise(() => rpc["pair.create"]({ label: "test peer" }, { location }))
      expect(issued.token.startsWith("ocpeer_pair_")).toBe(true)
      expect((yield* Effect.promise(() => rpc.status({}, { location }))).pendingPairings).toBe(1)

      const peerB = {
        id: "peer_bbbbbbbbbbbbbbbbbbbbbb",
        name: "Peer B",
        endpoint: "http://127.0.0.1:45998",
      }
      const pairResponse = yield* Effect.promise(() =>
        fetch(`${base}${PEER_PAIR_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: issued.token, peer: peerB }),
        }),
      )
      const pairResponseText = yield* Effect.promise(() => pairResponse.text())
      expect(pairResponse.status, pairResponseText).toBe(200)
      const paired = JSON.parse(pairResponseText) as {
        peer: { id: string; endpoint?: string }
        secret: string
      }
      expect(paired.peer.endpoint).toBe("http://127.0.0.1:45999")
      expect(paired.secret.length).toBeGreaterThan(32)

      const listed = yield* Effect.promise(() => rpc.list({}, { location }))
      expect(listed.peers).toHaveLength(1)
      expect(listed.peers[0]).toMatchObject({
        id: peerB.id,
        name: "Peer B",
        endpoint: peerB.endpoint,
        allowed: true,
        status: "online",
        permissions: { prompt: true, files: true },
      })
      expect(JSON.stringify(listed)).not.toContain(paired.secret)

      const updated = yield* Effect.promise(() =>
        rpc.update({ peerID: peerB.id, allowed: true, permissions: { files: false } }, { location }),
      )
      expect(updated.peer.permissions).toEqual({ prompt: true, files: false })

      // A signed peer prompt is delivered into a real local Session through the isolated wire route.
      const session = yield* Effect.promise(() => client.session.create({ title: "Peer prompt target", location }))
      const promptBody = JSON.stringify({
        requestId: "req_server_0001",
        sessionID: session.id,
        text: "Hello from peer B",
        metadata: { source: "test" },
      })
      const stamp = String(Date.now())
      const nonce = randomToken(18)
      const promptSignature = signPeerRequest({
        secret: paired.secret,
        method: "POST",
        path: PEER_PROMPT_PATH,
        peerId: peerB.id,
        timestamp: stamp,
        nonce,
        bodyHash: sha256Hex(promptBody),
      })
      const promptResponse = yield* Effect.promise(() =>
        fetch(`${base}${PEER_PROMPT_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [PEER_HEADERS.peerId]: peerB.id,
            [PEER_HEADERS.timestamp]: stamp,
            [PEER_HEADERS.nonce]: nonce,
            [PEER_HEADERS.signature]: promptSignature,
          },
          body: promptBody,
        }),
      )
      const promptText = yield* Effect.promise(() => promptResponse.text())
      expect(promptResponse.status, promptText).toBe(200)
      const delivered = JSON.parse(promptText) as {
        prompt: { requestId: string; sessionID: string; messageID?: string; accepted: boolean }
      }
      expect(delivered.prompt).toMatchObject({
        requestId: "req_server_0001",
        sessionID: session.id,
        accepted: true,
      })
      expect(delivered.prompt.messageID).toMatch(/^msg_/)

      // The same signed request cannot be replayed, even after a valid first delivery.
      const replay = yield* Effect.promise(() =>
        fetch(`${base}${PEER_PROMPT_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [PEER_HEADERS.peerId]: peerB.id,
            [PEER_HEADERS.timestamp]: stamp,
            [PEER_HEADERS.nonce]: nonce,
            [PEER_HEADERS.signature]: promptSignature,
          },
          body: promptBody,
        }),
      )
      expect(replay.status).toBe(401)

      // Invalid local session ids are rejected by the delivery bridge, not admitted.
      const badBody = JSON.stringify({ requestId: "req_server_0002", sessionID: "not-a-session", text: "Nope" })
      const badStamp = String(Date.now())
      const badNonce = randomToken(18)
      const badSignature = signPeerRequest({
        secret: paired.secret,
        method: "POST",
        path: PEER_PROMPT_PATH,
        peerId: peerB.id,
        timestamp: badStamp,
        nonce: badNonce,
        bodyHash: sha256Hex(badBody),
      })
      const badPrompt = yield* Effect.promise(() =>
        fetch(`${base}${PEER_PROMPT_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [PEER_HEADERS.peerId]: peerB.id,
            [PEER_HEADERS.timestamp]: badStamp,
            [PEER_HEADERS.nonce]: badNonce,
            [PEER_HEADERS.signature]: badSignature,
          },
          body: badBody,
        }),
      )
      expect(badPrompt.status).toBe(400)
      expect(yield* Effect.promise(() => badPrompt.text())).toContain("invalid_request")

      // The wire route authenticates peers itself, not with the server password.
      const rawStatus = yield* Effect.promise(() =>
        fetch(`${base}${PEER_BASE_PATH}/status`, { headers: { authorization: authHeader } }),
      )
      expect(rawStatus.status).toBe(401)
      const rawStatusText = yield* Effect.promise(() => rawStatus.text())
      expect(rawStatusText).toContain("unauthorized")

      const badPair = yield* Effect.promise(() =>
        fetch(`${base}${PEER_PAIR_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: "ocpeer_pair_wrong", peer: peerB }),
        }),
      )
      expect(badPair.status).toBe(401)

      // Local management RPC stays behind the normal server password.
      const unauthRpc = yield* Effect.promise(() =>
        fetch(`${base}/api/rpc/opencode.panda-peer/status`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: {} }),
        }),
      )
      expect(unauthRpc.status).toBe(401)

      const unknownRemove = yield* Effect.promise(() =>
        rpc.remove({ peerID: "peer_cccccccccccccccccccccc" }, { location }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      )
      expect(unknownRemove).toMatchObject({ type: "peer", data: { code: "not_found" } })

      const missingFile = yield* Effect.promise(() =>
        rpc["file.get"]({ fileID: "file_aaaaaaaaaaaaaaaaaaaaaa" }, { location }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      )
      expect(missingFile).toMatchObject({ type: "peer", data: { code: "not_found" } })

      const removed = yield* Effect.promise(() => rpc.remove({ peerID: peerB.id }, { location }))
      expect(removed.removed).toBe(true)
      expect((yield* Effect.promise(() => rpc.status({}, { location }))).peers).toBe(0)
    }),
  30_000,
)

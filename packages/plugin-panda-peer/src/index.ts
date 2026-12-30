import { define } from "@opencode/plugin/effect/plugin"
import { Tool } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import path from "node:path"
import { PeerBackend, sharedPeerBackend } from "./backend.js"
import { PeerError } from "./protocol.js"
import { Definition } from "./rpc.js"

export * from "./backend.js"
export * from "./allowlist.js"
export * from "./crypto.js"
export * from "./protocol.js"
export * as PandaPeer from "./rpc.js"
export { Definition, RPC_ID } from "./rpc.js"

const peerID = Schema.String.annotate({
  description: "Peer id from peer.list or peer.pair.redeem, for example peer_...",
})
const partialPermissions = Schema.Struct({
  prompt: Schema.optional(Schema.Boolean),
  files: Schema.optional(Schema.Boolean),
}).annotate({ description: "Allowlist switches for what this peer may do: send prompts and transfer files." })
const metadata = Schema.optional(Schema.Record(Schema.String, Schema.Unknown))
const Output = Schema.Record(Schema.String, Schema.Unknown)

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toolError(error: unknown) {
  return new Tool.Error({
    message: message(error),
    error,
    metadata: error instanceof PeerError ? { code: error.code } : undefined,
  })
}

function attempted<A, E>(
  call: { error: (type: "peer", message: string, data: { code: string }) => E },
  work: () => Promise<A>,
): Effect.Effect<A, E> {
  return Effect.tryPromise({
    try: work,
    catch: (error) =>
      call.error("peer", message(error), { code: error instanceof PeerError ? error.code : "internal" }),
  })
}

function tool<A>(work: () => Promise<A>) {
  return Effect.tryPromise({ try: work, catch: toolError }).pipe(
    Effect.map((result) => ({
      output: result as unknown as Record<string, unknown>,
      content: [{ type: "text" as const, text: JSON.stringify(result) }],
    })),
  )
}

async function bytesToBase64(work: Promise<{ file: unknown; data: Uint8Array }>) {
  const result = await work
  return { file: result.file, dataBase64: Buffer.from(result.data).toString("base64") }
}

function base64ToBytes(value: string): Uint8Array {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw new PeerError(400, "invalid_request", "dataBase64 is not valid base64")
  return new Uint8Array(Buffer.from(value, "base64"))
}

export default define({
  id: "opencode.panda-peer",
  effect: Effect.fn(function* (ctx) {
    const global = yield* Global.Service
    const backend: PeerBackend = yield* Effect.promise(() => sharedPeerBackend(path.join(global.data, "panda-peer")))

    yield* ctx.rpc
      .register(Definition, {
        status: (_input, call) => attempted(call, () => backend.status()),
        "pair.create": (input, call) =>
          attempted(call, () =>
            backend.createPairingToken({
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
              ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
            }),
          ),
        "pair.redeem": (input, call) => attempted(call, () => backend.pair(input)),
        list: (_input, call) => attempted(call, async () => ({ peers: await backend.listPeers() })),
        ping: (input, call) => attempted(call, () => backend.pingPeer(input.peerID)),
        update: (input, call) =>
          attempted(call, async () => ({
            peer: await backend.updatePeer(input.peerID, {
              ...(input.allowed === undefined ? {} : { allowed: input.allowed }),
              ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
            }),
          })),
        remove: (input, call) => attempted(call, () => backend.removePeer(input.peerID)),
        "prompt.send": (input, call) =>
          attempted(call, async () => ({
            prompt: await backend.sendPrompt(input.peerID, {
              sessionID: input.sessionID,
              text: input.text,
              ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
              ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
            }),
          })),
        "file.send": (input, call) =>
          attempted(call, async () => ({
            file: await backend.sendFile(input.peerID, {
              name: input.name,
              ...(input.mime === undefined ? {} : { mime: input.mime }),
              data: base64ToBytes(input.dataBase64),
            }),
          })),
        "file.list": (input, call) =>
          attempted(call, async () => ({
            files: await backend.listFiles(input.peerID === undefined ? {} : { peerID: input.peerID }),
          })),
        "file.get": (input, call) =>
          attempted(call, async () => {
            const result = await backend.getFile(input.fileID)
            return { file: result.file, dataBase64: Buffer.from(result.data).toString("base64") }
          }),
        "file.fetch": (input, call) =>
          attempted(call, async () => {
            const result = await backend.fetchFile(input.peerID, input.fileID)
            return { file: result.file, dataBase64: Buffer.from(result.data).toString("base64") }
          }),
      })
      .pipe(Effect.orDie)

    yield* ctx.tool.transform((editor) => {
      editor.namespace({
        name: "peer",
        description:
          "Pair this OpenCode instance with another OpenCode instance and exchange prompts or files over the authenticated Panda peer backend. Phone pairing is separate.",
      })
      editor.add({
        name: "status",
        description: "Show this peer's identity, protocol version, pairing count, peer count, and inbox file count.",
        input: Schema.Struct({}),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: () => tool(() => backend.status()),
      })
      editor.add({
        name: "pair.create",
        description:
          "Create a single-use peer pairing token for another OpenCode instance. Expires in five minutes by default. This token is not a phone pairing code.",
        input: Schema.Struct({
          label: Schema.optional(Schema.String),
          permissions: Schema.optional(partialPermissions),
          ttlMs: Schema.optional(Schema.Number),
        }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) =>
          tool(() =>
            backend.createPairingToken({
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
              ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
            }),
          ),
      })
      editor.add({
        name: "pair.redeem",
        description:
          "Redeem another OpenCode peer's pairing token at its endpoint. Both sides store a per-peer secret and can then exchange prompts and files.",
        input: Schema.Struct({
          endpoint: Schema.String.annotate({ description: "Peer base URL, for example http://127.0.0.1:4096." }),
          token: Schema.String.annotate({ description: "Single-use token from peer.pair.create." }),
          name: Schema.optional(Schema.String),
        }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) =>
          tool(() =>
            backend.pair({
              endpoint: input.endpoint,
              token: input.token,
              ...(input.name === undefined ? {} : { name: input.name }),
            }),
          ),
      })
      editor.add({
        name: "list",
        description:
          "List paired OpenCode peers with online/offline status, allowlist state, permissions, and last seen time.",
        input: Schema.Struct({}),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: () => tool(async () => ({ peers: await backend.listPeers() })),
      })
      editor.add({
        name: "ping",
        description:
          "Authenticate to a paired peer, refresh its online status, and return its peer status and capabilities.",
        input: Schema.Struct({ peerID }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) => tool(() => backend.pingPeer(input.peerID)),
      })
      editor.add({
        name: "update",
        description: "Update a paired peer's local allowlist state or permissions (prompt and file transfer).",
        input: Schema.Struct({
          peerID,
          allowed: Schema.optional(Schema.Boolean),
          permissions: Schema.optional(partialPermissions),
        }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) =>
          tool(async () => ({
            peer: await backend.updatePeer(input.peerID, {
              ...(input.allowed === undefined ? {} : { allowed: input.allowed }),
              ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
            }),
          })),
      })
      editor.add({
        name: "remove",
        description: "Forget a paired peer and revoke its secret on this side.",
        input: Schema.Struct({ peerID }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) => tool(() => backend.removePeer(input.peerID)),
      })
      editor.add({
        name: "prompt",
        description:
          "Send a prompt to a session on a paired OpenCode peer. Returns after the remote peer accepts it; it does not wait for the agent to finish.",
        input: Schema.Struct({
          peerID,
          sessionID: Schema.String.annotate({ description: "Session id on the remote peer." }),
          text: Schema.String.annotate({ description: "Prompt text." }),
          metadata: metadata,
          requestId: Schema.optional(Schema.String),
        }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) =>
          tool(async () => ({
            prompt: await backend.sendPrompt(input.peerID, {
              sessionID: input.sessionID,
              text: input.text,
              ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
              ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
            }),
          })),
      })
      editor.add({
        name: "file.send",
        description:
          "Send a file to a paired peer's inbox. Size limit is 5 MiB. dataBase64 is standard base64 file content.",
        input: Schema.Struct({
          peerID,
          name: Schema.String,
          mime: Schema.optional(Schema.String),
          dataBase64: Schema.String,
        }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) =>
          tool(async () => ({
            file: await backend.sendFile(input.peerID, {
              name: input.name,
              ...(input.mime === undefined ? {} : { mime: input.mime }),
              data: base64ToBytes(input.dataBase64),
            }),
          })),
      })
      editor.add({
        name: "file.list",
        description: "List files received in this instance's peer inbox, optionally filtered by sender peerID.",
        input: Schema.Struct({ peerID: Schema.optional(Schema.String) }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) =>
          tool(async () => ({
            files: await backend.listFiles(input.peerID === undefined ? {} : { peerID: input.peerID }),
          })),
      })
      editor.add({
        name: "file.get",
        description: "Read a file from this instance's peer inbox by fileID. Returns metadata and base64 content.",
        input: Schema.Struct({ fileID: Schema.String }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) => tool(() => bytesToBase64(backend.getFile(input.fileID))),
      })
      editor.add({
        name: "file.fetch",
        description:
          "Fetch a previously sent file back from the paired peer that received it, returning metadata and base64 content.",
        input: Schema.Struct({ peerID, fileID: Schema.String }),
        output: Output,
        options: { namespace: "peer", codemode: true },
        execute: (input) => tool(() => bytesToBase64(backend.fetchFile(input.peerID, input.fileID))),
      })
    })
  }),
})

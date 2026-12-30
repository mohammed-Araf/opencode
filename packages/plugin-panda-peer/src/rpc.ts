/** Client contract for the Panda peer backend. Registered by the built-in plugin as RPC id `opencode.panda-peer`. */
export * as PandaPeer from "./rpc.js"

import { Rpc } from "@opencode/schema/rpc"
import { optional } from "@opencode/schema/schema"
import { Schema } from "effect"
import { PEER_PROTOCOL_VERSION } from "./protocol.js"

export const RPC_ID = "opencode.panda-peer" as const

const short = Schema.String.check(Schema.isMaxLength(2_048))
const permissions = Schema.Struct({
  prompt: Schema.Boolean,
  files: Schema.Boolean,
}).annotate({ identifier: "PandaPeer.Permissions" })
const partialPermissions = Schema.Struct({
  prompt: optional(Schema.Boolean),
  files: optional(Schema.Boolean),
}).annotate({ identifier: "PandaPeer.PartialPermissions" })

export const NodeInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  endpoint: optional(short),
  protocol: Schema.Literal(PEER_PROTOCOL_VERSION),
}).annotate({ identifier: "PandaPeer.NodeInfo" })
export type NodeInfo = typeof NodeInfo.Type

export const PeerInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  endpoint: short,
  allowed: Schema.Boolean,
  permissions,
  status: Schema.Literals(["online", "offline"]),
  pairedAt: Schema.Number,
  lastSeenAt: optional(Schema.Number),
  lastError: optional(Schema.String),
}).annotate({ identifier: "PandaPeer.PeerInfo" })
export type PeerInfo = typeof PeerInfo.Type

export const FileInfo = Schema.Struct({
  id: Schema.String,
  fromPeerId: Schema.String,
  fromPeerName: Schema.String,
  name: Schema.String,
  mime: Schema.String,
  bytes: Schema.Number,
  sha256: Schema.String,
  receivedAt: Schema.Number,
}).annotate({ identifier: "PandaPeer.FileInfo" })
export type FileInfo = typeof FileInfo.Type

export const PairingToken = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.Number,
  node: NodeInfo,
  permissions,
}).annotate({ identifier: "PandaPeer.PairingToken" })
export type PairingToken = typeof PairingToken.Type

export const Status = Schema.Struct({
  node: NodeInfo,
  protocol: Schema.Literal(PEER_PROTOCOL_VERSION),
  pendingPairings: Schema.Number,
  peers: Schema.Number,
  files: Schema.Number,
}).annotate({ identifier: "PandaPeer.Status" })
export type Status = typeof Status.Type

export const PromptReceipt = Schema.Struct({
  requestId: Schema.String,
  sessionID: Schema.String,
  messageID: optional(Schema.String),
  accepted: Schema.Literal(true),
  deliveredAt: Schema.Number,
}).annotate({ identifier: "PandaPeer.PromptReceipt" })
export type PromptReceipt = typeof PromptReceipt.Type

export const RemoteStatus = Schema.Struct({
  node: NodeInfo,
  protocol: Schema.Literal(PEER_PROTOCOL_VERSION),
  capabilities: Schema.Array(Schema.String),
}).annotate({ identifier: "PandaPeer.RemoteStatus" })
export type RemoteStatus = typeof RemoteStatus.Type

const errors = { peer: Schema.toStandardSchemaV1(Schema.Struct({ code: Schema.String })) }
const empty = Schema.Struct({})
const peerID = { peerID: Schema.String }
const maxBase64 = Math.ceil((5 * 1024 * 1024) / 3) * 4 + 16

export const Definition = Rpc.define({
  id: RPC_ID,
  methods: {
    status: {
      input: Schema.toStandardSchemaV1(empty),
      output: Schema.toStandardSchemaV1(Status),
      errors,
    },
    "pair.create": {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          label: optional(Schema.String.check(Schema.isMaxLength(80))),
          permissions: optional(partialPermissions),
          ttlMs: optional(Schema.Number),
        }),
      ),
      output: Schema.toStandardSchemaV1(PairingToken),
      errors,
    },
    "pair.redeem": {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          endpoint: short,
          token: Schema.String.check(Schema.isMaxLength(256)),
          name: optional(Schema.String.check(Schema.isMaxLength(80))),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ peer: PeerInfo, node: NodeInfo })),
      errors,
    },
    list: {
      input: Schema.toStandardSchemaV1(empty),
      output: Schema.toStandardSchemaV1(Schema.Struct({ peers: Schema.Array(PeerInfo) })),
      errors,
    },
    ping: {
      input: Schema.toStandardSchemaV1(Schema.Struct(peerID)),
      output: Schema.toStandardSchemaV1(Schema.Struct({ peer: PeerInfo, remote: RemoteStatus })),
      errors,
    },
    update: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          ...peerID,
          allowed: optional(Schema.Boolean),
          permissions: optional(partialPermissions),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ peer: PeerInfo })),
      errors,
    },
    remove: {
      input: Schema.toStandardSchemaV1(Schema.Struct(peerID)),
      output: Schema.toStandardSchemaV1(Schema.Struct({ removed: Schema.Boolean })),
      errors,
    },
    "prompt.send": {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          ...peerID,
          sessionID: Schema.String.check(Schema.isMaxLength(128)),
          text: Schema.String.check(Schema.isMaxLength(100_000)),
          metadata: optional(Schema.Record(Schema.String, Schema.Unknown)),
          requestId: optional(Schema.String.check(Schema.isMaxLength(128))),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ prompt: PromptReceipt })),
      errors,
    },
    "file.send": {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          ...peerID,
          name: Schema.String.check(Schema.isMaxLength(255)),
          mime: optional(Schema.String.check(Schema.isMaxLength(120))),
          dataBase64: Schema.String.check(Schema.isMaxLength(maxBase64)),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ file: FileInfo })),
      errors,
    },
    "file.list": {
      input: Schema.toStandardSchemaV1(Schema.Struct({ peerID: optional(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ files: Schema.Array(FileInfo) })),
      errors,
    },
    "file.get": {
      input: Schema.toStandardSchemaV1(Schema.Struct({ fileID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ file: FileInfo, dataBase64: Schema.String })),
      errors,
    },
    "file.fetch": {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...peerID, fileID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ file: FileInfo, dataBase64: Schema.String })),
      errors,
    },
  },
  events: {},
})

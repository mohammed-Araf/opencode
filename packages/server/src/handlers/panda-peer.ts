import { Session } from "@opencode/core/session"
import { PEER_BASE_PATH, PeerError, sharedPeerBackend, type PeerPromptAccepted } from "@opencode/plugin-panda-peer"
import { Session as SessionSchema } from "@opencode/schema/session"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import path from "node:path"

interface IncomingPeerPrompt {
  readonly peer: { readonly id: string; readonly name: string }
  readonly requestId: string
  readonly sessionID: string
  readonly text: string
  readonly metadata?: Record<string, unknown>
}

const deliver = (session: Session.Interface, input: IncomingPeerPrompt): Effect.Effect<PeerPromptAccepted, PeerError> =>
  Effect.gen(function* () {
    if (!Schema.is(SessionSchema.ID)(input.sessionID))
      return yield* Effect.fail(new PeerError(400, "invalid_request", "sessionID is not a valid OpenCode session id"))
    const admitted = yield* session
      .prompt({
        sessionID: SessionSchema.ID.make(input.sessionID),
        text: input.text,
        metadata: {
          pandaPeer: {
            peerID: input.peer.id,
            peerName: input.peer.name,
            requestID: input.requestId,
            ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          },
        },
      })
      .pipe(
        Effect.mapError((error): PeerError => {
          const tag = (error as { readonly _tag?: string })._tag
          if (tag === "Session.NotFoundError")
            return new PeerError(404, "not_found", "Remote session was not found on this peer")
          if (tag === "Session.ClosedError") return new PeerError(409, "conflict", "Remote session is closed")
          return new PeerError(
            400,
            "invalid_request",
            error instanceof Error ? error.message : "Remote session rejected the prompt",
          )
        }),
      )
    return { sessionID: admitted.sessionID, messageID: admitted.id, accepted: true as const }
  })

/**
 * Isolated wire route for paired OpenCode-to-OpenCode peers. It is deliberately outside the main HttpApi and its
 * Authorization middleware: every request except the token-gated `/pair` endpoint carries a per-peer HMAC signature
 * verified by the backend. Local management uses the plugin RPC, which stays behind normal server Authorization.
 */
export const PandaPeerRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const session = yield* Session.Service
    const backend = yield* Effect.promise(() => sharedPeerBackend(path.join(global.data, "panda-peer")))
    yield* router.add("*", `${PEER_BASE_PATH}/*`, (request) =>
      Effect.gen(function* () {
        const web = yield* HttpServerRequest.toWeb(request).pipe(
          Effect.match({
            onFailure: () => undefined,
            onSuccess: (value) => value,
          }),
        )
        if (web === undefined) return HttpServerResponse.empty({ status: 400 })
        const response = yield* Effect.promise(() =>
          backend.fetch(web, {
            onPrompt: (input) =>
              Effect.runPromise(
                deliver(session, input).pipe(
                  Effect.mapError((error) =>
                    error instanceof PeerError
                      ? error
                      : new PeerError(502, "delivery_failed", "Remote prompt delivery failed"),
                  ),
                ),
              ),
          }),
        )
        return HttpServerResponse.fromWeb(response)
      }),
    )
  }),
)

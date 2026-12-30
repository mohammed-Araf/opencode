# Panda plugin

`@opencode/plugin-panda` adds the `panda.rpc` tool to the Panda fork. It is a server
built-in: `@opencode/core` imports it from `packages/core/src/plugin/internal.ts`
(plugin id `opencode.panda`), so every dev server and packaged fork server loads it
without extra configuration.

The plugin is only a thin HTTP client for the manually started Panda overlay helper
(`packages/panda-helper/.build/panda-helper`). It never starts the helper itself and
does nothing until a tool call arrives. When the helper is not running, `panda.rpc`
fails with a message telling the caller to start it.

```js
await tools.panda.rpc({ method: "panda.state", params: { state: "listening", bubble: "On it" } })
await tools.panda.rpc({
  method: "draw.create",
  params: { kind: "circle", x: 320, y: 240, r: 48, style: { stroke: "#ff3b30", width: 5 } },
})
```

The helper endpoint defaults to `http://127.0.0.1:43123/rpc` and can be overridden
with `PANDA_HELPER_URL`. The variable is read on every call.

## Tests

Run `bun test` and `bun run typecheck` from this package. The core-level registration
and Code Mode checks live in `packages/core/test/plugin/panda.test.ts`.

// Desktop's built-in Cache Tax plugin, window half: a composer pill with estimated prompt-cache
// warmth, expiry countdown and cold-rewrite cost, a popover with the full card and keepwarm
// actions, and the /cache-tax and /keepwarm commands. Real inputs are OpenCode usage events and
// keep-alive replies from POST /api/session/:id/generate; warmth, TTL and list-price dollars
// are estimates because OpenCode exposes no client API for provider prompt-cache state.

const plugin = require("@opencode/plugin");
const engine = require("./engine");
const controllerMod = require("./controller");
const menuMod = require("./menu");

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n");
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Toast = ctx.GetService("Toast");
  const Store = ctx.GetService("Store");
  const System = ctx.GetService("System");
  const Composer = ctx.GetService("Composer");
  const Popover = ctx.GetService("Popover");
  const App = ctx.GetService("App");
  const changed = ctx.CreateSignal();

  // Optional `ttl` in the plugin's options seeds the assumed TTL (for example "1h").
  let defaultTtlMs = engine.DEFAULT_TTL_MS;
  try {
    const options = App.PluginOptions();
    const parsed = options && typeof options.ttl === "string" ? engine.parseDuration(options.ttl) : null;
    if (parsed != null && parsed > engine.MIN_PING_MS) defaultTtlMs = parsed;
  } catch (err) {
    // Fall back to the 5-minute default.
  }

  const controller = controllerMod.create({
    ctx,
    I18n,
    Sessions,
    Server,
    Toast,
    Store,
    System,
    Composer,
    changed,
    defaultTtlMs,
  });

  ctx.AddComposerPill({
    id: "cache-tax",
    order: 40,
    show(props) {
      if (!props.sessionId) return null;
      return controller.pillState(props.sessionId);
    },
    renderMenu(view, props) {
      return menuMod.render(view, props, {
        I18n,
        controller,
        changed,
        action: (action, sessionId) => {
          const routed = Sessions.Routed();
          if (routed == null || routed.id !== sessionId) return;
          controller.actionFor(sessionId, routed.serverId || "", action);
        },
        close: () => {
          try {
            Popover.Close();
          } catch (err) {
            // The host may already have closed the popover.
          }
        },
      });
    },
  });

  ctx.AddCommand({
    id: "card",
    title: I18n.T("command.card.title"),
    description: I18n.T("command.card.description"),
    keywords: "cache tax prompt cache warmth cold rewrite cost tokens",
    group: I18n.T("command.card.group"),
    section: "session",
    requiresSession: true,
    slash: { name: "cache-tax", arguments: true },
    run: (input) => controller.cacheTaxCommand(input),
  });

  ctx.AddCommand({
    id: "keepwarm",
    title: I18n.T("command.keepwarm.title"),
    description: I18n.T("command.keepwarm.description"),
    keywords: I18n.T("command.keepwarm.keywords"),
    group: I18n.T("command.keepwarm.group"),
    section: "session",
    requiresSession: true,
    slash: { name: "keepwarm", arguments: true },
    run: (input) => controller.keepwarmCommand(input),
  });
});

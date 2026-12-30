// Popover menu for the Cache Tax composer pill: estimated cache state, cold/warm costs,
// keepwarm window and receipt, real OpenCode session totals, and the actions that apply.

const ui = require("@opencode/ui");

const TITLE = Object.freeze({ size: 13, weight: "semibold", lineHeight: 18, tracking: -0.04, color: "text-strong" });
const NOTE = Object.freeze({ size: 11, lineHeight: 15, tracking: -0.02, color: "text-weak", wrap: true, w: "full" });
const LABEL = Object.freeze({ size: 12, lineHeight: 16, tracking: -0.02, color: "text-muted" });
const VALUE = Object.freeze({ size: 12, lineHeight: 16, tracking: -0.02, color: "text-chrome", tabular: true, noWrap: true, shrink: false });
const ROW = Object.freeze({ w: "full", gap: 12, align: "center", justify: "between" });

function row(item) {
  return ui.row(ROW, { key: "cache-tax-row-" + item.key }, [
    ui.text(item.label, LABEL, { key: "label", truncate: true, shrink: true, minW: 0 }),
    ui.text(item.value, VALUE, { key: "value" }),
  ]);
}

function render(view, props, deps) {
  const I18n = deps.I18n;
  const controller = deps.controller;
  const sid = props.sessionId;
  return view.Memo(`cache-tax-menu-${sid}`, `${deps.changed.Version()}:${I18n.Locale().id}:${sid}`, () => {
    const state = controller.menuView(sid);
    if (state == null) {
      return null;
    }
    const press = (action) => () => {
      deps.action(action, sid);
      deps.close();
    };
    const buttons = [];
    buttons.push(
      ui.button({
        key: "keep1h",
        text: I18n.T("menu.action.keep1h"),
        size: "small",
        variant: "primary",
        onPress: press("keep1h"),
      }),
    );
    buttons.push(
      ui.button({
        key: "keep6h",
        text: I18n.T("menu.action.keep6h"),
        size: "small",
        variant: "neutral",
        onPress: press("keep6h"),
      }),
    );
    if (state.canPingNow) {
      buttons.push(
        ui.button({
          key: "ping",
          text: I18n.T("menu.action.ping"),
          size: "small",
          variant: "neutral",
          onPress: press("ping"),
        }),
      );
    }
    if (!state.always) {
      buttons.push(
        ui.button({
          key: "always",
          text: I18n.T("menu.action.always"),
          size: "small",
          variant: "ghost",
          onPress: press("always"),
        }),
      );
    }
    if (state.armed || state.always || state.stopped) {
      buttons.push(
        ui.button({
          key: "stop",
          text: I18n.T("menu.action.stop"),
          size: "small",
          variant: "danger",
          onPress: press("stop"),
        }),
      );
    }
    buttons.push(
      ui.button({
        key: "copy",
        text: I18n.T("menu.action.copy"),
        size: "small",
        variant: "ghost",
        onPress: press("copy"),
      }),
    );
    return ui.col({ key: "cache-tax-panel", w: "full", gap: 10, pt: 4, px: 8, pb: 8 }, [
      ui.row({ key: "head", w: "full", gap: 8, align: "center" }, [
        ui.icon("cache-tax", { key: "icon", size: 16, color: "icon-base" }),
        ui.text(state.title, TITLE, { key: "title", grow: 1, shrink: true, minW: 0, truncate: true }),
        ui.badge({ key: "badge", text: state.badge }),
      ]),
      ui.text(state.note, NOTE, { key: "note" }),
      ui.divider({ key: "divider-top" }),
      ui.col({ key: "rows", w: "full", gap: 6 }, state.rows.map(row)),
      ui.divider({ key: "divider-bottom" }),
      ui.row({ key: "actions", w: "full", gap: 6, wrap: true }, buttons),
    ]);
  });
}

module.exports = { render };

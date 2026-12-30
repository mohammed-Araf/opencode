// Desktop's built-in Panda plugin, window half: the Panda companion's toggle button in the left
// sidebar footer and the Toggle Panda command (Ctrl+Alt+P). The app half (`app.js`) owns the
// helper process and the remembered state, and answers through the `panda` contract; this half
// only draws that state and forwards presses.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Contracts = ctx.GetService("Contracts");
    const live = Contracts.Use("panda");

    // The app half's state while its contract answers, else null.
    function api() {
        return live.State() === "active" ? live.Get() : null;
    }

    ctx.AddCommand({
        id: "toggle",
        title: I18n.T("command.toggle"),
        description: I18n.T("command.description"),
        group: I18n.T("command.group"),
        keywords: "panda companion overlay desktop pet",
        bind: "ctrl+alt+p",
        run: () => {
            const state = api();
            if (state == null) {
                return false;
            }
            state.toggle();
            return null;
        },
    });

    ctx.AddSlot({
        id: "button",
        at: "sidebar.footer",
        render: (view) => {
            const stateKey = `${live.State()}:${live.Generation()}`;
            const locale = I18n.Locale().id;
            return view.Memo("panda-button", `${stateKey}:${locale}`, () => {
                const state = api();
                const active = state != null && state.active === true;
                const busy = state != null && state.busy === true;
                return ui.row({ key: "panda", w: "full", align: "center", justify: "start" }, [
                    ui.iconButton({
                        key: "panda-toggle",
                        icon: active ? "panda-on" : "panda-off",
                        variant: "ghost-muted",
                        size: "small",
                        pressed: active,
                        opacity: busy ? 0.55 : 1,
                        label: I18n.T(active ? "button.on" : "button.off"),
                        help: I18n.T(active ? "button.turnOff" : "button.turnOn"),
                        keybind: "panda.toggle",
                        onPress: () => {
                            const cur = api();
                            if (cur != null) {
                                cur.toggle();
                            }
                        },
                    }),
                ]);
            });
        },
    });
});

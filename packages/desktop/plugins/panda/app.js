// Desktop's built-in Panda plugin, app half: owns the Panda companion's helper process and the
// remembered on/off state, and exposes both to every window through the `panda` contract. The
// helper is spawned only when the user turns Panda on; setup never auto-starts it. A helper
// started here is detached so a remembered on state can survive reloads and app restarts; at
// startup the remembered state is reconciled by pinging the helper, never by spawning it.
// Turning off clears the overlay (`panda.stop`) and stops the helper, whether or not this plugin
// spawned it.

const plugin = require("@opencode/plugin");

const HELPER_PORT = "43123";
const HELPER_NAME = "panda-helper";
const PING_URL = `http://127.0.0.1:${HELPER_PORT}/ping`;
const RPC_URL = `http://127.0.0.1:${HELPER_PORT}/rpc`;

// Finds packages/panda-helper/.build/panda-helper from the app's working folder or any ancestor
// (repo root, packages/desktop, or deeper all work), or an explicit PANDA_HELPER_PATH.
const FIND_HELPER = `
p="$PANDA_HELPER_PATH"
if [ -n "$p" ] && [ -x "$p" ]; then printf '%s\\n' "$p"; exit 0; fi
d=$(pwd -P) || exit 1
i=0
while [ "$i" -le 6 ]; do
  p="$d/packages/panda-helper/.build/panda-helper"
  if [ -x "$p" ]; then printf '%s\\n' "$p"; exit 0; fi
  p="$d/panda-helper/.build/panda-helper"
  if [ -x "$p" ]; then printf '%s\\n' "$p"; exit 0; fi
  n=$(dirname "$d")
  [ "$n" = "$d" ] && break
  d="$n"
  i=$((i+1))
done
exit 1
`;

module.exports = plugin.defineApp((ctx) => {
    const Process = ctx.GetService("Process");
    const Http = ctx.GetService("Http");
    const Store = ctx.GetService("Store");
    const Contracts = ctx.GetService("Contracts");
    const Toast = ctx.GetService("Toast");
    const Console = ctx.GetService("Console");
    const I18n = ctx.GetService("I18n");

    // Remembered across launches. Default off.
    const stored = Store.Value("enabled", false);

    // `phase` is what the helper is doing; `desired` is what the user last asked for. They differ
    // only while starting or stopping, or when a toggle supersedes an operation in flight.
    let phase = "off";
    let desired = stored.Get() === true;
    let handle = null; // The detached helper this half spawned, while it is alive.
    let busy = false; // A pump loop is running.
    let touched = false; // The user toggled during this session.
    let disposed = false;
    let provided = null;

    function configuredHelper() {
        const options = ctx.options;
        const raw = options != null && typeof options === "object" ? options.helperPath : null;
        return typeof raw === "string" && raw.trim() !== "" ? raw : null;
    }

    function publish() {
        if (disposed) return;
        provided = Contracts.Provide("panda", {
            phase,
            active: phase === "on",
            busy: phase === "starting" || phase === "stopping",
            enabled: desired,
            toggle() {
                setDesired(!desired);
            },
        });
    }

    // True only when the Panda helper itself answers /ping.
    async function ping() {
        try {
            const res = await Http.FetchAsync({ url: PING_URL, method: "GET", timeout: 0.8 });
            if (res == null || !res.ok) return false;
            let body = res.json;
            if (body == null && typeof res.text === "string" && res.text !== "") {
                try {
                    body = JSON.parse(res.text);
                } catch (err) {
                    body = null;
                }
            }
            return body != null && body.ok === true && body.name === HELPER_NAME;
        } catch (err) {
            return false;
        }
    }

    async function clearOverlay() {
        try {
            await Http.FetchAsync({
                url: RPC_URL,
                method: "POST",
                json: { method: "panda.stop", params: {} },
                timeout: 1,
            });
        } catch (err) {
            // The helper may already be gone; stopping its process still cleans up.
        }
    }

    async function findHelper() {
        const configured = configuredHelper();
        if (configured != null) return configured;
        try {
            const out = await Process.RunAsync({ program: "/bin/sh", args: ["-c", FIND_HELPER], timeout: 4 });
            if (out.ok) {
                const lines = (out.stdout || "").split("\n");
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (trimmed !== "") return trimmed;
                }
            }
        } catch (err) {
            // No helper found.
        }
        return null;
    }

    async function waitGone() {
        for (let i = 0; i < 12; i++) {
            if (!(await ping())) return true;
            await task.wait(0.1);
        }
        return !(await ping());
    }

    async function stopHelper() {
        // Clear drawings, timers and the Panda bubble first, then stop the process.
        await clearOverlay();
        const owned = handle;
        handle = null;
        if (owned != null) {
            try {
                owned.Kill();
            } catch (err) {
                // Already exited.
            }
            try {
                await owned.WaitAsync();
            } catch (err) {
                // Already exited.
            }
        } else {
            try {
                await Process.RunAsync({ program: "/usr/bin/pkill", args: ["-x", HELPER_NAME], timeout: 2 });
            } catch (err) {
                // pkill missing or nothing matched.
            }
        }
        if (await waitGone()) return true;
        // A helper this half does not own (or a second copy) still answers: force-stop it.
        try {
            await Process.RunAsync({ program: "/usr/bin/pkill", args: ["-9", "-x", HELPER_NAME], timeout: 2 });
        } catch (err) {
            // Nothing matched.
        }
        return await waitGone();
    }

    function onHelperExited(exited) {
        if (handle !== exited) return;
        handle = null;
        if (disposed || phase !== "on") return;
        // The helper vanished on its own: reflect reality and never auto-restart it.
        desired = false;
        stored.Set(false);
        phase = "off";
        publish();
    }

    async function startHelper() {
        if (await ping()) return { ok: true };
        const path = await findHelper();
        if (path == null) return { ok: false, message: I18n.T("error.startMissing") };
        const spawned = (() => {
            try {
                return Process.Spawn({
                    program: path,
                    args: [],
                    env: { PANDA_PORT: HELPER_PORT },
                    detached: true,
                });
            } catch (err) {
                return null;
            }
        })();
        if (spawned == null) return { ok: false, message: I18n.T("error.startNoResponse") };
        let exitError = "";
        handle = spawned;
        spawned.Exited.Connect((exit) => {
            if (exit != null && typeof exit.error === "string" && exit.error !== "") {
                exitError = exit.error;
            }
            onHelperExited(spawned);
        });
        // The helper normally answers /ping within a frame or two; allow up to three seconds.
        for (let i = 0; i < 30; i++) {
            if (await ping()) return { ok: true };
            if (!spawned.Running()) break;
            if (disposed) break;
            await task.wait(0.1);
        }
        if (handle === spawned) handle = null;
        try {
            if (spawned.Running()) spawned.Kill();
        } catch (err) {
            // Already exited.
        }
        if (exitError !== "") {
            Console.Error(`[panda] helper failed to start: ${exitError}`);
            return { ok: false, message: exitError };
        }
        return { ok: false, message: I18n.T("error.startNoResponse") };
    }

    async function pump() {
        if (busy || disposed) return;
        busy = true;
        try {
            while (!disposed) {
                const want = desired;
                if (want && phase !== "on") {
                    if (phase !== "starting") {
                        phase = "starting";
                        publish();
                    }
                    const started = await startHelper();
                    if (disposed) return;
                    if (desired !== want) continue;
                    if (started.ok) {
                        phase = "on";
                        publish();
                    } else {
                        phase = "off";
                        desired = false;
                        stored.Set(false);
                        publish();
                        Toast.Error(I18n.T("error.startTitle"), started.message);
                    }
                } else if (!want && phase !== "off") {
                    if (phase !== "stopping") {
                        phase = "stopping";
                        publish();
                    }
                    const stopped = await stopHelper();
                    if (disposed) return;
                    if (desired !== want) continue;
                    if (stopped) {
                        phase = "off";
                        publish();
                    } else {
                        phase = "on";
                        desired = true;
                        stored.Set(true);
                        publish();
                        Toast.Error(I18n.T("error.stopTitle"), I18n.T("error.stopBody"));
                    }
                } else {
                    break;
                }
            }
        } finally {
            busy = false;
        }
    }

    function setDesired(next) {
        if (disposed) return;
        const value = next === true;
        if (value === desired) return;
        touched = true;
        desired = value;
        stored.Set(value);
        publish();
        task.spawn(() => pump());
    }

    publish();

    // Reconcile the remembered state with reality without starting anything: a helper still
    // running from a previous session turns the toggle on; a remembered on state with no helper
    // clears to off so the grey button matches what is actually running.
    task.spawn(async () => {
        const running = await ping();
        if (disposed || touched || phase !== "off") return;
        if (running) {
            if (!desired) {
                desired = true;
                stored.Set(true);
            }
            phase = "on";
            publish();
        } else if (desired) {
            desired = false;
            stored.Set(false);
            publish();
        }
    });

    ctx.Disposing.Connect((reason) => {
        disposed = true;
        if (provided != null) {
            provided.Withdraw();
            provided = null;
        }
        // Disabling the plugin stops a running helper so it cannot linger without its toggle.
        // Quit and reload keep the detached helper alive so the remembered on state survives.
        if (reason === "disable") {
            const owned = handle;
            handle = null;
            if (owned != null) {
                try {
                    owned.Kill();
                } catch (err) {
                    // Already exited.
                }
            } else {
                try {
                    Process.Spawn({ program: "/usr/bin/pkill", args: ["-x", HELPER_NAME], detached: true });
                } catch (err) {
                    // Nothing to stop.
                }
            }
        }
    });
});

import { expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const service = require("../service.js");

function request(s, call, kind, enabled = true, restart = false) {
    return service.step(s, { type: "requested", call, request: { kind, enabled, restart } });
}

test("reading the remote access setting resolves with the service's current value", () => {
    const s = service.create();
    expect(s).toEqual({ status: "open", issued: 0, restartEpoch: 0, remote: null, active: null, pending: [] });

    const effects = request(s, 1, "get-remote");
    expect(effects).toEqual([
        { type: "exec", attempt: 1, args: ["get", "remote"], timeout: service.READ_TIMEOUT },
    ]);
    expect(s.active).toMatchObject({ attempt: 1, call: 1, step: "reading" });

    expect(service.step(s, { type: "succeeded", attempt: 1, stdout: "true" })).toEqual([
        { type: "resolve", call: 1, value: true },
    ]);
    expect(s.remote).toBe(true);
    expect(s.active).toBeNull();

    // A stale completion for the previous attempt is ignored.
    expect(service.step(s, { type: "succeeded", attempt: 1, stdout: "false" })).toEqual([]);
    expect(s.remote).toBe(true);
});

test("setting remote access to its current value resolves without restarting the service", () => {
    const s = service.create();
    request(s, 1, "get-remote");
    service.step(s, { type: "succeeded", attempt: 1, stdout: "true" });
    const epoch = s.restartEpoch;

    const effects = request(s, 2, "set-remote", true, false);
    expect(effects).toEqual([
        { type: "exec", attempt: 2, args: ["get", "remote"], timeout: service.READ_TIMEOUT },
    ]);
    expect(s.active).toMatchObject({ call: 2, step: "checking" });
    expect(service.step(s, { type: "succeeded", attempt: 2, stdout: "true" })).toEqual([
        { type: "resolve", call: 2, value: undefined },
    ]);
    expect(s.remote).toBe(true);
    expect(s.restartEpoch).toBe(epoch);
});

test("changing remote access runs service set remote then service start as one job", () => {
    const s = service.create();
    request(s, 1, "get-remote");
    service.step(s, { type: "succeeded", attempt: 1, stdout: "true" });

    const checking = request(s, 2, "set-remote", false, false);
    expect(checking).toEqual([
        { type: "exec", attempt: 2, args: ["get", "remote"], timeout: service.READ_TIMEOUT },
    ]);
    const setting = service.step(s, { type: "succeeded", attempt: 2, stdout: "true" });
    expect(setting).toEqual([
        { type: "exec", attempt: 3, args: ["set", "remote", "false"], timeout: service.SET_TIMEOUT },
    ]);
    expect(s.restartEpoch).toBe(1);
    expect(s.active).toMatchObject({ call: 2, step: "setting" });

    // While the job changes and starts the service, another request waits in the queue.
    expect(request(s, 3, "get-remote")).toEqual([]);
    expect(s.pending).toHaveLength(1);

    const starting = service.step(s, { type: "succeeded", attempt: 3, stdout: "false" });
    expect(starting).toEqual([{ type: "exec", attempt: 4, args: ["start"], timeout: service.START_TIMEOUT }]);
    expect(s.active).toMatchObject({ call: 2, step: "starting" });

    const done = service.step(s, { type: "succeeded", attempt: 4, stdout: "" });
    expect(done).toEqual([
        { type: "resolve", call: 2, value: undefined },
        { type: "exec", attempt: 5, args: ["get", "remote"], timeout: service.READ_TIMEOUT },
    ]);
    expect(s.remote).toBe(false);
    expect(s.restartEpoch).toBe(2);

    expect(service.step(s, { type: "succeeded", attempt: 5, stdout: "false" })).toEqual([
        { type: "resolve", call: 3, value: false },
    ]);
    expect(s.active).toBeNull();
    expect(s.pending).toEqual([]);
});

test("a restart requested for a tunnel that never connected sets remote access even when already on", () => {
    const s = service.create();
    request(s, 1, "get-remote");
    service.step(s, { type: "succeeded", attempt: 1, stdout: "true" });

    const setting = request(s, 2, "set-remote", true, true);
    expect(setting).toEqual([
        { type: "exec", attempt: 2, args: ["set", "remote", "true"], timeout: service.SET_TIMEOUT },
    ]);
    expect(s.active).toMatchObject({ call: 2, step: "setting" });
    expect(s.restartEpoch).toBe(1);
});

test("a failed command rejects the active call and keeps the queue moving", () => {
    const s = service.create();
    request(s, 1, "set-remote", true, false);
    request(s, 2, "get-remote");
    const epoch = s.restartEpoch;

    const failed = service.step(s, { type: "failed", attempt: 1, message: "exit code 1" });
    expect(failed).toEqual([
        { type: "reject", call: 1, message: "exit code 1" },
        { type: "exec", attempt: 2, args: ["get", "remote"], timeout: service.READ_TIMEOUT },
    ]);
    expect(s.remote).toBeNull();
    expect(s.restartEpoch).toBe(epoch);
    expect(s.active).toMatchObject({ call: 2, step: "reading" });

    // A failure to change the setting forgets the cached value and marks a restart epoch.
    const changing = service.create();
    request(changing, 1, "set-remote", false, false);
    const set = service.step(changing, { type: "succeeded", attempt: 1, stdout: "true" });
    expect(changing.restartEpoch).toBe(1);
    expect(service.step(changing, { type: "failed", attempt: set[0].attempt, message: "timed out" })).toEqual([
        { type: "reject", call: 1, message: "timed out" },
    ]);
    expect(changing.remote).toBeNull();
    expect(changing.restartEpoch).toBe(2);
});

test("disposing rejects the active and queued calls and ignores later requests", () => {
    const s = service.create();
    request(s, 1, "get-remote");
    request(s, 2, "set-remote", true, false);

    const rejected = service.step(s, { type: "disposed" });
    expect(rejected).toEqual([
        { type: "reject", call: 1, message: "Pairing stopped" },
        { type: "reject", call: 2, message: "Pairing stopped" },
    ]);
    expect(s.status).toBe("disposed");
    expect(service.step(s, { type: "requested", call: 3, request: { kind: "get-remote" } })).toEqual([
        { type: "reject", call: 3, message: "Pairing stopped" },
    ]);
    expect(service.step(s, { type: "succeeded", attempt: 1, stdout: "true" })).toEqual([]);
});

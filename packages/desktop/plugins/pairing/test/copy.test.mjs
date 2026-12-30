import { expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const copy = require("../copy.js");

test("Copy link writes the url and shows Copied only for that link", () => {
    const initial = copy.create();
    expect(initial).toEqual({ status: "idle", attempt: 0 });

    const [copying, effects] = copy.transition(initial, {
        type: "copy.requested",
        url: "https://relay.example.com/auth/connect/one",
    });
    expect(copying).toEqual({
        status: "copying",
        attempt: 1,
        url: "https://relay.example.com/auth/connect/one",
    });
    expect(effects).toEqual([
        { type: "cancel-timer" },
        { type: "write", attempt: 1, url: "https://relay.example.com/auth/connect/one" },
    ]);
    expect(copy.view(copying, "https://relay.example.com/auth/connect/one")).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: true,
        error: false,
    });

    const [copied, copiedEffects] = copy.transition(copying, { type: "copy.succeeded", attempt: 1 });
    expect(copied).toEqual({
        status: "copied",
        attempt: 1,
        url: "https://relay.example.com/auth/connect/one",
    });
    expect(copiedEffects).toEqual([
        { type: "cancel-timer" },
        { type: "schedule-feedback", attempt: 1, delay: copy.FEEDBACK },
    ]);
    expect(copy.view(copied, "https://relay.example.com/auth/connect/one")).toEqual({
        icon: "check",
        label: "common.copied",
        disabled: false,
        error: false,
    });
    // A refreshed code is a different link, so the old Copied state never applies to it.
    expect(copy.view(copied, "https://relay.example.com/auth/connect/two")).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: false,
        error: false,
    });

    const [idle, idleEffects] = copy.transition(copied, { type: "feedback.ended", attempt: 1 });
    expect(idle).toEqual({ status: "idle", attempt: 1 });
    expect(idleEffects).toEqual([]);
    // A late feedback timer for an earlier attempt changes nothing.
    expect(copy.transition(idle, { type: "feedback.ended", attempt: 1 })).toEqual([idle, []]);
});

test("copying the same link again while in flight is ignored; a new link supersedes it", () => {
    const [copying, effects] = copy.transition(copy.create(), {
        type: "copy.requested",
        url: "https://one.example/auth/connect/a",
    });
    expect(effects).toHaveLength(2);
    expect(
        copy.transition(copying, { type: "copy.requested", url: "https://one.example/auth/connect/a" }),
    ).toEqual([copying, []]);

    const [next, nextEffects] = copy.transition(copying, {
        type: "copy.requested",
        url: "https://two.example/auth/connect/b",
    });
    expect(next).toEqual({ status: "copying", attempt: 2, url: "https://two.example/auth/connect/b" });
    expect(nextEffects).toEqual([
        { type: "cancel-timer" },
        { type: "write", attempt: 2, url: "https://two.example/auth/connect/b" },
    ]);
    // An answer for the superseded write is ignored.
    expect(copy.transition(next, { type: "copy.succeeded", attempt: 1 })).toEqual([next, []]);
});

test("a failed copy reports its error and resets cleanly", () => {
    const [copying] = copy.transition(copy.create(), { type: "copy.requested", url: "https://x.example/a" });
    const [failed, effects] = copy.transition(copying, { type: "copy.failed", attempt: 1 });
    expect(failed).toEqual({ status: "failed", attempt: 1, url: "https://x.example/a" });
    expect(effects).toEqual([{ type: "cancel-timer" }]);
    expect(copy.view(failed, "https://x.example/a")).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: false,
        error: true,
    });
    expect(copy.view(failed, "https://other.example/a")).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: false,
        error: false,
    });

    const [reset, resetEffects] = copy.transition(failed, { type: "reset" });
    expect(reset).toEqual({ status: "idle", attempt: 1 });
    expect(resetEffects).toEqual([{ type: "cancel-timer" }]);
    expect(copy.view(reset, "https://x.example/a")).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: false,
        error: false,
    });
});

test("dispose cancels any pending feedback and ignores later events", () => {
    const [copying] = copy.transition(copy.create(), { type: "copy.requested", url: "https://x.example/a" });
    const [copied] = copy.transition(copying, { type: "copy.succeeded", attempt: 1 });
    const [disposed, effects] = copy.transition(copied, { type: "disposed" });
    expect(disposed).toEqual({ status: "disposed" });
    expect(effects).toEqual([{ type: "cancel-timer" }]);
    expect(copy.transition(disposed, { type: "copy.requested", url: "https://x.example/b" })).toEqual([
        { status: "disposed" },
        [],
    ]);
    expect(copy.view(disposed, "https://x.example/a")).toEqual({
        icon: "copy",
        label: "copyLink",
        disabled: false,
        error: false,
    });
});

// Cache Tax desktop controller: per-session trackers fed by real OpenCode usage events,
// one wake timer per tracked session, once-per-episode warnings, and keepwarm through the
// server's real POST /api/session/:id/generate endpoint. Warmth and list-price dollars are
// estimates; OpenCode exposes no client API for prompt-cache TTL or live cache state.

const engine = require("./engine");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_TRACKED = 32;
const DISPLAY_TICK_MS = MINUTE;
const MAX_SEEN_STEPS = 256;

function keyOf(server, sessionId) {
  return `${server || ""}\n${sessionId}`;
}

function unwrapEventData(event) {
  const raw = event && event.data;
  if (raw && typeof raw === "object" && raw.sessionID == null && raw.data && typeof raw.data === "object") {
    return raw.data;
  }
  return raw && typeof raw === "object" ? raw : null;
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function promptTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return 0;
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  return Math.round(num(tokens.input) + num(tokens.cacheRead ?? cache.read) + num(tokens.cacheWrite ?? cache.write));
}

function totalTokens(t) {
  if (!t) return 0;
  return num(t.input) + num(t.output) + num(t.reasoning) + num(t.cacheRead) + num(t.cacheWrite);
}

function tokenFields(tokens) {
  const cache = tokens && tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  return {
    input: num(tokens && tokens.input),
    output: num(tokens && tokens.output),
    reasoning: num(tokens && tokens.reasoning),
    cacheRead: num(tokens && (tokens.cacheRead ?? cache.read)),
    cacheWrite: num(tokens && (tokens.cacheWrite ?? cache.write)),
  };
}

function create(deps) {
  const I18n = deps.I18n;
  const Sessions = deps.Sessions;
  const Server = deps.Server;
  const Toast = deps.Toast;
  const Store = deps.Store;
  const System = deps.System;
  const Composer = deps.Composer;
  const changed = deps.changed;
  const defaultTtlMs = deps.defaultTtlMs;

  const ttlStore = Store.Value("ttlMs", defaultTtlMs);
  const warnStore = Store.Value("warn", true);
  const alwaysStore = Store.Value("always", false);

  const trackers = new Map();
  let disposed = false;

  // Shared stores can be changed from another window: mirror TTL and the rolling switch here.
  if (ttlStore.Changed) {
    ttlStore.Changed.Connect(() => {
      const ttl = currentTtl();
      for (const entry of trackers.values()) {
        if (entry.tracker.ttlMs === ttl) continue;
        entry.tracker.setTtlMs(ttl);
        reschedule(entry);
      }
      changed.Fire();
    });
  }
  if (alwaysStore.Changed) {
    alwaysStore.Changed.Connect((value) => {
      const on = value === true;
      for (const entry of trackers.values()) {
        if (entry.tracker.keepwarmAlways === on) continue;
        entry.tracker.setAlwaysFlag(on);
        reschedule(entry);
      }
      changed.Fire();
    });
  }

  function now() {
    return System.Now();
  }

  function validTtl(v) {
    return typeof v === "number" && Number.isFinite(v) && v > engine.MIN_PING_MS;
  }

  function currentTtl() {
    const v = ttlStore.Get();
    return validTtl(v) ? Math.round(v) : defaultTtlMs;
  }

  function warnEnabled() {
    return warnStore.Get() !== false;
  }

  function newTracker() {
    return new engine.CacheTaxTracker({
      ttlMs: currentTtl(),
      always: alwaysStore.Get() === true,
      windowMs: engine.DEFAULT_WINDOW_MS,
    });
  }

  function cancelTimer(entry) {
    if (entry.timer != null) {
      task.cancel(entry.timer);
      entry.timer = null;
    }
  }

  function trimTrackers(keepKey) {
    if (trackers.size <= MAX_TRACKED) return;
    const routed = Sessions.Routed();
    const routedKey = routed ? keyOf(routed.serverId, routed.id) : null;
    for (const [key, entry] of trackers) {
      if (trackers.size <= MAX_TRACKED) break;
      if (key === keepKey || key === routedKey) continue;
      cancelTimer(entry);
      trackers.delete(key);
    }
  }

  function entryFor(session) {
    const server = session.serverId || "";
    const key = keyOf(server, session.id);
    let entry = trackers.get(key);
    if (!entry) {
      entry = {
        key,
        sessionId: session.id,
        server,
        tracker: newTracker(),
        seeded: false,
        lastBusy: false,
        seen: new Set(),
        timer: null,
      };
      trackers.set(key, entry);
      trimTrackers(key);
    }
    return entry;
  }

  function entryForId(sessionId, server) {
    const key = keyOf(server, sessionId);
    let entry = trackers.get(key);
    if (!entry) {
      entry = {
        key,
        sessionId,
        server: server || "",
        tracker: newTracker(),
        seeded: false,
        lastBusy: false,
        seen: new Set(),
        timer: null,
      };
      trackers.set(key, entry);
      trimTrackers(key);
    }
    return entry;
  }

  function isRoutedEntry(entry) {
    const routed = Sessions.Routed();
    return routed != null && routed.id === entry.sessionId && (routed.serverId || "") === entry.server;
  }

  function noteSeen(entry, messageId) {
    if (typeof messageId !== "string" || messageId === "") return false;
    if (entry.seen.has(messageId)) return true;
    entry.seen.add(messageId);
    if (entry.seen.size > MAX_SEEN_STEPS) {
      const first = entry.seen.values().next().value;
      entry.seen.delete(first);
    }
    return false;
  }

  function recordTotals(entry, session) {
    const u = session.usage;
    const cost = typeof session.cost === "number" && Number.isFinite(session.cost) ? session.cost : null;
    if (u && typeof u === "object") {
      entry.tracker.recordSessionTotals({ costUsd: cost, tokens: u });
    } else if (cost != null && cost > 0) {
      entry.tracker.recordSessionTotals({ costUsd: cost, tokens: null });
    }
  }

  function seedEntry(entry, session) {
    if (entry.seeded) return;
    entry.seeded = true;
    if (session.usageMessageId) noteSeen(entry, session.usageMessageId);
    const u = session.usage;
    if (u && typeof u === "object") {
      const prompt = promptTokens(u);
      const generated = num(u.output) + num(u.reasoning);
      if (prompt > 0 || generated > 0) {
        const at =
          typeof session.usageCreated === "number" && Number.isFinite(session.usageCreated) && session.usageCreated > 0
            ? session.usageCreated
            : now();
        entry.tracker.recordUsage(at, {
          model: session.usageModelId || session.modelId || null,
          ...tokenFields(u),
          contextTokens: prompt > 0 ? prompt : null,
        });
      }
    }
    recordTotals(entry, session);
    entry.lastBusy = session.busy === true;
    entry.tracker.setBusy(entry.lastBusy);
  }

  function syncSession(session) {
    if (!session || !session.id || session.parentId) return;
    const routed = Sessions.Routed();
    const routedNow = routed != null && routed.id === session.id && (routed.serverId || "") === (session.serverId || "");
    let entry = trackers.get(keyOf(session.serverId, session.id));
    if (!entry && routedNow) entry = entryFor(session);
    if (!entry) return;
    if (!entry.seeded) {
      seedEntry(entry, session);
      reschedule(entry);
    } else {
      recordTotals(entry, session);
      const busy = session.busy === true;
      const busyChanged = entry.lastBusy !== busy;
      entry.lastBusy = busy;
      entry.tracker.setBusy(busy);
      if (busyChanged) reschedule(entry);
    }
    if (routedNow) changed.Fire();
  }

  function routedEntry() {
    const session = Sessions.Routed();
    if (!session || !session.id || session.parentId) return null;
    const entry = entryFor(session);
    if (!entry.seeded) seedEntry(entry, session);
    else {
      // Totals arrive from Sessions.Changed and session.usage.updated; do not overwrite them
      // here with a possibly older snapshot read during a render or command.
      const busy = session.busy === true;
      entry.lastBusy = busy;
      entry.tracker.setBusy(busy);
    }
    return { session, entry };
  }

  function maxEveryLabel(ttlMs) {
    const max = Math.floor((ttlMs - 1) / MINUTE) * MINUTE;
    return engine.fmtDuration(Math.max(MINUTE, max));
  }

  function stateText(s, at) {
    if (s.compacted) return I18n.T("state.compacted");
    if (!s.lastUsageAt) return I18n.T("state.none");
    if (s.warmth === "cold") return I18n.T("state.cold", { ago: engine.fmtDuration(at - s.lastUsageAt) });
    if (s.warmth === "expiring") return I18n.T("state.expiring", { left: engine.fmtShort(s.remainingMs) });
    return I18n.T("state.warm", { left: engine.fmtShort(s.remainingMs) });
  }

  function keepwarmText(s, at) {
    const k = s.keepwarm;
    const always = k.always ? " " + I18n.T("keepwarm.alwaysSuffix") : "";
    if (k.armed) {
      const parts = [I18n.T("keepwarm.armed", { left: engine.fmtDuration(k.leftMs) })];
      if (s.compacted) parts.push(I18n.T("keepwarm.waitingCompaction"));
      else if (!s.lastUsageAt) parts.push(I18n.T("keepwarm.waitingTurn"));
      else if (s.warmth === "cold") parts.push(I18n.T("keepwarm.coldNow", { every: engine.fmtDuration(k.everyMs) }));
      else if (s.busy) parts.push(I18n.T("keepwarm.busy"));
      else if (k.inFlight) parts.push(I18n.T("keepwarm.inFlight"));
      else if (k.nextPingAt != null && at < k.nextPingAt) parts.push(I18n.T("keepwarm.nextPing", { left: engine.fmtDuration(k.nextPingAt - at) }));
      else parts.push(I18n.T("keepwarm.pingDue"));
      return parts.join(" · ") + always;
    }
    if (k.stoppedReason) return I18n.T("keepwarm.stopped", { reason: k.stoppedReason }) + always;
    return I18n.T("keepwarm.off", { window: engine.fmtDuration(engine.DEFAULT_WINDOW_MS) }) + always;
  }

  function reportText(entry) {
    const at = now();
    const s = entry.tracker.snapshot(at);
    const lines = [];
    lines.push(I18n.T("card.line.model", { model: s.lastModel || I18n.T("menu.modelUnknown") }));
    lines.push(I18n.T("card.line.state", { state: stateText(s, at) }));
    lines.push(I18n.T("card.line.context", { tokens: I18n.Number(s.contextTokens) }));
    lines.push(I18n.T("card.line.coldCost", { cost: engine.fmtUsd(s.coldUsd), warm: engine.fmtUsd(s.warmUsd) }));
    lines.push(I18n.T("card.line.keepwarm", { keepwarm: keepwarmText(s, at) }));
    if (s.breakEvenPings != null) {
      lines.push(
        I18n.T("card.line.breakEven", {
          pings: s.breakEvenPings,
          idle: engine.fmtDuration(s.breakEvenPings * s.keepwarm.everyMs),
          every: engine.fmtDuration(s.keepwarm.everyMs),
        }),
      );
    }
    lines.push(
      I18n.T("card.line.observed", {
        steps: s.steps,
        tokens: engine.fmtTok(totalTokens(s.totals)),
        cost: engine.fmtUsd(s.estimatedCostUsd),
        reported: engine.fmtUsd(s.reportedCostUsd),
      }),
    );
    lines.push(I18n.T("card.line.coldWrites", { count: s.missCount, cost: engine.fmtUsd(s.missUsd) }));
    if (s.sessionTotals) {
      lines.push(
        I18n.T("card.line.sessionTotals", {
          cost: engine.fmtUsd(s.sessionTotals.costUsd),
          tokens: engine.fmtTok(totalTokens(s.sessionTotals)),
        }),
      );
    }
    lines.push(I18n.T("menu.note"));
    return lines.join("\n");
  }

  function canWrite() {
    try {
      return Server.IsLive() === true && Server.CanWrite() === true;
    } catch (err) {
      return false;
    }
  }

  function canQuickKeepwarm(session) {
    return session != null && canWrite();
  }

  function canManualPing(session, entry) {
    if (!session) return false;
    if (!canWrite()) return false;
    const k = entry.tracker.keepwarm;
    if (!k.armed || k.inFlight || entry.tracker.busy) return false;
    const w = entry.tracker.warmth(now());
    if (w !== "warm" && w !== "expiring") return false;
    return now() < Math.min(k.deadline, entry.tracker.expiresAt());
  }

  // Whether an auto-armed window can actually ping at all. Busy sessions are fine here: the
  // ping is held until the turn ends, not dropped.
  function autoArmFeasible(session, entry) {
    if (!session) return false;
    if (!canWrite()) return false;
    if (entry.tracker.context <= 0) return false;
    const w = entry.tracker.warmth(now());
    return w === "warm" || w === "expiring";
  }

  function pingPossible(session, entry) {
    const k = entry.tracker.keepwarm;
    if (entry.tracker.pingInFlight) return { ok: false, reason: "inFlight" };
    if (!k.armed) return { ok: false, reason: "armedOff" };
    if (entry.tracker.busy) return { ok: false, reason: "busy" };
    if (!session) return { ok: false, reason: "noSession" };
    if (!canWrite()) return { ok: false, reason: "readonly" };
    const w = entry.tracker.warmth(now());
    if (w === "cold") return { ok: false, reason: "cold" };
    if (w === "unknown" || entry.tracker.context <= 0) return { ok: false, reason: "noContext" };
    if (now() >= Math.min(k.deadline, entry.tracker.expiresAt())) return { ok: false, reason: "cold" };
    return { ok: true };
  }

  function copyText(text) {
    System.CopyText(text);
    Toast.Info(I18n.T("toast.card.copied"));
  }

  function armAndAnnounce(entry, windowMs, everyMs) {
    const at = now();
    const r = entry.tracker.arm(at, { windowMs, everyMs });
    if (!r.ok) {
      if (r.reason === "every") {
        Toast.Info(I18n.T("toast.keepwarm.badEvery", { max: maxEveryLabel(entry.tracker.ttlMs), ttl: engine.fmtDuration(entry.tracker.ttlMs) }));
      } else {
        Toast.Info(I18n.T("toast.keepwarm.badWindow"));
      }
      return r;
    }
    changed.Fire();
    reschedule(entry);
    const cold = entry.tracker.warmth(now()) === "cold";
    const every = engine.fmtDuration(entry.tracker.keepwarmEvery);
    let text = cold
      ? I18n.T("toast.keepwarm.cold", { window: engine.fmtDuration(windowMs), every })
      : I18n.T("toast.keepwarm.on", { window: engine.fmtDuration(windowMs), every });
    const defaultEvery = engine.defaultPingEvery(entry.tracker.ttlMs);
    if (entry.tracker.keepwarmAlways && (windowMs < engine.DEFAULT_WINDOW_MS || everyMs !== defaultEvery)) {
      text += " " + I18n.T("toast.keepwarm.rolls", { window: engine.fmtDuration(engine.DEFAULT_WINDOW_MS), every: engine.fmtDuration(defaultEvery) });
    }
    Toast.Info(text);
    return r;
  }

  function keepwarmFor(entry, windowMs) {
    return armAndAnnounce(entry, windowMs, engine.defaultPingEvery(entry.tracker.ttlMs));
  }

  function alwaysFor(entry) {
    alwaysStore.Set(true);
    const r = entry.tracker.setAlways(true, now());
    if (!r.ok) {
      Toast.Info(I18n.T("toast.keepwarm.badWindow"));
      return r;
    }
    changed.Fire();
    reschedule(entry);
    let text = I18n.T("toast.keepwarm.always", { window: engine.fmtDuration(engine.DEFAULT_WINDOW_MS) });
    if (entry.tracker.warmth(now()) === "cold") {
      text += " " + I18n.T("toast.keepwarm.coldTail", { every: engine.fmtDuration(entry.tracker.keepwarmEvery) });
    }
    Toast.Info(text);
    return r;
  }

  function stopEntry(entry) {
    const wasAlways = entry.tracker.keepwarmAlways || alwaysStore.Get() === true;
    entry.tracker.disarm({ forgetAlways: true });
    alwaysStore.Set(false);
    changed.Fire();
    reschedule(entry);
    Toast.Info(I18n.T(wasAlways ? "toast.keepwarm.alwaysOff" : "toast.keepwarm.off"));
  }

  function handlePingOutcome(entry, outcome, opts) {
    if (!outcome || !outcome.accepted) return;
    if (outcome.stopped) {
      if (warnEnabled() && (opts.manual || isRoutedEntry(entry))) {
        Toast.Show({
          title: I18n.T("toast.keepwarm.stoppedTitle"),
          description: I18n.T("toast.keepwarm.stoppedBody", { reason: outcome.reason || "" }),
          icon: "cache-tax",
          duration: 10,
        });
      }
      return;
    }
    if (opts.manual && outcome.warm && warnEnabled()) {
      const last = entry.tracker.keepwarm.lastPing;
      Toast.Success(
        I18n.T("toast.keepwarm.pingWarmTitle"),
        I18n.T("toast.keepwarm.pingWarm", {
          read: engine.fmtTok(last ? last.read : 0),
          cost: engine.fmtUsd(last ? last.usd : null),
        }),
      );
    }
  }

  async function pingSession(entry, opts) {
    const manual = opts && opts.manual === true;
    const notify = opts && opts.notify === true;
    const at = now();
    const session = Sessions.Get(entry.sessionId, entry.server) || null;
    if (entry.tracker.pingInFlight) {
      if (notify) Toast.Info(I18n.T("toast.keepwarm.pingUnavailable", { reason: I18n.T("reason.inFlight") }));
      return false;
    }
    const possible = pingPossible(session, entry);
    if (!possible.ok) {
      const reason = I18n.T("reason." + possible.reason);
      if (manual) {
        if (notify) Toast.Info(I18n.T("toast.keepwarm.pingUnavailable", { reason }));
      } else if (possible.reason === "busy") {
        entry.tracker.setBusy(true);
        reschedule(entry);
      } else if (entry.tracker.keepwarmArmed) {
        entry.tracker.stopKeepwarm(reason);
        changed.Fire();
        reschedule(entry);
      }
      return false;
    }
    const token = entry.tracker.beginPing(at, { force: manual });
    if (token == null) {
      if (notify) Toast.Info(I18n.T("toast.keepwarm.pingUnavailable", { reason: I18n.T("reason.cold") }));
      return false;
    }
    changed.Fire();
    if (notify) Toast.Info(I18n.T("toast.keepwarm.pingSent"));
    const reqOpts = { timeout: 120 };
    if (entry.server) reqOpts.server = entry.server;
    if (session && session.directory) reqOpts.directory = session.directory;
    let res;
    try {
      res = await Server.RequestAsync(
        "POST",
        `/api/session/${Server.EncodeUri(entry.sessionId)}/generate`,
        { prompt: engine.PING_PROMPT },
        reqOpts,
      );
    } catch (err) {
      res = { ok: false, status: 0, error: String(err), json: null };
    }
    // The session may have been deleted or the plugin disposed while the ping was out.
    if (disposed || trackers.get(entry.key) !== entry) return false;
    const doneAt = now();
    if (res && res.ok) {
      const json = res.json && typeof res.json === "object" ? res.json : {};
      const payload = json.data && typeof json.data === "object" && (json.data.tokens != null || json.data.text != null) ? json.data : json;
      const tokens = payload && payload.tokens && typeof payload.tokens === "object" ? payload.tokens : {};
      const cost = payload && typeof payload.cost === "number" && Number.isFinite(payload.cost) ? payload.cost : null;
      const outcome = entry.tracker.recordPingResult(doneAt, token, { ok: true, usage: { ...tokenFields(tokens), costUsd: cost } });
      handlePingOutcome(entry, outcome, { manual });
    } else {
      const error = res && res.error ? String(res.error) : res && res.status ? `HTTP ${res.status}` : I18n.T("reason.noServer");
      const outcome = entry.tracker.recordPingResult(doneAt, token, { ok: false, error });
      handlePingOutcome(entry, outcome, { manual });
    }
    changed.Fire();
    reschedule(entry);
    return true;
  }

  function showExpiringToast(entry, ev) {
    const session = Sessions.Get(entry.sessionId, entry.server) || null;
    const spec = {
      title: I18n.T("toast.expiring.title"),
      description: I18n.T("toast.expiring.body", {
        left: engine.fmtShort(ev.remainingMs),
        ttl: engine.fmtDuration(entry.tracker.ttlMs),
        tokens: engine.fmtTok(ev.contextTokens),
        cost: engine.fmtUsd(ev.coldUsd),
        warm: engine.fmtUsd(ev.warmUsd),
      }),
      icon: "cache-tax",
      duration: 10,
    };
    if (canQuickKeepwarm(session)) {
      spec.actions = [{ label: I18n.T("menu.action.keep1h"), run: () => keepwarmFor(entry, HOUR) }];
    }
    Toast.Show(spec);
  }

  function handleEvents(entry, events, at) {
    for (const ev of events) {
      if (ev.type === "ping-due") {
        pingSession(entry, { manual: false, notify: false }).catch((err) => {
          console.error("[cache-tax] ping failed", err);
        });
      } else if (ev.type === "expiring") {
        if (warnEnabled() && isRoutedEntry(entry)) showExpiringToast(entry, ev);
      }
    }
  }

  function reschedule(entry) {
    if (disposed) return;
    cancelTimer(entry);
    const at = now();
    const events = entry.tracker.tick(at);
    if (events.length > 0) handleEvents(entry, events, at);
    if (disposed) return;
    let wake = entry.tracker.nextWakeAt(at);
    const routed = isRoutedEntry(entry);
    if (routed) {
      const s = entry.tracker.snapshot(at);
      // The pill shows the warmth countdown, so refresh it at most once a minute while the
      // estimate is warm or expiring. Ping/deadline/expiry wakes come from nextWakeAt.
      if (s.warmth === "warm" || s.warmth === "expiring") {
        const tickAt = at + DISPLAY_TICK_MS;
        if (wake == null || tickAt < wake) wake = tickAt;
      }
    }
    if (wake != null) {
      const delay = Math.max(0.001, (wake - at) / 1000);
      entry.timer = task.delay(delay, () => {
        entry.timer = null;
        reschedule(entry);
      });
    }
    if (routed) changed.Fire();
  }

  function onStepEvent(event) {
    const data = unwrapEventData(event);
    if (!data || typeof data.sessionID !== "string") return;
    const sid = data.sessionID;
    const server = event.server || event.serverId || "";
    const session = Sessions.Get(sid, server) || null;
    if (session && session.parentId) return;
    const entry = session ? entryFor(session) : entryForId(sid, server);
    if (session && !entry.seeded) entry.seeded = true;
    if (session) {
      const busy = session.busy === true;
      entry.lastBusy = busy;
      entry.tracker.setBusy(busy);
    }
    if (noteSeen(entry, data.assistantMessageID)) return;
    const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : null;
    if (!tokens) return;
    const at = now();
    const model = (session && (session.usageModelId || session.modelId)) || entry.tracker.model;
    const fields = tokenFields(tokens);
    const prompt = promptTokens(tokens);
    const result = entry.tracker.recordUsage(at, {
      model,
      ...fields,
      costUsd: typeof data.cost === "number" && Number.isFinite(data.cost) ? data.cost : null,
      contextTokens: prompt > 0 ? prompt : null,
    });
    if (result.autoArmed && !autoArmFeasible(session, entry)) {
      entry.tracker.disarm();
      result.autoArmed = false;
    }
    if (result.miss && warnEnabled() && isRoutedEntry(entry)) {
      const holdMs = entry.tracker.keepwarmAlways ? engine.DEFAULT_WINDOW_MS : engine.AUTO_WARM_MS;
      const body = result.autoArmed
        ? I18n.T("toast.coldWrite.bodyKept", {
            tokens: engine.fmtTok(result.miss.tokens),
            cost: engine.fmtUsd(result.miss.usd),
            window: engine.fmtDuration(holdMs),
          })
        : I18n.T("toast.coldWrite.body", {
            tokens: engine.fmtTok(result.miss.tokens),
            cost: engine.fmtUsd(result.miss.usd),
          });
      Toast.Show({ title: I18n.T("toast.coldWrite.title"), description: body, icon: "cache-tax", duration: 10 });
    }
    changed.Fire();
    reschedule(entry);
  }

  function onUsageUpdated(event) {
    const data = unwrapEventData(event);
    if (!data || typeof data.sessionID !== "string") return;
    const sid = data.sessionID;
    const server = event.server || event.serverId || "";
    const session = Sessions.Get(sid, server) || null;
    if (session && session.parentId) return;
    const entry = trackers.get(keyOf(server, sid));
    if (!entry) return;
    entry.tracker.recordSessionTotals({
      costUsd: typeof data.cost === "number" && Number.isFinite(data.cost) ? data.cost : null,
      tokens: data.tokens && typeof data.tokens === "object" ? data.tokens : null,
    });
    if (isRoutedEntry(entry)) changed.Fire();
  }

  function onCompactionEnded(event) {
    const data = unwrapEventData(event);
    if (!data || typeof data.sessionID !== "string") return;
    const sid = data.sessionID;
    const server = event.server || event.serverId || "";
    const session = Sessions.Get(sid, server) || null;
    if (session && session.parentId) return;
    const routed = Sessions.Routed();
    let entry = trackers.get(keyOf(server, sid));
    if (!entry && routed && routed.id === sid && (routed.serverId || "") === server) entry = entryFor(routed);
    if (!entry) return;
    entry.tracker.noteCompaction();
    changed.Fire();
    reschedule(entry);
  }

  function onExecutionEnd(event) {
    const data = unwrapEventData(event);
    if (!data || typeof data.sessionID !== "string") return;
    const session = Sessions.Get(data.sessionID, event.server || event.serverId || "") || null;
    if (session) syncSession(session);
    const entry = trackers.get(keyOf(event.server || event.serverId || "", data.sessionID));
    if (entry) reschedule(entry);
  }

  function onSessionDeleted(event) {
    const data = unwrapEventData(event);
    if (!data || typeof data.sessionID !== "string") return;
    const sid = data.sessionID;
    const server = event.server || event.serverId || "";
    const exact = trackers.get(keyOf(server, sid));
    if (exact) {
      cancelTimer(exact);
      trackers.delete(exact.key);
    } else {
      const suffix = `\n${sid}`;
      for (const [key, entry] of trackers) {
        if (!key.endsWith(suffix)) continue;
        cancelTimer(entry);
        trackers.delete(key);
      }
    }
    changed.Fire();
  }

  function onSubmitted(event) {
    if (!warnEnabled()) return;
    const routed = routedEntry();
    if (!routed) return;
    if (event && typeof event.sessionId === "string" && event.sessionId !== routed.session.id) return;
    const warning = routed.entry.tracker.beforeSend(now());
    if (!warning) return;
    const spec = {
      title: I18n.T("toast.coldSend.title"),
      description: I18n.T("toast.coldSend.body", {
        coldFor: engine.fmtDuration(warning.coldForMs),
        ttl: engine.fmtDuration(warning.ttlMs),
        tokens: engine.fmtTok(warning.tokens),
        cost: engine.fmtUsd(warning.coldUsd),
        warm: engine.fmtUsd(warning.warmUsd),
      }),
      icon: "cache-tax",
      duration: 12,
    };
    if (canQuickKeepwarm(routed.session)) {
      spec.actions = [{ label: I18n.T("menu.action.keep1h"), run: () => keepwarmFor(routed.entry, HOUR) }];
    }
    Toast.Show(spec);
    changed.Fire();
  }

  function showCardToast(entry, session) {
    const text = reportText(entry);
    const actions = [];
    if (canQuickKeepwarm(session)) {
      actions.push({ label: I18n.T("menu.action.keep1h"), run: () => keepwarmFor(entry, HOUR) });
    }
    actions.push({ label: I18n.T("menu.action.copy"), run: () => copyText(text) });
    Toast.Show({
      title: I18n.T("toast.card.title"),
      description: text,
      icon: "cache-tax",
      duration: 14,
      actions,
    });
  }

  function cacheTaxCommand(input) {
    const words = String(input == null ? "" : input)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const first = words[0];
    if (first === "ttl") {
      const parsed = engine.parseDuration(words[1] == null ? "" : words[1]);
      if (parsed == null || parsed <= engine.MIN_PING_MS) {
        Toast.Info(I18n.T("toast.ttl.bad"));
        return null;
      }
      ttlStore.Set(parsed);
      for (const entry of trackers.values()) {
        entry.tracker.setTtlMs(parsed);
        reschedule(entry);
      }
      changed.Fire();
      Toast.Info(I18n.T("toast.ttl.set", { ttl: engine.fmtDuration(parsed) }));
      return null;
    }
    if (first === "warn") {
      if (words[1] === "on" || words[1] === "off") {
        const on = words[1] === "on";
        warnStore.Set(on);
        Toast.Info(I18n.T(on ? "toast.warn.on" : "toast.warn.off"));
      } else {
        Toast.Info(I18n.T("toast.warn.usage"));
      }
      return null;
    }
    if (first === "copy") {
      const routed = routedEntry();
      if (!routed) Toast.Info(I18n.T("toast.noSession"));
      else copyText(reportText(routed.entry));
      return null;
    }
    const routed = routedEntry();
    if (!routed) {
      Toast.Info(I18n.T("toast.noSession"));
      return null;
    }
    showCardToast(routed.entry, routed.session);
    return null;
  }

  function keepwarmCommand(input) {
    const words = String(input == null ? "" : input)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const routed = routedEntry();
    if (!routed) {
      Toast.Info(I18n.T("toast.noSession"));
      return null;
    }
    const entry = routed.entry;
    const first = words[0];
    if (first === "off") {
      stopEntry(entry);
      return null;
    }
    if (first === "status") {
      showCardToast(entry, routed.session);
      return null;
    }
    if (first === "ping") {
      pingSession(entry, { manual: true, notify: true }).catch((err) => {
        console.error("[cache-tax] ping failed", err);
      });
      return null;
    }
    if (first === "always") {
      alwaysFor(entry);
      return null;
    }
    let windowMs = engine.DEFAULT_WINDOW_MS;
    if (first && first !== "on") {
      const parsed = engine.parseDuration(first);
      if (parsed == null || parsed <= 0) {
        Toast.Info(I18n.T("toast.keepwarm.badWindow"));
        return null;
      }
      windowMs = parsed;
    }
    let everyMs = engine.defaultPingEvery(entry.tracker.ttlMs);
    if (words[1] === "every") {
      const period = engine.parseDuration(words[2] == null ? "" : words[2]);
      if (period == null || period < engine.MIN_PING_MS || period >= entry.tracker.ttlMs) {
        Toast.Info(I18n.T("toast.keepwarm.badEvery", { max: maxEveryLabel(entry.tracker.ttlMs), ttl: engine.fmtDuration(entry.tracker.ttlMs) }));
        return null;
      }
      everyMs = period;
    }
    armAndAnnounce(entry, windowMs, everyMs);
    return null;
  }

  function menuView(sessionId) {
    const routed = routedEntry();
    if (!routed || routed.session.id !== sessionId) return null;
    const { session, entry } = routed;
    const at = now();
    const s = entry.tracker.snapshot(at);
    const rows = [];
    rows.push({ key: "state", label: I18n.T("menu.state"), value: stateText(s, at) });
    rows.push({ key: "model", label: I18n.T("menu.model"), value: s.lastModel || I18n.T("menu.modelUnknown") });
    rows.push({ key: "context", label: I18n.T("menu.context"), value: I18n.Number(s.contextTokens) });
    rows.push({
      key: "cold",
      label: I18n.T("menu.coldCost"),
      value:
        s.coldUsd == null
          ? I18n.T("menu.none")
          : s.warmUsd == null
            ? I18n.T("menu.value.coldCostOnly", { cost: engine.fmtUsd(s.coldUsd) })
            : I18n.T("menu.value.coldCost", { cost: engine.fmtUsd(s.coldUsd), warm: engine.fmtUsd(s.warmUsd) }),
    });
    rows.push({ key: "keepwarm", label: I18n.T("menu.keepwarm"), value: keepwarmText(s, at) });
    rows.push({
      key: "nextPing",
      label: I18n.T("menu.nextPing"),
      value: s.keepwarm.inFlight
        ? I18n.T("menu.value.inFlight")
        : s.keepwarm.armed && s.keepwarm.nextPingAt != null
          ? engine.fmtShort(Math.max(0, s.keepwarm.nextPingAt - at))
          : I18n.T("menu.none"),
    });
    rows.push({
      key: "lastPing",
      label: I18n.T("menu.lastPing"),
      value: s.keepwarm.lastPing
        ? I18n.T("menu.value.lastPing", {
            read: engine.fmtTok(s.keepwarm.lastPing.read),
            write: engine.fmtTok(s.keepwarm.lastPing.write),
            cost: engine.fmtUsd(s.keepwarm.lastPing.usd),
          })
        : I18n.T("menu.none"),
    });
    if (s.breakEvenPings != null) {
      rows.push({
        key: "breakEven",
        label: I18n.T("menu.breakEven"),
        value: I18n.T("menu.value.pings", {
          pings: s.breakEvenPings,
          idle: engine.fmtDuration(s.breakEvenPings * s.keepwarm.everyMs),
          every: engine.fmtDuration(s.keepwarm.everyMs),
        }),
      });
    }
    if (s.sessionTotals) {
      rows.push({
        key: "session",
        label: I18n.T("menu.session"),
        value: I18n.T("menu.value.session", {
          cost: engine.fmtUsd(s.sessionTotals.costUsd),
          tokens: engine.fmtTok(totalTokens(s.sessionTotals)),
        }),
      });
    }
    rows.push({
      key: "observed",
      label: I18n.T("menu.observed"),
      value: I18n.T("menu.value.observed", {
        steps: s.steps,
        tokens: engine.fmtTok(totalTokens(s.totals)),
        cost: engine.fmtUsd(s.reportedCostUsd > 0 ? s.reportedCostUsd : s.estimatedCostUsd),
      }),
    });
    rows.push({
      key: "coldWrites",
      label: I18n.T("menu.coldWrites"),
      value: I18n.T("menu.value.coldWrites", { count: s.missCount, cost: engine.fmtUsd(s.missUsd) }),
    });
    return {
      rows,
      note: I18n.T("menu.note"),
      title: I18n.T("menu.title"),
      badge: I18n.T("menu.badge.estimated"),
      canPingNow: canManualPing(session, entry),
      armed: s.keepwarm.armed,
      always: s.keepwarm.always,
      stopped: s.keepwarm.stoppedReason != null,
    };
  }

  function actionFor(sessionId, server, action) {
    const entry = trackers.get(keyOf(server, sessionId));
    if (!entry) return;
    if (action === "keep1h") keepwarmFor(entry, HOUR);
    else if (action === "keep6h") keepwarmFor(entry, engine.DEFAULT_WINDOW_MS);
    else if (action === "always") alwaysFor(entry);
    else if (action === "stop") stopEntry(entry);
    else if (action === "ping") {
      pingSession(entry, { manual: true, notify: true }).catch((err) => {
        console.error("[cache-tax] ping failed", err);
      });
    } else if (action === "copy") copyText(reportText(entry));
  }

  function pillState(sessionId) {
    const routed = routedEntry();
    if (!routed || routed.session.id !== sessionId) return null;
    const entry = routed.entry;
    const at = now();
    const s = entry.tracker.snapshot(at);
    const active = s.lastUsageAt > 0 || s.keepwarm.armed || s.keepwarm.stoppedReason != null || s.compacted;
    if (!active) return null;
    let label;
    let tone;
    if (s.warmth === "warm") {
      label = I18n.T("pill.warm", { left: engine.fmtShort(s.remainingMs) });
      tone = "success";
    } else if (s.warmth === "expiring") {
      label = I18n.T("pill.expiring", { left: engine.fmtShort(s.remainingMs) });
      tone = "warning";
    } else if (s.warmth === "cold") {
      label = s.coldUsd == null ? I18n.T("pill.coldNoCost") : I18n.T("pill.cold", { cost: engine.fmtUsd(s.coldUsd) });
      tone = "danger";
    } else {
      label = I18n.T("pill.unknown");
    }
    const view = { label, icon: "cache-tax", title: I18n.T("pill.title", { state: stateText(s, at) }) };
    if (tone) view.tone = tone;
    return view;
  }

  function dispose() {
    disposed = true;
    for (const entry of trackers.values()) cancelTimer(entry);
    trackers.clear();
  }

  // Wire signals. Server.OnEvent with server "*" covers every connected server; handlers
  // filter subagent sessions and unknown sessions.
  Sessions.Changed.Connect((session) => syncSession(session));
  Sessions.RoutedChanged.Connect((session) => {
    if (session) syncSession(session);
    changed.Fire();
  });
  if (Composer && Composer.Submitted) Composer.Submitted.Connect((event) => onSubmitted(event));
  Server.OnEvent("session.step.ended", { server: "*" }).Connect((event) => onStepEvent(event));
  Server.OnEvent("session.step.failed", { server: "*" }).Connect((event) => onStepEvent(event));
  Server.OnEvent("session.usage.updated", { server: "*" }).Connect((event) => onUsageUpdated(event));
  Server.OnEvent("session.compaction.ended", { server: "*" }).Connect((event) => onCompactionEnded(event));
  Server.OnEvent("session.execution.succeeded", { server: "*" }).Connect((event) => onExecutionEnd(event));
  Server.OnEvent("session.execution.failed", { server: "*" }).Connect((event) => onExecutionEnd(event));
  Server.OnEvent("session.execution.interrupted", { server: "*" }).Connect((event) => onExecutionEnd(event));
  Server.OnEvent("session.deleted", { server: "*" }).Connect((event) => onSessionDeleted(event));
  if (deps.ctx && deps.ctx.Disposing) deps.ctx.Disposing.Connect(() => dispose());

  const initial = Sessions.Routed();
  if (initial) syncSession(initial);

  return {
    pillState,
    menuView,
    actionFor,
    cacheTaxCommand,
    keepwarmCommand,
    reportText: (sessionId) => {
      const routed = routedEntry();
      return routed && routed.session.id === sessionId ? reportText(routed.entry) : "";
    },
    dispose,
    trackerFor: (sessionId) => {
      const routed = Sessions.Routed();
      if (!routed || routed.id !== sessionId) return null;
      const entry = trackers.get(keyOf(routed.serverId, routed.id));
      return entry ? entry.tracker : null;
    },
  };
}

module.exports = { create };

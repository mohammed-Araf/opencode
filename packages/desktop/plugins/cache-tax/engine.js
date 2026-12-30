// Pure Cache Tax estimation model for the desktop plugin (CommonJS port of
// packages/panda-mod-cache-tax/src/{format,pricing,tracker}.ts). Built-in plugin modules can only
// require files inside their own folder, so this file mirrors the TypeScript module; the parity
// test in packages/panda-mod-cache-tax/test/desktop-plugin-engine.test.ts keeps them in step.
//
// What is real: token counts and costs from OpenCode usage events, timestamps, and keep-alive
// replies from POST /api/session/:id/generate. What is estimated: warmth, remaining lifetime
// and list-price dollars (OpenCode exposes no prompt-cache TTL API to clients).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ── format ───────────────────────────────────────────────────────────────────

function parseDuration(text) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(String(text == null ? "" : text).trim());
  if (!m || (m[1] === undefined && m[2] === undefined)) return null;
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * MINUTE;
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / MINUTE));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

function fmtShort(ms) {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  if (total >= 3600) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return m > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${h}h`;
  }
  if (total >= 60) return `${Math.floor(total / 60)}m`;
  return `${total}s`;
}

function fmtUsd(usd) {
  return usd == null || !Number.isFinite(usd) ? "n/a" : "$" + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2));
}

function fmtTok(n) {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? Math.round(n / 1000) + "k" : String(Math.round(n));
}

// ── pricing (ported from Cache Tax 2.3.1, list prices October 2026) ───────────

const LONG_PROMPT_TOKENS = 100_000;

const PRICES = [
  ["fable-5-1", 0.25, 20, 50],
  ["mythos-5-1", 0.25, 20, 50],
  ["fable-5", 1, 20, 50],
  ["mythos-5", 1, 20, 50],
  ["opus-5-5", 0.2, 8, 20],
  ["opus-5", 0.5, 10, 25],
  [/opus-4(?:-[01])?(?:$|[^-\d]|-20\d{6})/, 1.5, 30, 75],
  ["opus-4", 0.5, 10, 25],
  ["sonnet-5-5", 0.1, 4, 10],
  ["sonnet-5", 0.2, 4, 10],
  ["sonnet", 0.3, 6, 15],
  ["haiku-5-5", 0.01, 0.2, 0.5],
  ["3-5-haiku", 0.08, 1.6, 4],
  ["haiku-3-5", 0.08, 1.6, 4],
  ["haiku", 0.1, 2, 5],
];

const LONG_PRICES = [["haiku-5-5", 0.05, 1, 2.5]];

function nonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function priceOf(model, promptTokens) {
  const m = String(model == null ? "" : model)
    .toLowerCase()
    .replace(/[\s.]+/g, "-");
  if (promptTokens > LONG_PROMPT_TOKENS) {
    for (const [family, read, write, output] of LONG_PRICES) if (m.includes(family)) return [read, write, output];
  }
  for (const [family, read, write, output] of PRICES) {
    if (typeof family === "string" ? m.includes(family) : family.test(m)) return [read, write, output];
  }
  return null;
}

function coldWriteUsd(model, tokens) {
  const price = priceOf(model, tokens);
  return price ? (nonNeg(tokens) * price[1]) / 1e6 : null;
}

function warmTurnUsd(model, tokens) {
  const price = priceOf(model, tokens);
  return price ? (nonNeg(tokens) * price[0]) / 1e6 : null;
}

function estimateUsageUsd(usage, price) {
  const u = usage || {};
  const cache = u.cache && typeof u.cache === "object" ? u.cache : {};
  const input = nonNeg(u.input);
  const output = nonNeg(u.output) + nonNeg(u.reasoning);
  const cacheRead = nonNeg(u.cacheRead ?? cache.read);
  const cacheWrite = nonNeg(u.cacheWrite ?? cache.write);
  return (cacheRead * price[0] + cacheWrite * price[1] + input * (price[1] / 2) + output * price[2]) / 1e6;
}

function pingUsd(usage, price) {
  return estimateUsageUsd(usage, price);
}

function breakEvenPings(model, contextTokens) {
  const price = priceOf(model, contextTokens);
  if (!price || contextTokens <= 0) return null;
  return Math.floor(price[1] / price[0]);
}

// ── tracker ───────────────────────────────────────────────────────────────────

const DEFAULT_TTL_MS = 5 * MINUTE;
const DEFAULT_WINDOW_MS = 6 * HOUR;
const AUTO_WARM_MS = 3 * HOUR;
const BIG_TOKENS = 50_000;
const MIN_PING_MS = MINUTE;
const PING_FRACTION = 5 / 6;
const PING_PROMPT = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

function defaultPingEvery(ttlMs) {
  return Math.max(MIN_PING_MS, Math.floor(ttlMs * PING_FRACTION));
}

function defaultExpiringLead(ttlMs) {
  return Math.max(10_000, Math.min(MINUTE, Math.floor(ttlMs / 5)));
}

function nonNegInt(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function normalizeUsage(raw) {
  const source = raw != null && typeof raw === "object" ? raw : {};
  const cache = source.cache != null && typeof source.cache === "object" ? source.cache : undefined;
  return {
    input: nonNegInt(source.input),
    output: nonNegInt(source.output),
    reasoning: nonNegInt(source.reasoning),
    cacheRead: nonNegInt(source.cacheRead ?? (cache ? cache.read : undefined)),
    cacheWrite: nonNegInt(source.cacheWrite ?? (cache ? cache.write : undefined)),
  };
}

function costOf(raw) {
  const v = raw && typeof raw === "object" ? (raw.costUsd ?? raw.cost) : undefined;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function addUsage(into, u) {
  into.input += u.input;
  into.output += u.output;
  into.reasoning += u.reasoning;
  into.cacheRead += u.cacheRead;
  into.cacheWrite += u.cacheWrite;
}

class CacheTaxTracker {
  constructor(options) {
    const opts = options || {};
    const ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= MIN_PING_MS) throw new RangeError(`ttlMs must be greater than ${MIN_PING_MS}ms`);
    this._ttlMs = Math.round(ttl);
    this.customLead = opts.expiringLeadMs;
    this._expiringLeadMs = this.leadFor(this._ttlMs);
    this.bigTokens = opts.bigTokens ?? BIG_TOKENS;
    this.windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    if (!Number.isFinite(this.windowMs) || this.windowMs <= 0) throw new RangeError("windowMs must be positive");
    this.autoWarmMs = opts.autoWarmMs ?? AUTO_WARM_MS;
    if (!Number.isFinite(this.autoWarmMs) || this.autoWarmMs < 0) throw new RangeError("autoWarmMs must be non-negative");
    this.autoWarmOnMiss = opts.autoWarmOnMiss ?? true;
    const every = opts.pingEveryMs ?? defaultPingEvery(this._ttlMs);
    if (!this.validEvery(every)) throw new RangeError("pingEveryMs must be at least 60s and shorter than the TTL");
    this.pingEveryMs = Math.round(every);
    this.lastUsageAt = 0;
    this.lastModel = null;
    this.contextTokens = 0;
    this.compacted = false;
    this.busy = false;
    this.totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    this.steps = 0;
    this.pingCount = 0;
    this.estimatedCostUsd = 0;
    this.reportedCostUsd = 0;
    this.unpricedSteps = 0;
    this.misses = [];
    this.sessionTotals = null;
    this.expiringWarned = false;
    this.coldNotified = false;
    this.coldSendWarned = false;
    this.keepwarm = {
      armed: false,
      deadline: 0,
      everyMs: this.pingEveryMs,
      always: opts.always === true,
      stoppedReason: null,
      inFlight: false,
      inFlightSince: 0,
      gen: 0,
      lastPing: null,
    };
  }

  leadFor(ttlMs) {
    const raw = this.customLead ?? defaultExpiringLead(ttlMs);
    return Math.max(0, Math.min(Math.round(raw), ttlMs - 1000));
  }

  validEvery(ms) {
    return Number.isFinite(ms) && ms >= MIN_PING_MS && ms < this._ttlMs;
  }

  get ttlMs() {
    return this._ttlMs;
  }

  get expiringLeadMs() {
    return this._expiringLeadMs;
  }

  setTtlMs(ttlMs) {
    if (!Number.isFinite(ttlMs) || ttlMs <= MIN_PING_MS) return false;
    this._ttlMs = Math.round(ttlMs);
    this._expiringLeadMs = this.leadFor(this._ttlMs);
    this.pingEveryMs = defaultPingEvery(this._ttlMs);
    this.keepwarm.everyMs = this.pingEveryMs;
    this.expiringWarned = false;
    this.coldNotified = false;
    this.coldSendWarned = false;
    return true;
  }

  get lastUsageAtMs() {
    return this.lastUsageAt;
  }

  get model() {
    return this.lastModel;
  }

  get context() {
    return this.contextTokens;
  }

  get isCompacted() {
    return this.compacted;
  }

  get keepwarmArmed() {
    return this.keepwarm.armed;
  }

  get keepwarmAlways() {
    return this.keepwarm.always;
  }

  get keepwarmDeadline() {
    return this.keepwarm.deadline;
  }

  get keepwarmEvery() {
    return this.keepwarm.everyMs;
  }

  get keepwarmStoppedReason() {
    return this.keepwarm.stoppedReason;
  }

  get pingInFlight() {
    return this.keepwarm.inFlight;
  }

  get stepCount() {
    return this.steps;
  }

  warmth(now) {
    if (!this.lastUsageAt || this.compacted) return "unknown";
    const remaining = this.lastUsageAt + this._ttlMs - now;
    if (remaining <= 0) return "cold";
    if (remaining <= this._expiringLeadMs) return "expiring";
    return "warm";
  }

  remainingMs(now) {
    if (!this.lastUsageAt || this.compacted) return 0;
    return Math.max(0, Math.min(this._ttlMs, this.lastUsageAt + this._ttlMs - now));
  }

  expiresAt() {
    return this.lastUsageAt && !this.compacted ? this.lastUsageAt + this._ttlMs : 0;
  }

  coldWriteUsd() {
    return coldWriteUsd(this.lastModel, this.contextTokens);
  }

  warmTurnUsd() {
    return warmTurnUsd(this.lastModel, this.contextTokens);
  }

  breakEvenPings() {
    return breakEvenPings(this.lastModel, this.contextTokens);
  }

  setBusy(busy) {
    this.busy = busy === true;
  }

  recordUsage(at, input) {
    const before = this.warmth(at);
    const prevCtx = this.contextTokens;
    const u = normalizeUsage(input);
    const model = typeof input.model === "string" && input.model.trim() !== "" ? input.model.trim() : this.lastModel;
    const prompt = u.input + u.cacheRead + u.cacheWrite;
    const override = typeof input.contextTokens === "number" && Number.isFinite(input.contextTokens) && input.contextTokens > 0;
    const nextCtx = override ? Math.round(input.contextTokens) : prompt > 0 ? prompt : prevCtx;

    const price = priceOf(model, prompt);
    const estimated = price ? estimateUsageUsd(u, price) : null;
    const reported = costOf(input);
    addUsage(this.totals, u);
    this.steps += 1;
    if (estimated != null) this.estimatedCostUsd += estimated;
    else if (reported == null) this.unpricedSteps += 1;
    if (reported != null) this.reportedCostUsd += reported;

    const cold = before === "cold" && u.cacheWrite > 0;
    const full = prevCtx > 20_000 && u.cacheWrite >= 0.5 * prevCtx;
    let miss;
    let autoArmed = false;
    if (cold || full) {
      const writePrice = priceOf(model, prevCtx || prompt);
      const usd = writePrice ? (u.cacheWrite * writePrice[1]) / 1e6 : reported;
      miss = { at, tokens: u.cacheWrite, usd };
      this.misses.push(miss);
      if (this.autoWarmOnMiss) {
        const hold = this.keepwarm.always ? this.windowMs : this.autoWarmMs;
        if (hold > 0 && (!this.keepwarm.armed || this.keepwarm.deadline < at + hold)) {
          this.arm(at, { windowMs: hold, everyMs: this.keepwarm.everyMs });
          autoArmed = true;
        }
      }
    }

    this.contextTokens = nextCtx;
    this.lastUsageAt = at;
    if (model) this.lastModel = model;
    this.compacted = false;
    this.expiringWarned = false;
    this.coldNotified = false;
    this.coldSendWarned = false;
    this.rollAlways(at);
    return { miss, autoArmed, warmth: this.warmth(at) };
  }

  recordSessionTotals(totals) {
    if (totals == null) {
      this.sessionTotals = null;
      return;
    }
    const u = normalizeUsage(totals.tokens ?? undefined);
    this.sessionTotals = { ...u, costUsd: costOf(totals) ?? 0 };
  }

  noteCompaction() {
    this.compacted = true;
    this.lastUsageAt = 0;
    this.contextTokens = 0;
    this.expiringWarned = false;
    this.coldNotified = false;
    this.coldSendWarned = false;
    this.keepwarm.inFlight = false;
    this.keepwarm.gen += 1;
  }

  clear() {
    this.lastUsageAt = 0;
    this.lastModel = null;
    this.contextTokens = 0;
    this.compacted = false;
    this.busy = false;
    this.totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    this.steps = 0;
    this.pingCount = 0;
    this.estimatedCostUsd = 0;
    this.reportedCostUsd = 0;
    this.unpricedSteps = 0;
    this.misses = [];
    this.sessionTotals = null;
    this.expiringWarned = false;
    this.coldNotified = false;
    this.coldSendWarned = false;
    this.keepwarm = {
      armed: false,
      deadline: 0,
      everyMs: this.pingEveryMs,
      always: false,
      stoppedReason: null,
      inFlight: false,
      inFlightSince: 0,
      gen: this.keepwarm.gen + 1,
      lastPing: null,
    };
  }

  beforeSend(now) {
    if (this.warmth(now) !== "cold") return null;
    if (this.contextTokens < this.bigTokens) return null;
    if (this.coldSendWarned) return null;
    this.coldSendWarned = true;
    return {
      tokens: this.contextTokens,
      coldUsd: this.coldWriteUsd(),
      warmUsd: this.warmTurnUsd(),
      coldForMs: now - (this.lastUsageAt + this._ttlMs),
      ttlMs: this._ttlMs,
    };
  }

  arm(now, options) {
    const opts = options || {};
    const windowMs = opts.windowMs ?? this.windowMs;
    if (!Number.isFinite(windowMs) || windowMs <= 0) return { ok: false, reason: "window" };
    const everyMs = opts.everyMs ?? this.pingEveryMs;
    if (!this.validEvery(everyMs)) return { ok: false, reason: "every" };
    if (opts.always === true) this.keepwarm.always = true;
    if (opts.always === false) this.keepwarm.always = false;
    this.keepwarm.everyMs = Math.round(everyMs);
    this.keepwarm.deadline = now + Math.round(windowMs);
    this.keepwarm.armed = true;
    this.keepwarm.stoppedReason = null;
    return { ok: true };
  }

  disarm(options) {
    const opts = options || {};
    this.keepwarm.armed = false;
    this.keepwarm.deadline = 0;
    this.keepwarm.everyMs = this.pingEveryMs;
    this.keepwarm.stoppedReason = null;
    this.keepwarm.inFlight = false;
    this.keepwarm.inFlightSince = 0;
    this.keepwarm.lastPing = null;
    this.keepwarm.gen += 1;
    if (opts.forgetAlways === true) this.keepwarm.always = false;
  }

  setAlwaysFlag(always) {
    this.keepwarm.always = always === true;
  }

  setAlways(always, now) {
    if (!always) {
      this.keepwarm.always = false;
      return { ok: true };
    }
    this.keepwarm.always = true;
    return this.arm(now, { windowMs: this.windowMs, everyMs: this.pingEveryMs });
  }

  stopKeepwarm(reason) {
    this.keepwarm.armed = false;
    this.keepwarm.deadline = 0;
    this.keepwarm.everyMs = this.pingEveryMs;
    this.keepwarm.stoppedReason = reason;
    this.keepwarm.inFlight = false;
    this.keepwarm.inFlightSince = 0;
    this.keepwarm.gen += 1;
  }

  rollAlways(at) {
    if (!this.keepwarm.always) return;
    this.keepwarm.armed = true;
    this.keepwarm.stoppedReason = null;
    this.keepwarm.everyMs = this.pingEveryMs;
    this.keepwarm.deadline = Math.max(this.keepwarm.deadline, at + this.windowMs);
  }

  warmEnoughToPing(now) {
    if (!this.lastUsageAt || this.compacted) return false;
    const w = this.warmth(now);
    return w === "warm" || w === "expiring";
  }

  canPing(now) {
    const k = this.keepwarm;
    if (!k.armed || k.inFlight || this.busy) return false;
    if (!this.warmEnoughToPing(now)) return false;
    if (now >= Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) return false;
    return now >= this.lastUsageAt + k.everyMs;
  }

  beginPing(now, options) {
    const opts = options || {};
    const k = this.keepwarm;
    if (!k.armed || k.inFlight || this.busy) return null;
    if (!this.warmEnoughToPing(now)) return null;
    if (now >= Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) return null;
    if (opts.force !== true && now < this.lastUsageAt + k.everyMs) return null;
    k.inFlight = true;
    k.inFlightSince = now;
    return { gen: k.gen };
  }

  recordPingResult(now, token, result) {
    const k = this.keepwarm;
    if (token == null || token.gen !== k.gen || !k.inFlight) return { accepted: false };
    k.inFlight = false;
    if (!result.ok) {
      const reason = `the ping failed: ${result.error}`;
      this.stopKeepwarm(reason);
      return { accepted: true, warm: false, stopped: true, reason };
    }
    const raw = result.usage ?? null;
    const u = normalizeUsage(raw);
    const price = priceOf(this.lastModel, u.input + u.cacheRead + u.cacheWrite);
    const reported = costOf(raw);
    const usd = reported ?? (price ? pingUsd(u, price) : null);
    const warm = u.cacheRead > 0 && u.cacheWrite < 0.1 * u.cacheRead;
    k.lastPing = {
      at: now,
      read: u.cacheRead,
      write: u.cacheWrite,
      input: u.input,
      output: u.output + u.reasoning,
      usd,
      warm,
    };
    this.pingCount += 1;
    addUsage(this.totals, u);
    if (price) this.estimatedCostUsd += pingUsd(u, price);
    else if (reported == null) this.unpricedSteps += 1;
    if (reported != null) this.reportedCostUsd += reported;
    if (!warm) {
      const reason = `the ping read ${fmtTok(u.cacheRead)} and wrote ${fmtTok(u.cacheWrite)} tokens (${fmtUsd(usd)}), the cache was already gone`;
      this.stopKeepwarm(reason);
      this.lastUsageAt = now - this._ttlMs;
      this.compacted = false;
      this.expiringWarned = false;
      this.coldNotified = false;
      this.coldSendWarned = false;
      return { accepted: true, warm: false, stopped: true, reason };
    }
    this.lastUsageAt = now;
    this.compacted = false;
    this.expiringWarned = false;
    this.coldNotified = false;
    this.coldSendWarned = false;
    this.rollAlways(now);
    return { accepted: true, warm: true, stopped: false };
  }

  tick(now) {
    const events = [];
    const k = this.keepwarm;
    if (k.armed && now >= k.deadline) {
      k.armed = false;
      k.deadline = 0;
      k.everyMs = this.pingEveryMs;
      k.stoppedReason = null;
      k.inFlight = false;
      k.inFlightSince = 0;
      k.gen += 1;
      events.push({ type: "keepwarm-expired", at: now });
    }
    const w = this.warmth(now);
    if (w === "warm" || w === "expiring") {
      const warnAt = this.lastUsageAt + this._ttlMs - this._expiringLeadMs;
      if (!this.expiringWarned && now >= warnAt) {
        this.expiringWarned = true;
        events.push({
          type: "expiring",
          at: now,
          remainingMs: this.remainingMs(now),
          contextTokens: this.contextTokens,
          coldUsd: this.coldWriteUsd(),
          warmUsd: this.warmTurnUsd(),
        });
      }
    } else if (w === "cold" && !this.coldNotified) {
      this.coldNotified = true;
      events.push({
        type: "cold",
        at: now,
        contextTokens: this.contextTokens,
        coldUsd: this.coldWriteUsd(),
        warmUsd: this.warmTurnUsd(),
      });
    }
    if (this.canPing(now)) events.push({ type: "ping-due", at: now });
    return events;
  }

  nextWakeAt(now) {
    let at = null;
    const add = (t) => {
      if (Number.isFinite(t) && t > now && (at === null || t < at)) at = t;
    };
    const k = this.keepwarm;
    if (k.armed) {
      add(k.deadline);
      if (this.lastUsageAt && !this.compacted) {
        const w = this.warmth(now);
        const expires = this.lastUsageAt + this._ttlMs;
        if (w === "warm" || w === "expiring") {
          if (!this.expiringWarned) add(expires - this._expiringLeadMs);
          add(expires);
          if (!k.inFlight && !this.busy) {
            const pingAt = this.lastUsageAt + k.everyMs;
            if (pingAt < Math.min(k.deadline, expires)) add(pingAt);
          }
        }
      }
    }
    if (this.lastUsageAt && !this.compacted) {
      const w = this.warmth(now);
      const expires = this.lastUsageAt + this._ttlMs;
      if (w === "warm") {
        if (!this.expiringWarned) add(expires - this._expiringLeadMs);
        add(expires);
      } else if (w === "expiring") {
        add(expires);
      }
    }
    return at;
  }

  keepwarmStateText(now) {
    const k = this.keepwarm;
    if (!k.armed) return "";
    if (this.compacted) return "waiting for the first turn after compaction";
    if (!this.lastUsageAt) return "waiting for the first turn";
    if (this.warmth(now) === "cold") return `cold now, first ping ${fmtDuration(k.everyMs)} after the next turn`;
    if (this.busy) return "session busy, ping held";
    if (k.inFlight) return "ping in flight";
    const pingAt = this.lastUsageAt + k.everyMs;
    if (now < pingAt) return `ping in ${fmtDuration(pingAt - now)}`;
    if (now < Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) return "ping due now";
    return "ping waiting";
  }

  snapshot(now) {
    const k = this.keepwarm;
    const w = this.warmth(now);
    let nextPingAt = null;
    if (k.armed && this.lastUsageAt && !this.compacted && !this.busy && (w === "warm" || w === "expiring")) {
      const at = this.lastUsageAt + k.everyMs;
      if (at < Math.min(k.deadline, this.lastUsageAt + this._ttlMs)) nextPingAt = at;
    }
    const missUsd = this.misses.reduce((sum, m) => sum + (m.usd ?? 0), 0);
    return {
      now,
      estimated: true,
      warmth: w,
      ttlMs: this._ttlMs,
      expiringLeadMs: this._expiringLeadMs,
      remainingMs: this.remainingMs(now),
      expiresAt: this.expiresAt(),
      lastUsageAt: this.lastUsageAt,
      lastModel: this.lastModel,
      contextTokens: this.contextTokens,
      coldUsd: this.coldWriteUsd(),
      warmUsd: this.warmTurnUsd(),
      breakEvenPings: this.breakEvenPings(),
      compacted: this.compacted,
      busy: this.busy,
      steps: this.steps,
      pingCount: this.pingCount,
      totals: { ...this.totals },
      estimatedCostUsd: this.estimatedCostUsd,
      reportedCostUsd: this.reportedCostUsd,
      unpricedSteps: this.unpricedSteps,
      misses: this.misses.map((m) => ({ ...m })),
      missCount: this.misses.length,
      missUsd,
      sessionTotals: this.sessionTotals ? { ...this.sessionTotals } : null,
      keepwarm: {
        armed: k.armed,
        always: k.always,
        deadline: k.deadline,
        leftMs: k.armed ? Math.max(0, k.deadline - now) : 0,
        everyMs: k.everyMs,
        stoppedReason: k.stoppedReason,
        inFlight: k.inFlight,
        nextPingAt,
        lastPing: k.lastPing ? { ...k.lastPing } : null,
      },
      warnings: { expiring: this.expiringWarned, coldSend: this.coldSendWarned },
    };
  }

  statusCard(now) {
    const s = this.snapshot(now);
    const lines = [];
    lines.push(s.lastModel ?? "model not seen yet");
    if (s.compacted) lines.push("state       reset by compaction, waiting for the first turn (estimated)");
    else if (!s.lastUsageAt) lines.push("state       no request yet this session");
    else if (s.warmth === "cold") lines.push(`state       COLD (estimated), last request ${fmtDuration(now - s.lastUsageAt)} ago`);
    else if (s.warmth === "expiring") lines.push(`state       warm, expiring in ${fmtDuration(s.remainingMs)} (estimated)`);
    else lines.push(`state       warm, ${fmtDuration(s.remainingMs)} left (estimated)`);
    lines.push(`context     ${s.contextTokens.toLocaleString("en-US")} tokens`);
    lines.push(`cold cost   ${fmtUsd(s.coldUsd)} to re-write it (warm turn ${fmtUsd(s.warmUsd)}) [list-price estimate]`);
    const always = s.keepwarm.always ? " (always)" : "";
    let keep;
    if (s.keepwarm.armed) {
      const parts = [`on, ${fmtDuration(s.keepwarm.leftMs)} left`, this.keepwarmStateText(now)];
      if (s.keepwarm.lastPing) parts.push(`last ping read ${fmtTok(s.keepwarm.lastPing.read)} ${fmtUsd(s.keepwarm.lastPing.usd)}`);
      keep = parts.filter(Boolean).join(" · ") + always;
    } else if (s.keepwarm.stoppedReason) {
      keep = `stopped, ${s.keepwarm.stoppedReason}${always}`;
    } else {
      keep = `off (/keepwarm to arm it for ${fmtDuration(this.windowMs)})${always}`;
    }
    lines.push(`keepwarm    ${keep}`);
    if (s.breakEvenPings != null) {
      lines.push(
        `break-even  up to ${s.breakEvenPings} pings at the read rate cost one cold write, about ${fmtDuration(s.breakEvenPings * s.keepwarm.everyMs)} of idle at one ping per ${fmtDuration(s.keepwarm.everyMs)}`,
      );
    }
    const real = s.sessionTotals
      ? `; OpenCode session ${fmtUsd(s.sessionTotals.costUsd)}, ${fmtTok(
          s.sessionTotals.input +
            s.sessionTotals.output +
            s.sessionTotals.reasoning +
            s.sessionTotals.cacheRead +
            s.sessionTotals.cacheWrite,
        )} tokens`
      : "";
    lines.push(
      `session     ${s.missCount} cold write${s.missCount === 1 ? "" : "s"} paid, ${fmtUsd(s.missUsd)}; observed ${s.steps} step${s.steps === 1 ? "" : "s"}${real}`,
    );
    lines.push("note        warmth and costs are estimates from usage events and an assumed TTL; OpenCode exposes no cache TTL API");
    return lines.join("\n");
  }
}

module.exports = {
  DEFAULT_TTL_MS,
  DEFAULT_WINDOW_MS,
  AUTO_WARM_MS,
  BIG_TOKENS,
  MIN_PING_MS,
  PING_PROMPT,
  LONG_PROMPT_TOKENS,
  PRICES,
  LONG_PRICES,
  parseDuration,
  fmtDuration,
  fmtShort,
  fmtUsd,
  fmtTok,
  priceOf,
  coldWriteUsd,
  warmTurnUsd,
  estimateUsageUsd,
  pingUsd,
  breakEvenPings,
  defaultPingEvery,
  defaultExpiringLead,
  normalizeUsage,
  CacheTaxTracker,
};

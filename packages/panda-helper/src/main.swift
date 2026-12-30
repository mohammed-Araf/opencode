import AppKit
import Foundation
import Network

// Panda overlay helper: a small transparent always-on-top window that draws Panda, annotations,
// live stickers, bubbles and timer widgets, plus a localhost JSON API for the OpenCode Panda plugin.
// It is deliberately simple and dependency-free: AppKit + Network only.

let pandaPort: UInt16 = UInt16(ProcessInfo.processInfo.environment["PANDA_PORT"] ?? "43123") ?? 43123

func jsonData(_ value: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: value, options: [])) ?? Data("{}".utf8)
}

func dict(_ value: Any?) -> [String: Any] {
    value as? [String: Any] ?? [:]
}

func arr(_ value: Any?) -> [Any] {
    value as? [Any] ?? []
}

func str(_ value: Any?, _ fallback: String = "") -> String {
    if let s = value as? String { return s }
    return fallback
}

func dbl(_ value: Any?, _ fallback: Double = 0) -> Double {
    if let n = value as? NSNumber { return n.doubleValue }
    if let n = value as? Double { return n }
    if let n = value as? Int { return Double(n) }
    if let s = value as? String, let n = Double(s) { return n }
    return fallback
}

func intv(_ value: Any?, _ fallback: Int = 0) -> Int {
    Int(dbl(value, Double(fallback)))
}

func boolv(_ value: Any?, _ fallback: Bool = false) -> Bool {
    if let b = value as? Bool { return b }
    if let n = value as? NSNumber { return n.boolValue }
    return fallback
}

func colorFromHex(_ raw: String?, fallback: NSColor) -> NSColor {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return fallback }
    if raw == "clear" || raw == "transparent" { return .clear }
    var hex = raw
    if hex.hasPrefix("#") { hex.removeFirst() }
    if hex.count == 3 {
        hex = hex.map { "\($0)\($0)" }.joined()
    }
    guard hex.count == 6, let value = UInt64(hex, radix: 16) else { return fallback }
    return NSColor(
        calibratedRed: CGFloat((value >> 16) & 0xff) / 255.0,
        green: CGFloat((value >> 8) & 0xff) / 255.0,
        blue: CGFloat(value & 0xff) / 255.0,
        alpha: 1.0
    )
}

func parseDurationMs(_ raw: String) -> Double? {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if text.isEmpty { return nil }
    if let n = Double(text) { return n > 0 ? n * 1000 : nil }
    let parts = text.split(separator: " ")
    var total = 0.0
    for part in parts {
        let s = String(part)
        var number = ""
        var unit = ""
        for ch in s {
            if ch.isNumber || ch == "." { number.append(ch) } else { unit.append(ch) }
        }
        guard let n = Double(number), n > 0 else { return nil }
        switch unit {
        case "ms": total += n
        case "s": total += n * 1000
        case "m": total += n * 60_000
        case "h": total += n * 3_600_000
        case "d": total += n * 86_400_000
        default: return nil
        }
    }
    return total > 0 ? total : nil
}

struct PandaTimer {
    var id: String
    var kind: String
    var label: String
    var dueAt: Double
    var actions: [[String: Any]]
    var repeatDaily: Bool
    var pausedRemaining: Double?
    var widget: Bool
    var firedCount: Int = 0
}

final class PandaController {
    weak var view: OverlayView?
    var nextID = 1
    var drawings: [[String: Any]] = []
    var timers: [PandaTimer] = []
    var events: [[String: Any]] = []
    var pandaState = "idle"
    var pandaBubble: String?
    var pandaBubbleOptions: [String] = []
    var pandaTarget: (x: Double, y: Double)?
    var pandaPointUntil: Double = 0
    var lastBoredom: [String: Any]?
    var activeSounds: [NSSound] = []
    var voice: PandaVoice?

    let soundMap: [String: String] = [
        "chime": "Glass", "bell": "Tink", "ding": "Ping", "pop": "Pop", "success": "Hero",
        "error": "Basso", "wake": "Purr", "alert": "Sosumi", "soft": "Funk", "timer": "Glass",
    ]

    func newID(_ prefix: String) -> String {
        let id = "\(prefix)_\(nextID)"
        nextID += 1
        return id
    }

    func markDirty() {
        view?.needsDisplay = true
    }

    func handle(method: String, params: [String: Any]) -> [String: Any] {
        switch method {
        case "ping":
            return ["ok": true, "name": "panda-helper", "version": "0.1.0", "running": true]
        case "state":
            return state()
        case "panda.state":
            pandaState = str(params["state"], "idle")
            if let bubble = params["bubble"] as? String { pandaBubble = bubble }
            if let options = params["options"] as? [Any] {
                pandaBubbleOptions = options.map { str($0) }
            }
            if let target = params["pointAt"] as? [String: Any] {
                pandaTarget = (dbl(target["x"]), dbl(target["y"]))
                pandaPointUntil = Date().timeIntervalSince1970 + dbl(params["pointMs"], 3000) / 1000.0
            }
            if pandaState == "idle" && params["bubble"] == nil { pandaBubble = nil; pandaBubbleOptions = [] }
            markDirty()
            return ["ok": true, "state": pandaState]
        case "panda.ask":
            pandaState = "question"
            pandaBubble = str(params["text"], "Which one?")
            pandaBubbleOptions = arr(params["options"]).map { str($0) }
            if let target = params["pointAt"] as? [String: Any] {
                pandaTarget = (dbl(target["x"]), dbl(target["y"]))
                pandaPointUntil = Date().timeIntervalSince1970 + 60
            }
            markDirty()
            return ["ok": true, "waiting": true, "options": pandaBubbleOptions]
        case "panda.stop", "scene.reset":
            pandaState = "idle"
            pandaBubble = nil
            pandaBubbleOptions = []
            pandaTarget = nil
            drawings.removeAll()
            if method == "panda.stop" { timers.removeAll() }
            markDirty()
            return ["ok": true]
        case "voice.status":
            return voice?.status() ?? ["ok": true, "active": false]
        case "voice.command":
            return voice?.runTextCommand(str(params["text"])) ?? ["ok": false, "error": "voice_unavailable"]
        case "attention.status":
            return voice?.attentionStatus() ?? ["ok": true, "enabled": false, "name": "Panda", "state": "off", "active": false]
        case "attention.config":
            return voice?.configureAttention(params) ?? ["ok": false, "error": "voice_unavailable"]
        case "attention.enable", "voice.enable":
            return voice?.setAttentionEnabled(true, openListening: boolv(params["listen"])) ?? ["ok": false, "error": "voice_unavailable"]
        case "attention.disable", "voice.disable":
            return voice?.setAttentionEnabled(false) ?? ["ok": false, "error": "voice_unavailable"]
        case "attention.toggle", "voice.toggle":
            return voice?.toggleAttention() ?? ["ok": false, "error": "voice_unavailable"]
        case "attention.ptt", "voice.push_to_talk":
            return voice?.pushToTalk(str(params["text"])) ?? ["ok": false, "error": "voice_unavailable"]
        case "attention.stop", "voice.stop":
            return voice?.stopAttention() ?? ["ok": false, "error": "voice_unavailable"]
        case "scene.list":
            return ["ok": true, "objects": drawings]
        case "draw.create", "sticker.show":
            var obj = params
            if obj["id"] == nil { obj["id"] = newID(str(obj["kind"], "sticker") == "sticker" ? "sticker" : "draw") }
            if method == "sticker.show" { obj["kind"] = "sticker" }
            let id = str(obj["id"])
            if drawings.contains(where: { str($0["id"]) == id }) {
                return ["ok": false, "error": "duplicate_id", "id": id]
            }
            if let ttl = obj["ttlMs"] as? NSNumber, ttl.doubleValue > 0 {
                obj["expiresAt"] = Date().timeIntervalSince1970 + ttl.doubleValue / 1000.0
            }
            drawings.append(obj)
            markDirty()
            return ["ok": true, "id": id, "object": obj]
        case "draw.update":
            let id = str(params["id"])
            guard let index = drawings.firstIndex(where: { str($0["id"]) == id }) else {
                return ["ok": false, "error": "not_found", "id": id]
            }
            var next = drawings[index]
            for (k, v) in params where k != "id" { next[k] = v }
            if let ttl = params["ttlMs"] as? NSNumber, ttl.doubleValue > 0 {
                let created = (next["createdAt"] as? NSNumber)?.doubleValue ?? Date().timeIntervalSince1970
                next["expiresAt"] = created + ttl.doubleValue / 1000.0
            }
            drawings[index] = next
            markDirty()
            return ["ok": true, "object": next]
        case "draw.remove":
            let id = str(params["id"])
            let before = drawings.count
            drawings.removeAll { str($0["id"]) == id }
            markDirty()
            return ["ok": true, "removed": before - drawings.count]
        case "draw.clear":
            let layer = params["layer"] as? NSNumber
            let kind = params["kind"] as? String
            let before = drawings.count
            drawings.removeAll { obj in
                if let layer = layer, let l = obj["layer"] as? NSNumber, l.intValue != layer.intValue { return false }
                if let kind = kind, str(obj["kind"]) != kind { return false }
                return true
            }
            markDirty()
            return ["ok": true, "removed": before - drawings.count]
        case "timer.start", "timer.create":
            let duration = dbl(params["durationMs"], -1) > 0
                ? dbl(params["durationMs"])
                : (parseDurationMs(str(params["duration"])) ?? 0)
            guard duration > 0 else { return ["ok": false, "error": "invalid_duration"] }
            let timer = PandaTimer(
                id: str(params["id"], newID("timer")),
                kind: "timer",
                label: str(params["label"], "Timer"),
                dueAt: Date().timeIntervalSince1970 + duration / 1000.0,
                actions: arr(params["actions"]).map { dict($0) },
                repeatDaily: boolv(params["repeatDaily"]),
                pausedRemaining: nil,
                widget: boolv(params["widget"], true)
            )
            timers.append(timer)
            markDirty()
            return ["ok": true, "timer": timerJson(timer)]
        case "alarm.set":
            var due = dbl(params["dueAt"], 0)
            if due <= 0 {
                let timeText = str(params["time"])
                due = parseAlarmTime(timeText) ?? 0
            }
            if due > 0 && due < 1_000_000_000 { due = Date().timeIntervalSince1970 + due }
            guard due > 0 else { return ["ok": false, "error": "invalid_time"] }
            let timer = PandaTimer(
                id: str(params["id"], newID("alarm")),
                kind: "alarm",
                label: str(params["label"], "Alarm"),
                dueAt: due,
                actions: arr(params["actions"]).map { dict($0) },
                repeatDaily: boolv(params["repeatDaily"]),
                pausedRemaining: nil,
                widget: boolv(params["widget"], true)
            )
            timers.append(timer)
            markDirty()
            return ["ok": true, "timer": timerJson(timer)]
        case "timer.list", "alarm.list":
            return ["ok": true, "timers": timers.map(timerJson)]
        case "timer.cancel", "alarm.cancel":
            let key = str(params["id"])
            let before = timers.count
            timers.removeAll { $0.id == key || $0.label.lowercased() == key.lowercased() }
            markDirty()
            return ["ok": true, "cancelled": timers.count != before]
        case "timer.pause":
            guard let index = timers.firstIndex(where: { $0.id == str(params["id"]) || $0.label.lowercased() == str(params["id"]).lowercased() }) else { return ["ok": false, "error": "not_found"] }
            if timers[index].pausedRemaining == nil {
                timers[index].pausedRemaining = max(0, timers[index].dueAt - Date().timeIntervalSince1970)
            }
            markDirty()
            return ["ok": true, "timer": timerJson(timers[index])]
        case "timer.resume":
            guard let index = timers.firstIndex(where: { $0.id == str(params["id"]) || $0.label.lowercased() == str(params["id"]).lowercased() }) else { return ["ok": false, "error": "not_found"] }
            if let remaining = timers[index].pausedRemaining {
                timers[index].dueAt = Date().timeIntervalSince1970 + remaining
                timers[index].pausedRemaining = nil
            }
            markDirty()
            return ["ok": true, "timer": timerJson(timers[index])]
        case "timer.snooze":
            guard let index = timers.firstIndex(where: { $0.id == str(params["id"]) || $0.label.lowercased() == str(params["id"]).lowercased() }) else { return ["ok": false, "error": "not_found"] }
            let minutes = dbl(params["minutes"], 5)
            timers[index].pausedRemaining = nil
            timers[index].dueAt = Date().timeIntervalSince1970 + minutes * 60
            markDirty()
            return ["ok": true, "timer": timerJson(timers[index])]
        case "sound.play":
            playSound(params)
            return ["ok": true]
        case "sound.stop":
            for sound in activeSounds { sound.stop() }
            activeSounds.removeAll()
            return ["ok": true]
        case "events.list":
            return ["ok": true, "events": events]
        case "events.ack":
            let id = str(params["id"])
            events.removeAll { str($0["id"]) == id }
            return ["ok": true]
        case "bored":
            return ["ok": true, "reason": lastBoredom ?? ["bored": false, "reason": "Not at all — I'm watching closely."]]
        default:
            return ["ok": false, "error": "unknown_method", "method": method]
        }
    }

    func state() -> [String: Any] {
        [
            "ok": true,
            "panda": ["state": pandaState, "bubble": pandaBubble ?? "", "options": pandaBubbleOptions],
            "objects": drawings,
            "timers": timers.map(timerJson),
            "events": events,
        ]
    }

    func timerJson(_ timer: PandaTimer) -> [String: Any] {
        var out: [String: Any] = [
            "id": timer.id, "kind": timer.kind, "label": timer.label, "dueAt": timer.dueAt,
            "actions": timer.actions, "repeatDaily": timer.repeatDaily, "paused": timer.pausedRemaining != nil,
            "widget": timer.widget, "firedCount": timer.firedCount,
        ]
        if let remaining = timer.pausedRemaining { out["remainingMs"] = remaining * 1000 }
        else { out["remainingMs"] = max(0, (timer.dueAt - Date().timeIntervalSince1970) * 1000) }
        return out
    }

    func parseAlarmTime(_ raw: String) -> Double? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let parts = text.split(separator: " ")
        let hm = parts.first.map(String.init) ?? text
        let suffix = parts.count > 1 ? String(parts[1]) : ""
        let comps = hm.split(separator: ":")
        guard let hourRaw = comps.first.flatMap({ Int($0) }) else { return nil }
        let minute = comps.count > 1 ? (Int(comps[1]) ?? 0) : 0
        var hour = hourRaw
        if suffix == "pm" && hour < 12 { hour += 12 }
        if suffix == "am" && hour == 12 { hour = 0 }
        guard hour >= 0, hour < 24, minute >= 0, minute < 60 else { return nil }
        let cal = Calendar.current
        var compsDate = cal.dateComponents([.year, .month, .day], from: Date())
        compsDate.hour = hour
        compsDate.minute = minute
        compsDate.second = 0
        guard var date = cal.date(from: compsDate) else { return nil }
        if date.timeIntervalSinceNow <= 0 { date = cal.date(byAdding: .day, value: 1, to: date) ?? date }
        return date.timeIntervalSince1970
    }

    func playSound(_ params: [String: Any]) {
        let requested = str(params["sound"], "chime")
        let volume = Float(max(0, min(1, dbl(params["volume"], 0.6))))
        var sound: NSSound?
        if requested.hasPrefix("/") || requested.hasPrefix("~") {
            let path = (requested as NSString).expandingTildeInPath
            sound = NSSound(contentsOfFile: path, byReference: false)
        } else {
            let mapped = soundMap[requested.lowercased()] ?? requested
            sound = NSSound(named: NSSound.Name(mapped))
            if sound == nil {
                let path = "/System/Library/Sounds/\(mapped).aiff"
                sound = NSSound(contentsOfFile: path, byReference: false)
            }
        }
        sound?.volume = volume
        if let sound = sound {
            activeSounds.append(sound)
            if activeSounds.count > 8 { activeSounds.removeFirst() }
            sound.play()
        }
    }

    func tick() {
        let now = Date().timeIntervalSince1970
        // expire timed drawings
        let before = drawings.count
        drawings.removeAll { obj in
            guard let expires = (obj["expiresAt"] as? NSNumber)?.doubleValue else { return false }
            return now >= expires
        }
        // timers
        var changed = false
        var remaining: [PandaTimer] = []
        for var timer in timers {
            if timer.pausedRemaining != nil { remaining.append(timer); continue }
            if timer.dueAt <= now {
                timer.firedCount += 1
                playTimerActions(timer)
                if timer.repeatDaily {
                    timer.dueAt += 86_400
                    while timer.dueAt <= now { timer.dueAt += 86_400 }
                    remaining.append(timer)
                }
                changed = true
            } else {
                remaining.append(timer)
            }
        }
        timers = remaining
        if changed || drawings.count != before { markDirty() }
    }

    func playTimerActions(_ timer: PandaTimer) {
        pandaState = "celebrate"
        pandaBubble = timer.kind == "alarm" ? "Alarm: \(timer.label)" : "\(timer.label) done!"
        if timer.actions.isEmpty {
            playSound(["sound": "timer", "volume": 0.7])
            scheduleIdleReset(after: 4.0)
        }
        for action in timer.actions {
            switch str(action["type"]) {
            case "sound":
                playSound(action)
            case "bubble":
                pandaBubble = str(action["text"], pandaBubble ?? "")
            case "sticker":
                var obj = action
                obj["kind"] = "sticker"
                obj["id"] = str(action["id"], newID("sticker"))
                obj["x"] = dbl(action["x"], 1200)
                obj["y"] = dbl(action["y"], 700)
                drawings.append(obj)
            case "open_url":
                events.append(["id": newID("evt"), "type": "open_url", "url": str(action["url"]), "createdAt": Date().timeIntervalSince1970])
            case "play_media":
                var evt: [String: Any] = ["id": newID("evt"), "type": "play_media", "createdAt": Date().timeIntervalSince1970]
                if let url = action["url"] as? String { evt["url"] = url }
                if let query = action["query"] as? String { evt["query"] = query }
                events.append(evt)
            default:
                break
            }
        }
        markDirty()
    }

    func scheduleIdleReset(after seconds: Double) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self = self else { return }
            if self.pandaState == "celebrate" {
                self.pandaState = "idle"
                self.pandaBubble = nil
                self.markDirty()
            }
        }
    }
}

final class OverlayView: NSView {
    let controller: PandaController
    var startTime = Date().timeIntervalSince1970

    init(controller: PandaController) {
        self.controller = controller
        super.init(frame: .zero)
        self.wantsLayer = true
        self.layer?.backgroundColor = NSColor.clear.cgColor
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        let now = Date().timeIntervalSince1970
        for obj in controller.drawings {
            drawObject(obj, ctx: ctx, now: now)
        }
        drawPanda(ctx: ctx, now: now)
        drawTimers(ctx: ctx, now: now)
    }

    func drawObject(_ obj: [String: Any], ctx: CGContext, now: Double) {
        let kind = str(obj["kind"])
        let style = dict(obj["style"])
        let stroke = colorFromHex(style["stroke"] as? String, fallback: .systemRed)
        let fill = colorFromHex(style["fill"] as? String, fallback: .clear)
        let width = CGFloat(dbl(style["width"], 4))
        let opacity = CGFloat(dbl(style["opacity"], 1))
        let x = CGFloat(dbl(obj["x"]))
        let y = CGFloat(dbl(obj["y"]))
        let w = CGFloat(dbl(obj["w"]))
        let h = CGFloat(dbl(obj["h"]))
        let r = CGFloat(dbl(obj["r"], min(dbl(obj["w"], 80), dbl(obj["h"], 80)) / 2))
        let created = dbl(obj["createdAt"], now)
        let age = max(0, now - created)
        let anim = dict(obj["animation"])
        var scale: CGFloat = 1
        if str(anim["kind"]) == "pulse" {
            scale = 1 + 0.04 * CGFloat(sin(age * 4))
        } else if str(anim["kind"]) == "bounce" {
            scale = 1 + 0.06 * abs(CGFloat(sin(age * 5)))
        }
        let points: [(CGFloat, CGFloat)] = arr(obj["points"]).compactMap { p in
            let pair = arr(p)
            guard pair.count >= 2 else { return nil }
            return (CGFloat(dbl(pair[0])), CGFloat(dbl(pair[1])))
        }
        ctx.saveGState()
        ctx.setAlpha(opacity)
        ctx.setLineWidth(width * scale)
        ctx.setStrokeColor(stroke.cgColor)
        ctx.setFillColor(fill.cgColor)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        switch kind {
        case "circle":
            let rect = CGRect(x: x - r, y: y - r, width: r * 2 * scale, height: r * 2 * scale)
            if fill != .clear { ctx.fillEllipse(in: rect) }
            ctx.strokeEllipse(in: rect)
        case "ellipse", "highlight", "focus":
            let rect = CGRect(x: x, y: y, width: w, height: h)
            if kind == "highlight" {
                ctx.setFillColor(colorFromHex(style["fill"] as? String, fallback: NSColor.systemYellow.withAlphaComponent(0.35)).cgColor)
                let path = CGPath(roundedRect: rect, cornerWidth: 10, cornerHeight: 10, transform: nil)
                ctx.addPath(path); ctx.fillPath()
            } else {
                if fill != .clear { ctx.fillEllipse(in: rect) }
                ctx.strokeEllipse(in: rect)
            }
        case "rect", "note":
            let radius = CGFloat(dbl(style["radius"], kind == "note" ? 14 : 8))
            let path = CGPath(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerWidth: radius, cornerHeight: radius, transform: nil)
            if kind == "note" && fill == .clear { ctx.setFillColor(NSColor.systemYellow.withAlphaComponent(0.9).cgColor) }
            if fill != .clear { ctx.addPath(path); ctx.fillPath() }
            ctx.addPath(path); ctx.strokePath()
        case "line", "polyline", "arrow", "polygon", "path":
            guard points.count >= 2 else { break }
            ctx.beginPath()
            ctx.move(to: CGPoint(x: points[0].0, y: points[0].1))
            for p in points.dropFirst() { ctx.addLine(to: CGPoint(x: p.0, y: p.1)) }
            if kind == "polygon" || kind == "path" {
                if fill != .clear { ctx.closePath(); ctx.fillPath() }
            }
            if kind == "arrow" {
                let a = points[points.count - 2]
                let b = points[points.count - 1]
                ctx.strokePath()
                let angle = atan2(b.1 - a.1, b.0 - a.0)
                let len: CGFloat = max(18, width * 4)
                let left = CGPoint(x: b.0 - len * cos(angle - .pi / 7), y: b.1 - len * sin(angle - .pi / 7))
                let right = CGPoint(x: b.0 - len * cos(angle + .pi / 7), y: b.1 - len * sin(angle + .pi / 7))
                ctx.beginPath(); ctx.move(to: left); ctx.addLine(to: CGPoint(x: b.0, y: b.1)); ctx.addLine(to: right); ctx.strokePath()
            } else {
                ctx.strokePath()
            }
        case "underline", "bracket":
            guard points.count >= 2 else { break }
            ctx.beginPath(); ctx.move(to: CGPoint(x: points[0].0, y: points[0].1)); ctx.addLine(to: CGPoint(x: points[1].0, y: points[1].1)); ctx.strokePath()
        case "check":
            ctx.beginPath(); ctx.move(to: CGPoint(x: x, y: y + h * 0.5)); ctx.addLine(to: CGPoint(x: x + w * 0.35, y: y + h)); ctx.addLine(to: CGPoint(x: x + w, y: y)); ctx.strokePath()
        case "cross":
            ctx.beginPath(); ctx.move(to: CGPoint(x: x, y: y)); ctx.addLine(to: CGPoint(x: x + w, y: y + h)); ctx.move(to: CGPoint(x: x + w, y: y)); ctx.addLine(to: CGPoint(x: x, y: y + h)); ctx.strokePath()
        case "star":
            let center = CGPoint(x: x, y: y); let outer = r; let inner = r * 0.45
            ctx.beginPath()
            for i in 0..<10 {
                let radius = i % 2 == 0 ? outer : inner
                let angle = CGFloat(i) * .pi / 5 - .pi / 2
                let pt = CGPoint(x: center.x + radius * cos(angle), y: center.y + radius * sin(angle))
                if i == 0 { ctx.move(to: pt) } else { ctx.addLine(to: pt) }
            }
            ctx.closePath()
            if fill != .clear { ctx.fillPath() }
            ctx.strokePath()
        case "text":
            let text = str(obj["text"])
            let fontSize = CGFloat(dbl(style["fontSize"], 18))
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: fontSize, weight: .semibold),
                .foregroundColor: colorFromHex(style["textColor"] as? String, fallback: stroke),
            ]
            let size = (text as NSString).size(withAttributes: attrs)
            let rect = CGRect(x: x, y: y, width: size.width + 16, height: size.height + 10)
            if fill != .clear {
                ctx.setFillColor(fill.cgColor)
                ctx.addPath(CGPath(roundedRect: rect, cornerWidth: 10, cornerHeight: 10, transform: nil)); ctx.fillPath()
            }
            (text as NSString).draw(at: CGPoint(x: x + 8, y: y + 4), withAttributes: attrs)
        case "cloud":
            drawCloud(text: str(obj["text"]), at: CGPoint(x: x, y: y), ctx: ctx, stroke: stroke, fill: fill == .clear ? NSColor.white.withAlphaComponent(0.96) : fill)
        case "pointer":
            let p = CGPoint(x: x, y: y)
            ctx.setFillColor(NSColor.black.cgColor)
            ctx.beginPath()
            ctx.move(to: p); ctx.addLine(to: CGPoint(x: p.x + 4, y: p.y + 26)); ctx.addLine(to: CGPoint(x: p.x + 11, y: p.y + 19)); ctx.addLine(to: CGPoint(x: p.x + 19, y: p.y + 30)); ctx.addLine(to: CGPoint(x: p.x + 24, y: p.y + 27)); ctx.addLine(to: CGPoint(x: p.x + 16, y: p.y + 16)); ctx.addLine(to: CGPoint(x: p.x + 25, y: p.y + 15)); ctx.closePath()
            ctx.setFillColor(NSColor.white.cgColor); ctx.fillPath()
            ctx.setStrokeColor(NSColor.black.cgColor); ctx.setLineWidth(1.8); ctx.strokePath()
        case "sticker":
            let asset = str(obj["asset"])
            let size = max(48, dbl(obj["size"], dbl(obj["w"], 110)))
            let rect = CGRect(x: x, y: y, width: CGFloat(size) * scale, height: CGFloat(size) * scale)
            if asset.hasPrefix("/") || asset.hasPrefix("~") {
                let path = (asset as NSString).expandingTildeInPath
                if let image = NSImage(contentsOfFile: path) {
                    image.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1)
                }
            } else {
                drawPandaSticker(asset, in: rect, ctx: ctx)
            }
        default:
            break
        }
        ctx.restoreGState()
    }

    func drawCloud(text: String, at origin: CGPoint, ctx: CGContext, stroke: NSColor, fill: NSColor) {
        let font = NSFont.systemFont(ofSize: 15, weight: .medium)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor(calibratedWhite: 0.1, alpha: 1)]
        let maxWidth: CGFloat = 280
        let bounding = (text as NSString).boundingRect(with: CGSize(width: maxWidth, height: 400), options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: attrs)
        let w = max(80, bounding.width + 36)
        let h = max(48, bounding.height + 26)
        let rect = CGRect(x: origin.x, y: origin.y, width: w, height: h)
        ctx.setFillColor(fill.cgColor)
        ctx.setStrokeColor(stroke.cgColor)
        ctx.setLineWidth(2.5)
        let path = CGPath(roundedRect: rect, cornerWidth: h / 2.2, cornerHeight: h / 2.2, transform: nil)
        ctx.addPath(path); ctx.fillPath(); ctx.addPath(path); ctx.strokePath()
        (text as NSString).draw(with: rect.insetBy(dx: 18, dy: 13), options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: attrs)
    }

    func drawPandaSticker(_ asset: String, in rect: CGRect, ctx: CGContext) {
        let happy = asset.contains("happy") || asset.contains("success") || asset.contains("celebrate")
        let sad = asset.contains("sad") || asset.contains("worried")
        let angry = asset.contains("angry") || asset.contains("stomp")
        let mid = CGPoint(x: rect.midX, y: rect.midY)
        let radius = rect.width * 0.36
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fillEllipse(in: CGRect(x: mid.x - radius, y: mid.y - radius, width: radius * 2, height: radius * 2))
        ctx.setFillColor(NSColor.black.cgColor)
        for sx in [-1.0, 1.0] {
            let ear = CGRect(x: mid.x + CGFloat(sx) * radius * 0.62 - radius * 0.3, y: mid.y - radius * 0.95, width: radius * 0.6, height: radius * 0.6)
            ctx.fillEllipse(in: ear)
            let eye = CGRect(x: mid.x + CGFloat(sx) * radius * 0.38 - radius * 0.2, y: mid.y - radius * 0.12, width: radius * 0.4, height: radius * 0.52)
            ctx.fillEllipse(in: eye)
        }
        if happy {
            ctx.setFillColor(NSColor(calibratedRed: 1, green: 0.45, blue: 0.55, alpha: 1).cgColor)
            ctx.fillEllipse(in: CGRect(x: mid.x - radius * 0.62, y: mid.y + radius * 0.18, width: radius * 0.3, height: radius * 0.16))
            ctx.fillEllipse(in: CGRect(x: mid.x + radius * 0.32, y: mid.y + radius * 0.18, width: radius * 0.3, height: radius * 0.16))
        } else if sad {
            ctx.setFillColor(NSColor.systemBlue.withAlphaComponent(0.8).cgColor)
            ctx.fillEllipse(in: CGRect(x: mid.x - radius * 0.18, y: mid.y + radius * 0.3, width: radius * 0.12, height: radius * 0.22))
        } else if angry {
            ctx.setStrokeColor(NSColor.systemRed.cgColor); ctx.setLineWidth(4)
            ctx.strokeEllipse(in: CGRect(x: mid.x - radius * 0.55, y: mid.y + radius * 0.05, width: radius * 0.35, height: radius * 0.1))
            ctx.strokeEllipse(in: CGRect(x: mid.x + radius * 0.2, y: mid.y + radius * 0.05, width: radius * 0.35, height: radius * 0.1))
        }
    }

    func drawPanda(ctx: CGContext, now: Double) {
        let state = controller.pandaState
        let t = now - startTime
        // Reaction-catalog states share a handful of visual families:
        let isListening = state == "listening"
        let isThinking = state == "thinking" || state == "working" || state == "searching"
        let isTyping = state == "typing" || state == "dictation" || state == "ready_for_dictation"
        let isHappy = state == "success" || state == "celebrate" || state == "found" || state == "pointing" || state == "arrow"
        let isSad = state == "sad" || state == "sleepy" || state == "apologetic" || state == "error"
        let isAngry = state == "angry" || state == "blocked"
        let isQuestion = state == "question" || state == "confused"
        let isSleepy = state == "sleepy"
        let isShy = state == "shy"
        // Default resting spot: lower-right of the primary screen.
        let frame = bounds
        var px = frame.width - 170
        var py = frame.height - 150
        if let target = controller.pandaTarget, now < controller.pandaPointUntil {
            // Walk partway toward the target, staying above it like a little guide.
            let tw = CGFloat(target.x)
            let th = CGFloat(target.y)
            let progress = min(1, max(0, (t.truncatingRemainder(dividingBy: 4)) / 2.2))
            px = px + (tw - 80 - px) * CGFloat(progress)
            py = py + (th - 150 - py) * CGFloat(progress)
        }
        if state == "idle" { py += CGFloat(sin(t * 1.8)) * 3 }
        if isListening { py += CGFloat(sin(t * 6)) * 5 }
        if isThinking { px += CGFloat(sin(t * 2)) * 4 }
        if isHappy { py -= CGFloat(abs(sin(t * 8))) * 14 }
        if isSad { py += 8 }
        if state == "apologetic" { py += 12 }

        let bodyW: CGFloat = 96
        let bodyH: CGFloat = 110
        let x = px - bodyW / 2
        let y = py - bodyH / 2
        // soft shadow
        ctx.setFillColor(NSColor.black.withAlphaComponent(0.12).cgColor)
        ctx.fillEllipse(in: CGRect(x: px - 52, y: y + bodyH - 6, width: 104, height: 22))
        // body
        ctx.setFillColor(NSColor.white.cgColor)
        let body = CGPath(roundedRect: CGRect(x: x + 8, y: y + 42, width: bodyW - 16, height: bodyH - 42), cornerWidth: 36, cornerHeight: 36, transform: nil)
        ctx.addPath(body); ctx.fillPath()
        ctx.setStrokeColor(NSColor.black.withAlphaComponent(0.85).cgColor); ctx.setLineWidth(3); ctx.addPath(body); ctx.strokePath()
        // arms and legs
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fillEllipse(in: CGRect(x: x - 6, y: y + 64, width: 30, height: 48))
        ctx.fillEllipse(in: CGRect(x: x + bodyW - 24, y: y + 64, width: 30, height: 48))
        ctx.fillEllipse(in: CGRect(x: x + 8, y: y + bodyH - 17, width: 38, height: 26))
        ctx.fillEllipse(in: CGRect(x: x + bodyW - 46, y: y + bodyH - 17, width: 38, height: 26))
        // ears
        ctx.fillEllipse(in: CGRect(x: x + 4, y: y - 6, width: 34, height: 34))
        ctx.fillEllipse(in: CGRect(x: x + bodyW - 38, y: y - 6, width: 34, height: 34))
        // head
        let headRect = CGRect(x: x + 6, y: y + 6, width: bodyW - 12, height: 78)
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fillEllipse(in: headRect)
        ctx.setStrokeColor(NSColor.black.withAlphaComponent(0.85).cgColor); ctx.strokeEllipse(in: headRect)
        // eye patches
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fillEllipse(in: CGRect(x: x + 20, y: y + 30, width: 24, height: 30))
        ctx.fillEllipse(in: CGRect(x: x + bodyW - 44, y: y + 30, width: 24, height: 30))
        // eyes
        ctx.setFillColor(NSColor.white.cgColor)
        let blink = (state == "idle" && sin(t * 1.3) > 0.96) || isSleepy
        if !blink {
            ctx.fillEllipse(in: CGRect(x: x + 27, y: y + 38, width: 7, height: 8))
            ctx.fillEllipse(in: CGRect(x: x + bodyW - 36, y: y + 38, width: 7, height: 8))
        }
        // nose + cheeks (shy/ apologetic get stronger blush)
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fillEllipse(in: CGRect(x: px - 5, y: y + 52, width: 10, height: 7))
        let blushAlpha: CGFloat = (isShy || state == "apologetic") ? 1.0 : 0.8
        ctx.setFillColor(NSColor(calibratedRed: 1, green: 0.55, blue: 0.62, alpha: blushAlpha).cgColor)
        let blushW: CGFloat = (isShy || state == "apologetic") ? 18 : 14
        ctx.fillEllipse(in: CGRect(x: x + 8, y: y + 54, width: blushW, height: 8))
        ctx.fillEllipse(in: CGRect(x: x + bodyW - 8 - blushW, y: y + 54, width: blushW, height: 8))
        // mouth
        ctx.setStrokeColor(NSColor.black.cgColor); ctx.setLineWidth(2)
        ctx.beginPath()
        if isSad {
            ctx.move(to: CGPoint(x: px - 10, y: y + 66)); ctx.addQuadCurve(to: CGPoint(x: px + 10, y: y + 66), control: CGPoint(x: px, y: y + 58))
        } else if isAngry {
            ctx.move(to: CGPoint(x: px - 10, y: y + 62)); ctx.addLine(to: CGPoint(x: px + 10, y: y + 66))
        } else if state == "shy" {
            ctx.move(to: CGPoint(x: px - 7, y: y + 62)); ctx.addQuadCurve(to: CGPoint(x: px + 7, y: y + 62), control: CGPoint(x: px, y: y + 67))
        } else {
            ctx.move(to: CGPoint(x: px - 10, y: y + 60)); ctx.addQuadCurve(to: CGPoint(x: px + 10, y: y + 60), control: CGPoint(x: px, y: y + 70))
        }
        ctx.strokePath()
        // state props
        if isThinking {
            let bx = px + 46; let by = y - 24
            ctx.setFillColor(NSColor.white.withAlphaComponent(0.95).cgColor)
            ctx.setStrokeColor(NSColor.black.withAlphaComponent(0.6).cgColor); ctx.setLineWidth(2)
            for (i, d) in [0.0, 16.0, 30.0].enumerated() {
                let rr = 16.0 - Double(i) * 3.0
                let rect = CGRect(x: bx + d - rr / 2 + sin(t * 5 + d) * 2, y: by - rr / 2, width: rr, height: rr)
                ctx.fillEllipse(in: rect); ctx.strokeEllipse(in: rect)
            }
        }
        if isListening {
            ctx.setStrokeColor(NSColor.systemPink.cgColor); ctx.setLineWidth(3)
            let rr = 62 + 6 * sin(t * 6)
            ctx.strokeEllipse(in: CGRect(x: px - rr, y: py - rr, width: rr * 2, height: rr * 2))
        }
        if isTyping {
            ctx.setFillColor(NSColor(calibratedWhite: 0.2, alpha: 1).cgColor)
            let kb = CGRect(x: px - 42, y: y + bodyH + 4, width: 84, height: 26)
            ctx.addPath(CGPath(roundedRect: kb, cornerWidth: 6, cornerHeight: 6, transform: nil)); ctx.fillPath()
            ctx.setFillColor(NSColor.white.cgColor)
            for row in 0..<2 { for col in 0..<7 {
                ctx.fill(CGRect(x: kb.minX + 8 + CGFloat(col) * 10, y: kb.minY + 5 + CGFloat(row) * 8, width: 6, height: 5))
            } }
        }
        if isAngry {
            // little steam puffs
            ctx.setFillColor(NSColor.systemRed.withAlphaComponent(0.65).cgColor)
            for i in 0..<3 {
                let ox = px + 54 + CGFloat(i) * 8
                let oy = y + 4 - CGFloat(i) * 6 + CGFloat(sin(t * 5 + Double(i))) * 2
                ctx.fillEllipse(in: CGRect(x: ox, y: oy, width: 14, height: 10))
            }
        }
        if isQuestion {
            ctx.setFillColor(NSColor.systemOrange.cgColor)
            ctx.fillEllipse(in: CGRect(x: px + 50, y: y - 26, width: 28, height: 28))
            let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 18), .foregroundColor: NSColor.white]
            ("?" as NSString).draw(at: CGPoint(x: px + 58, y: y - 26), withAttributes: attrs)
        }
        if state == "sad" || state == "error" || state == "apologetic" {
            ctx.setFillColor(NSColor.systemBlue.withAlphaComponent(0.75).cgColor)
            let dropY = y + 46 + CGFloat((sin(t * 3) + 1) * 3)
            ctx.fillEllipse(in: CGRect(x: px - 18, y: dropY, width: 5, height: 9))
            if state == "apologetic" {
                ctx.fillEllipse(in: CGRect(x: px + 38, y: dropY - 4, width: 6, height: 11))
            }
        }
        if state == "error" {
            ctx.setFillColor(NSColor.systemRed.cgColor)
            ctx.fillEllipse(in: CGRect(x: px + 48, y: y - 26, width: 28, height: 28))
            let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 19), .foregroundColor: NSColor.white]
            ("!" as NSString).draw(at: CGPoint(x: px + 58, y: y - 27), withAttributes: attrs)
        }
        if isHappy {
            // little sparkle star beside the head for found/pointing/arrow/celebrate reactions
            ctx.setFillColor(NSColor.systemYellow.withAlphaComponent(0.9).cgColor)
            let cx = px + 56, cy = y - 14, r: CGFloat = 9 + CGFloat(sin(t * 6)) * 1.5
            ctx.beginPath()
            for i in 0..<8 {
                let radius = i % 2 == 0 ? r : r * 0.42
                let angle = CGFloat(i) * .pi / 4 - .pi / 2
                let pt = CGPoint(x: cx + radius * cos(angle), y: cy + radius * sin(angle))
                if i == 0 { ctx.move(to: pt) } else { ctx.addLine(to: pt) }
            }
            ctx.closePath(); ctx.fillPath()
        }
        if isSleepy {
            let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 15), .foregroundColor: NSColor.systemIndigo.withAlphaComponent(0.8)]
            let zx = px + 46 + CGFloat(sin(t * 1.5)) * 4
            ("z" as NSString).draw(at: CGPoint(x: zx, y: y - 20), withAttributes: attrs)
            ("z" as NSString).draw(at: CGPoint(x: zx + 12, y: y - 34), withAttributes: attrs)
        }
        // bubble
        if let bubble = controller.pandaBubble, !bubble.isEmpty {
            let bx = min(max(24, px - 130), frame.width - 310)
            var by = max(70, y - 88)
            if isQuestion { by = max(90, y - 120); px = max(120, px) }
            drawCloud(text: bubble, at: CGPoint(x: bx, y: by), ctx: ctx, stroke: NSColor.black.withAlphaComponent(0.75), fill: NSColor.white.withAlphaComponent(0.96))
            if !controller.pandaBubbleOptions.isEmpty {
                let optionText = controller.pandaBubbleOptions.enumerated().map { "\($0.offset + 1). \($0.element)" }.joined(separator: "   ")
                let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.systemBlue]
                _ = attrs
                (optionText as NSString).draw(at: CGPoint(x: bx + 24, y: by + 8), withAttributes: attrs)
            }
        }
    }

    func drawTimers(ctx: CGContext, now: Double) {
        let active = controller.timers.filter { $0.widget }
        if active.isEmpty { return }
        let cardW: CGFloat = 210
        let cardH: CGFloat = CGFloat(42 + active.count * 28)
        let rect = CGRect(x: bounds.width - cardW - 24, y: 24, width: cardW, height: cardH)
        ctx.setFillColor(NSColor(calibratedWhite: 0.08, alpha: 0.88).cgColor)
        ctx.addPath(CGPath(roundedRect: rect, cornerWidth: 14, cornerHeight: 14, transform: nil)); ctx.fillPath()
        let titleAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white.withAlphaComponent(0.7)]
        ("PANDA TIMERS" as NSString).draw(at: CGPoint(x: rect.minX + 14, y: rect.minY + 10), withAttributes: titleAttrs)
        for (i, timer) in active.enumerated() {
            let remaining = timer.pausedRemaining ?? max(0, timer.dueAt - now)
            let total = Int(remaining)
            let mins = total / 60
            let secs = total % 60
            let text = String(format: "%-12@  %02d:%02d", timer.label.prefix(12) as NSString, mins, secs)
            let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedSystemFont(ofSize: 14, weight: .medium), .foregroundColor: timer.pausedRemaining != nil ? NSColor.systemOrange : NSColor.white]
            (text as NSString).draw(at: CGPoint(x: rect.minX + 14, y: rect.minY + 32 + CGFloat(i) * 28), withAttributes: attrs)
        }
    }
}

final class OverlayWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    let controller = PandaController()
    var window: OverlayWindow?
    var view: OverlayView?
    var timer: Timer?
    var listener: NWListener?
    var voice: PandaVoice?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        let screens = NSScreen.screens
        let union = screens.reduce(screens[0].frame) { $0.union($1.frame) }
        let window = OverlayWindow(contentRect: union, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.overlayWindow)) + 1)
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        let view = OverlayView(controller: controller)
        view.frame = CGRect(origin: .zero, size: union.size)
        controller.view = view
        window.contentView = view
        window.orderFrontRegardless()
        self.window = window
        self.view = view
        timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            self?.controller.tick()
            self?.view?.needsDisplay = true
        }
        RunLoop.main.add(timer!, forMode: .common)
        startServer()
        print("panda-helper listening on 127.0.0.1:\(pandaPort)")
        let voice = PandaVoice(controller: controller)
        controller.voice = voice
        self.voice = voice
        voice.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        voice?.stop()
    }

    func startServer() {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        guard let listener = try? NWListener(using: params, on: NWEndpoint.Port(rawValue: pandaPort)!) else {
            print("panda-helper: cannot listen on \(pandaPort)")
            return
        }
        self.listener = listener
        listener.newConnectionHandler = { [weak self] conn in
            self?.handleConnection(conn)
        }
        listener.start(queue: DispatchQueue(label: "panda.http"))
    }

    func handleConnection(_ conn: NWConnection) {
        conn.start(queue: DispatchQueue(label: "panda.conn"))
        readRequest(conn, buffer: Data())
    }

    func readRequest(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, isComplete, error in
            guard let self = self else { return }
            var buf = buffer
            if let data = data { buf.append(data) }
            if let range = buf.range(of: Data("\r\n\r\n".utf8)) {
                let header = String(data: buf.subdata(in: 0..<range.lowerBound), encoding: .utf8) ?? ""
                var contentLength = 0
                for line in header.split(separator: "\r\n") {
                    if line.lowercased().hasPrefix("content-length:") {
                        contentLength = Int(line.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)) ?? 0
                    }
                }
                let bodyStart = range.upperBound
                if buf.count - bodyStart < contentLength {
                    self.readRequest(conn, buffer: buf)
                    return
                }
                let bodyData = buf.subdata(in: bodyStart..<(bodyStart + contentLength))
                self.respond(conn: conn, header: header, body: bodyData)
                return
            }
            if isComplete || error != nil {
                conn.cancel()
                return
            }
            self.readRequest(conn, buffer: buf)
        }
    }

    func respond(conn: NWConnection, header: String, body: Data) {
        let firstLine = header.split(separator: "\r\n").first.map(String.init) ?? ""
        let parts = firstLine.split(separator: " ")
        let path = parts.count > 1 ? String(parts[1]) : "/"
        let parsed = (try? JSONSerialization.jsonObject(with: body, options: [])) as? [String: Any] ?? [:]
        let method = path == "/rpc" ? str(parsed["method"]) : (path == "/ping" ? "ping" : (path == "/state" ? "state" : "unknown"))
        let params = path == "/rpc" ? dict(parsed["params"]) : [:]
        DispatchQueue.main.sync {
            let result = self.controller.handle(method: method, params: params)
            let payload = jsonData(result)
            let headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(payload.count)\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n"
            var out = Data(headers.utf8)
            out.append(payload)
            conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()

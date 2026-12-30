import Foundation
import AVFoundation
import AppKit
import CoreGraphics
import ApplicationServices
import Darwin

/// Voice assistant for the Panda overlay.
/// Attention is OFF by default. Once enabled (attention.enable / attention.toggle RPC or manual hotkey),
/// wake word (configurable name, default "Panda", in Latin or other scripts), push-to-talk or manual
/// listening open an attention window -> local Whisper transcription -> OpenCode's local text-generation
/// endpoint for the intent -> desktop action + spoken reply. Ambient speech without a wake word is ignored
/// and stop phrases ("stop", "cancel", "never mind", "Panda stop", ...) cancel attention/commands.
final class PandaVoice {
    private weak var controller: PandaController?

    private let stateLock = NSLock()
    private var busy = false
    private var stopped = false
    private var lastTranscript = ""
    private var attentionEnabled = false
    private var wakeName = "Panda"
    private var extraWakeWords: [String] = []
    private var customStopPhrases: [String]?
    private var attentionUntil: TimeInterval = 0
    private var attentionMode = ""

    private let workQueue = DispatchQueue(label: "panda.voice.work")
    private let logQueue = DispatchQueue(label: "panda.voice.log")

    private var engine: AVAudioEngine?
    private var logURL: URL?
    private let home = FileManager.default.homeDirectoryForCurrentUser.path
    private var whisperCLI: String?
    private var whisperModel: String?
    private var sayVoices: [String: String] = [:]

    // VAD state (only touched on the audio tap thread).
    private var noiseFloor: Float = 0.004
    private var utterance: [Float] = []
    private var preroll: [Float] = []
    private var inSpeech = false
    private var speechSamples = 0
    private var silenceSamples = 0
    private let preRollLimit = 4800      // 0.3 s @ 16 kHz
    private let silenceLimit = 12800     // 0.8 s @ 16 kHz
    private let maxUtterance = 192000    // 12 s @ 16 kHz
    private let minSpeech = 1600         // 0.1 s @ 16 kHz

    // Conversation state (workQueue only).
    private var awaitingUntil: TimeInterval = 0
    private var pendingOriginal: String?
    private var pendingContext: String?
    private var pendingEmail: [String: String] = [:]
    private var recentHistory: [String] = []

    // UI generation counter (main thread only).
    private var uiSeq = 0

    private let defaultPandaWakeWords = [
        "पांडा", "पान्डा", "पाण्डा", "پانڈا", "پاندا", "熊猫", "パンダ", "판다",
        "панда", "פנדה", "باندا", "แพนด้า", "ಪಾಂಡಾ", "பாண்டா", "పాండా", "পান্ডা",
        "പാണ്ട", "પાંડા", "ਪਾਂਡਾ"
    ]

    private let greetingWords: Set<String> = [
        "hey", "hi", "hello", "ok", "okay", "yo", "oi", "oh", "uh", "um", "er", "ah",
        "so", "well", "and", "but", "arre", "arey", "are", "acha", "accha"
    ]

    private let knownSites: [String: String] = [
        "youtube": "https://www.youtube.com",
        "yt": "https://www.youtube.com",
        "gmail": "https://mail.google.com",
        "google mail": "https://mail.google.com",
        "google": "https://www.google.com",
        "whatsapp": "https://web.whatsapp.com",
        "whatsapp web": "https://web.whatsapp.com",
        "spotify": "https://open.spotify.com",
        "github": "https://github.com",
        "maps": "https://maps.google.com",
        "google maps": "https://maps.google.com",
        "chatgpt": "https://chatgpt.com",
        "claude": "https://claude.ai",
        "twitter": "https://x.com",
        "instagram": "https://www.instagram.com",
        "facebook": "https://www.facebook.com",
        "linkedin": "https://www.linkedin.com",
        "netflix": "https://www.netflix.com",
        "drive": "https://drive.google.com",
        "google drive": "https://drive.google.com",
        "calendar": "https://calendar.google.com",
        "docs": "https://docs.google.com",
        "sheets": "https://sheets.google.com",
        "reddit": "https://www.reddit.com"
    ]

    private struct Outcome {
        var state: String
        var bubble: String
        var say: String
        var lang: String
        var awaiting: TimeInterval = 0
        var context: String? = nil
    }

    init(controller: PandaController) {
        self.controller = controller
    }

    // MARK: - Lifecycle

    func start() {
        setupDirs()
        whisperCLI = resolveExecutable(env: "PANDA_WHISPER_CLI", candidates: [
            "/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"
        ])
        let envModel = ProcessInfo.processInfo.environment["PANDA_WHISPER_MODEL"]
        whisperModel = envModel ?? "\(home)/Library/Application Support/panda-voice/models/ggml-large-v3-turbo-q5_0.bin"
        let cliOK = FileManager.default.isExecutableFile(atPath: whisperCLI ?? "")
        let modelOK = FileManager.default.fileExists(atPath: whisperModel ?? "")
        vlog("voice starting whisper=\(whisperCLI ?? "missing") modelOK=\(modelOK)")
        if !(cliOK && modelOK) {
            vlog("whisper unavailable (cli=\(cliOK) model=\(modelOK)); voice commands cannot be transcribed")
        }
        workQueue.async { [weak self] in self?.loadVoices() }
        vlog("attention off by default; enable via attention.enable or attention.toggle")
    }

    func stop() {
        stateLock.lock()
        stopped = true
        attentionUntil = 0
        attentionMode = ""
        stateLock.unlock()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.stopEngine()
            self.vlog("voice stopped")
        }
    }

    func status() -> [String: Any] {
        stateLock.lock()
        let b = busy, s = stopped, t = lastTranscript, enabled = attentionEnabled, name = wakeName
        let active = engine != nil && !s && enabled
        stateLock.unlock()
        return [
            "ok": true,
            "active": active,
            "enabled": enabled,
            "name": name,
            "state": attentionStateName(),
            "busy": b,
            "listening": enabled && !s && !b,
            "lastTranscript": t,
            "whisper": whisperCLI ?? "",
            "model": whisperModel ?? ""
        ]
    }

    // MARK: - Attention (off by default, configurable wake word, PTT, manual toggle, stop phrase)

    private func isAttentionEnabled() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return attentionEnabled
    }

    private func attentionStateName() -> String {
        stateLock.lock()
        let enabled = attentionEnabled
        let busyNow = busy || stopped
        let until = attentionUntil
        let mode = attentionMode
        stateLock.unlock()
        if !enabled { return "off" }
        if busyNow { return "processing" }
        if Date().timeIntervalSince1970 < until { return mode == "ptt" ? "capturing" : "listening" }
        return "idle"
    }

    private func attentionWindowOpen() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return Date().timeIntervalSince1970 < attentionUntil
    }

    private func openAttentionWindow(seconds: TimeInterval, mode: String) {
        stateLock.lock()
        attentionUntil = Date().timeIntervalSince1970 + seconds
        attentionMode = mode
        stateLock.unlock()
    }

    private func clearAttentionWindow() {
        stateLock.lock()
        attentionUntil = 0
        attentionMode = ""
        stateLock.unlock()
    }

    private func resolvedWakeWords() -> [String] {
        stateLock.lock()
        let name = wakeName
        let extra = extraWakeWords
        stateLock.unlock()
        var words = [name] + extra
        if name.lowercased() == "panda" { words.append(contentsOf: defaultPandaWakeWords) }
        return words
    }

    private func resolvedStopPhrases() -> [String] {
        stateLock.lock()
        let name = wakeName
        let custom = customStopPhrases
        stateLock.unlock()
        if let custom = custom { return custom }
        let lower = name.lowercased()
        return [
            "stop", "stop it", "stop that", "cancel", "never mind", "nevermind", "abort",
            "quiet", "be quiet", "shut up", "that's enough", "enough", "ruko", "bas", "chup", "band karo",
            "stop \(lower)", "cancel \(lower)", "shut up \(lower)"
        ]
    }

    func attentionStatus() -> [String: Any] {
        stateLock.lock()
        let enabled = attentionEnabled
        let name = wakeName
        let until = attentionUntil
        let mode = attentionMode
        let busyNow = busy || stopped
        let active = engine != nil && !stopped && enabled
        let transcript = lastTranscript
        stateLock.unlock()
        let now = Date().timeIntervalSince1970
        let windowOpen = enabled && !busyNow && now < until
        var state = "idle"
        if !enabled { state = "off" }
        else if busyNow { state = "processing" }
        else if windowOpen { state = mode == "ptt" ? "capturing" : "listening" }
        return [
            "ok": true,
            "enabled": enabled,
            "name": name,
            "state": state,
            "mode": mode,
            "active": active,
            "listening": windowOpen,
            "remainingMs": windowOpen ? (until - now) * 1000 : 0,
            "busy": busyNow,
            "wakeWords": resolvedWakeWords(),
            "stopPhrases": resolvedStopPhrases(),
            "lastTranscript": transcript,
            "whisper": whisperCLI ?? "",
            "model": whisperModel ?? ""
        ]
    }

    func configureAttention(_ params: [String: Any]) -> [String: Any] {
        stateLock.lock()
        if let rawName = params["name"] as? String {
            let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { wakeName = trimmed }
        }
        if let rawWords = params["wakeWords"] as? [Any] {
            extraWakeWords = rawWords.map { str($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        }
        if let rawStops = params["stopPhrases"] as? [Any] {
            let stops = rawStops.map { str($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            customStopPhrases = stops.isEmpty ? nil : stops
        }
        stateLock.unlock()
        if params["enabled"] != nil {
            _ = setAttentionEnabled(boolv(params["enabled"]))
        }
        return attentionStatus()
    }

    func setAttentionEnabled(_ on: Bool, openListening: Bool = false) -> [String: Any] {
        stateLock.lock()
        attentionEnabled = on
        if !on {
            attentionUntil = 0
            attentionMode = ""
        }
        stateLock.unlock()
        if on {
            vlog("attention enabled")
            requestEngineStart()
            if openListening {
                openAttentionWindow(seconds: 12, mode: "manual")
                playSound("pop")
                present(state: "listening", bubble: "Yes?", resetAfter: 12)
            }
        } else {
            vlog("attention disabled")
            clearAttentionWindow()
            stopEngine()
            present(state: "idle", bubble: "", resetAfter: nil)
        }
        return attentionStatus()
    }

    private func requestEngineStart() {
        stateLock.lock()
        let stoppedNow = stopped
        stateLock.unlock()
        guard !stoppedNow else { return }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            startEngine()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    self.vlog("microphone permission granted=\(granted)")
                    if granted && self.isAttentionEnabled() {
                        self.startEngine()
                    } else if !granted {
                        self.present(state: "sad", bubble: "Microphone access is needed for Panda voice.", resetAfter: 6)
                    }
                }
            }
        default:
            vlog("microphone permission denied")
            present(state: "sad", bubble: "Microphone access is off. Enable it for OpenCode in System Settings.", resetAfter: 6)
        }
    }

    private func stopEngine() {
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
        inSpeech = false
        utterance = []
        preroll = []
        silenceSamples = 0
        speechSamples = 0
    }

    /// Manual/hotkey toggle: off -> enable + listen, listening -> close, idle -> listen, processing -> stop.
    func toggleAttention() -> [String: Any] {
        if !isAttentionEnabled() {
            return setAttentionEnabled(true, openListening: true)
        }
        if attentionStateName() == "processing" {
            return stopAttention()
        }
        if attentionWindowOpen() {
            clearAttentionWindow()
            present(state: "idle", bubble: "", resetAfter: nil)
            vlog("manual attention closed")
            return attentionStatus()
        }
        openAttentionWindow(seconds: 12, mode: "manual")
        playSound("pop")
        present(state: "listening", bubble: "Yes?", resetAfter: 12)
        vlog("manual attention opened")
        return attentionStatus()
    }

    /// Push-to-talk: with text runs it immediately as a command (skips wake word); without text opens a
    /// listening window so the next utterance is captured as a command.
    func pushToTalk(_ text: String) -> [String: Any] {
        guard isAttentionEnabled() else {
            vlog("push-to-talk ignored: attention off")
            return ["ok": false, "error": "off", "state": "off", "enabled": false]
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            vlog("push-to-talk command: \(trimmed)")
            return runTextCommand(trimmed)
        }
        openAttentionWindow(seconds: 12, mode: "ptt")
        playSound("pop")
        present(state: "listening", bubble: "", resetAfter: 12)
        return attentionStatus()
    }

    func stopAttention() -> [String: Any] {
        clearAttentionWindow()
        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.awaitingUntil = 0
            self.pendingContext = nil
            self.pendingEmail = [:]
            self.pendingOriginal = nil
        }
        playSound("pop")
        present(state: "idle", bubble: "Okay.", resetAfter: 2.5)
        vlog("attention stopped")
        return attentionStatus()
    }

    /// Text input path for debugging/testing over RPC (skips audio capture and wake-word check).
    func runTextCommand(_ text: String) -> [String: Any] {
        guard isAttentionEnabled() else {
            vlog("text command ignored: attention off")
            return ["ok": false, "error": "off"]
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ["ok": false, "error": "empty"] }
        if isBusyLocked() {
            vlog("text command ignored: busy")
            return ["ok": false, "error": "busy"]
        }
        setBusy(true)
        present(state: "thinking", bubble: "", resetAfter: nil)
        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.awaitingUntil = 0
            self.pendingOriginal = nil
            self.pendingContext = nil
            self.pendingEmail = [:]
            self.processCommand(trimmed, followUp: false, context: nil)
            self.setBusy(false)
            self.vlog("ready")
        }
        return ["ok": true, "queued": true, "text": trimmed]
    }

    // MARK: - Logging & helpers

    private func setupDirs() {
        let dir = "\(home)/Library/Application Support/panda-voice"
        try? FileManager.default.createDirectory(atPath: dir + "/tmp", withIntermediateDirectories: true)
        let url = URL(fileURLWithPath: dir + "/voice.log")
        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
           let size = attrs[.size] as? NSNumber, size.intValue > 2_000_000 {
            try? FileManager.default.removeItem(at: url)
        }
        logURL = url
    }

    private func vlog(_ message: String) {
        let ts = ISO8601DateFormatter().string(from: Date())
        let line = "[\(ts)] \(message)\n"
        guard let url = logURL, let data = line.data(using: .utf8) else { return }
        logQueue.async {
            if let handle = try? FileHandle(forWritingTo: url) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                try? data.write(to: url)
            }
        }
    }

    private func resolveExecutable(env: String, candidates: [String]) -> String? {
        if let v = ProcessInfo.processInfo.environment[env], !v.isEmpty { return v }
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) { return c }
        return nil
    }

    private func isBusyLocked() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return busy || stopped || !attentionEnabled
    }

    private func setBusy(_ value: Bool) {
        stateLock.lock()
        busy = value
        stateLock.unlock()
    }

    private func loadVoices() {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        process.arguments = ["-v", "?"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            let output = String(data: data, encoding: .utf8) ?? ""
            let regex = try? NSRegularExpression(pattern: #"^(.+?)\s+([a-z]{2,3})_([A-Z]{2})\s*$"#)
            for line in output.split(separator: "\n") {
                let first = String(line).components(separatedBy: "#").first ?? ""
                let trimmed = first.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let regex = regex, let m = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
                      let nameRange = Range(m.range(at: 1), in: trimmed),
                      let langRange = Range(m.range(at: 2), in: trimmed) else { continue }
                let name = String(trimmed[nameRange]).trimmingCharacters(in: .whitespaces)
                let lang = String(trimmed[langRange]).lowercased()
                if sayVoices[lang] == nil { sayVoices[lang] = name }
            }
            vlog("loaded \(sayVoices.count) TTS language voices")
        } catch {
            vlog("say -v ? failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Audio capture + VAD

    private func startEngine() {
        stateLock.lock()
        let isStopped = stopped
        stateLock.unlock()
        guard !isStopped, engine == nil else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            vlog("no microphone input format")
            return
        }
        let channels = format.channelCount
        guard let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: channels, interleaved: false),
              let converter = AVAudioConverter(from: format, to: target) else {
            vlog("could not create audio converter")
            return
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
            self?.handleTap(buffer, converter: converter, target: target)
        }
        engine.prepare()
        do {
            try engine.start()
            self.engine = engine
            vlog("microphone started sr=\(format.sampleRate) ch=\(channels)")
        } catch {
            vlog("microphone start failed: \(error.localizedDescription)")
        }
    }

    private func handleTap(_ buffer: AVAudioPCMBuffer, converter: AVAudioConverter, target: AVAudioFormat) {
        if isBusyLocked() { return }
        let ratio = 16000.0 / max(1.0, buffer.format.sampleRate)
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        var supplied = false
        var convErr: NSError?
        let status = converter.convert(to: out, error: &convErr) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, convErr == nil else { return }
        let frames = Int(out.frameLength)
        guard frames > 0, let channels = out.floatChannelData else { return }
        let channelCount = Int(out.format.channelCount)
        var chunk = [Float](repeating: 0, count: frames)
        for c in 0..<channelCount {
            let samples = channels[c]
            for i in 0..<frames { chunk[i] += samples[i] }
        }
        if channelCount > 1 {
            let scale = 1.0 / Float(channelCount)
            for i in 0..<frames { chunk[i] *= scale }
        }
        processVAD(chunk)
    }

    private func processVAD(_ chunk: [Float]) {
        if isBusyLocked() { return }
        var energy: Float = 0
        for s in chunk { energy += s * s }
        let rms = sqrt(energy / Float(max(1, chunk.count)))
        let speechThreshold = max(0.018, noiseFloor * 4.0)
        let silenceThreshold = max(0.010, noiseFloor * 2.2)

        if !inSpeech {
            if rms > speechThreshold {
                inSpeech = true
                speechSamples = chunk.count
                silenceSamples = 0
                utterance = preroll
                utterance.append(contentsOf: chunk)
                preroll.removeAll(keepingCapacity: true)
                // Only show the listening pose when an attention window is actually open, so ambient
                // speech does not make Panda look like it is listening.
                if attentionWindowOpen() {
                    present(state: "listening", bubble: "", resetAfter: nil)
                }
            } else {
                noiseFloor = max(0.0015, min(0.06, noiseFloor * 0.97 + rms * 0.03))
                preroll.append(contentsOf: chunk)
                if preroll.count > preRollLimit {
                    preroll.removeFirst(preroll.count - preRollLimit)
                }
            }
        } else {
            utterance.append(contentsOf: chunk)
            if rms > silenceThreshold {
                silenceSamples = 0
                if rms > speechThreshold { speechSamples += chunk.count }
            } else {
                silenceSamples += chunk.count
            }
            if silenceSamples >= silenceLimit || utterance.count >= maxUtterance {
                let samples = utterance
                let enough = speechSamples >= minSpeech
                inSpeech = false
                utterance = []
                preroll = []
                silenceSamples = 0
                speechSamples = 0
                if enough { enqueue(samples) }
            }
        }
    }

    private func enqueue(_ samples: [Float]) {
        stateLock.lock()
        if busy || stopped {
            stateLock.unlock()
            return
        }
        busy = true
        stateLock.unlock()
        present(state: "thinking", bubble: "", resetAfter: nil)
        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.handleUtterance(samples)
            self.setBusy(false)
            self.vlog("ready")
        }
    }

    // MARK: - Transcription

    private func handleUtterance(_ samples: [Float]) {
        let seconds = Double(samples.count) / 16000.0
        guard seconds >= 0.2 else { return }
        let tmpDir = "\(home)/Library/Application Support/panda-voice/tmp"
        try? FileManager.default.createDirectory(atPath: tmpDir, withIntermediateDirectories: true)
        let base = "\(tmpDir)/utt-\(Int(Date().timeIntervalSince1970 * 1000))"
        let wavURL = URL(fileURLWithPath: base + ".wav")
        guard writeWAV(samples, to: wavURL) else {
            vlog("wav write failed")
            return
        }
        let started = Date()
        guard let result = transcribe(wavURL: wavURL) else {
            present(state: "idle", bubble: "", resetAfter: nil)
            return
        }
        let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        stateLock.lock()
        lastTranscript = text
        stateLock.unlock()
        vlog(String(format: "heard (%.1fs audio, %.1fs stt, lang=%@): %@", seconds, Date().timeIntervalSince(started), result.lang, text))
        guard !text.isEmpty else {
            present(state: "idle", bubble: "", resetAfter: nil)
            return
        }
        let now = Date().timeIntervalSince1970
        let followUp = now < awaitingUntil || attentionWindowOpen()
        // Stop phrase works whenever Panda is attentive (listening window, follow-up or PTT capture).
        if followUp, let stop = stopPhrase(in: text) {
            vlog("stop phrase: \(stop)")
            clearAttentionWindow()
            awaitingUntil = 0
            pendingContext = nil
            pendingEmail = [:]
            pendingOriginal = nil
            playSound("pop")
            present(state: "idle", bubble: "Okay.", resetAfter: 2.5)
            return
        }
        let match = wakeMatch(in: text)
        if match.matched {
            let cmd = match.command
            if cmd.isEmpty {
                awaitingUntil = now + 12
                pendingOriginal = nil
                pendingContext = nil
                pendingEmail = [:]
                openAttentionWindow(seconds: 12, mode: "wake")
                let question = "Yes?"
                vlog("wake word only; listening for command")
                playSound("pop")
                speak(question, lang: "en")
                present(state: "listening", bubble: question, resetAfter: 12)
                return
            }
            if let stop = stopPhrase(in: cmd) {
                vlog("stop phrase after wake: \(stop)")
                clearAttentionWindow()
                awaitingUntil = 0
                pendingContext = nil
                pendingEmail = [:]
                pendingOriginal = nil
                playSound("pop")
                present(state: "idle", bubble: "Okay.", resetAfter: 2.5)
                return
            }
            clearAttentionWindow()
            pendingEmail = [:]
            pendingContext = nil
            processCommand(cmd, followUp: false, context: nil)
        } else if followUp {
            clearAttentionWindow()
            processCommand(text, followUp: true, context: pendingContext)
        } else {
            vlog("no wake word; ignored")
            // Ambient speech: leave Panda alone unless it was showing a listening pose.
            if controller?.pandaState == "listening" {
                present(state: "idle", bubble: "", resetAfter: nil)
            }
        }
    }

    private func transcribe(wavURL: URL) -> (text: String, lang: String)? {
        guard let cli = whisperCLI, let model = whisperModel,
              FileManager.default.isExecutableFile(atPath: cli),
              FileManager.default.fileExists(atPath: model) else { return nil }
        let base = wavURL.deletingPathExtension().path
        let process = Process()
        process.executableURL = URL(fileURLWithPath: cli)
        process.arguments = ["-m", model, "-f", wavURL.path, "-l", "auto", "-nt", "-np", "-t", "6", "-oj", "-of", base]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            vlog("whisper spawn failed: \(error.localizedDescription)")
            return nil
        }
        let deadline = Date().addingTimeInterval(28)
        while process.isRunning && Date() < deadline { usleep(50_000) }
        if process.isRunning {
            process.terminate()
            vlog("whisper timeout")
            return nil
        }
        let jsonPath = base + ".json"
        defer {
            try? FileManager.default.removeItem(atPath: jsonPath)
            try? FileManager.default.removeItem(at: wavURL)
        }
        guard let data = FileManager.default.contents(atPath: jsonPath),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            vlog("whisper returned no json (status=\(process.terminationStatus))")
            return nil
        }
        var text = ""
        if let segments = obj["transcription"] as? [[String: Any]] {
            for seg in segments {
                if let t = seg["text"] as? String { text += t }
            }
        }
        var lang = "en"
        if let result = obj["result"] as? [String: Any], let detected = result["language"] as? String {
            lang = detected
        }
        return (text, lang)
    }

    private func writeWAV(_ samples: [Float], to url: URL) -> Bool {
        let sampleRate: UInt32 = 16000
        let dataSize = UInt32(samples.count * 2)
        var data = Data()
        func appendLE<T>(_ value: T) {
            var v = value
            withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
        }
        data.append("RIFF".data(using: .ascii)!)
        appendLE(UInt32(36) + dataSize)
        data.append("WAVEfmt ".data(using: .ascii)!)
        appendLE(UInt32(16))
        appendLE(UInt16(1))
        appendLE(UInt16(1))
        appendLE(sampleRate)
        appendLE(sampleRate * 2)
        appendLE(UInt16(2))
        appendLE(UInt16(16))
        data.append("data".data(using: .ascii)!)
        appendLE(dataSize)
        var pcm = Data(capacity: samples.count * 2)
        for sample in samples {
            let clamped = max(-1.0, min(1.0, sample))
            var value = Int16(clamped * 32767.0).littleEndian
            withUnsafeBytes(of: &value) { pcm.append(contentsOf: $0) }
        }
        data.append(pcm)
        do {
            try data.write(to: url)
            return true
        } catch {
            return false
        }
    }

    // MARK: - Wake word

    /// Wake word only matches at the START of an utterance (optionally after a short greeting such as
    /// "hey"/"ok"), so ambient sentences that merely mention the name are ignored.
    private func wakeMatch(in text: String) -> (command: String, matched: Bool) {
        var tokens: [(low: String, range: Range<String.Index>)] = []
        text.enumerateSubstrings(in: text.startIndex..<text.endIndex, options: [.byWords]) { substring, range, _, _ in
            guard let substring = substring else { return }
            let low = self.normalizedWord(substring)
            if !low.isEmpty { tokens.append((low, range)) }
        }
        guard !tokens.isEmpty else { return (text, false) }
        var start = 0
        var greetings = 0
        while start < tokens.count && greetings < 2 && greetingWords.contains(tokens[start].low) {
            start += 1
            greetings += 1
        }
        guard start < tokens.count else { return (text, false) }
        for phrase in resolvedWakeWords() {
            let parts = normalizedWords(phrase)
            guard !parts.isEmpty, start + parts.count <= tokens.count else { continue }
            var ok = true
            for j in 0..<parts.count {
                if !wordMatches(tokens[start + j].low, parts[j]) {
                    ok = false
                    break
                }
            }
            if !ok { continue }
            let lastRange = tokens[start + parts.count - 1].range
            var rest = String(text[lastRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            rest = rest.trimmingCharacters(in: CharacterSet(charactersIn: " ,.:;!?-\n\t"))
            if rest.lowercased().hasPrefix("'s ") { rest = String(rest.dropFirst(3)) }
            return (rest, true)
        }
        return (text, false)
    }

    private func normalizedWord(_ raw: String) -> String {
        var low = raw.lowercased().folding(options: [.diacriticInsensitive, .widthInsensitive], locale: nil)
        if low.hasSuffix("'s") || low.hasSuffix("’s") { low = String(low.dropLast(2)) }
        return low.trimmingCharacters(in: CharacterSet(charactersIn: "'’"))
    }

    private func normalizedWords(_ phrase: String) -> [String] {
        phrase.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map { normalizedWord(String($0)) }.filter { !$0.isEmpty }
    }

    private func isLatinWord(_ word: String) -> Bool {
        word.unicodeScalars.allSatisfy { $0.value < 0x250 }
    }

    private func wordMatches(_ spoken: String, _ expected: String) -> Bool {
        if spoken == expected { return true }
        guard isLatinWord(spoken), isLatinWord(expected) else {
            return spoken.hasPrefix(expected) || expected.hasPrefix(spoken)
        }
        // Latin wake words tolerate one STT edit when the first letter matches ("pando"/"pandaa"/"pnda").
        guard spoken.count >= 4, expected.count >= 4, spoken.first == expected.first else { return false }
        if abs(spoken.count - expected.count) > 1 { return false }
        return editDistance(spoken, expected) <= 1
    }

    private func normalizedSentence(_ text: String) -> String {
        let lowered = text.lowercased().folding(options: [.widthInsensitive], locale: nil)
        var out = ""
        for ch in lowered {
            if ch.isLetter || ch.isNumber {
                out.append(ch)
            } else if ch == "'" || ch == "’" {
                continue
            } else {
                out.append(" ")
            }
        }
        return out.split(whereSeparator: { $0 == " " || $0 == "\t" || $0 == "\n" }).joined(separator: " ")
    }

    /// Returns the stop phrase when the whole utterance is a stop/cancel command (optionally after a
    /// greeting/wake name and with trailing "please"/"now"). "stop the timer" is NOT a stop phrase.
    private func stopPhrase(in text: String) -> String? {
        let stops = resolvedStopPhrases()
        let normalizedStops = stops.map { ($0, normalizedSentence($0)) }.filter { !$0.1.isEmpty }
        guard !normalizedStops.isEmpty else { return nil }
        var words = normalizedSentence(text).split(separator: " ").map(String.init)
        guard !words.isEmpty else { return nil }
        var start = 0
        var greetings = 0
        while start < words.count && greetings < 2 && greetingWords.contains(words[start]) {
            start += 1
            greetings += 1
        }
        words = Array(words.dropFirst(start))
        guard !words.isEmpty else { return nil }
        for phrase in resolvedWakeWords() {
            let parts = normalizedWords(phrase)
            guard !parts.isEmpty, parts.count < words.count else { continue }
            var ok = true
            for j in 0..<parts.count {
                if !wordMatches(words[j], parts[j]) {
                    ok = false
                    break
                }
            }
            if ok {
                words = Array(words.dropFirst(parts.count))
                break
            }
        }
        let fillers: Set<String> = ["please", "now", "thanks", "pls", "kindly"]
        while words.count > 1 && fillers.contains(words[words.count - 1]) { words.removeLast() }
        let candidate = words.joined(separator: " ")
        for (phrase, normalized) in normalizedStops where normalized == candidate { return phrase }
        return nil
    }

    private func editDistance(_ a: String, _ b: String) -> Int {
        let ac = Array(a), bc = Array(b)
        if ac.isEmpty { return bc.count }
        if bc.isEmpty { return ac.count }
        var prev = Array(0...bc.count)
        var cur = [Int](repeating: 0, count: bc.count + 1)
        for i in 1...ac.count {
            cur[0] = i
            for j in 1...bc.count {
                let cost = ac[i - 1] == bc[j - 1] ? 0 : 1
                cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            }
            prev = cur
        }
        return prev[bc.count]
    }

    // MARK: - Intent (local OpenCode server LLM)

    private func processCommand(_ command: String, followUp: Bool, context: String?) {
        var cmd = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cmd.isEmpty else { return }
        if cmd.count > 600 { cmd = String(cmd.prefix(600)) }
        if !followUp {
            pendingOriginal = cmd
            pendingEmail = [:]
            pendingContext = nil
        } else if pendingOriginal == nil {
            pendingOriginal = cmd
        }
        var contextParts: [String] = []
        let frontName = frontmostAppName()
        if !frontName.isEmpty {
            contextParts.append("Frontmost app right now: \(frontName)")
        }
        if !recentHistory.isEmpty {
            contextParts.append("Recent commands and actions (oldest first):\n" + recentHistory.suffix(8).joined(separator: "\n"))
        }
        let pending = followUp ? (context ?? pendingContext) : pendingContext
        if let c = pending, !c.isEmpty {
            contextParts.append(c)
        }
        let contextForLLM = contextParts.isEmpty ? nil : contextParts.joined(separator: "\n")
        vlog("command followUp=\(followUp): \(cmd)")
        let action: [String: Any]?
        if let local = localAction(for: cmd) {
            vlog("local action (no LLM): \(local)")
            action = local
        } else {
            let llm = askLLM(command: cmd, context: contextForLLM)
            if let llm = llm, let parsed = parseJSONObject(llm) {
                action = parsed
            } else {
                if llm == nil { vlog("llm unavailable; trying local fallback") }
                action = fallbackAction(for: cmd)
            }
        }
        guard let action = action else {
            let msg = "Sorry, I couldn't understand that."
            remember("User: \(cmd) -> could not understand")
            finish(Outcome(state: "sad", bubble: msg, say: msg, lang: "en"))
            return
        }
        vlog("action: \(action)")
        let outcome = perform(action: action, command: cmd, followUp: followUp)
        remember("User: \(cmd) -> \(summaryOf(action: action, outcome: outcome))")
        finish(outcome)
    }

    private func frontmostAppName() -> String {
        if Thread.isMainThread {
            return NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
        }
        var name = ""
        DispatchQueue.main.sync {
            name = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
        }
        return name
    }

    private func remember(_ line: String) {
        recentHistory.append(line)
        if recentHistory.count > 8 {
            recentHistory.removeFirst(recentHistory.count - 8)
        }
    }

    private func summaryOf(action: [String: Any], outcome: Outcome) -> String {
        let kind = str(action["action"])
        let reply = outcome.say.trimmingCharacters(in: .whitespacesAndNewlines)
        let suffix = reply.isEmpty ? "" : " (said: \(reply))"
        switch kind {
        case "open_app":
            return "opened app \(str(action["name"]))\(suffix)"
        case "open_url":
            return "opened URL \(str(action["url"]))\(suffix)"
        case "search_web":
            return "web search for \(str(action["query"]))\(suffix)"
        case "computer":
            let steps = (action["steps"] as? [[String: Any]]) ?? []
            let verbs = steps.map { str($0["do"]) }.filter { !$0.isEmpty }.joined(separator: ", ")
            return "computer steps [\(verbs)]\(suffix)"
        case "draw":
            return "drew on screen\(suffix)"
        case "compose_email":
            return "composed an email draft\(suffix)"
        default:
            return reply.isEmpty ? kind : reply
        }
    }

    private func serviceCredentials() -> (url: String, password: String)? {
        let path = "\(home)/.local/state/opencode/service.json"
        guard let data = FileManager.default.contents(atPath: path),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let url = obj["url"] as? String, !url.isEmpty,
              let password = obj["password"] as? String, !password.isEmpty else { return nil }
        return (url, password)
    }

    private func askLLM(command: String, context: String?) -> String? {
        guard let creds = serviceCredentials() else {
            vlog("LLM skipped: no OpenCode service credentials")
            return nil
        }
        let apps = installedAppNames().joined(separator: ", ")
        let awareness = "Context awareness:\n- The lines under \"Conversation context\" show the frontmost app right now and the last commands you executed; use them as the current situation.\n- If the user says \"search X\", \"find Y\", \"type ...\", \"click ...\" or a similar follow-up right after opening an app/site (for example WhatsApp), perform it INSIDE that app/site using computer steps. Do NOT switch to Google or start a web search unless the user explicitly says to search the web/Google, or the current app is a web browser and a web search is clearly what they mean.\n- search_web is ONLY for explicit web/Google searches or fresh/current information. Never use it for searching inside an open app such as WhatsApp, Mail, or Notes.\n- Prefer the app already open in front of the user over opening a new app or website.\n"
        let contextText = (context?.isEmpty == false) ? context! : "No previous commands yet."
        let contextBlock = "Conversation context:\n\(awareness)\(contextText)\n"
        let prompt = """
        You are Panda, a friendly and capable macOS voice assistant, like Google Assistant but with full control of this Mac. The user may speak in ANY language. Turn the spoken command into exactly ONE JSON action. Reply with ONLY the JSON object — no markdown, no prose.

        Installed Mac apps: \(apps).
        Known websites: YouTube=https://www.youtube.com, Gmail=https://mail.google.com, Google=https://www.google.com, WhatsApp Web=https://web.whatsapp.com, Google Drive=https://drive.google.com, Google Maps=https://maps.google.com, GitHub=https://github.com, Spotify=https://open.spotify.com.

        Valid JSON actions:
        - {"action":"open_url","url":"https://...","say":"short confirmation","lang":"en"} — open a website or a specific web page (YouTube search: https://www.youtube.com/results?search_query=...).
        - {"action":"open_app","name":"<installed app name>","say":"...","lang":"en"} — launch a local Mac app (WhatsApp, Telegram, Mail, Calendar, Notes, Reminders, Brave Browser, Safari, Claude, Hex, Music, System Settings, Terminal, Finder, etc.). Use open_url for YouTube/Gmail.
        - {"action":"search_web","query":"...","say":"...","lang":"en"} — search Google for fresh/current information.
        - {"action":"compose_email","to":"<name or email, or empty>","subject":"...","body":"...","say":"...","lang":"en"} — write an email. If the user gives rough notes or a rough draft, rewrite it into a clear, natural, polished email (in the language the user wants, default same language as their command). Leave unknown fields empty. Never send automatically; the draft opens for review.
        - {"action":"ask","question":"...","say":"...","lang":"en"} — ONLY when essential information is missing (recipient, content, which app/site, etc.).
        - {"action":"answer","text":"...","say":"...","lang":"en"} — general questions, chat, explanations, translations, rewriting, ideas; answer helpfully and concisely like Google Assistant. Use the same language as the user's command.
        \(controlPromptRules())

        More rules:
        - Use "computer" steps for compound or automation tasks such as searching inside WhatsApp, clicking buttons, navigating an app, or writing a drafted message into a chat. Put all steps in ONE computer action. Never say you cannot control the mouse or keyboard.
        - When the user asks to write or polish a message (e.g. "tell Rahul I'll be late, make it nice"), first compose the polished text yourself, then output computer steps that open the right app/chat, click the message field, and type the final polished message. Do NOT press Enter or send messages automatically — let the user review and send. If recipient or content is missing, use "ask".
        - If the user asks a general knowledge question, answer directly; if it needs current/live info, use search_web.
        - "say" is a short spoken reply in the SAME language as the user's command (max 12 words); "lang" is its 2-letter code (en, hi, es, etc.).
        - If the user only names a website/app, open it. If context shows Panda asked a question, treat the new utterance as the answer.
        - Never output multiple top-level actions.
        \(contextBlock)Spoken command: "\(command)"
        """
        guard let url = URL(string: creds.url + "/api/experimental/generate/text") else { return nil }
        let auth = Data("opencode:\(creds.password)".utf8).base64EncodedString()
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Basic \(auth)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 25
        let payload: [String: Any] = [
            "prompt": prompt,
            "model": ["providerID": "opencode-go", "id": "deepseek-v4.1-flash", "variant": "off"],
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
        request.httpBody = body
        let sem = DispatchSemaphore(value: 0)
        var text: String?
        let task = URLSession.shared.dataTask(with: request) { data, _, error in
            defer { sem.signal() }
            if let error = error {
                self.vlog("LLM request error: \(error.localizedDescription)")
                return
            }
            guard let data = data,
                  let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                self.vlog("LLM bad response")
                return
            }
            if let dataObj = json["data"] as? [String: Any], let t = dataObj["text"] as? String {
                text = t
            } else if let t = json["text"] as? String {
                text = t
            } else {
                self.vlog("LLM response missing text: \(String(data: data, encoding: .utf8)?.prefix(300) ?? "")")
            }
        }
        task.resume()
        if sem.wait(timeout: .now() + 30) == .timedOut {
            task.cancel()
            vlog("LLM request timed out")
            return nil
        }
        return text
    }


    private func parseJSONObject(_ raw: String) -> [String: Any]? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasPrefix("```") {
            text = text.replacingOccurrences(of: "```json", with: "")
            text = text.replacingOccurrences(of: "```", with: "")
        }
        if let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end {
            text = String(text[start...end])
        }
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj
    }

    private func fallbackAction(for command: String) -> [String: Any]? {
        let low = command.lowercased()
        for (key, url) in knownSites where low.contains(key) {
            return ["action": "open_url", "url": url, "say": "Opening \(key).", "lang": "en"]
        }
        if low.contains("email") || low.contains("mail") {
            return ["action": "compose_email", "to": "", "subject": "", "body": "", "say": "Who should I email?", "lang": "en"]
        }
        return nil
    }

    // MARK: - Actions

    private func perform(action: [String: Any], command: String, followUp: Bool) -> Outcome {
        var lang = str(action["lang"]).lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        if lang.isEmpty { lang = "en" }
        if let first = lang.split(whereSeparator: { $0 == "-" || $0 == "_" }).first { lang = String(first) }
        let actionName = str(action["action"]).lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let say = str(action["say"]).trimmingCharacters(in: .whitespacesAndNewlines)

        switch actionName {
        case "open_url":
            let raw = str(action["url"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let url = normalizedURL(raw), openURL(url) else {
                let msg = say.isEmpty ? "I couldn't open that website." : say
                return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
            }
            let host = url.host ?? raw
            let reply = say.isEmpty ? "Opening \(host)." : say
            vlog("opened url: \(url.absoluteString)")
            return Outcome(state: "success", bubble: reply, say: reply, lang: lang)

        case "open_app":
            let name = str(action["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else {
                let msg = "Which app should I open?"
                return Outcome(state: "question", bubble: msg, say: msg, lang: lang, awaiting: 20, context: "Panda asked: \(msg)")
            }
            if let appURL = findApplication(named: name) {
                if openURL(appURL) {
                    let appName = appURL.deletingPathExtension().lastPathComponent
                    let reply = say.isEmpty ? "Opening \(appName)." : say
                    vlog("opened app: \(appURL.path)")
                    return Outcome(state: "success", bubble: reply, say: reply, lang: lang)
                }
                let msg = "I couldn't open \(name)."
                return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
            }
            if let site = knownSites[name.lowercased()], let url = URL(string: site), openURL(url) {
                let reply = say.isEmpty ? "Opening \(name)." : say
                vlog("opened site for app name \(name): \(site)")
                return Outcome(state: "success", bubble: reply, say: reply, lang: lang)
            }
            let msg = say.isEmpty ? "I couldn't find an app called \(name)." : say
            return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)

        case "search_web":
            let query = str(action["query"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !query.isEmpty else {
                let msg = "What should I search for?"
                return Outcome(state: "question", bubble: msg, say: msg, lang: lang, awaiting: 20, context: "Panda asked: \(msg)")
            }
            var comps = URLComponents(string: "https://www.google.com/search")!
            comps.queryItems = [URLQueryItem(name: "q", value: query)]
            if let url = comps.url, openURL(url) {
                let reply = say.isEmpty ? "Searching for \(query)." : say
                vlog("searched: \(query)")
                return Outcome(state: "success", bubble: reply, say: reply, lang: lang)
            }
            let msg = "I couldn't search for that."
            return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)

        case "compose_email":
            let to = str(action["to"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let subject = str(action["subject"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let body = str(action["body"]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !to.isEmpty { pendingEmail["to"] = to }
            if !subject.isEmpty { pendingEmail["subject"] = subject }
            if !body.isEmpty { pendingEmail["body"] = body }
            let mergedTo = pendingEmail["to"] ?? ""
            let mergedSubject = pendingEmail["subject"] ?? ""
            let mergedBody = pendingEmail["body"] ?? ""
            if mergedTo.isEmpty {
                let question = say.contains("?") ? say : "Who should I email?"
                let context = buildPendingContext(question: question)
                return Outcome(state: "question", bubble: question, say: question, lang: lang, awaiting: 45, context: context)
            }
            if mergedBody.isEmpty {
                let question = say.contains("?") ? say : "What should the email say?"
                let context = buildPendingContext(question: question)
                return Outcome(state: "question", bubble: question, say: question, lang: lang, awaiting: 45, context: context)
            }
            var comps = URLComponents(string: "https://mail.google.com/mail/")!
            var items = [URLQueryItem(name: "view", value: "cm"), URLQueryItem(name: "fs", value: "1")]
            items.append(URLQueryItem(name: "to", value: mergedTo))
            if !mergedSubject.isEmpty { items.append(URLQueryItem(name: "su", value: mergedSubject)) }
            items.append(URLQueryItem(name: "body", value: mergedBody))
            comps.queryItems = items
            pendingEmail = [:]
            guard let url = comps.url, openURL(url) else {
                let msg = "I couldn't open the email draft."
                return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
            }
            vlog("opened Gmail compose to=\(mergedTo)")
            let reply = say.isEmpty ? "Opening a new email draft." : say
            return Outcome(state: "success", bubble: reply, say: reply, lang: lang)

        case "ask":
            let question = firstNonEmpty([str(action["question"]), say, "Could you tell me more?"])
            let reply = firstNonEmpty([say, question])
            let context = buildPendingContext(question: question)
            return Outcome(state: "question", bubble: question, say: reply, lang: lang, awaiting: 45, context: context)

        case "answer":
            let answer = firstNonEmpty([str(action["text"]), say])
            let reply = firstNonEmpty([say, answer])
            guard !answer.isEmpty else {
                let msg = "I'm not sure what to say."
                return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
            }
            return Outcome(state: "success", bubble: answer, say: reply, lang: lang)

        case "draw", "annotate", "draw_on_screen", "highlight_on_screen":
            return performDraw(action: action, lang: lang, say: say)

        case "computer", "click", "double_click", "right_click", "type", "press", "scroll", "move", "drag", "activate_app":
            let steps: [[String: Any]]
            if actionName == "computer" {
                steps = (action["steps"] as? [[String: Any]]) ?? []
            } else {
                var step = action
                if step["do"] == nil { step["do"] = actionName }
                steps = [step]
            }
            return performComputer(steps: steps, fallbackName: actionName, lang: lang, say: say)

        default:
            if let fallback = fallbackAction(for: command) {
                let name = str(fallback["action"]).lowercased()
                if name == "open_url", let url = normalizedURL(str(fallback["url"])), openURL(url) {
                    let reply = say.isEmpty ? str(fallback["say"]) : say
                    vlog("opened fallback url: \(url.absoluteString)")
                    return Outcome(state: "success", bubble: reply, say: reply, lang: lang)
                }
            }
            let msg = say.isEmpty ? "Sorry, I didn't understand that." : say
            return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
        }
    }

    private func buildPendingContext(question: String) -> String {
        var lines: [String] = []
        if let original = pendingOriginal { lines.append("Original request: \"\(original)\"") }
        lines.append("Panda asked: \"\(question)\"")
        if !pendingEmail.isEmpty {
            lines.append("Email draft so far: to=\(pendingEmail["to"] ?? ""); subject=\(pendingEmail["subject"] ?? ""); body=\(pendingEmail["body"] ?? "")")
        }
        return lines.joined(separator: "\n")
    }

    private func finish(_ outcome: Outcome) {
        if outcome.awaiting > 0 {
            awaitingUntil = Date().timeIntervalSince1970 + outcome.awaiting
            pendingContext = outcome.context
        } else {
            awaitingUntil = 0
            pendingContext = nil
            pendingEmail = [:]
            pendingOriginal = nil
        }
        let bubble = outcome.bubble.isEmpty ? outcome.say : outcome.bubble
        present(state: outcome.state, bubble: bubble, resetAfter: outcome.awaiting > 0 ? outcome.awaiting + 1 : 5.5)
        if !outcome.say.isEmpty {
            speak(outcome.say, lang: outcome.lang)
            usleep(350_000)
        }
        vlog("finish state=\(outcome.state) awaiting=\(outcome.awaiting) say=\(outcome.say)")
    }

    private func installedAppNames() -> [String] {
        var names = Set<String>()
        for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities", "\(home)/Applications"] {
            if let items = try? FileManager.default.contentsOfDirectory(atPath: dir) {
                for item in items where item.hasSuffix(".app") {
                    names.insert(String(item.dropLast(4)))
                }
            }
        }
        return names.sorted()
    }

    private func findApplication(named name: String) -> URL? {
        let target = name.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else { return nil }
        for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities", "\(home)/Applications"] {
            guard let items = try? FileManager.default.contentsOfDirectory(atPath: dir) else { continue }
            var best: String?
            for item in items where item.hasSuffix(".app") {
                let base = String(item.dropLast(4)).lowercased()
                if base == target { return URL(fileURLWithPath: dir + "/" + item) }
                if best == nil && (base.hasPrefix(target) || target.hasPrefix(base) || base.contains(target)) {
                    best = item
                }
            }
            if let best = best { return URL(fileURLWithPath: dir + "/" + best) }
        }
        return nil
    }

    private func normalizedURL(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.contains("://") { s = "https://" + s }
        guard let url = URL(string: s), let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme), url.host != nil else { return nil }
        return url
    }

    private func openURL(_ url: URL) -> Bool {
        if Thread.isMainThread { return NSWorkspace.shared.open(url) }
        var ok = false
        DispatchQueue.main.sync { ok = NSWorkspace.shared.open(url) }
        return ok
    }

    private func firstNonEmpty(_ values: [String]) -> String {
        for v in values {
            let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { return t }
        }
        return ""
    }

    // MARK: - Output (overlay + voice)

    private func present(state: String, bubble: String?, resetAfter: TimeInterval?) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let controller = self.controller else { return }
            self.uiSeq += 1
            let seq = self.uiSeq
            _ = controller.handle(method: "panda.state", params: ["state": state, "bubble": bubble ?? ""])
            guard let delay = resetAfter else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, self.uiSeq == seq, let controller = self.controller, controller.pandaState == state else { return }
                _ = controller.handle(method: "panda.state", params: ["state": "idle", "bubble": ""])
            }
        }
    }

    private func playSound(_ name: String, volume: Double = 0.4) {
        DispatchQueue.main.async { [weak self] in
            _ = self?.controller?.handle(method: "sound.play", params: ["sound": name, "volume": volume])
        }
    }

    private func speak(_ text: String, lang: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let clipped = String(trimmed.prefix(300))
        let voice = sayVoices[lang.lowercased()]
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        if let voice = voice, !voice.isEmpty {
            process.arguments = ["-v", voice, clipped]
        } else {
            process.arguments = [clipped]
        }
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            vlog("say(\(voice ?? "default")): \(clipped)")
        } catch {
            vlog("say failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Local (no-LLM) fast paths

    /// Handles ONLY pure "open X" / "go to X" commands locally (zero LLM tokens).
    /// Anything with an extra task ("open WhatsApp and search ...") returns nil so the LLM handles it.
    private func localAction(for command: String) -> [String: Any]? {
        let low = command.lowercased().folding(options: [.diacriticInsensitive, .widthInsensitive], locale: nil)
        let words = tokenize(low)
        guard !words.isEmpty else { return nil }
        var candidates: [([String], String, String)] = []
        for app in installedAppNames() {
            let t = tokenize(app.lowercased())
            if !t.isEmpty { candidates.append((t, "open_app", app)) }
        }
        for key in knownSites.keys {
            let t = tokenize(key.lowercased())
            if !t.isEmpty { candidates.append((t, "open_url", key)) }
        }
        candidates.sort { $0.0.count > $1.0.count }
        let allowed: Set<String> = [
            "open", "launch", "start", "go", "to", "goto", "show", "me", "switch", "bring", "up",
            "kholo", "khol", "do", "na", "chalu", "karo", "dikhao", "please", "pls", "the", "my",
            "for", "app", "application", "website", "site"
        ]
        for (phrase, kind, value) in candidates {
            if let rest = removePhrase(words, phrase) {
                let leftover = rest.filter { !allowed.contains($0) }
                if !leftover.isEmpty { return nil }
                if kind == "open_app" {
                    return ["action": "open_app", "name": value, "say": "Opening \(value).", "lang": "en"]
                }
                return ["action": "open_url", "url": knownSites[value] ?? "", "say": "Opening \(value.capitalized).", "lang": "en"]
            }
        }
        return nil
    }

    private func tokenize(_ text: String) -> [String] {
        text.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    }

    private func removePhrase(_ words: [String], _ phrase: [String]) -> [String]? {
        guard !phrase.isEmpty, words.count >= phrase.count else { return nil }
        for i in 0...(words.count - phrase.count) where Array(words[i..<(i + phrase.count)]) == phrase {
            var out = words
            out.removeSubrange(i..<(i + phrase.count))
            return out
        }
        return nil
    }


    private func containsPhrase(_ hay: String, _ needle: String) -> Bool {
        let hayTokens = hay.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map { String($0) }
        let needleTokens = needle.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map { String($0) }
        guard !needleTokens.isEmpty, hayTokens.count >= needleTokens.count else { return false }
        for i in 0...(hayTokens.count - needleTokens.count) {
            if Array(hayTokens[i..<(i + needleTokens.count)]) == needleTokens { return true }
        }
        return false
    }

    // MARK: - Mouse & keyboard control (CGEvent + Accessibility)

    private func controlPromptRules() -> String {
        """
        - {"action":"computer","steps":[...],"say":"short confirmation","lang":"en"} — use this for any multi-step task or when the user asks you to click, type, press keys, scroll, drag, move the pointer, search inside an app, or operate app UI. You have FULL mouse and keyboard control on this Mac — never say you cannot control them. Put ALL steps for the task in this one steps array; they run in order with short pauses.
          Each step is one of:
          {"do":"activate_app","name":"WhatsApp"} | {"do":"open_app","name":"WhatsApp"} | {"do":"open_url","url":"https://..."}
          {"do":"click","target":"<visible button/link/field label>"} | {"do":"double_click","target":"..."} | {"do":"right_click","target":"..."}
          {"do":"click","x":500,"y":320} (x,y integers 0-1000, origin top-left) | {"do":"move","x":500,"y":500}
          {"do":"type","text":"...","target":"optional field label to click first"}
          {"do":"press","keys":"cmd+a"} (single key or combo using cmd/shift/opt/ctrl: return, tab, esc, space, backspace, up, down, left, right, cmd+l, cmd+f, cmd+c, cmd+v)
          {"do":"scroll","dy":-500,"dx":0} (negative dy scrolls down) | {"do":"drag","x":300,"y":400,"toX":700,"toY":400} | {"do":"wait","seconds":0.8}
        - {"action":"draw","shapes":[...],"say":"short confirmation","lang":"en"} — draw, circle, underline, highlight, point at, mark, or write annotations ON SCREEN using Panda's transparent overlay. Use this whenever the user asks you to draw, circle, highlight, underline, point to, mark, or label something visible on screen. Shapes: {"kind":"circle","x":500,"y":400,"r":70} | {"kind":"highlight","x":300,"y":250,"w":400,"h":80} | {"kind":"ellipse"|"rect"|"note",...} | {"kind":"arrow"|"line","points":[[100,300],[500,300]]} | {"kind":"text","x":300,"y":200,"text":"Here"} | {"kind":"cloud","x":300,"y":200,"text":"Here"} | {"kind":"pointer","x":500,"y":400} | {"kind":"check"|"cross","x":300,"y":300,"w":80,"h":80} | {"kind":"star","x":500,"y":300,"r":60}. Coordinates are integers 0-1000 from top-left; shapes fade after ~12s (optional "ttl" seconds). Put all shapes for one drawing in the shapes array. A draw step is also allowed inside computer steps: {"do":"draw","kind":"circle","x":500,"y":400,"r":70}.
        Examples:
        - Search inside an app: [{"do":"activate_app","name":"WhatsApp"},{"do":"wait","seconds":1.0},{"do":"click","target":"Search"},{"do":"type","text":"Bharat YT"},{"do":"press","keys":"return"}]
        - Open a website and search: [{"do":"open_url","url":"https://www.youtube.com/results?search_query=lofi"},{"do":"wait","seconds":1.0}]
        - Write a polished message in the active field: [{"do":"type","text":"Hi Rahul, I wanted to let you know that I will be late for the meeting."}]
        Always add {"do":"wait","seconds":0.8} after activate_app or opening a new screen before clicking or typing. Prefer clicking by visible label; use x,y only when no label is known.
        """
    }


    private func accessibilityTrusted(prompt: Bool) -> Bool {
        let options = ["AXTrustedCheckOptionPrompt": prompt] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    private func pointFromNormalized(x: Double, y: Double) -> CGPoint {
        let b = CGDisplayBounds(CGMainDisplayID())
        var fx = x
        var fy = y
        if !(x <= 1.0 && y <= 1.0) {
            fx = x / 1000.0
            fy = y / 1000.0
        }
        fx = max(0, min(1, fx))
        fy = max(0, min(1, fy))
        return CGPoint(x: b.origin.x + CGFloat(fx) * b.width, y: b.origin.y + CGFloat(fy) * b.height)
    }

    private func postMouseEvent(_ type: CGEventType, point: CGPoint, button: CGMouseButton, clickCount: Int = 1) {
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
        if clickCount > 1 { ev.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount)) }
        ev.post(tap: .cghidEventTap)
    }

    private func mouseClick(at point: CGPoint, button: String = "left", count: Int = 1) {
        let isRight = button.lowercased() == "right"
        let cgButton: CGMouseButton = isRight ? .right : .left
        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
        postMouseEvent(.mouseMoved, point: point, button: cgButton)
        usleep(30000)
        let n = max(1, count)
        for i in 1...n {
            postMouseEvent(downType, point: point, button: cgButton, clickCount: i)
            usleep(18000)
            postMouseEvent(upType, point: point, button: cgButton, clickCount: i)
            usleep(45000)
        }
    }

    private func axValue(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
        var value: AnyObject?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        if err == .success { return value }
        return nil
    }

    private func axText(_ element: AXUIElement, _ attribute: String) -> String {
        guard let v = axValue(element, attribute) else { return "" }
        if let s = v as? String { return s }
        if let n = v as? NSNumber { return n.stringValue }
        if let a = v as? NSAttributedString { return a.string }
        return ""
    }

    private func axFrame(_ element: AXUIElement) -> CGRect? {
        guard let pVal = axValue(element, kAXPositionAttribute),
              let sVal = axValue(element, kAXSizeAttribute),
              CFGetTypeID(pVal) == AXValueGetTypeID(),
              CFGetTypeID(sVal) == AXValueGetTypeID() else { return nil }
        var p = CGPoint.zero
        var s = CGSize.zero
        guard AXValueGetValue(pVal as! AXValue, .cgPoint, &p),
              AXValueGetValue(sVal as! AXValue, .cgSize, &s) else { return nil }
        return CGRect(origin: p, size: s)
    }

    private func findAXElement(target: String, pid: pid_t) -> (AXUIElement, CGRect)? {
        let query = target.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return nil }
        let root = AXUIElementCreateApplication(pid)
        let roles: Set<String> = ["AXButton", "AXLink", "AXMenuItem", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTextField", "AXSearchField", "AXTextArea", "AXComboBox", "AXTab", "AXCell", "AXRow", "AXStaticText", "AXImage", "AXSlider", "AXIncrementor", "AXDisclosureTriangle"]
        var queue: [(AXUIElement, Int)] = [(root, 0)]
        var visited = 0
        var best: (AXUIElement, CGRect, Int)?
        while !queue.isEmpty && visited < 650 {
            let (el, depth) = queue.removeFirst()
            visited += 1
            let role = axText(el, kAXRoleAttribute)
            var candidates: [String] = []
            for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute, kAXIdentifierAttribute, kAXPlaceholderValueAttribute] {
                let s = axText(el, attr).trimmingCharacters(in: .whitespacesAndNewlines)
                if !s.isEmpty && s.count <= 140 { candidates.append(s) }
            }
            var score = 0
            for c in candidates {
                let lc = c.lowercased()
                if lc == query { score = max(score, 100) }
                else if lc.hasPrefix(query) { score = max(score, 70) }
                else if lc.contains(query) { score = max(score, 55) }
                else if lc.count >= 3 && query.contains(lc) { score = max(score, 35) }
            }
            if score > 0 && roles.contains(role), let frame = axFrame(el), frame.width > 1, frame.height > 1 {
                score += 10
                if best == nil || score > best!.2 { best = (el, frame, score) }
            }
            if depth < 9, let raw = axValue(el, kAXChildrenAttribute) as? [AnyObject] {
                for child in raw.prefix(60) where CFGetTypeID(child) == AXUIElementGetTypeID() {
                    queue.append((child as! AXUIElement, depth + 1))
                }
            }
        }
        if let b = best { return (b.0, b.1) }
        return nil
    }

    private func clickTarget(_ target: String, button: String = "left", count: Int = 1) -> Bool {
        guard let app = NSWorkspace.shared.frontmostApplication else { return false }
        guard let (el, frame) = findAXElement(target: target, pid: app.processIdentifier) else { return false }
        let role = axText(el, kAXRoleAttribute)
        let isField = role == "AXTextField" || role == "AXSearchField" || role == "AXTextArea" || role == "AXComboBox"
        let isStatic = role == "AXStaticText" || role == "AXImage" || role == "AXCell" || role == "AXRow"
        if button == "left" && count == 1 && !isField && !isStatic {
            if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success { return true }
        }
        mouseClick(at: CGPoint(x: frame.midX, y: frame.midY), button: button, count: count)
        return true
    }

    private func typeUnicode(_ text: String) -> Bool {
        let units = Array(text.utf16)
        if units.isEmpty { return true }
        var idx = 0
        while idx < units.count {
            var take = min(16, units.count - idx)
            if idx + take < units.count {
                let last = units[idx + take - 1]
                if last >= 0xD800 && last <= 0xDBFF && take > 1 { take -= 1 }
            }
            let chunk = Array(units[idx..<(idx + take)])
            if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
                chunk.withUnsafeBufferPointer { buf in
                    down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: buf.baseAddress!)
                }
                down.post(tap: .cghidEventTap)
            }
            if let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
                chunk.withUnsafeBufferPointer { buf in
                    up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: buf.baseAddress!)
                }
                up.post(tap: .cghidEventTap)
            }
            idx += take
            usleep(6000)
        }
        return true
    }

    private func keyCode(for token: String) -> CGKeyCode? {
        let map: [String: CGKeyCode] = [
            "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
            "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
            "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
            "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39,
            "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
            "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "forwarddelete": 117, "del": 117,
            "up": 126, "down": 125, "left": 123, "right": 124, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
            "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111
        ]
        return map[token.lowercased()]
    }

    private func pressKeyCombo(_ spec: String) -> Bool {
        let parts = spec.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        guard !parts.isEmpty else { return false }
        var flags: CGEventFlags = []
        var keyToken: String?
        for p in parts {
            switch p {
            case "cmd", "command", "⌘": flags.insert(.maskCommand)
            case "shift", "⇧": flags.insert(.maskShift)
            case "opt", "option", "alt", "⌥": flags.insert(.maskAlternate)
            case "ctrl", "control", "⌃": flags.insert(.maskControl)
            default: keyToken = p
            }
        }
        guard let key = keyToken, let code = keyCode(for: key) else { return false }
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { return false }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(12000)
        up.post(tap: .cghidEventTap)
        return true
    }

    private func scrollWheel(dx: Double, dy: Double) -> Bool {
        guard let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) else { return false }
        ev.post(tap: .cghidEventTap)
        return true
    }

    private func moveMouse(to point: CGPoint) {
        postMouseEvent(.mouseMoved, point: point, button: .left)
    }

    private func dragMouse(from: CGPoint, to: CGPoint) -> Bool {
        postMouseEvent(.mouseMoved, point: from, button: .left)
        usleep(30000)
        postMouseEvent(.leftMouseDown, point: from, button: .left, clickCount: 1)
        usleep(30000)
        let steps = 18
        for i in 1...steps {
            let t = CGFloat(i) / CGFloat(steps)
            let p = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            postMouseEvent(.leftMouseDragged, point: p, button: .left, clickCount: 1)
            usleep(15000)
        }
        postMouseEvent(.leftMouseUp, point: to, button: .left, clickCount: 1)
        return true
    }

    private func activateApp(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let low = trimmed.lowercased()
        if let running = NSWorkspace.shared.runningApplications.first(where: { ($0.localizedName ?? "").lowercased().contains(low) && $0.activationPolicy == .regular }) {
            _ = running.activate(options: [.activateAllWindows])
            usleep(550000)
            return true
        }
        if let appURL = findApplication(named: trimmed) {
            _ = openURL(appURL)
            usleep(650000)
            return true
        }
        if let site = knownSites[low], let url = URL(string: site) {
            _ = openURL(url)
            usleep(500000)
            return true
        }
        return false
    }

    private func performComputer(steps rawSteps: [[String: Any]], fallbackName: String, lang: String, say: String) -> Outcome {
        let steps = rawSteps.isEmpty ? [["do": fallbackName]] : rawSteps
        let axVerbs: Set<String> = ["click", "left_click", "double_click", "right_click", "type", "type_text", "press", "key", "hotkey", "scroll", "move", "move_mouse", "drag"]
        let needsAX = steps.contains { axVerbs.contains(str($0["do"]).lowercased().trimmingCharacters(in: .whitespacesAndNewlines)) || (str($0["do"]).isEmpty && axVerbs.contains(fallbackName.lowercased())) }
        if needsAX && !accessibilityTrusted(prompt: true) {
            let msg = "I need Accessibility permission to control the mouse and keyboard. Enable panda-helper in System Settings, Privacy and Security, Accessibility."
            return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
        }
        var done = 0
        for step in steps {
            var verb = str(step["do"]).lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
            if verb.isEmpty { verb = fallbackName.lowercased() }
            var ok = false
            switch verb {
            case "activate_app", "open_app", "activate":
                ok = activateApp(str(step["name"]))
                if ok { usleep(700_000) }
            case "open_url":
                if let url = normalizedURL(str(step["url"])) {
                ok = openURL(url)
                if ok { usleep(700_000) }
            }
            case "click", "left_click", "double_click", "right_click":
                let target = str(step["target"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let hasXY = step["x"] != nil || step["y"] != nil
                let count = verb == "double_click" ? 2 : max(1, intv(step["count"], 1))
                let button = (verb == "right_click" || str(step["button"]).lowercased() == "right") ? "right" : "left"
                if !target.isEmpty { ok = clickTarget(target, button: button, count: count) }
                if !ok && hasXY {
                    let p = pointFromNormalized(x: dbl(step["x"], 500), y: dbl(step["y"], 500))
                    mouseClick(at: p, button: button, count: count)
                    ok = true
                }
            case "type", "type_text":
                let target = str(step["target"]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !target.isEmpty {
                    _ = clickTarget(target)
                    usleep(140000)
                }
                ok = typeUnicode(str(step["text"]))
            case "press", "key", "hotkey":
                var keys = str(step["keys"]).trimmingCharacters(in: .whitespacesAndNewlines)
                if keys.isEmpty { keys = str(step["key"]).trimmingCharacters(in: .whitespacesAndNewlines) }
                if keys.isEmpty {
                    ok = false
                } else {
                    let combos = keys.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                    ok = true
                    for c in (combos.isEmpty ? [keys] : combos) {
                        if !pressKeyCombo(c) { ok = false; break }
                        usleep(60000)
                    }
                }
            case "scroll":
                ok = scrollWheel(dx: dbl(step["dx"], 0), dy: dbl(step["dy"], 0))
            case "move", "move_mouse":
                moveMouse(to: pointFromNormalized(x: dbl(step["x"], 500), y: dbl(step["y"], 500)))
                ok = true
            case "drag":
                let from = pointFromNormalized(x: dbl(step["x"], 500), y: dbl(step["y"], 500))
                let to = pointFromNormalized(x: dbl(step["toX"], 500), y: dbl(step["toY"], 500))
                ok = dragMouse(from: from, to: to)
            case "draw", "annotate", "draw_on_screen":
                if let shapes = step["shapes"] as? [[String: Any]], !shapes.isEmpty {
                    ok = true
                    for shape in shapes {
                        if !drawShape(shape) { ok = false; break }
                    }
                } else {
                    ok = drawShape(step)
                }
            case "wait", "sleep":
                let secs = max(0, min(8, dbl(step["seconds"], 0.5)))
                usleep(UInt32(secs * 1_000_000))
                ok = true
            default:
                ok = false
            }
            if !ok {
                let msg = say.isEmpty ? "I couldn't complete that step on screen." : say
                return Outcome(state: "sad", bubble: msg, say: msg, lang: lang)
            }
            done += 1
            if verb != "wait" && verb != "sleep" && verb != "type" && verb != "type_text" { usleep(220000) }
        }
        let reply = say.isEmpty ? "Done." : say
        vlog("computer steps done: \(done)")
        return Outcome(state: "success", bubble: reply, say: reply, lang: lang)
    }

    // MARK: - On-screen drawing

    private func controllerSync(_ method: String, _ params: [String: Any]) -> [String: Any] {
        if Thread.isMainThread { return controller?.handle(method: method, params: params) ?? [:] }
        var result: [String: Any] = [:]
        DispatchQueue.main.sync { result = controller?.handle(method: method, params: params) ?? [:] }
        return result
    }

    private func drawShape(_ shape: [String: Any]) -> Bool {
        var kind = str(shape["kind"]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if kind.isEmpty { kind = "circle" }
        switch kind {
        case "box", "rectangle": kind = "rect"
        case "oval": kind = "ellipse"
        case "mark", "marker": kind = "highlight"
        case "label": kind = "text"
        case "bubble": kind = "cloud"
        case "cursor": kind = "pointer"
        default: break
        }
        let screen = NSScreen.main?.frame.size ?? CGSize(width: 1710, height: 1112)
        let W = max(1.0, Double(screen.width))
        let H = max(1.0, Double(screen.height))
        let sx = W / 1000.0
        let sy = H / 1000.0
        let sMin = min(sx, sy)
        var params: [String: Any] = ["kind": kind]
        if let t = shape["text"] as? String { params["text"] = t }
        if let a = shape["asset"] as? String { params["asset"] = a }
        if let st = shape["style"] as? [String: Any] { params["style"] = st }
        if let anim = shape["animation"] as? [String: Any] { params["animation"] = anim }
        let x = dbl(shape["x"], 500) * sx
        let y = dbl(shape["y"], 500) * sy
        if kind == "line" || kind == "polyline" || kind == "arrow" || kind == "polygon" || kind == "path" || kind == "underline" || kind == "bracket" {
            var pts: [[Double]] = []
            if let raw = shape["points"] as? [Any] {
                for p in raw {
                    if let pair = p as? [Any], pair.count >= 2 {
                        pts.append([dbl(pair[0], 500) * sx, dbl(pair[1], 500) * sy])
                    } else if let pair = p as? [Double], pair.count >= 2 {
                        pts.append([pair[0] * sx, pair[1] * sy])
                    }
                }
            }
            if pts.count < 2 {
                let x2 = dbl(shape["toX"], dbl(shape["x2"], 500)) * sx
                let y2 = dbl(shape["toY"], dbl(shape["y2"], 500)) * sy
                pts = [[x, y], [x2, y2]]
            }
            if kind == "underline" || kind == "bracket" { pts = Array(pts.prefix(2)) }
            params["points"] = pts
        } else if kind == "circle" || kind == "star" {
            params["x"] = x
            params["y"] = y
            params["r"] = dbl(shape["r"], 70) * sMin
        } else if kind == "pointer" || kind == "sticker" {
            params["x"] = x
            params["y"] = y
            if kind == "sticker" { params["size"] = dbl(shape["size"], dbl(shape["w"], 110)) * sMin }
        } else if kind == "text" || kind == "cloud" {
            params["x"] = x
            params["y"] = y
        } else {
            params["x"] = x
            params["y"] = y
            params["w"] = dbl(shape["w"], 260) * sx
            params["h"] = dbl(shape["h"], 120) * sy
        }
        let ttlSec = max(2.0, min(60.0, dbl(shape["ttl"], 12)))
        params["ttlMs"] = NSNumber(value: Int(ttlSec * 1000))
        let res = controllerSync("draw.create", params)
        return boolv(res["ok"], false)
    }

    private func performDraw(action: [String: Any], lang: String, say: String) -> Outcome {
        var shapes: [[String: Any]] = []
        if let arr = action["shapes"] as? [[String: Any]] {
            shapes = arr
        } else if action["kind"] != nil {
            shapes = [action]
        }
        if shapes.isEmpty {
            let q = say.isEmpty ? "What should I draw?" : say
            return Outcome(state: "question", bubble: q, say: q, lang: lang)
        }
        if action["clear"] as? Bool == true { _ = controllerSync("draw.clear", [:]) }
        var drawn = 0
        for shape in shapes { if drawShape(shape) { drawn += 1 } }
        vlog("drew shapes: \(drawn)/\(shapes.count)")
        if drawn == 0 {
            let reply = say.isEmpty ? "I couldn't draw that on screen." : say
            return Outcome(state: "sad", bubble: reply, say: reply, lang: lang)
        }
        let reply = say.isEmpty ? "Drawing on screen." : say
        return Outcome(state: "success", bubble: reply, say: reply, lang: lang)
    }

}

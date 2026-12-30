# Panda helper

Small macOS AppKit overlay helper for the Panda companion in this fork.

It runs a transparent always-on-top click-through window and a localhost JSON API (default port `43123`):

- draws shapes, annotations, clouds, live stickers and a cute animated Panda (reaction states: listening, thinking, working, typing, dictation, found, arrow, pointing, confused, sad, angry, shy, apologetic, blocked, error, sleepy, celebrate)
- shows interactive timer/alarm widgets and plays sounds
- queues timer actions (`open_url`, `play_media`) for the Panda agent/plugin to execute
- hosts the voice attention layer (wake word / push-to-talk / manual toggle), **off by default**

## Build and run

```sh
swiftc -swift-version 5 -O src/main.swift src/Voice.swift -o .build/panda-helper -framework AppKit -framework Network -framework AVFoundation -framework ApplicationServices -framework CoreGraphics -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker src/Info.plist
PANDA_PORT=43123 .build/panda-helper
```

Or `scripts/run.sh`.

## API

- `GET /ping`, `GET /state`
- `POST /rpc` with `{"method":"...","params":{...}}`

Methods: `panda.state`, `panda.ask`, `panda.stop`, `draw.create`, `draw.update`, `draw.remove`, `draw.clear`,
`sticker.show`, `scene.list`, `timer.start`, `timer.list`, `timer.pause`, `timer.resume`, `timer.snooze`,
`timer.cancel`, `alarm.set`, `alarm.list`, `alarm.cancel`, `sound.play`, `sound.stop`, `events.list`, `events.ack`,
`voice.status`, `voice.command`, `attention.status`, `attention.config`, `attention.enable`, `attention.disable`,
`attention.toggle`, `attention.ptt`, `attention.stop`.

Coordinate system for drawings/cursor/targets is global top-left screen coordinates (same as `CGEvent`).

## Attention (wake word) API — off by default

No microphone or wake-word listening happens until attention is enabled. `attention.*` mirrors the pure state
machine in `packages/panda-core/src/attention.ts` (default name `Panda`, stop phrases, fuzzy Latin wake matching,
ambient speech ignored, follow-up window after a question).

- `attention.status {}` → `{enabled, name, state: off|idle|listening|capturing|processing, wakeWords, stopPhrases, remainingMs}`
- `attention.config {name?, wakeWords?, stopPhrases?, enabled?}` → update the wake name / aliases / stop phrases
- `attention.enable {listen?: true}` → power on (optionally open a listening window immediately)
- `attention.disable {}` → power off, stop the mic engine
- `attention.toggle {}` → manual/hotkey toggle: off → enable + listen, listening → close, idle → listen, processing → stop
- `attention.ptt {text?}` → push-to-talk: with `text` run it as a command (no wake word); without `text` open a listening window for the next utterance
- `attention.stop {}` → cancel the listening/follow-up window ("stop" phrase equivalent)

Wake word must be at the start of an utterance (after an optional greeting like "hey"/"ok"), so ambient sentences
such as "I saw a panda at the zoo" are ignored. Stop phrases ("stop", "cancel", "never mind", "Panda stop", ...)
cancel attention/commands; commands like "stop the timer" are still commands.

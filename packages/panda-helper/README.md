# Panda helper

Small macOS AppKit overlay helper for the Panda companion in this fork.

It runs a transparent always-on-top click-through window and a localhost JSON API (default port `43123`):

- draws shapes, annotations, clouds, live stickers and a cute animated Panda
- shows interactive timer/alarm widgets and plays sounds
- queues timer actions (`open_url`, `play_media`) for the Panda agent/plugin to execute

## Build and run

```sh
swiftc -swift-version 5 -O src/main.swift -o .build/panda-helper -framework AppKit -framework Network
PANDA_PORT=43123 .build/panda-helper
```

Or `scripts/run.sh`.

## API

- `GET /ping`, `GET /state`
- `POST /rpc` with `{"method":"...","params":{...}}`

Methods: `panda.state`, `panda.ask`, `panda.stop`, `draw.create`, `draw.update`, `draw.remove`, `draw.clear`,
`sticker.show`, `scene.list`, `timer.start`, `timer.list`, `timer.pause`, `timer.resume`, `timer.snooze`,
`timer.cancel`, `alarm.set`, `alarm.list`, `alarm.cancel`, `sound.play`, `sound.stop`, `events.list`, `events.ack`.

Coordinate system for drawings/cursor/targets is global top-left screen coordinates (same as `CGEvent`).

# Native audio capture (Windows)

How GPU recordings and instant replay capture system audio and a raw microphone without the
renderer. Audio packaging, separate tracks and stop ordering are in [recording.md](recording.md).

## Which path captures audio

`nativeAudioRequest` in `src/native-audio-request.ts` decides at every start, in the renderer:

| Recording | Audio path |
|---|---|
| GPU, microphone off | Helper |
| GPU, microphone on with Raw input | Helper |
| GPU, microphone on without Raw input | Renderer (`src/capture-audio.ts`) |
| GPU, chosen microphone shares its name with another one | Renderer |
| Browser engine, macOS, Linux | Renderer |

Raw input off means Chromium's echo cancellation, noise suppression and gain control. WASAPI has no
equivalent, so those recordings keep the renderer path; never move them without that processing.

## Shape

`windows-displays.exe --audio` (`native/audio-capture.cpp`) is its own process, one per recording or
replay buffer. `electron/native-audio.ts` starts it before the source lookup, so the devices open
while FFmpeg starts, and passes its blocks to `CaptureProcess.writeAudio`: the renderer path's
packaging, origin, pending queue and pause handling apply unchanged. It keeps running through a pause.

It is separate from the `--run` process that owns FFmpeg so that an audio driver fault cannot end
FFmpeg, and main stays the pipe's writer so that a dead helper cannot close FFmpeg's audio input.

- Standard output: messages of `uint32 type, uint32 bytes, float64 capture time`, then the payload.
  PCM blocks hold 40 ms per track, a whole number of milliseconds at 44.1 and 48 kHz, so Matroska's
  millisecond timestamps are exact.
- Standard input: `mic <gain>` lines. End of input, or Electron's process handle signalling, ends it.

## Timeline

Every output sample has a fixed place on the performance counter's timeline. Each device's packets
are placed by the counter value WASAPI recorded when it captured them, never by when they are read.
Node's `process.hrtime` reads the same counter, which converts to the clock `audioOrigin` uses.

- **Silence.** Loopback delivers no packets while nothing plays. A block is written once every source
  covers it, or 100 ms after its time; a source without data then contributes silence.
- **Drift.** A device clock is not the performance counter. A 32-tap windowed-sinc resampler moves
  each device toward the timeline by at most 0.2%, so loopback and microphone stay aligned with each
  other and FFmpeg's own correction has nothing left to do. `pcmAudioFilter` stays as it is.
- **Gaps.** A packet more than 20 ms off its expected place starts a new run there: the gap before it
  is silence, and samples whose block was already written are dropped.
- **Tracks.** The mix is the sum of the system and microphone samples in the same block, after gain,
  so all three tracks share one timestamp and identical content.

## Devices

- System audio is the default output device (`eConsole`), as in Chromium. Chromium's source chooses it
  once, when the stream opens; the helper follows a change of default within one poll.
- `micDeviceId` is Chromium's hash of an endpoint ID. The renderer looks up its label at the start;
  without Chromium's USB or Bluetooth suffix that is the endpoint's friendly name, which the helper
  matches. An empty ID or `default` is the default microphone, `communications` the communications one.
- A device that disappears is replaced by silence and retried twice a second. After the second failure
  the user sees a toast, and the saved recording carries a warning. The renderer path has no handler
  for an ended device, so it records silence without a word.
- Raw input opens the device in WASAPI's raw mode when its driver offers one, as Chromium does; without
  one, the driver's own effects stay on. Windows shows `windows-displays.exe` as using the microphone.
- A microphone that is missing or blocked at the start refuses the recording, as before.

## Measured against the renderer path

2026-12-22, both builds recording the same moment, on a machine that other work kept at 40-100% CPU:

- A quiet 45 s tone keeps its level and frequency throughout. The renderer path's frequency starts to
  wander after 29 s, FFmpeg's first drift correction.
- Sound starts 75 ms earlier in the file at every onset, also after true silence. Against a flash shown
  with each beep, sound lags by about 50 ms instead of 130 ms, the same at the start and the end.
- Levels of all three tracks, mute, unmute and pause/resume match.
- The devices open in 45-75 ms.

Three alternating runs of each build, main window hidden, system audio only, 1440p165. Other work held
the CPU at 100%, so read the times as a comparison:

| | Renderer path | Helper |
|---|---|---|
| Hotkey press to recording confirmed, median of 9 | 1.28 s | 0.83 s |
| Electron CPU while recording | 102 ms/s | 52-57 ms/s |
| Electron CPU with replay armed | 79-89 ms/s | 20-35 ms/s |
| Audio helper CPU | none | about 5 ms/s |
| Electron private memory while recording | 328-331 MB | 302-305 MB |

The renderer falls from 37 to 5 ms/s, and Chromium's audio service process (10 ms/s, 11 MB) no longer
starts. The helper holds 2 MB.

Device changes were tested with a scripted default device: 8 ms of silence on a change, and recovery
after a device was missing for 3 s. A real default change, an unplugged USB device, a surround output
and long recordings were not tested.

## Bounds and failure

- The helper queues at most 2 MB per track when main does not read, as does main when FFmpeg does not;
  beyond that the recording stops with an error and is saved.
- If the helper dies, main reports it, stops the recording and feeds FFmpeg silence until it exits, so
  that it still handles `q`.

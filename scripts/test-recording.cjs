const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const output = path.join(root, '.test-output', 'unit')
// Each module is bundled on its own; tests use only what the bundles export.
const load = (entry, name) => {
  buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs',
    external: ['ffmpeg-static'], outfile: path.join(output, `${name}.cjs`) })
  return require(path.join(output, `${name}.cjs`))
}
const { BrowserRecorder } = load('electron/browser-recorder.ts', 'browser')
const { runFfmpeg, ffmpegBinary } = load('electron/ffmpeg.ts', 'ffmpeg')
const { exportRecording, fitPlan, fitToSize, keyframeTimes, trimRecording, grabFrame, compressRecording, compressVideoArgs,
  ensureFreeSpace, hevcExportEncoder } = load('electron/export-recording.ts', 'export')
// The queue tells a cancelled job by its CancelledError class, so its jobs must come from the same bundle.
const together = (name, entries) => {
  buildSync({ stdin: { contents: entries.map(entry => `export * from './${entry}'`).join('\n'), resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', external: ['ffmpeg-static'], outfile: path.join(output, `${name}.cjs`) })
  return require(path.join(output, `${name}.cjs`))
}
const jobs = together('jobs', ['electron/job-queue', 'electron/export-recording', 'electron/ffmpeg', 'electron/library'])
const { pcmHeader, pcmPacket, pcmAudioFilter } = load('electron/pcm-matroska.ts', 'pcm')
const { FramePacingMeter } = load('electron/frame-pacing.ts', 'pacing')
const { listNativeDisplays, NativeRecorder } = load('electron/native-recorder.ts', 'native')
const { captureDeviceArgs, captureEncoderArgs, captureGraph, encoderName, openedExpectedAdapter, withEncoders } =
  load('electron/gpu-capture.ts', 'gpu')
const { finalizeCapture, audioTrackArgs, mp4Layout, overMp4LimitNote } = load('electron/finalize.ts', 'finalize')
const { ReplayBuffer, REPLAY_DIRECTORY } = load('electron/replay-buffer.ts', 'replay')
const { listLibrary, libraryPath, recoverUnfinished, uniqueOutput } = load('electron/library.ts', 'library')
const { probeMedia, parseProbe } = load('electron/media-probe.ts', 'probe')
const { normalizeSettings, parseExportRequest, isCommunityUrl, parseNativeAudioRequest } = load('electron/settings.ts', 'stored-settings')
const { captureEngineForSource, requestedFps, gpuSupport, clampRegion, audioTrackTitles, defaultHotkeys, isValidHotkey,
  screenAtPoint, defaultCompression, shouldShowDiscordNudge } = load('src/recording.ts', 'settings')
const { NativeAudio } = load('electron/native-audio.ts', 'native-audio')
const { nativeAudioRequest } = load('src/native-audio-request.ts', 'native-audio-request')
const helper = path.join(root, 'native', 'bin', 'windows-displays.exe')
const settings = { outputFolder: output, qualityPreset: 'ultra' }
const info = { engine: 'browser', codec: 'h264', width: 160, height: 96, targetFps: 120 }
const hash = file => runFfmpeg(['-v', 'error', '-i', file, '-map', '0:v', '-f', 'hash', '-hash', 'sha256', '-'])

test('ordered acknowledged chunks retain every 120 fps frame through MP4 remux and repeated stop', async () => {
  const fixture = path.join(output, 'source.mkv')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=120',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1.25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'libopus', fixture])
  const buffer = await fs.readFile(fixture)
  const recorder = new BrowserRecorder(settings, { ...info, width: 2560, height: 1440 }, 'h264')
  await recorder.start()
  const writes = []
  // Deliberately queue independent IPC-sized writes before awaiting them.
  for (let i = 0; i < buffer.length; i += 733) {
    const part = buffer.subarray(i, i + 733)
    writes.push(recorder.write(part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength)))
  }
  await Promise.all(writes)
  await recorder.flush()
  const first = recorder.stop()
  const second = recorder.stop()
  assert.equal(first, second)
  const saved = await first
  assert.equal(await hash(saved.path), await hash(fixture), 'decoded frames must be identical')
  const log = await runFfmpeg(['-i', saved.path, '-map', '0:v', '-c', 'copy', '-t', '0', '-f', 'null', '-'])
  assert.match(log, /120 fps/)
  assert.match(log, /Audio: aac/)
  assert.equal(saved.info.width, 160, 'Saved dimensions must replace the initial track estimate')
  assert.equal(saved.info.height, 96)
  assert.equal(saved.stats.pacing.frames, 150)
  assert.ok(Math.abs(saved.stats.pacing.averageFps - 120) < 0.1)
  assert.ok(saved.stats.pacing.p95GapMs <= 9)
  assert.equal(saved.stats.pacing.gapsOver100ms, 0)
  await assert.rejects(recorder.write(new ArrayBuffer(1)), /closed/)
})

test('VP9 fallback retains original compressed bytes without mandatory H.264 conversion', async () => {
  const fixture = path.join(output, 'source.webm')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=60', '-t', '0.5',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', fixture])
  const bytes = await fs.readFile(fixture)
  const recorder = new BrowserRecorder(settings, { ...info, codec: 'vp9' }, 'vp9')
  await recorder.start()
  await recorder.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  const saved = await recorder.stop()
  assert.match(saved.path, /\.webm$/)
  assert.deepEqual(await fs.readFile(saved.path), bytes)
})

test('a browser recording over the MP4 limit keeps its Matroska master as a finished recording with a note', async () => {
  const fixture = path.join(output, 'source-limit.mkv')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=60',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '0.5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'libopus', fixture])
  const bytes = await fs.readFile(fixture)
  const recorder = new BrowserRecorder({ ...settings, mp4MaxGB: 2 ** -30 }, info, 'h264') // A 1-byte limit.
  await recorder.start()
  await recorder.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  assert.equal(recorder.mkvOnStop, true, 'the overlay hint turns on once the written size passes the limit')
  const saved = await recorder.stop()
  assert.match(path.basename(saved.path), /^Recording_[^.]+\.mkv$/, 'no .partial: the library lists it as finished')
  assert.deepEqual(await fs.readFile(saved.path), bytes, 'the master is kept, not converted')
  assert.match(saved.note, /^Saved as MKV: 0 GB is over the 0 GB MP4 limit\./)
  assert.equal(saved.warning, undefined)
  const entry = (await listLibrary(output)).find(item => item.path === saved.path)
  assert.equal(entry.kind, 'recording')
  assert.equal(entry.note, saved.note, 'the note reaches the Recordings card through the sidecar')
  assert.equal(entry.warning, undefined)
})

test('failed conversion keeps the partial recording available for recovery', async () => {
  const recorder = new BrowserRecorder(settings, info, 'h264')
  await recorder.start()
  await recorder.write(Uint8Array.of(1, 2, 3, 4).buffer)
  await assert.rejects(recorder.stop(), /FFmpeg/)
  const files = await fs.readdir(output)
  assert.ok(files.some(file => file.includes(recorder.id.slice(0, 8)) && file.endsWith('.partial.mkv')))
  await recorder.abort()
})

test('unwritable output and oversized chunks fail explicitly', async () => {
  const file = path.join(output, 'not-a-directory')
  await fs.writeFile(file, '')
  const invalid = new BrowserRecorder({ ...settings, outputFolder: file }, info, 'h264')
  await assert.rejects(invalid.start())
  await invalid.abort()
  const recorder = new BrowserRecorder(settings, info, 'vp9')
  await recorder.start()
  await assert.rejects(recorder.write(new ArrayBuffer(64 * 1024 * 1024 + 1)), /64 MB/)
  await recorder.abort()
})

test('MP4 exports preserve masters, copy video losslessly, and retain high frame rates when compressing', async () => {
  const fixture = path.join(output, 'export-source.mkv')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=120',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-c:a', 'aac', fixture])
  const original = await fs.readFile(fixture)
  const copy = path.join(output, `copy-${Date.now()}.mp4`)
  const small = path.join(output, `small-${Date.now()}.mp4`)
  await exportRecording(fixture, copy, 'copy')
  assert.equal(await hash(copy), await hash(fixture))
  await assert.rejects(exportRecording(fixture, copy, 'copy'), /already exists/)
  await exportRecording(fixture, small, 'small')
  const packets = await runFfmpeg(['-v', 'error', '-i', small, '-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-'])
  assert.equal(packets.split('\n').filter(line => /^0,/.test(line)).length, 120)
  assert.deepEqual(await fs.readFile(fixture), original)
})

test('timestamped PCM survives buffered delivery without duplicate AAC timestamps', async () => {
  const input = path.join(output, 'clocked-pcm.mkv')
  const audio = path.join(output, 'clocked-aac.mkv')
  const packets = [pcmHeader(48000, 2)]
  for (let i = 0; i < 100; i++) packets.push(pcmPacket(i * 2048 / 48, Buffer.alloc(2048 * 2 * 4)))
  await fs.writeFile(input, Buffer.concat(packets))
  await runFfmpeg(['-y', '-i', input, '-af', pcmAudioFilter, '-c:a', 'aac', audio])
  const log = await runFfmpeg(['-v', 'error', '-i', audio, '-c', 'copy', '-f', 'framecrc', '-'])
  const timestamps = log.split('\n').filter(line => /^0,/.test(line)).map(line => Number(line.split(',')[1]))
  assert.ok(timestamps.length >= 200)
  timestamps.forEach((value, i) => assert.ok(i === 0 || value > timestamps[i - 1]))
})

test('the first clock-drift correction does not insert a long silence or stall live audio', async () => {
  const input = path.join(output, 'drifting-tone.mkv')
  const raw = path.join(output, 'corrected-tone.f32')
  const packets = [pcmHeader(48000, 2)]
  for (let packet = 0; packet < 200; packet++) {
    const samples = new Float32Array(2048 * 2)
    for (let i = 0; i < 2048; i++) samples[i * 2] = samples[i * 2 + 1] = 0.25 * Math.sin((packet * 2048 + i) * 2 * Math.PI * 440 / 48000)
    packets.push(pcmPacket(packet * 2048 / 48 * 1.002, Buffer.from(samples.buffer)))
  }
  await fs.writeFile(input, Buffer.concat(packets))
  await runFfmpeg(['-y', '-i', input, '-af', pcmAudioFilter, '-c:a', 'pcm_f32le', '-f', 'f32le', raw])
  const samples = await fs.readFile(raw)
  const frames = samples.length / 8
  assert.ok(Math.abs(frames / 48000 - 200 * 2048 / 48000 * 1.002) < 0.03)
  for (let start = 4800; start < frames - 4800; start += 480) {
    let energy = 0
    for (let i = start; i < start + 480; i++) energy += samples.readFloatLE(i * 8) ** 2
    assert.ok(Math.sqrt(energy / 480) > 0.05, 'Unexpected silence during clock compensation')
  }
})

test('frame pacing measures long gaps, accepts fragmented telemetry, and excludes paused time', () => {
  const meter = new FramePacingMeter()
  meter.write(Buffer.from('sleek_pts=100 1/1000\nsleek_p'))
  meter.write(Buffer.from('ts=106 1/1000\nsleek_pts=112 1/1000\nprogress=continue\n'))
  meter.add(218)
  meter.add(224)
  meter.beginSegment()
  for (const t of [0, 6, 12]) meter.add(t)
  const stats = meter.snapshot()
  assert.equal(stats.frames, 8)
  assert.equal(stats.maxGapMs, 106)
  assert.equal(stats.gapsOver50ms, 1)
  assert.equal(stats.gapsOver100ms, 1)
  assert.equal(stats.nonMonotonicTimestamps, 0)
  assert.ok(Math.abs(stats.averageFps - 6000 / 136) < 0.001)
  meter.add(12)
  assert.equal(meter.snapshot().nonMonotonicTimestamps, 1)
})

test('an unmatched Windows screen cannot silently switch Automatic recording to the browser', () => {
  const screen = { id: 'screen:0:0', name: 'Screen 1', thumbnail: '', refreshRate: 165,
    gpuUnavailableReason: 'GPU display mapping is unavailable' }
  assert.throws(() => captureEngineForSource(screen, 'auto'), /mapping is unavailable/)
  assert.equal(captureEngineForSource(screen, 'browser'), 'browser')
  const supported = { ...screen, gpuUnavailableReason: undefined, nativeDisplay: { output: 0 } }
  assert.equal(captureEngineForSource(supported, 'auto'), 'native')
  const window = { id: 'window:123:0', name: 'Game', thumbnail: '', refreshRate: 165, recommendedScreenId: 'screen:0:0' }
  assert.equal(captureEngineForSource(window, 'auto'), 'browser', 'A recommendation must not widen window capture')
  assert.equal(requestedFps('display', window.refreshRate), 165)
})

test('Ultra encodes all 4:4:4 samples losslessly for H.264 and HEVC when NVENC is available', async t => {
  try {
    await runFfmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'color=size=256x144',
      '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], 10000)
  } catch { t.skip('NVENC is unavailable on this machine'); return }
  const input = path.join(output, 'color444.mkv')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=size=256x144:rate=165,format=yuv444p',
    '-t', '1', '-c:v', 'ffv1', input])
  const expected = await hash(input)
  for (const codec of ['h264', 'hevc']) {
    const encoded = path.join(output, `ultra-${codec}.mkv`)
    await runFfmpeg(['-y', '-i', input, ...captureEncoderArgs('nvenc', { ...settings, nativeCodec: codec }, 165, 256 * 144 * 165), encoded])
    assert.equal(await hash(encoded), expected, `${codec}: lossless encoding must preserve every YUV sample`)
    const probe = await runFfmpeg(['-i', encoded, '-map', '0:v', '-c', 'copy', '-t', '0', '-f', 'null', '-'])
    assert.match(probe, /yuv444p/)
    const copy = path.join(output, `ultra-${codec}-copy-${Date.now()}.mp4`)
    const small = path.join(output, `ultra-${codec}-small-${Date.now()}.mp4`)
    await exportRecording(encoded, copy, 'copy')
    assert.equal(await hash(copy), expected, 'MP4 remux must preserve the 4:4:4 master')
    await exportRecording(encoded, small, 'small')
    const report = await runFfmpeg(['-v', 'error', '-i', small, '-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-'])
    const smallProbe = await runFfmpeg(['-i', small, '-map', '0:v', '-c', 'copy', '-t', '0', '-f', 'null', '-'])
    assert.match(smallProbe, /yuv420p/)
    assert.equal(report.split('\n').filter(line => /^0,/.test(line)).length, 165)
    assert.equal(await hash(encoded), expected, 'Compression must keep the master intact')
  }
})

// ---- Settings, hotkeys and GPU selection ----

const defaults = { outputFolder: output, qualityPreset: 'medium', recordingEngine: 'auto', frameRate: 'display',
  nativeCodec: 'h264', systemAudio: true, columnCount: 2, micEnabled: false, micDeviceId: null, micVolume: 0.8,
  micRawInput: false, micTrack: 'mixed', hotkeys: { ...defaultHotkeys }, replaySeconds: 120, replayAutoArm: false,
  startMinimized: false, closeToTray: false, launchAtLogin: false, lastSource: null, launchCount: 0, discordNudgeSeen: false, encoderPreference: 'auto',
  mp4MaxGB: 16, afterRecording: 'none', fitTargetMB: 50, recycleMasterAfterCompress: false,
  compression: { codec: 'h264', quality: 'balanced', maxHeight: 'source', maxFps: 'source' } }

test('a first hotkey press records the screen under the cursor, and never guesses between screens', () => {
  const screen = (id, x) => ({ id, name: id, thumbnail: '', nativeDisplay: { x, y: 0, width: 2560, height: 1440 } })
  const two = [{ id: 'window:7:0', name: 'Game', thumbnail: '' }, screen('screen:0:0', 0), screen('screen:1:0', -2560)]
  assert.equal(screenAtPoint(two, { x: -1, y: 700 }).id, 'screen:1:0', 'Negative desktop coordinates belong to the left display')
  assert.equal(screenAtPoint(two, { x: 2559, y: 1439 }).id, 'screen:0:0')
  assert.equal(screenAtPoint(two, { x: 2560, y: 0 }), undefined, 'A point outside every display picks nothing')
  assert.equal(screenAtPoint(two), undefined, 'Without a cursor position two screens are a guess')
  assert.equal(screenAtPoint([two[0], { id: 'screen:0:0', name: 'Screen', thumbnail: '' }]).id, 'screen:0:0', 'The only screen needs no position')
  assert.equal(screenAtPoint([two[0]], { x: 5, y: 5 }), undefined, 'A window is never picked')
})

test('the Discord nudge waits for the 3rd launch or a save after the first, and never interrupts', () => {
  const state = (launchCount, extra = {}) => ({ launchCount, seen: false, savedThisSession: false, busy: false, ...extra })
  assert.equal(shouldShowDiscordNudge(state(0)), false)
  assert.equal(shouldShowDiscordNudge(state(1)), false, 'Never on the first run')
  assert.equal(shouldShowDiscordNudge(state(1, { savedThisSession: true })), false, 'Not even after a first-run save')
  assert.equal(shouldShowDiscordNudge(state(2)), false)
  assert.equal(shouldShowDiscordNudge(state(3)), true)
  assert.equal(shouldShowDiscordNudge(state(2, { savedThisSession: true })), true, 'A first save on a later launch')
  for (const launches of [2, 3, 9]) assert.equal(shouldShowDiscordNudge(state(launches, { savedThisSession: true, busy: true })), false,
    'Not while recording, counting down or saving')
  assert.equal(shouldShowDiscordNudge(state(3, { busy: true })), false)
  assert.equal(shouldShowDiscordNudge(state(3, { busy: false })), true, 'It appears once the app is idle')
  assert.equal(shouldShowDiscordNudge(state(Number.NaN)), false, 'Unreadable settings fail closed')
})

test('a displayed Discord nudge never returns, and older settings files gain its fields', () => {
  const fresh = normalizeSettings({}, defaults)
  assert.equal(fresh.launchCount, 0)
  assert.equal(fresh.discordNudgeSeen, false)
  const shown = normalizeSettings({ ...fresh, launchCount: 3, discordNudgeSeen: true }, defaults)
  const reloaded = normalizeSettings(JSON.parse(JSON.stringify(shown)), defaults)
  assert.equal(shouldShowDiscordNudge({ launchCount: reloaded.launchCount, seen: reloaded.discordNudgeSeen, savedThisSession: true, busy: false }), false)
  assert.equal(normalizeSettings({ launchCount: -4, discordNudgeSeen: 'no' }, defaults).launchCount, 0)
  assert.equal(normalizeSettings({ launchCount: 2.5, discordNudgeSeen: 'no' }, defaults).discordNudgeSeen, false)
})

test('only seveneves.ai links may be opened in the browser', () => {
  assert.ok(isCommunityUrl('https://seveneves.ai/discord/?from=sleekrec-app'))
  assert.ok(isCommunityUrl('https://seveneves.ai/discord/?from=sleekrec-nudge'))
  for (const bad of ['https://discord.gg/abc', 'http://seveneves.ai/discord/', 'https://seveneves.ai.evil.com/', 'https://evil.com/?https://seveneves.ai/',
    'https://seveneves.ai@evil.com/', 'https://user:pw@seveneves.ai/', 'https://seveneves.ai:8443/', 'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)', 'seveneves.ai', '', null, undefined, 7]) assert.ok(!isCommunityUrl(bad), String(bad))
})

test('stored settings from older versions gain defaults, and invalid hotkeys and sources are refused', () => {
  const old = normalizeSettings({ outputFolder: output, qualityPreset: 'high', columnCount: 3 }, defaults)
  assert.equal(old.qualityPreset, 'high')
  assert.equal(old.afterRecording, 'none', 'Nothing is compressed unless the user asks')
  assert.equal(old.recycleMasterAfterCompress, false, 'Masters stay unless the user opts in')
  assert.deepEqual(old.compression, defaults.compression)
  const saving = normalizeSettings({ encoderPreference: 'vaapi', mp4MaxGB: 5, afterRecording: 'delete', fitTargetMB: 2.5,
    recycleMasterAfterCompress: 'yes', compression: { codec: 'av1', quality: 'small', maxHeight: 1080, maxFps: 24 } }, defaults)
  assert.deepEqual([saving.encoderPreference, saving.mp4MaxGB, saving.afterRecording, saving.fitTargetMB, saving.recycleMasterAfterCompress],
    ['auto', 16, 'none', 50, false])
  assert.deepEqual(saving.compression, { codec: 'h264', quality: 'small', maxHeight: 1080, maxFps: 'source' },
    'Each compression field is validated by itself')
  assert.equal(normalizeSettings({ fitTargetMB: 250, mp4MaxGB: 0, encoderPreference: 'mf' }, defaults).fitTargetMB, 250)
  assert.equal(old.micTrack, 'mixed')
  assert.deepEqual(old.hotkeys, defaultHotkeys)
  assert.equal(old.lastSource, null)
  const edited = normalizeSettings({ hotkeys: { record: 'CommandOrControl+Shift+F8', stop: 'CommandOrControl+Shift+F8',
    pause: 'A', replaySave: '', replayToggle: 'Alt+Shift+R' }, replaySeconds: 45,
    lastSource: { id: 'screen:1:0', name: 'Screen', region: { x: 10, y: 20, width: 640, height: 360 } } }, defaults)
  assert.equal(edited.hotkeys.record, 'CommandOrControl+Shift+F8')
  assert.equal(edited.hotkeys.stop, '', 'One accelerator triggers one action')
  assert.equal(edited.hotkeys.pause, defaultHotkeys.pause, 'A bare letter would swallow typing in every app')
  assert.equal(edited.hotkeys.replaySave, '', 'An empty hotkey stays off')
  assert.equal(edited.hotkeys.replayToggle, 'Alt+Shift+R')
  assert.equal(edited.replaySeconds, 120)
  assert.deepEqual(edited.lastSource.region, { x: 10, y: 20, width: 640, height: 360 })
  assert.equal(normalizeSettings({ lastSource: { id: 'file:C:/x', name: 'x' } }, defaults).lastSource, null)
  for (const ok of ['F9', 'CommandOrControl+Shift+F8', 'Alt+F12', 'Shift+num5', 'CommandOrControl+Space', 'MediaPlayPause']) assert.ok(isValidHotkey(ok), ok)
  for (const bad of ['A', 'Shift', 'Ctrl+Ctrl+A', 'Hyper+A', 'CommandOrControl+', '']) assert.ok(!isValidHotkey(bad), bad)
})

const display = { adapter: 0, output: 0, x: -2560, y: 0, width: 2560, height: 1440, refreshRate: 165, rotation: 1, hdr: false,
  vendorId: 0x1002, deviceId: 0x164e, adapterName: 'AMD Radeon', luid: '0:1', encoders: { h264: ['amf', 'mf'] } }
const nvidia = { ...display, vendorId: 0x10de, deviceId: 0x1e07, adapterName: 'NVIDIA RTX', luid: '0:2',
  encoders: { h264: ['nvenc', 'mf'], hevc: ['nvenc'] } }

test('GPU support names the encoder, refuses lossy Ultra on non-NVIDIA adapters, and crops to even sizes inside the display', () => {
  const auto = { nativeCodec: 'h264', qualityPreset: 'high', encoderPreference: 'auto' }
  assert.deepEqual(gpuSupport(display, auto), { ok: true, family: 'amf' })
  assert.match(gpuSupport(display, { ...auto, nativeCodec: 'hevc' }).reason, /accepted HEVC.*Choose H\.264/)
  assert.match(gpuSupport(display, { ...auto, qualityPreset: 'ultra' }).reason, /needs NVIDIA NVENC/)
  assert.match(gpuSupport({ ...display, rotation: 2 }, auto).reason, /landscape/)
  assert.throws(() => captureEngineForSource({ id: 'screen:1:0', name: 'S', thumbnail: '', nativeDisplay: display }, 'auto',
    { ...auto, qualityPreset: 'ultra' }), /NVENC/)
  assert.deepEqual(clampRegion({ x: -2561, y: -5, width: 641.4, height: 361 }, display), { x: -2560, y: 0, width: 640, height: 356 })
  assert.deepEqual(clampRegion({ x: -2559, y: 1, width: 641, height: 362 }, display), { x: -2558, y: 2, width: 640, height: 360 },
    'odd offsets move inward to even ones, keeping the far edges, and sizes round down to even')
  assert.equal(clampRegion({ x: 0, y: 0, width: 500, height: 500 }, display), null, 'outside the display')
  assert.equal(clampRegion({ x: -100, y: 0, width: 63, height: 400 }, display), null, 'narrower than 64 px')
  assert.deepEqual(audioTrackTitles({ systemAudio: true, micEnabled: true, micTrack: 'separate' }), ['Game + microphone', 'Game', 'Microphone'])
  assert.deepEqual(audioTrackTitles({ systemAudio: true, micEnabled: true, micTrack: 'mixed' }), ['Game + microphone'])
  assert.deepEqual(audioTrackTitles({ systemAudio: false, micEnabled: true, micTrack: 'separate' }), ['Microphone'])
})

test('a preferred encoder is used when the adapter offers it; otherwise the first working one with a note, and Ultra stays on NVENC', () => {
  const high = { nativeCodec: 'h264', qualityPreset: 'high', encoderPreference: 'auto' }
  assert.deepEqual(gpuSupport(nvidia, high), { ok: true, family: 'nvenc' }, 'Automatic keeps the first family in vendor order')
  assert.deepEqual(gpuSupport(nvidia, { ...high, encoderPreference: 'mf' }), { ok: true, family: 'mf' })
  assert.deepEqual(gpuSupport(display, { ...high, encoderPreference: 'mf' }), { ok: true, family: 'mf' })
  assert.deepEqual(gpuSupport(nvidia, { ...high, encoderPreference: 'nvenc' }), { ok: true, family: 'nvenc' }, 'no note when honoured')

  const elsewhere = gpuSupport(display, { ...high, encoderPreference: 'nvenc' })
  assert.equal(elsewhere.family, 'amf', "the adapter's first family")
  assert.equal(elsewhere.note, 'NVIDIA NVENC H.264 is not available on AMD Radeon; using AMD AMF.')
  const otherCodec = gpuSupport(nvidia, { ...high, nativeCodec: 'hevc', encoderPreference: 'mf' })
  assert.equal(otherCodec.family, 'nvenc')
  assert.match(otherCodec.note, /Media Foundation HEVC is not available on NVIDIA RTX; using NVIDIA NVENC/)
  assert.equal(captureEngineForSource({ id: 'screen:1:0', name: 'S', thumbnail: '', nativeDisplay: display }, 'auto',
    { ...high, encoderPreference: 'qsv' }), 'native', 'a preference never refuses a recording')

  const ultra = gpuSupport(nvidia, { ...high, qualityPreset: 'ultra', encoderPreference: 'mf' })
  assert.equal(ultra.family, 'nvenc', 'lossless 4:4:4 is never substituted by the preferred lossy encoder')
  assert.match(ultra.note, /Ultra's lossless 4:4:4 needs NVIDIA NVENC; using it instead of Media Foundation/)
  assert.deepEqual(gpuSupport(nvidia, { ...high, qualityPreset: 'ultra', encoderPreference: 'nvenc' }), { ok: true, family: 'nvenc' })
  const refused = gpuSupport(display, { ...high, qualityPreset: 'ultra', encoderPreference: 'amf' })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /needs NVIDIA NVENC; AMD Radeon uses AMD AMF\. Choose High/)
  assert.equal(gpuSupport({ ...nvidia, encoders: { h264: ['mf'] } }, { ...high, qualityPreset: 'ultra' }).ok, false,
    'an NVIDIA adapter whose NVENC probe failed cannot record Ultra')
})

test('capture graphs crop on the GPU relative to the display, convert per vendor, and detect a silently substituted adapter', () => {
  const region = { x: -2460, y: 50, width: 640, height: 360 }
  const amf = captureGraph({ display, family: 'amf', fps: 165, region })
  assert.match(amf, /^ddagrab=output_idx=0:framerate=165:draw_mouse=1:output_fmt=bgra:offset_x=100:offset_y=50:video_size=640x360,/)
  assert.doesNotMatch(amf, /hwdownload|hwmap/, 'AMF reads the D3D11 texture directly')
  assert.match(captureGraph({ display, family: 'qsv', fps: 60 }), /extra_hw_frames=24.*hwmap=derive_device=qsv,format=qsv,vpp_qsv=format=nv12/)
  assert.match(captureGraph({ display, family: 'mf', fps: 60 }), /hwdownload,format=bgra,scale=.*format=nv12\[v\]$/)
  assert.deepEqual(captureDeviceArgs({ ...display, adapter: 2 }), ['-init_hw_device', 'd3d11va=sleekgpu:2', '-filter_hw_device', 'sleekgpu'])
  assert.ok(openedExpectedAdapter('[AVHWDeviceContext @ 0] Using device 1002:164e (AMD Radeon).', display))
  assert.ok(!openedExpectedAdapter('[AVHWDeviceContext @ 0] Using device 10de:1e07 (NVIDIA).', display))
  assert.ok(!openedExpectedAdapter('no device line: FFmpeg fell back to the default adapter', display))
})

// AMD and Intel encoders cannot initialize on a machine without their GPUs, so verify that the
// bundled FFmpeg recognizes every option SleekRec passes them. A renamed or missing option would
// otherwise only surface on a user's AMD or Intel machine.
test('every vendor encoder and filter option SleekRec passes exists in the bundled FFmpeg', async t => {
  if (process.platform !== 'win32') { t.skip('GPU capture and its FFmpeg build are Windows-only'); return }
  const generic = new Set(['-c:v', '-g', '-bf', '-profile:v', '-q:v', '-b:v', '-colorspace', '-color_primaries', '-color_range',
    '-fps_mode', '-enc_time_base', '-force_key_frames', '-pix_fmt'])
  const known = async (kind, name) => {
    const help = await runFfmpeg(['-h', `${kind}=${name}`])
    assert.doesNotMatch(help, /Unknown (encoder|filter)/, `${name} must be built in`)
    return new Set([...help.matchAll(/^\s+-?([a-z0-9_-]+)\s+<\w+>/gm)].map(match => match[1]))
  }
  for (const family of ['nvenc', 'amf', 'qsv', 'mf']) {
    for (const codec of ['h264', 'hevc']) {
      for (const preset of ['medium', 'ultra']) {
        if (preset === 'ultra' && family !== 'nvenc') continue
        const args = captureEncoderArgs(family, { nativeCodec: codec, qualityPreset: preset }, 165, 2560 * 1440 * 165)
        const options = await known('encoder', encoderName(family, codec))
        assert.equal(args[1], encoderName(family, codec))
        for (const arg of args.filter((value, i) => value.startsWith('-') && i % 2 === 0)) {
          if (!generic.has(arg)) assert.ok(options.has(arg.slice(1)), `${encoderName(family, codec)} has no option ${arg}`)
        }
      }
    }
  }
  const vpp = await known('filter', 'vpp_qsv')
  for (const option of ['format', 'out_color_matrix', 'out_range']) assert.ok(vpp.has(option), `vpp_qsv has no option ${option}`)
  for (const filter of ['hwmap', 'hwdownload', 'hwupload', 'ddagrab']) await known('filter', filter)
})

// ---- Separate audio tracks ----

test('three PCM tracks in one live Matroska stream become three titled AAC tracks with identical, increasing timestamps', async () => {
  const input = path.join(output, 'three-tracks.mkv')
  const encoded = path.join(output, 'three-tracks-aac.mkv')
  const packets = [pcmHeader(48000, 2, 3)]
  for (let i = 0; i < 60; i++) {
    const tracks = [0.3, 0.2, 0.1].map(amplitude => {
      const samples = new Float32Array(2048 * 2)
      for (let s = 0; s < 2048; s++) samples[s * 2] = samples[s * 2 + 1] = amplitude * Math.sin((i * 2048 + s) * 2 * Math.PI * 440 / 48000)
      return Buffer.from(samples.buffer)
    })
    packets.push(pcmPacket(i * 2048 / 48, tracks))
  }
  await fs.writeFile(input, Buffer.concat(packets))
  const titles = ['Game + microphone', 'Game', 'Microphone']
  await runFfmpeg(['-y', '-i', input, '-map', '0:a:0', '-map', '0:a:1', '-map', '0:a:2', '-c:a', 'aac', '-af', pcmAudioFilter,
    ...audioTrackArgs(titles), encoded])
  const probe = await probeMedia(encoded)
  assert.deepEqual(probe.audio.map(stream => stream.codec), ['aac', 'aac', 'aac'])
  assert.deepEqual(probe.audio.map(stream => stream.title), titles)
  const log = await runFfmpeg(['-v', 'error', '-i', encoded, '-map', '0', '-c', 'copy', '-f', 'framecrc', '-'])
  const perTrack = [0, 1, 2].map(track => log.split('\n').filter(line => line.startsWith(`${track},`)).map(line => Number(line.split(',')[1])))
  assert.ok(perTrack[0].length > 100)
  perTrack[0].forEach((value, i) => assert.ok(i === 0 || value > perTrack[0][i - 1]))
  assert.deepEqual(perTrack[1], perTrack[0], 'Every track carries the same capture timeline')
  assert.deepEqual(perTrack[2], perTrack[0])
  const defaults = await runFfmpeg(['-i', encoded, '-t', '0', '-f', 'null', '-']).catch(error => String(error))
  assert.match(defaults.split('Output #0')[0], /Stream #0:0[^\n]*\(default\)/)
  assert.doesNotMatch(defaults.split('Output #0')[0], /Stream #0:1[^\n]*\(default\)/, 'Only the mix plays by default')
})

// ---- Native audio: the Windows helper instead of the renderer ----

test('the helper captures audio only without a microphone or with a raw one it can name; otherwise the renderer does', async () => {
  const device = (deviceId, label, kind = 'audioinput') => ({ deviceId, label, kind })
  const devices = [device('default', 'Default - Mic (Realtek)'), device('communications', 'Communications - Mic (Realtek)'), device('a', 'Mic (Realtek) (0bda:4040)'),
    device('b', 'Headset (Bluetooth)'), device('c', 'USB Mic (046d:0a44)'), device('d', 'USB Mic (046d:0a45)'), device('e', 'Mic (Realtek)', 'audiooutput'), device('f', '')]
  const request = (micDeviceId, changes) => nativeAudioRequest({ systemAudio: true, micEnabled: true, micRawInput: true, micDeviceId, ...changes }, async () => devices)
  assert.deepEqual(await request(null, { micEnabled: false }), { mic: null })
  assert.equal(await request(null, { micEnabled: false, systemAudio: false }), null, 'nothing to capture')
  assert.equal(await request('a', { micRawInput: false }), null, 'only the renderer has echo cancellation and noise suppression')
  assert.deepEqual(await request(null), { mic: 'default' })
  assert.deepEqual(await request('communications'), { mic: 'communications' })
  assert.deepEqual(await request('a'), { mic: 'name:Mic (Realtek)' })
  assert.deepEqual(await request('b'), { mic: 'name:Headset' })
  assert.equal(await request('c'), null, 'two microphones share this name')
  assert.equal(await request('f'), null, 'a device without a name cannot be found again')
  await assert.rejects(request('unplugged'), /microphone is unavailable/)
  assert.deepEqual(parseNativeAudioRequest({ region: {}, audio: { mic: 'name:Mic (Realtek)' } }), { mic: 'name:Mic (Realtek)' })
  assert.deepEqual(parseNativeAudioRequest({ audio: { mic: null } }), { mic: null })
  assert.equal(parseNativeAudioRequest({}), undefined)
  assert.throws(() => parseNativeAudioRequest({ audio: { mic: 'other' } }), /Invalid microphone/)
})

const systemOnly = { qualityPreset: 'medium', systemAudio: true, micEnabled: false, micRawInput: false, micTrack: 'mixed', micVolume: 0.8 }
const rawMic = { ...systemOnly, micEnabled: true, micRawInput: true, micTrack: 'separate' }

/** A stand-in for the helper: a Node script that gets `send(type, ms, payload)`, `now()` and the helper's arguments. */
async function fakeHelper(name, body) {
  const file = path.join(output, `${name}.cjs`)
  await fs.writeFile(file, `const args = process.argv.slice(2), now = () => Number(process.hrtime.bigint()) / 1e6
    const message = (type, at, payload) => { const head = Buffer.alloc(16); head.writeUInt32LE(type, 0); head.writeUInt32LE(payload.length, 4); head.writeDoubleLE(at, 8); return Buffer.concat([head, payload]) }
    const send = (type, at, payload) => process.stdout.write(message(type, at, Buffer.from(payload)))
    process.stdin.on('end', () => process.exit(0)).resume()\n${body}`)
  return [process.execPath, file]
}

test('helper audio arrives whole and on the app clock, device losses become warnings, and mute reaches the helper', async () => {
  const command = await fakeHelper('fake-helper', `send(1, now(), 'ready')
    const samples = new Float32Array(1920 * 2 * 3).fill(0.25), start = now()
    const bytes = Buffer.concat([message(0, start, Buffer.from(samples.buffer)), message(1, start, Buffer.from('lost mic')), message(0, start + 40, Buffer.from(samples.buffer))])
    for (let i = 0; i < bytes.length; i += 7001) process.stdout.write(bytes.subarray(i, i + 7001))
    process.stdin.on('data', line => send(1, now(), 'restored mic') && process.stderr.write(line))
    if (args.slice(2).join() !== '48000,2,3,1,name:Mic,0.8') process.exit(9)`)
  const notes = []
  const errors = []
  const chunks = []
  const audio = new NativeAudio(command, rawMic, { mic: 'name:Mic' }, (text, tone) => notes.push(`${tone}: ${text}`))
  audio.connect({ write: async chunk => { chunks.push(chunk) }, onError: message => errors.push(message) })
  await audio.ready
  await waitFor(() => chunks.length === 2, 'two blocks')
  assert.ok(chunks.every(chunk => chunk.tracks === 3 && chunk.data instanceof ArrayBuffer && chunk.data.byteLength === 1920 * 2 * 4 * 3))
  assert.ok(new Float32Array(chunks[1].data).every(sample => sample === 0.25))
  assert.ok(Math.abs(chunks[1].capturedAt - chunks[0].capturedAt - 40) < 0.5)
  assert.ok(Math.abs(chunks[0].capturedAt - performance.timeOrigin - performance.now()) < 5000, 'capture times use the app clock')
  audio.setMicGain(0)
  await waitFor(() => notes.length === 2, 'the helper to receive the gain')
  assert.match(notes[0], /^error: The microphone was disconnected/)
  assert.match(notes[1], /^info: The microphone is back/)
  assert.equal(audio.warnings.length, 1, 'the saved recording mentions the loss once')
  audio.close()
  assert.deepEqual(errors, [])
})

test('a helper that dies stops the recording once, and silence keeps FFmpeg fed until audio closes', async () => {
  const command = await fakeHelper('dying-helper', `send(1, now(), 'ready'); send(0, now(), Buffer.alloc(1920 * 8)); setTimeout(() => process.exit(3), 100)`)
  const errors = []
  const chunks = []
  const audio = new NativeAudio(command, systemOnly, { mic: null })
  audio.connect({ write: async chunk => { chunks.push(chunk) }, onError: message => errors.push(message) })
  await audio.ready
  await waitFor(() => chunks.length > 10, 'silence after the helper died')
  chunks.slice(1).forEach((chunk, i) => {
    assert.ok(Math.abs(chunk.capturedAt - chunks[i].capturedAt - 40) < 0.5, 'silence continues the timeline')
    assert.equal(chunk.data.byteLength, 1920 * 8)
  })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /Audio capture ended unexpectedly \(3\)/)
  audio.close()
  const count = chunks.length
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(chunks.length, count, 'nothing follows close')
})

test('audio that FFmpeg does not read is bounded, and devices that do not open say why', async () => {
  const flood = await fakeHelper('flooding-helper', `send(1, now(), 'ready'); for (let i = 0; i < 200; i++) send(0, now() + i * 40, Buffer.alloc(1920 * 8))`)
  const errors = []
  let accepted = 0
  const audio = new NativeAudio(flood, systemOnly, { mic: null })
  audio.connect({ write: () => { accepted++; return new Promise(() => {}) }, onError: message => errors.push(message) })
  await waitFor(() => errors.length, 'the queue limit')
  assert.match(errors[0], /Audio cannot keep up/)
  assert.ok(accepted * 1920 * 8 <= 2_000_000)
  audio.close()
  for (const [text, expected] of [['mic 0x80070490', /microphone is unavailable \(not connected\)/], ['mic 0x80070005', /blocked in the Windows privacy settings/],
    ['system 0x80070490', /System audio capture is unavailable .* Turn off System audio/]]) {
    const failing = new NativeAudio(await fakeHelper(`failing-${text.slice(-3)}-${text.slice(0, 3)}`, `process.stderr.write('${text}\\n', () => process.exit(31))`), systemOnly, { mic: null })
    await assert.rejects(failing.ready, expected)
  }
  assert.throws(() => new NativeAudio([helper], { ...rawMic, micRawInput: false }, { mic: 'default' }), /microphone settings changed/, 'processing is never dropped silently')
})

/** The real helper on this machine's default output, or undefined after skipping. */
async function realAudio(t) {
  if (process.platform !== 'win32' || !(await fs.stat(helper).catch(() => null))) { t.skip('The native helper is not built'); return }
  const audio = new NativeAudio([helper], systemOnly, { mic: null })
  const error = await audio.ready.then(() => undefined, reason => reason)
  if (error) { t.skip(`No system audio on this machine: ${error.message}`); return }
  return audio
}

test('the helper writes system audio as continuous blocks whether or not anything plays, and exits when told or orphaned', async t => {
  const audio = await realAudio(t)
  if (!audio) return
  const chunks = []
  audio.connect({ write: async chunk => { chunks.push({ at: chunk.capturedAt, bytes: chunk.data.byteLength, late: performance.timeOrigin + performance.now() - chunk.capturedAt }) }, onError: assert.fail })
  await new Promise(resolve => setTimeout(resolve, 2000))
  audio.close()
  assert.ok(chunks.length >= 45, `${chunks.length} blocks of 40 ms in 2 s`)
  chunks.slice(1).forEach((chunk, i) => assert.ok(Math.abs(chunk.at - chunks[i].at - 40) < 0.5))
  assert.ok(chunks.every(chunk => chunk.bytes === 1920 * 8 && chunk.late > 0 && chunk.late < 1000))
  const { spawn } = require('node:child_process')
  // The parent it watches dies while its own input stays open, as when Electron crashes.
  const parent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true })
  const orphan = spawn(helper, ['--audio', String(parent.pid), '48000', '2', '1', '1', 'off', '1'], { windowsHide: true })
  const exited = new Promise(resolve => orphan.on('close', resolve))
  orphan.stdout.once('data', () => parent.kill())
  orphan.stdout.resume()
  assert.equal(await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('still running'), 5000))]), 0)
})

// ---- Finalize: MP4 on a clean stop ----

async function captureParts(name, count, seconds = 1) {
  const folder = path.join(output, name)
  for (const leftover of [folder, `${folder}.mp4`, `${folder}.mkv`]) await fs.rm(leftover, { recursive: true, force: true })
  await fs.mkdir(folder, { recursive: true })
  const parts = []
  for (let i = 1; i <= count; i++) {
    const part = path.join(folder, `part-00${i}.mkv`)
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=60`, '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000',
      '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-bf', '0', '-c:a', 'aac', part])
    parts.push(part)
  }
  return { folder, parts }
}

async function topLevelBoxes(file) {
  const handle = await fs.open(file)
  const boxes = []
  try {
    const { size } = await handle.stat()
    const header = Buffer.alloc(16)
    for (let offset = 0; offset < size;) {
      await handle.read(header, 0, 16, offset)
      const short = header.readUInt32BE(0)
      boxes.push(header.toString('latin1', 4, 8))
      offset += short === 1 ? Number(header.readBigUInt64BE(8)) : short || size - offset
    }
  } finally { await handle.close() }
  return boxes
}

test('the MP4 layout follows the size limit and the faststart threshold', () => {
  const GiB = 1024 ** 3
  assert.equal(mp4Layout(4 * GiB), 'faststart')
  assert.equal(mp4Layout(4 * GiB + 1), 'mp4', 'above 4 GiB the index is not moved to the front')
  assert.equal(mp4Layout(200 * GiB, 0), 'mp4', '0 means always MP4')
  assert.equal(mp4Layout(16 * GiB, 16 * GiB), 'mp4')
  assert.equal(mp4Layout(16 * GiB + 1, 16 * GiB), 'mkv')
  assert.equal(mp4Layout(5 * GiB, 8 * GiB, 1), 'mp4')
  assert.equal(overMp4LimitNote(38.24 * GiB, 16 * GiB),
    'Saved as MKV: 38.2 GB is over the 16 GB MP4 limit. Use MP4, same video in Recordings to convert it.')
})

test('a clean stop joins parts into a verified faststart MP4 and deletes the parts only afterwards', async () => {
  const { folder, parts } = await captureParts('finalize-mp4', 2)
  const progress = []
  const result = await finalizeCapture(parts, folder, { mp4: true, hevc: false, audioTracks: ['Game'], expectedFrames: 120,
    expectedSeconds: 2, onProgress: fraction => progress.push(fraction) })
  assert.equal(result.path, `${folder}.mp4`)
  assert.equal(result.warning, undefined)
  const probe = await probeMedia(result.path)
  assert.ok(Math.abs(probe.seconds - 2) < 0.1)
  assert.equal(probe.audio[0].title, 'Game')
  const head = (await fs.readFile(result.path)).subarray(0, 64).toString('latin1')
  assert.ok(head.indexOf('moov') > 0 && (head.indexOf('mdat') < 0 || head.indexOf('moov') < head.indexOf('mdat')), 'faststart puts moov first')
  await assert.rejects(fs.stat(folder), /ENOENT/, 'parts and the session folder are gone after the MP4 verified')
})

test('an MP4 that does not verify leaves the joined MKV master and says why', async () => {
  const { folder, parts } = await captureParts('finalize-fallback', 2)
  const result = await finalizeCapture(parts, folder, { mp4: true, hevc: false, audioTracks: ['Game'], expectedFrames: 999, expectedSeconds: 2 })
  assert.equal(result.path, `${folder}.mkv`)
  assert.match(result.warning, /Saved as MKV.*copied 120 of 999/)
  await assert.rejects(fs.stat(`${folder}.mp4`), /ENOENT/)
  await assert.rejects(fs.stat(`${folder}.partial.mp4`), /ENOENT/)
  assert.equal((await probeMedia(result.path)).streams.length, 2)
  const ultra = await captureParts('finalize-ultra', 1)
  const kept = await finalizeCapture(ultra.parts, ultra.folder, { mp4: false, hevc: false, audioTracks: ['Game'], expectedFrames: 60, expectedSeconds: 1 })
  assert.equal(kept.path, `${ultra.folder}.mkv`, 'Ultra keeps its Matroska master')
  const clash = await captureParts('finalize-clash', 1)
  await fs.writeFile(`${clash.folder}.mkv`, 'an earlier recording')
  await assert.rejects(finalizeCapture(clash.parts, clash.folder, { mp4: false, hevc: false, audioTracks: ['Game'],
    expectedFrames: 60, expectedSeconds: 1 }), /already exists/)
  assert.equal(await fs.readFile(`${clash.folder}.mkv`, 'utf8'), 'an earlier recording', 'an existing file is never replaced')
  assert.ok((await fs.stat(clash.parts[0])).size > 0, 'and the parts stay')
  const broken = await captureParts('finalize-broken', 2)
  await fs.writeFile(broken.parts[1], 'not a Matroska file')
  await assert.rejects(finalizeCapture(broken.parts, broken.folder, { mp4: false, hevc: false, audioTracks: ['Game'],
    expectedFrames: 120, expectedSeconds: 2 }))
  await assert.rejects(fs.stat(`${broken.folder}.mkv`), /ENOENT/, 'a failed join leaves no truncated recording')
  await assert.rejects(fs.stat(`${broken.folder}.partial.mkv`), /ENOENT/)
  assert.ok((await fs.stat(broken.parts[0])).size > 0, 'and keeps the parts for recovery')
})

test('a recording over the MP4 size limit keeps its MKV master with a note, not a warning', async () => {
  const options = { mp4: true, hevc: false, audioTracks: ['Game'], expectedFrames: 120, expectedSeconds: 2, mp4MaxBytes: 1 }
  const one = { ...options, expectedFrames: 60, expectedSeconds: 1 }
  const single = await captureParts('finalize-limit-one', 1)
  const master = await fs.readFile(single.parts[0])
  const renamed = await finalizeCapture(single.parts, single.folder, one)
  assert.equal(renamed.path, `${single.folder}.mkv`)
  assert.deepEqual(await fs.readFile(renamed.path), master, 'a single part is renamed, not copied')
  assert.equal(renamed.note, 'Saved as MKV: 0 GB is over the 0 GB MP4 limit. Use MP4, same video in Recordings to convert it.')
  assert.equal(renamed.warning, undefined)
  await assert.rejects(fs.stat(`${single.folder}.partial.mp4`), /ENOENT/, 'no MP4 copy was attempted')
  await assert.rejects(fs.stat(single.folder), /ENOENT/)
  // A paused recording has several parts, which need one copy either way: that copy is the MP4.
  const { folder, parts } = await captureParts('finalize-limit', 2)
  const joined = await finalizeCapture(parts, folder, options)
  assert.equal(joined.path, `${folder}.mp4`)
  assert.equal(joined.note, undefined)
  assert.equal(joined.warning, undefined)
  assert.equal((await probeMedia(joined.path)).streams.length, 2)
  await assert.rejects(fs.stat(folder), /ENOENT/, 'the parts are deleted after the MP4 verified')
  const clash = await captureParts('finalize-limit-clash', 1)
  await fs.writeFile(`${clash.folder}.mkv`, 'an earlier recording')
  await assert.rejects(finalizeCapture(clash.parts, clash.folder, one), /already exists/)
  assert.equal(await fs.readFile(`${clash.folder}.mkv`, 'utf8'), 'an earlier recording', 'an existing file is never replaced')
  assert.ok((await fs.stat(clash.parts[0])).size > 0, 'and the part stays')
  const ultra = await captureParts('finalize-limit-ultra', 1)
  const kept = await finalizeCapture(ultra.parts, ultra.folder, { ...options, mp4: false, expectedFrames: 60, expectedSeconds: 1 })
  assert.equal(kept.path, `${ultra.folder}.mkv`)
  assert.equal(kept.note, undefined, 'Ultra is always MKV and gets no note')
})

test('between the faststart threshold and the MP4 limit the MP4 is verified but its index stays at the end', async () => {
  const options = { mp4: true, hevc: false, audioTracks: ['Game'], expectedFrames: 120, expectedSeconds: 2,
    mp4MaxBytes: 1024 ** 3, faststartMaxBytes: 1 }
  const { folder, parts } = await captureParts('finalize-plain', 2)
  const result = await finalizeCapture(parts, folder, options)
  assert.equal(result.path, `${folder}.mp4`)
  assert.equal(result.note, undefined)
  assert.equal(result.warning, undefined)
  const boxes = await topLevelBoxes(result.path)
  assert.ok(boxes.includes('mdat') && boxes.indexOf('mdat') < boxes.indexOf('moov'), `moov after mdat, not faststart: ${boxes}`)
  assert.ok(Math.abs((await probeMedia(result.path)).seconds - 2) < 0.1)
  await assert.rejects(fs.stat(folder), /ENOENT/, 'parts are gone after the MP4 verified')
  const unverified = await captureParts('finalize-plain-fallback', 2)
  const fallback = await finalizeCapture(unverified.parts, unverified.folder, { ...options, expectedFrames: 999 })
  assert.equal(fallback.path, `${unverified.folder}.mkv`)
  assert.match(fallback.warning, /Saved as MKV.*copied 120 of 999/, 'the same verification applies')
  assert.equal(fallback.note, undefined)
})

// ---- Library, recovery, trim and fit-to-size ----

test('the library lists recordings by kind, refuses paths outside the output folder, and recovers unfinished parts without deleting them', async () => {
  const folder = path.join(output, 'library')
  await fs.rm(folder, { recursive: true, force: true })
  await fs.mkdir(path.join(folder, REPLAY_DIRECTORY, 'abcd'), { recursive: true })
  const { parts } = await captureParts(path.join('library', 'Recording_2026-10-29T10-00-00-000Z_aaaa1111'), 2)
  const clip = path.join(folder, 'Recording_2026-10-29T11-00-00-000Z_bbbb2222.mp4')
  await fs.copyFile(parts[0], clip.replace('.mp4', '.mkv'))
  await runFfmpeg(['-y', '-i', parts[0], '-c', 'copy', clip])
  await fs.writeFile(`${clip}.json`, JSON.stringify({ path: clip, info: { engine: 'native', kind: 'replay', width: 320, height: 180,
    codec: 'H.264 / NVIDIA NVENC', audioTracks: ['Game'] }, stats: { seconds: 1, pacing: { averageFps: 59.9, gapsOver100ms: 0 } } }))
  await fs.writeFile(path.join(folder, 'Recording_2026-10-29T12-00-00-000Z_cccc3333.partial.mkv'), 'x')
  await fs.writeFile(path.join(folder, 'notes.txt'), 'not a recording')
  // More files than one listing batch reads at a time.
  for (let i = 0; i < 40; i++) await fs.writeFile(path.join(folder, `Recording_2026-01-01T00-00-00-000Z_${String(i).padStart(8, '0')}.mp4`), 'x')
  const all = await listLibrary(folder)
  const filler = all.filter(entry => entry.name.startsWith('Recording_2026-01-01'))
  assert.equal(new Set(filler.map(entry => entry.name)).size, 40, 'every file is listed once')
  assert.deepEqual(all.map(entry => entry.modifiedMs), all.map(entry => entry.modifiedMs).sort((a, b) => b - a), 'newest first')
  const entries = all.filter(entry => !filler.includes(entry))
  const kinds = Object.fromEntries(entries.map(entry => [entry.name, entry.kind]))
  assert.equal(kinds[path.basename(clip)], 'replay')
  assert.equal(kinds['Recording_2026-10-29T10-00-00-000Z_aaaa1111'], 'unfinished')
  assert.equal(kinds['Recording_2026-10-29T12-00-00-000Z_cccc3333.partial.mkv'], 'unfinished')
  assert.equal(kinds['notes.txt'], undefined)
  assert.equal(kinds[REPLAY_DIRECTORY], undefined, 'The replay ring is not a recording')
  const replay = entries.find(entry => entry.path === clip)
  assert.equal(replay.fps, 59.9)
  assert.equal(replay.codec, 'H.264 / NVIDIA NVENC')
  assert.equal(libraryPath(folder, clip), clip)
  assert.throws(() => libraryPath(folder, path.join(folder, 'notes.txt')), /not a recording/)
  assert.throws(() => libraryPath(folder, path.join(folder, '..', 'Recording_x.mp4')), /not a recording/)
  assert.throws(() => libraryPath(folder, path.join(folder, 'Recording_2026-10-29T10-00-00-000Z_aaaa1111')), /not a recording/,
    'Folders only where the action allows them')
  const sessionFolder = path.dirname(parts[0])
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(recoverUnfinished(sessionFolder, cancelled.signal), /Cancelled/)
  await assert.rejects(recoverUnfinished(clip), /Only unfinished/, 'recovery trashes its input, so a finished master is refused')
  assert.ok(!(await fs.readdir(folder)).some(name => name.includes('_recovered')), 'a cancelled recovery leaves no file')
  const recovered = await recoverUnfinished(libraryPath(folder, sessionFolder, { folder: true }))
  assert.match(recovered.path, /_recovered\.mkv$/)
  assert.ok(Math.abs((await probeMedia(recovered.path)).seconds - 2) < 0.1)
  assert.equal((await fs.readdir(sessionFolder)).filter(name => name.endsWith('.mkv')).length, 2, 'recovery keeps the parts')
  const leftover = await captureParts(path.join('library', 'Recording_2026-10-29T13-00-00-000Z_dddd4444'), 1)
  await fs.copyFile(leftover.parts[0], `${leftover.folder}.mkv`)
  const listed = (await listLibrary(folder)).find(entry => entry.path === leftover.folder)
  assert.equal(listed.savedAs, 'Recording_2026-10-29T13-00-00-000Z_dddd4444.mkv', 'parts that outlived a save are leftovers, not a recording to recover')
  assert.equal(await uniqueOutput(clip, '_trim', '.mp4'), clip.replace('.mp4', '_trim.mp4'))
  await fs.writeFile(clip.replace('.mp4', '_trim.mp4'), '')
  assert.equal(await uniqueOutput(clip, '_trim', '.mp4'), clip.replace('.mp4', '_trim-2.mp4'))
})

test('fast trims start on the keyframe before the in point without re-encoding; exact trims start on the frame', async () => {
  const source = path.join(output, 'trim-source.mp4')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=sample_rate=48000',
    '-t', '5', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-bf', '0', '-c:a', 'aac', source])
  const keyframes = await keyframeTimes(source)
  assert.deepEqual(keyframes.map(t => Math.round(t * 1000) / 1000), [0, 1, 2, 3, 4])
  const count = async file => (await runFfmpeg(['-v', 'error', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-']))
    .split('\n').filter(line => /^0,/.test(line)).length
  const fast = path.join(output, `trim-fast-${Date.now()}.mp4`)
  const range = await trimRecording(source, fast, 2.4, 4, 'fast', { keyframes })
  assert.equal(range.start, 2)
  assert.ok(Math.abs(await count(fast) - 60) <= 1)
  const exact = path.join(output, `trim-exact-${Date.now()}.mp4`)
  await trimRecording(source, exact, 2.4, 4, 'exact')
  assert.ok(Math.abs(await count(exact) - 48) <= 1)
  assert.equal((await probeMedia(exact)).audio.length, 1)
  await assert.rejects(trimRecording(source, exact, 2.4, 4, 'exact'), /already exists/)
  const frame = await grabFrame(source, 1, 64, 36)
  assert.equal(frame.length, 64 * 36 * 4)
  // Scrubbing shows the keyframe at or before the time, right up to the end of the file.
  assert.ok(frame.equals(await grabFrame(source, 1.9, 64, 36)))
  assert.ok(!frame.equals(await grabFrame(source, 2, 64, 36)))
  assert.ok((await grabFrame(source, 4.99, 64, 36)).equals(await grabFrame(source, 4, 64, 36)))
})

test('NVENC keeps P4 through 1440p165 and takes its fastest preset above it', () => {
  const preset = (quality, pixels) => {
    const args = captureEncoderArgs('nvenc', { nativeCodec: 'h264', qualityPreset: quality }, 165, pixels)
    return args[args.indexOf('-preset') + 1]
  }
  assert.equal(preset('medium', 2560 * 1440 * 165), 'p4')
  assert.equal(preset('medium', 3840 * 2160 * 120), 'p1')
  assert.equal(preset('ultra', 1920 * 1080 * 60), 'p1')
})

test('fit-to-size picks a legible size and frame rate and lands under the target', async () => {
  const plan = fitPlan({ seconds: 60, width: 2560, height: 1440, fps: 165 }, 10e6)
  assert.deepEqual([plan.width, plan.height, plan.fps], [960, 540, 30])
  const long = fitPlan({ seconds: 600, width: 1920, height: 1080, fps: 60 }, 500e6)
  assert.deepEqual([long.height, long.fps], [1080, 60])
  assert.throws(() => fitPlan({ seconds: 3600, width: 1920, height: 1080, fps: 60 }, 10e6), /too long/)
  const source = path.join(output, 'fit-source.mkv')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=60', '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-c:a', 'aac', source])
  const target = 600_000
  const fitted = path.join(output, `fit-${Date.now()}.mp4`)
  const result = await fitToSize(source, fitted, target)
  const bytes = (await fs.stat(fitted)).size
  assert.ok(bytes <= target, `${bytes} bytes is over the ${target} target (${result.encoder})`)
  assert.ok(bytes > target * 0.5, 'and does not waste most of the budget')
  assert.equal(result.bytes, bytes)
  assert.ok((await probeMedia(fitted)).audio.length === 1)
})

// ---- Compression and the automatic job queue ----

const argAfter = (args, flag) => args[args.indexOf(flag) + 1]

test('compression scales only taller sources, caps only faster ones, maps quality to QP and tags HEVC', () => {
  const capped = { codec: 'h264', quality: 'balanced', maxHeight: 1080, maxFps: 60 }
  const big = compressVideoArgs('nvenc', capped, { width: 2560, height: 1440, fps: 164.9 })
  assert.equal(argAfter(big, '-vf'), 'fps=60,scale=1920:1080:flags=bicubic')
  assert.equal(argAfter(big, '-qp'), '24')
  assert.ok(!compressVideoArgs('nvenc', capped, { width: 1280, height: 720, fps: 60.2 }).includes('-vf'), 'never enlarges or speeds up')
  assert.ok(!compressVideoArgs('nvenc', { ...capped, maxHeight: 'source', maxFps: 30 }, { width: 1280, height: 720 }).includes('-vf'),
    'an unknown rate is left alone')
  assert.equal(argAfter(compressVideoArgs('amf', { ...capped, maxFps: 'source', maxHeight: 720 }, { width: 3440, height: 1440, fps: 60 }), '-vf'),
    'scale=1720:720:flags=bicubic')
  assert.equal(argAfter(compressVideoArgs('x264', { ...capped, quality: 'high' }, {}), '-crf'), '19')
  assert.equal(argAfter(compressVideoArgs('qsv', { ...capped, quality: 'small' }, {}), '-q:v'), '28')
  for (const family of ['nvenc', 'amf', 'qsv', 'mf']) {
    const hevc = compressVideoArgs(family, { ...capped, codec: 'hevc' }, {})
    assert.equal(argAfter(hevc, '-c:v'), `hevc_${family}`)
    assert.equal(argAfter(hevc, '-tag:v'), 'hvc1')
    assert.ok(!hevc.includes('-qp_b') && !hevc.includes('-profile:v'), `${family} HEVC gets no H.264-only option`)
    // The default options are the Compatible MP4: no filter, QP 24, H.264.
    const plain = compressVideoArgs(family, defaultCompression, { width: 2560, height: 1440, fps: 165 })
    assert.ok(!plain.includes('-vf') && !plain.includes('-tag:v'))
    assert.equal(argAfter(plain, '-c:v'), `h264_${family}`)
  }
})

test('every compression encoder option exists in the bundled FFmpeg', async t => {
  if (process.platform !== 'win32') { t.skip('The hardware encoders are in the Windows FFmpeg build only'); return }
  const generic = new Set(['-c:v', '-bf', '-profile:v', '-q:v', '-b:v', '-fps_mode', '-enc_time_base', '-pix_fmt', '-tag:v', '-vf'])
  for (const family of ['nvenc', 'amf', 'qsv', 'mf']) {
    for (const codec of ['h264', 'hevc']) {
      const args = compressVideoArgs(family, { ...defaultCompression, codec }, {})
      const help = await runFfmpeg(['-h', `encoder=${codec}_${family}`])
      assert.doesNotMatch(help, /Unknown encoder/)
      const options = new Set([...help.matchAll(/^\s+-?([a-z0-9_-]+)\s+<\w+>/gm)].map(match => match[1]))
      for (const arg of args.filter((value, i) => value.startsWith('-') && i % 2 === 0)) {
        if (!generic.has(arg)) assert.ok(options.has(arg.slice(1)), `${codec}_${family} has no option ${arg}`)
      }
    }
  }
})

test('a compressed copy keeps every audio track, applies the caps, verifies its duration and leaves the master alone', async () => {
  const master = path.join(output, 'compress-master.mkv')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x960:rate=60', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '2', '-map', '0', '-map', '1', '-map', '2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-c:a', 'aac', master])
  const original = await fs.readFile(master)
  const copy = path.join(output, `compressed-${Date.now()}.mp4`)
  const result = await compressRecording(master, copy, { codec: 'h264', quality: 'small', maxHeight: 720, maxFps: 30 })
  const probe = await probeMedia(copy)
  assert.deepEqual([probe.video.width, probe.video.height, Math.round(probe.video.fps)], [960, 720, 30])
  assert.equal(probe.audio.length, 2)
  assert.ok(Math.abs(probe.seconds - 2) < 0.2, `${probe.seconds} s`)
  assert.equal(result.bytes, (await fs.stat(copy)).size)
  await assert.rejects(compressRecording(master, copy, defaultCompression), /already exists/)
  await assert.rejects(ensureFreeSpace(copy, 1e18), /needs about [\d.]+ GB free/)
  const hevc = path.join(output, `compressed-hevc-${Date.now()}.mp4`)
  if (await hevcExportEncoder()) {
    await compressRecording(master, hevc, { ...defaultCompression, codec: 'hevc' })
    const log = await runFfmpeg(['-i', hevc, '-map', '0', '-c', 'copy', '-t', '0', '-f', 'null', '-'])
    assert.match(log, /Video: hevc.*\(hvc1 \//, 'HEVC in MP4 is tagged hvc1')
  } else {
    await assert.rejects(compressRecording(master, hevc, { ...defaultCompression, codec: 'hevc' }), /Choose H\.264/)
  }
  assert.deepEqual(await fs.readFile(master), original)
})

test('export requests from the renderer: fit sizes are whole MB from 5 to 4000, compression options are validated', () => {
  for (const targetMB of [5, 37, 4000]) assert.deepEqual(parseExportRequest({ mode: 'fit', targetMB }, defaultCompression), { mode: 'fit', targetMB })
  for (const targetMB of [4, 4001, 12.5, '50', null]) {
    assert.throws(() => parseExportRequest({ mode: 'fit', targetMB }, defaultCompression), /whole size from 5 to 4000 MB/)
  }
  assert.deepEqual(parseExportRequest({ mode: 'compress', options: { codec: 'av1', quality: 'small', maxHeight: 1080, maxFps: 45 } }, defaultCompression),
    { mode: 'compress', options: { codec: 'h264', quality: 'small', maxHeight: 1080, maxFps: 'source' } })
  assert.deepEqual(parseExportRequest({ mode: 'small' }, defaultCompression), { mode: 'small' })
  assert.throws(() => parseExportRequest({ mode: 'delete' }, defaultCompression), /Invalid export mode/)
  assert.throws(() => parseExportRequest(undefined, defaultCompression), /Invalid export mode/)
})

test('only a finished recording queues a job, and only when After recording asks for one', () => {
  const saved = { path: 'C:\\out\\Recording_1.mp4', info: { kind: 'recording' } }
  const settings = { afterRecording: 'compress', compression: { ...defaultCompression, quality: 'small' }, fitTargetMB: 75 }
  assert.deepEqual(jobs.automaticRequest(settings, saved), { mode: 'compress', options: settings.compression })
  assert.deepEqual(jobs.automaticRequest({ ...settings, afterRecording: 'fit' }, saved), { mode: 'fit', targetMB: 75 })
  assert.equal(jobs.automaticRequest({ ...settings, afterRecording: 'none' }, saved), undefined)
  assert.equal(jobs.automaticRequest(settings, { ...saved, info: { kind: 'replay' } }), undefined)
  assert.equal(jobs.automaticRequest(settings, { ...saved, path: 'C:\\out\\Recording_1.partial.webm' }), undefined)
})

function testQueue() {
  const state = { canStart: true, ended: [], updates: [] }
  const queue = new jobs.JobQueue({ canStartAutomatic: () => state.canStart, progress: update => state.updates.push(update),
    settled: () => {}, automaticEnded: (job, error, cancelled) => state.ended.push({ label: job.label, message: error.message, cancelled }) })
  return { queue, state }
}
const untilAborted = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new jobs.CancelledError()), { once: true }))
const waitFor = async (check, what) => {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(await check(), `timed out waiting for ${what}`)
}
const exists = file => fs.access(file).then(() => true, () => false)

test('a recording claim stops a running automatic job, waits for FFmpeg and its partial, and runs it again first afterwards', async () => {
  const { queue, state } = testQueue()
  const target = path.join(output, `queue-${Date.now()}.mp4`)
  const partial = target.replace(/\.mp4$/, '.partial.mp4')
  const log = []
  let attempts = 0
  queue.enqueue({ label: 'A', run: options => {
    attempts++
    log.push(`A${attempts}`)
    // An endless source: only the abort ends the first attempt.
    return attempts > 1 ? Promise.resolve() : jobs.writeNew(target, file => jobs.runFfmpeg(['-n', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', file], 0, undefined, options.signal))
  } })
  let bDone
  const b = new Promise(resolve => { bDone = resolve })
  queue.enqueue({ label: 'B', run: async () => { log.push('B'); bDone() } })
  await waitFor(() => exists(partial), 'the partial output')
  await assert.rejects(queue.run('Manual', async () => {}), /automatic compression is running/)
  state.canStart = false // The recording now holds the encoder.
  await queue.yieldToRecording()
  assert.equal(await exists(partial), false, 'FFmpeg exited and its partial is gone before the recording starts')
  assert.equal(await exists(target), false)
  assert.deepEqual(state.ended, [], 'a yielded job is neither failed nor cancelled')
  queue.startPending()
  assert.deepEqual(log, ['A1'], 'nothing starts while a recording is busy')
  state.canStart = true
  queue.startPending()
  await b
  assert.deepEqual(log, ['A1', 'A2', 'B'], 'the interrupted job runs again before later ones')
})

test('Cancel ends an automatic job for good, a failure is reported once, and quitting drops queued jobs silently', async () => {
  const { queue, state } = testQueue()
  let runs = 0
  queue.enqueue({ label: 'Cancelled', run: options => { runs++; return untilAborted(options.signal) } })
  queue.cancel()
  await waitFor(() => state.ended.length === 1, 'the cancel report')
  assert.deepEqual(state.ended[0], { label: 'Cancelled', message: 'Cancelled', cancelled: true })
  queue.startPending()
  assert.equal(runs, 1, 'a cancelled job is not requeued')

  queue.enqueue({ label: 'Broken', run: async () => { throw new Error('No HEVC encoder works on this PC.\nmore detail') } })
  await waitFor(() => state.ended.length === 2, 'the failure report')
  assert.deepEqual(state.ended[1], { label: 'Broken', message: 'No HEVC encoder works on this PC.\nmore detail', cancelled: false })
  assert.equal(queue.automaticQueued, 0, 'a failed job is not retried')

  let manualSignal
  const manual = queue.run('Manual', options => { manualSignal = options.signal; return new Promise(resolve => setTimeout(() => resolve('done'), 200)) })
  await queue.yieldToRecording()
  assert.equal(manualSignal.aborted, false, 'a recording claim never interrupts a manual job')
  assert.equal(await manual, 'done')

  let lateRuns = 0
  queue.enqueue({ label: 'Running', run: options => untilAborted(options.signal) })
  queue.enqueue({ label: 'Waiting', run: async () => { lateRuns++ } })
  assert.equal(queue.automaticQueued, 2)
  await queue.discardAutomatic()
  queue.startPending()
  assert.equal(queue.automaticQueued, 0)
  assert.equal(lateRuns, 0)
  assert.equal(state.ended.length, 2, 'quitting reports nothing')
  assert.ok(state.updates.filter(update => update.done).length >= 4, 'every job clears its progress bar')
})

test('the master goes to the Recycle Bin only with the opt-in and a smaller copy that verifies against it', async () => {
  const clip = async (name, seconds, quality = ['-crf', '23']) => {
    const file = path.join(output, name)
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=30', '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', ...quality, file])
    return file
  }
  const master = await clip('recycle-master.mp4', 3, ['-qp', '0'])
  await fs.writeFile(`${master}.json`, '{}')
  const good = await clip('recycle-good.mp4', 3)
  const short = await clip('recycle-short.mp4', 1)
  const trashed = []
  const trash = async file => { trashed.push(path.basename(file)) }
  assert.deepEqual(await jobs.recycleMasterAfterCopy(master, good, { enabled: false, trash }), { recycled: false })
  const refused = await jobs.recycleMasterAfterCopy(master, short, { enabled: true, trash })
  assert.equal(refused.recycled, false)
  assert.match(refused.warning, /original was kept: The copy lasts 1\.0 s but the original 3\.0 s/)
  const larger = await jobs.recycleMasterAfterCopy(good, master, { enabled: true, trash })
  assert.deepEqual(larger, { recycled: false, warning: 'The original was kept: the copy is not smaller than the original.' })
  assert.deepEqual(trashed, [], 'nothing moves without the opt-in, with a copy that does not verify, or with a larger copy')
  const failed = await jobs.recycleMasterAfterCopy(master, good, { enabled: true, trash: async () => { throw new Error('Access is denied') } })
  assert.deepEqual(failed, { recycled: false, warning: 'The original could not move to the Recycle Bin (Access is denied); both files are kept.' })
  assert.deepEqual(await jobs.recycleMasterAfterCopy(master, good, { enabled: true, trash }), { recycled: true })
  assert.deepEqual(trashed, ['recycle-master.mp4', 'recycle-master.mp4.json'])
})

// ---- Hardware: GPU capture on this machine's adapters ----

async function gpuDisplays(t) {
  if (process.platform !== 'win32' || !(await fs.stat(helper).catch(() => null))) { t.skip('The native helper is not built'); return [] }
  const displays = await withEncoders(await listNativeDisplays(helper))
  if (!displays.some(d => d.encoders?.h264?.length)) { t.skip('No GPU encoder initialized on this machine'); return [] }
  return displays
}

test('GPU capture records a cropped region at the requested size through every working family on the display adapter', async t => {
  const displays = await gpuDisplays(t)
  const target = displays.find(d => d.encoders?.h264?.length)
  if (!target) return
  for (const family of target.encoders.h264) {
    const file = path.join(output, `gpu-${family}.mkv`)
    const region = { x: target.x + 64, y: target.y + 32, width: 640, height: 360 }
    const log = await runFfmpeg(['-y', '-v', 'info', ...captureDeviceArgs(target), '-filter_complex', captureGraph({ display: target, family, fps: 60, region }),
      '-map', '[v]', ...captureEncoderArgs(family, { nativeCodec: 'h264', qualityPreset: 'medium' }, 60, 640 * 360 * 60), '-frames:v', '30', file])
    assert.ok(openedExpectedAdapter(log, target), `${family} opened ${target.adapterName}`)
    const probe = await probeMedia(file)
    assert.deepEqual([probe.video.width, probe.video.height], [640, 360])
  }
})

test('instant replay saves a clip covering the requested length that ends after the save request', async t => {
  const displays = await gpuDisplays(t)
  const target = displays.find(d => d.encoders?.h264?.length)
  if (!target) return
  const folder = path.join(output, 'replay-run')
  await fs.rm(folder, { recursive: true, force: true })
  const errors = []
  const replay = new ReplayBuffer({ display: target, family: target.encoders.h264[0] },
    { ...defaults, outputFolder: folder, systemAudio: false, frameRate: 30, replaySeconds: 30 }, () => {}, message => errors.push(message))
  await replay.start()
  await replay.waitUntilReady()
  await new Promise(resolve => setTimeout(resolve, 7000))
  const requested = Date.now()
  const saved = await replay.save()
  assert.ok(Date.now() - requested < 9000, 'the save waits at most for the current segment')
  assert.ok(saved.stats.seconds >= 6.5 && saved.stats.seconds <= 12, `clip is ${saved.stats.seconds} s`)
  assert.equal(saved.stats.pacing.nonMonotonicTimestamps, 0)
  assert.equal(saved.info.kind, 'replay')
  assert.match(path.basename(saved.path), /^Recording_.+_replay\.mp4$/)
  await replay.stop()
  await assert.rejects(fs.stat(path.join(folder, REPLAY_DIRECTORY, replay.id.slice(0, 8))), /ENOENT/, 'stop deletes the ring')
  assert.deepEqual(errors, [])
})

test('the helper starts a GPU capture above normal priority and other captures at normal', async t => {
  if (process.platform !== 'win32' || !(await fs.stat(helper).catch(() => null))) { t.skip('The native helper is not built'); return }
  const { execFileSync } = require('node:child_process')
  const { priority } = require('node:os').constants
  const childPriority = mode => Number(execFileSync(helper, [mode, String(process.pid), process.execPath, '-p', 'os.getPriority()'], { encoding: 'utf8', windowsHide: true }))
  assert.equal(childPriority('--run-above-normal'), priority.PRIORITY_ABOVE_NORMAL)
  assert.equal(childPriority('--run'), priority.PRIORITY_NORMAL)
})

test('a recording is ready at its first packet, before a progress report, and stopping right then keeps the footage', async t => {
  const displays = await gpuDisplays(t)
  const target = displays.find(d => d.encoders?.h264?.length)
  if (!target) return
  const folder = path.join(output, 'ready-run')
  await fs.rm(folder, { recursive: true, force: true })
  const recording = { ...defaults, outputFolder: folder, systemAudio: false, frameRate: 60 }
  const errors = []
  let reports = 0
  const recorder = new NativeRecorder({ display: target, family: target.encoders.h264[0] }, recording,
    stats => { if (stats.frames > 0) reports++ }, message => errors.push(message), helper)
  await recorder.startSegment()
  await recorder.waitUntilReady()
  assert.equal(reports, 0, 'ready does not wait for the once-a-second report')
  const saved = await recorder.stop()
  assert.ok(saved.stats.frames > 0)
  assert.equal(saved.warning, undefined)
  assert.equal((await probeMedia(saved.path)).video.codec, 'h264')
  assert.deepEqual(errors, [])
})

test('a GPU recording with helper audio keeps sound and picture the same length across a pause, and survives the helper dying', async t => {
  const displays = await gpuDisplays(t)
  const target = displays.find(d => d.encoders?.h264?.length)
  if (!target) return
  const folder = path.join(output, 'helper-audio-run')
  await fs.rm(folder, { recursive: true, force: true })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const record = async (audio, errors, during) => {
    const recorder = new NativeRecorder({ display: target, family: target.encoders.h264[0] },
      { ...defaults, outputFolder: folder, systemAudio: true, frameRate: 60 }, () => {}, message => errors.push(message), helper, undefined, audio)
    await recorder.startSegment()
    await recorder.waitUntilReady()
    await during(recorder)
    const saved = await recorder.stop()
    const packets = await runFfmpeg(['-v', 'error', '-i', saved.path, '-map', '0:a', '-c', 'copy', '-f', 'framecrc', '-'])
    const times = packets.split('\n').filter(line => /^0,/.test(line)).map(line => Number(line.split(',')[1]) / 48000)
    times.forEach((time, i) => assert.ok(i === 0 || time > times[i - 1], 'audio timestamps increase'))
    return { saved, audioSeconds: times[times.length - 1] - times[0] }
  }
  const audio = await realAudio(t)
  if (!audio) return
  const errors = []
  const paused = await record(audio, errors, async recorder => {
    await wait(1500)
    await recorder.pause()
    await wait(700)
    await recorder.startSegment()
    await recorder.waitUntilReady()
    await wait(1500)
  })
  assert.deepEqual(errors, [])
  assert.equal(paused.saved.warning, undefined)
  assert.ok(Math.abs(paused.audioSeconds - paused.saved.stats.seconds) < 0.4, `${paused.audioSeconds} s of audio for ${paused.saved.stats.seconds} s`)
  const second = await realAudio(t)
  const killed = await record(second, errors, async () => {
    await wait(1000)
    second.child.kill()
    await waitFor(() => errors.length, 'the failure to be reported')
    await wait(500)
  })
  assert.match(errors.join(), /Audio capture ended unexpectedly/)
  assert.equal(killed.saved.warning, undefined, 'FFmpeg still handles q; a forced end would leave a warning')
  assert.ok(Math.abs(killed.audioSeconds - killed.saved.stats.seconds) < 0.4)
})

test('a recording with Media Foundation preferred captures on h264_mf and its sidecar names it', async t => {
  const displays = await gpuDisplays(t)
  if (!displays.length) return
  const target = displays.find(d => d.encoders?.h264?.includes('mf'))
  if (!target) { t.skip('Media Foundation H.264 did not initialize on any GPU display'); return }
  const folder = path.join(output, 'preference-run')
  await fs.rm(folder, { recursive: true, force: true })
  const recording = { ...defaults, outputFolder: folder, systemAudio: false, frameRate: 30, encoderPreference: 'mf' }
  const support = gpuSupport(target, recording)
  assert.deepEqual(support, { ok: true, family: 'mf' })
  const errors = []
  const recorder = new NativeRecorder({ display: target, family: support.family }, recording, () => {}, message => errors.push(message))
  await recorder.startSegment()
  await recorder.waitUntilReady()
  await new Promise(resolve => setTimeout(resolve, 2000))
  const saved = await recorder.stop()
  const sidecar = JSON.parse(await fs.readFile(`${saved.path}.json`, 'utf8'))
  assert.equal(sidecar.info.encoder, 'h264_mf')
  assert.equal(sidecar.info.codec, 'H.264 / Media Foundation')
  assert.equal((await probeMedia(saved.path)).video.codec, 'h264')
  assert.ok(saved.stats.frames > 0)
  assert.deepEqual(errors, [])
})

import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process'
import { AppSettings, NativeAudioRequest, PCMChunk, audioTrackTitles, qualityPresets } from '../src/recording'

/** Milliseconds the helper puts in one block; whole at every preset's sample rate. */
const BLOCK_MS = 40
const HEADER_BYTES = 16
const START_TIMEOUT_MS = 10_000

/** A device that disappeared while recording; the saved file says so. */
export interface AudioWarning {
  /** `Date.now()` when it happened. */
  at: number
  text: string
}

interface AudioConsumer {
  write: (chunk: PCMChunk) => Promise<void>
  /** Called once, when audio can no longer be captured or written; the recording should stop. */
  onError: (message: string) => void
}

/** What the helper prints when it cannot open a device: which one, and the HRESULT. */
function startError(log: string, code: number | null): Error {
  const [, source, result] = /(system|mic|com) (0x[0-9a-f]{8})/i.exec(log) ?? []
  if (source === 'mic') {
    const reason = { '0x80070490': 'not connected', '0x80070005': 'blocked in the Windows privacy settings',
      '0x8889000a': 'in use by another app' }[result.toLowerCase()] ?? result
    return new Error(`The microphone is unavailable (${reason}). Choose another in Settings, or turn Microphone off.`)
  }
  if (source === 'system') return new Error(`System audio capture is unavailable (${result}). Turn off System audio to record video only.`)
  return new Error(`Audio capture did not start (${result ?? code ?? 'no answer'}). ${log.slice(-300)}`.trim())
}

const deviceNames = { system: 'System audio', mic: 'The microphone' }

/**
 * System audio and microphone capture in the Windows helper: docs/native-audio.md. One instance
 * serves a whole recording or replay buffer. Until close(), its consumer always receives audio:
 * silence replaces a lost device in the helper, and a lost helper here, because FFmpeg must keep
 * receiving PCM to handle q.
 */
export class NativeAudio {
  readonly ready: Promise<void>
  readonly warnings: AudioWarning[] = []
  private readonly child: ChildProcessWithoutNullStreams
  private readonly tracks: number
  private readonly blockBytes: number
  private consumer?: AudioConsumer
  private failure?: string
  private closed = false
  private received: Buffer = Buffer.alloc(0)
  private queuedBytes = 0
  private nextAt = 0
  private silence?: ReturnType<typeof setInterval>

  constructor(command: readonly string[], settings: AppSettings, request: NativeAudioRequest,
    private notify: (text: string, tone: 'info' | 'error') => void = () => {}) {
    // The renderer path supplies the processing; plain device samples must not replace it unnoticed.
    if (settings.micEnabled && !settings.micRawInput) throw new Error('The microphone settings changed while starting. Try again.')
    const { audioSampleRate, audioChannels } = qualityPresets[settings.qualityPreset]
    this.tracks = audioTrackTitles(settings).length
    this.blockBytes = audioSampleRate * BLOCK_MS / 1000 * audioChannels * 4 * this.tracks
    const [helper, ...args] = command
    this.child = spawn(helper, [...args, '--audio', String(process.pid), String(audioSampleRate), String(audioChannels),
      String(this.tracks), settings.systemAudio ? '1' : '0', settings.micEnabled ? request.mic ?? 'default' : 'off',
      String(settings.micVolume)], { windowsHide: true })
    let log = ''
    let started = false
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(startError(log, null))
        this.child.kill()
      }, START_TIMEOUT_MS)
      this.child.stdout.on('data', (data: Buffer) => this.receive(data, () => {
        started = true
        clearTimeout(timer)
        resolve()
      }))
      this.child.on('error', error => { clearTimeout(timer); reject(error) })
      this.child.on('close', code => {
        clearTimeout(timer)
        reject(startError(log, code)) // Has no effect once started.
        if (!started || this.closed) return
        this.sendSilence()
        this.fail(/^slow/m.test(log) ? 'Audio cannot keep up. Recording has stopped to preserve synchronization.'
          : `Audio capture ended unexpectedly (${code}). ${log.slice(-300)}`.trim())
      })
    })
    void this.ready.catch(() => {}) // A failure may arrive before the start awaits it.
    this.child.stderr.on('data', (data: Buffer) => { log = (log + data.toString()).slice(-2000) })
    this.child.stdin.on('error', () => {}) // The close handler reports a helper that has gone.
  }

  /** Blocks captured before this are dropped: no FFmpeg exists to take them. */
  connect(consumer: AudioConsumer): void {
    this.consumer = consumer
    if (this.failure) consumer.onError(this.failure)
  }

  setMicGain(gain: number): void {
    if (Number.isFinite(gain) && !this.closed) this.child.stdin.write(`mic ${Math.min(4, Math.max(0, gain))}\n`)
  }

  /** Call only after FFmpeg has exited. */
  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.silence)
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill(), 2000)
    this.child.once('close', () => clearTimeout(timer))
  }

  private receive(data: Buffer, onReady: () => void): void {
    this.received = this.received.length ? Buffer.concat([this.received, data]) : data
    while (this.received.length >= HEADER_BYTES) {
      const end = HEADER_BYTES + this.received.readUInt32LE(4)
      if (this.received.length < end) return
      const body = this.received.subarray(HEADER_BYTES, end)
      if (this.received.readUInt32LE(0) === 0) this.deliver(body, this.received.readDoubleLE(8) + counterOffset())
      else this.handleEvent(body.toString(), onReady)
      this.received = this.received.subarray(end)
    }
  }

  private handleEvent(text: string, onReady: () => void): void {
    if (text === 'ready') { onReady(); return }
    const [, state, source] = /^(lost|restored) (system|mic)$/.exec(text) ?? []
    if (!source) return
    const name = deviceNames[source as keyof typeof deviceNames]
    if (state === 'restored') { this.notify(`${name} is back.`, 'info'); return }
    this.warnings.push({ at: Date.now(), text: `${name} was disconnected while recording; that part is silent.` })
    this.notify(`${name} was disconnected. It records silence until it returns.`, 'error')
  }

  private deliver(samples: Buffer, capturedAt: number): void {
    this.nextAt = capturedAt + BLOCK_MS
    if (!this.consumer || this.closed) return
    // Bounded like the renderer's queue: FFmpeg has stopped reading.
    if (this.queuedBytes + samples.length > 2_000_000 * this.tracks) {
      this.fail('Audio cannot keep up. Recording has stopped to preserve synchronization.')
      return
    }
    this.queuedBytes += samples.length
    const data = samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.length) as ArrayBuffer
    this.consumer.write({ data, capturedAt, tracks: this.tracks })
      .catch(error => this.fail(error instanceof Error ? error.message : String(error)))
      .finally(() => { this.queuedBytes -= samples.length })
  }

  private sendSilence(): void {
    const block = Buffer.alloc(this.blockBytes)
    this.silence = setInterval(() => {
      const now = performance.timeOrigin + performance.now()
      while (this.nextAt + BLOCK_MS <= now) this.deliver(block, this.nextAt)
    }, BLOCK_MS)
  }

  private fail(message: string): void {
    if (this.failure || this.closed) return
    this.failure = message
    this.consumer?.onError(message)
  }
}

/** The helper stamps blocks with the performance counter, which `process.hrtime` also reads. */
function counterOffset(): number {
  return performance.timeOrigin + performance.now() - Number(process.hrtime.bigint()) / 1e6
}

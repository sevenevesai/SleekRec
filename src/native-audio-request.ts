import { AppSettings, NativeAudioRequest } from './recording'

/** Chromium appends a USB vendor and product ID or "(Bluetooth)" to the name Windows shows. */
const CHROMIUM_SUFFIX = / \((?:[0-9a-f]{4}:[0-9a-f]{4}|Bluetooth)\)$/

/**
 * How the Windows helper can capture this recording's audio, or null when the renderer must: only
 * Chromium has the echo cancellation, noise suppression and gain control that Raw input turns off,
 * and two microphones with one name cannot be told apart by it. See docs/native-audio.md.
 */
export async function nativeAudioRequest(settings: Pick<AppSettings, 'systemAudio' | 'micEnabled' | 'micRawInput' | 'micDeviceId'>,
  listDevices: () => Promise<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>[]>): Promise<NativeAudioRequest | null> {
  if (!settings.micEnabled) return settings.systemAudio ? { mic: null } : null
  if (!settings.micRawInput) return null
  const id = settings.micDeviceId || 'default'
  if (id === 'default' || id === 'communications') return { mic: id }
  const microphones = (await listDevices()).filter(device => device.kind === 'audioinput' &&
    device.deviceId !== 'default' && device.deviceId !== 'communications')
  const chosen = microphones.find(device => device.deviceId === id)
  if (!chosen) throw new Error('The microphone is unavailable (not connected). Choose another in Settings, or turn Microphone off.')
  const nameOf = (device: { label: string }) => device.label.replace(CHROMIUM_SUFFIX, '')
  const name = nameOf(chosen)
  return name && microphones.filter(device => nameOf(device) === name).length === 1 ? { mic: `name:${name}` } : null
}

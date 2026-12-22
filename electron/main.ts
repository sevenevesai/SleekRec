import { app, BrowserWindow, ipcMain, desktopCapturer, shell, dialog, screen, powerSaveBlocker, protocol,
  nativeImage, clipboard, Display, Rectangle } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { AppSettings, CaptureInfo, CaptureRegion, CaptureSource, ExportRequest, HotkeyAction, MediaDetails, NativeCapabilities,
  NativeDisplay, PCMChunk, SavedRecording, SourceRef, SourceScope, clampRegion, defaultCompression, defaultHotkeys, gpuSupport,
  qualityPresets } from '../src/recording'
import { CaptureTarget, NativeRecorder, WindowLocation, listNativeDisplays, listWindowRects, locateNativeWindows } from './native-recorder'
import { ReplayBuffer, removeStaleReplayBuffers } from './replay-buffer'
import { NativeAudio } from './native-audio'
import { forgetEncoders, withEncoders } from './gpu-capture'
import { BrowserRecorder } from './browser-recorder'
import { JobOptions, compressRecording, exportRecording, fitToSize, grabFrame, keyframeTimes, trimRecording } from './export-recording'
import { JobQueue, automaticRequest } from './job-queue'
import { probeMedia } from './media-probe'
import { DerivedSidecar, firstLine, libraryPath, listLibrary, recoverUnfinished, recycleMasterAfterCopy, uniqueOutput } from './library'
import { isCommunityUrl, normalizeSettings, parseExportRequest, parseNativeAudioRequest } from './settings'
import { HotkeyStatus, applyHotkeys, releaseHotkeys } from './hotkeys'
import { AppTray, TrayMode, appIcon } from './tray'
import { updateOnQuit } from './auto-update'

process.env.DIST = path.join(__dirname, '../dist')
process.env.VITE_PUBLIC = app.isPackaged ? process.env.DIST : path.join(process.env.DIST, '../public')

// Recordings play in the trim editor through this scheme; see registerMediaProtocol.
protocol.registerSchemesAsPrivileged([{ scheme: 'sleekrec-media',
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }])

let win: BrowserWindow | null
let overlayWin: BrowserWindow | null = null
let toastWin: BrowserWindow | null = null
let frameWin: BrowserWindow | null = null
let tray: AppTray | null = null
let nativeRecorder: NativeRecorder | null = null
let browserRecorder: BrowserRecorder | null = null
let replayBuffer: ReplayBuffer | null = null
/** Buffers finishing their stop still receive PCM: FFmpeg must handle q before its input closes. */
const stoppingReplays = new Set<ReplayBuffer>()
let recordingBusy = false
let recordingPaused = false
let sleepBlocker: number | undefined
let quitAfterSave = false
let quitting = false
const queue = new JobQueue({
  canStartAutomatic: () => !recordingBusy && !quitting,
  progress: update => send('job-progress', update),
  settled: () => {
    send('library-changed')
    if (quitAfterSave) app.quit()
  },
  automaticEnded: (_job, error, cancelled) => toast(cancelled ? 'Automatic compression cancelled. The original is kept.'
    : `Automatic compression failed: ${firstLine(error)}. The original is kept.`, cancelled ? 'info' : 'error', 6000),
})
let stopRecordingDiskWatch: (() => void) | undefined
let stopReplayDiskWatch: (() => void) | undefined
let hotkeyStatus: HotkeyStatus = {}
let toastTimer: ReturnType<typeof setTimeout> | undefined
const displayHelper = app.isPackaged ? path.join(process.resourcesPath, 'windows-displays.exe')
  : path.join(__dirname, '../native/bin/windows-displays.exe')
const preload = path.join(__dirname, 'preload.js')
const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']

function loadPage(window: BrowserWindow, page: string) {
  if (VITE_DEV_SERVER_URL) void window.loadURL(`${VITE_DEV_SERVER_URL}${page}`)
  else void window.loadFile(path.join(process.env.DIST || '', page))
}

function send(channel: string, ...args: unknown[]) {
  win?.webContents.send(channel, ...args)
}

// Settings storage
const settingsPath = path.join(app.getPath('userData'), 'settings.json')

const defaultSettings: AppSettings = {
  outputFolder: path.join(app.getPath('videos'), 'SleekRecordings'),
  qualityPreset: 'medium',
  recordingEngine: 'auto',
  frameRate: 'display',
  nativeCodec: 'h264',
  encoderPreference: 'auto',
  mp4MaxGB: 16,
  afterRecording: 'none',
  compression: { ...defaultCompression },
  fitTargetMB: 50,
  recycleMasterAfterCompress: false,
  systemAudio: true,
  columnCount: 2,
  micEnabled: false,
  micDeviceId: null,
  micVolume: 0.8,
  micRawInput: false,
  micTrack: 'mixed',
  hotkeys: { ...defaultHotkeys },
  replaySeconds: 120,
  replayAutoArm: false,
  startMinimized: false,
  closeToTray: false,
  launchAtLogin: false,
  lastSource: null,
  launchCount: 0,
  discordNudgeSeen: false,
}

// Main is the only writer, and media requests and panel cards read settings many times a second:
// read the file once rather than blocking the main process on each. Never mutate the result;
// recording sessions keep it as their snapshot.
let currentSettings: AppSettings | undefined

function readSettings(): AppSettings {
  try {
    if (fs.existsSync(settingsPath)) {
      return normalizeSettings(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')), defaultSettings)
    }
  } catch (e) {
    console.error('Failed to load settings:', e)
  }
  return normalizeSettings({}, defaultSettings)
}

function loadSettings(): AppSettings {
  currentSettings ??= readSettings()
  return currentSettings
}

function saveSettings(settings: Partial<AppSettings>): AppSettings {
  const updated = normalizeSettings({ ...loadSettings(), ...settings }, defaultSettings)
  fs.writeFileSync(settingsPath, JSON.stringify(updated, null, 2))
  currentSettings = updated
  applySettings(updated)
  return updated
}

/** Side effects of settings outside the renderer: hotkeys, the login item and the tray. */
function applySettings(settings: AppSettings) {
  hotkeyStatus = applyHotkeys(settings.hotkeys, hotkeyHandlers)
  if (Object.keys(hotkeyStatus).length) toast('A hotkey is in use by another app. Choose another in Settings.', 'error', 6000)
  // A development build would register electron.exe itself at login.
  if (app.isPackaged && process.platform !== 'linux') {
    app.setLoginItemSettings({ openAtLogin: settings.launchAtLogin, args: ['--hidden'] })
  }
  updateTray(settings)
}

/** With the cursor in physical desktop pixels, the space NativeDisplay bounds use; Windows only. */
const sendHotkeyRecord = () => send('hotkey-record',
  process.platform === 'win32' ? screen.dipToScreenPoint(screen.getCursorScreenPoint()) : undefined)

const hotkeyHandlers: Partial<Record<HotkeyAction, () => void>> = {
  record: sendHotkeyRecord,
  stop: () => send('stop-recording'),
  pause: () => send('pause-recording'),
  // Replay needs the GPU engine; elsewhere these would only hold keys and report a dead end.
  ...(process.platform === 'win32' && {
    replaySave: () => { void saveReplay().catch(() => {}) }, // saveReplay reports failures in a toast.
    replayToggle: () => send('hotkey-replay-toggle'),
  }),
}

function updateTray(settings = loadSettings()) {
  const mode: TrayMode = recordingBusy ? (recordingPaused ? 'paused' : 'recording') : replayBuffer ? 'replay' : 'idle'
  tray?.update({ mode, lastSourceName: settings.lastSource?.name, replayAvailable: process.platform === 'win32',
    labels: { record: settings.hotkeys.record, stop: settings.hotkeys.stop, pause: settings.hotkeys.pause,
      replaySave: settings.hotkeys.replaySave } })
}

function releaseRecording() {
  nativeRecorder = null
  browserRecorder = null
  recordingBusy = false
  recordingPaused = false
  stopRecordingDiskWatch?.()
  stopRecordingDiskWatch = undefined
  closeOverlayWindow()
  closeRegionFrame()
  if (sleepBlocker !== undefined) powerSaveBlocker.stop(sleepBlocker)
  sleepBlocker = undefined
  updateTray()
  queue.startPending()
  if (quitAfterSave) app.quit()
}

/** Claims the encoder for a recording; an automatic job running now stops and resumes after it. */
async function claimRecording() {
  if (recordingBusy || queue.manualRunning) throw new Error('Another recording or export is still active')
  if (replayBuffer) throw new Error('Turn off instant replay before recording')
  recordingBusy = true
  sleepBlocker = powerSaveBlocker.start('prevent-display-sleep')
  await queue.yieldToRecording()
}

const MiB = 1024 * 1024
async function watchDisk(folder: string, onLow: (message: string) => void): Promise<() => void> {
  await fs.promises.mkdir(folder, { recursive: true })
  const freeBytes = async () => {
    const stat = await fs.promises.statfs(folder)
    return stat.bavail * stat.bsize
  }
  if (await freeBytes() < 512 * MiB) throw new Error('Less than 512 MB is free in the recording folder. Free some space before recording.')
  // Lossless capture can write about 200 MB/s; the floor must outlast the gap between checks.
  const timer = setInterval(() => {
    void freeBytes().then(bytes => {
      if (bytes >= 512 * MiB) return
      clearInterval(timer)
      onLow('Recording stopped because less than 512 MB of disk space remains.')
    }).catch(error => onLow(`The recording drive is unavailable: ${String(error)}`))
  }, 1000)
  return () => clearInterval(timer)
}

function showMainWindow(view?: 'recordings') {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  if (view) send('show-view', view)
}

function createWindow(show: boolean) {
  const isMac = process.platform === 'darwin'
  win = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 820,
    minHeight: 600,
    show,
    icon: path.join(process.env.VITE_PUBLIC || '', 'icon.png'),
    webPreferences: {
      preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // Hotkey and tray starts run while the window is hidden.
    },
    autoHideMenuBar: true,
    backgroundColor: '#121212',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 15, y: 15 } } : { titleBarOverlay: { color: '#121212', symbolColor: '#ffffff', height: 30 } }),
  })
  loadPage(win, VITE_DEV_SERVER_URL ? '' : 'index.html')
  win.on('close', event => {
    if (recordingBusy || queue.manualRunning) {
      event.preventDefault()
      if (recordingBusy) send('stop-recording')
    } else if (!quitting && loadSettings().closeToTray) {
      event.preventDefault()
      win?.hide()
    } else if (!quitting && (replayBuffer || stoppingReplays.size)) {
      // Quit while the renderer is alive, so replay's PCM keeps flowing until FFmpeg exits.
      event.preventDefault()
      app.quit()
    }
  })
  // The hidden toast and frame windows would keep window-all-closed from firing: closing the main
  // window (when it does not hide to the tray) quits.
  win.on('closed', () => {
    win = null
    app.quit()
  })
  win.webContents.on('render-process-gone', () => {
    const buffer = replayBuffer
    replayBuffer = null
    stopReplayDiskWatch?.()
    void Promise.allSettled([nativeRecorder?.abort(), browserRecorder?.abort(), buffer?.stop()]).finally(() => {
      releaseRecording()
      updateTray()
    })
  })
}

function createOverlayWindow() {
  if (overlayWin) {
    overlayWin.showInactive()
    return
  }
  const { width } = screen.getPrimaryDisplay().workAreaSize
  overlayWin = new BrowserWindow({
    width: 320,
    height: 70,
    x: width - 340,
    y: 20,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: true,
    // A window created visible takes the focus, which a hotkey start would steal from the game.
    show: false,
    hasShadow: false,
    ...(process.platform === 'darwin' && { vibrancy: 'under-window' }),
    webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  overlayWin.setAlwaysOnTop(true, 'floating', 1)
  overlayWin.setContentProtection(true)
  overlayWin.once('ready-to-show', () => overlayWin?.showInactive())
  loadPage(overlayWin, 'overlay.html')
  overlayWin.on('closed', () => { overlayWin = null })
}

function closeOverlayWindow() {
  overlayWin?.close()
  overlayWin = null
}

/** A hidden toast window still holds a renderer process of about 95 MB; it reopens in about 0.2 s. */
const TOAST_IDLE_MS = 30_000

/**
 * Feedback for hotkeys, which mostly fire inside games: an always-on-top note that ignores
 * the mouse and is excluded from capture. Windows suppresses notifications during
 * fullscreen games, so this does not use them.
 */
function toast(message: string, tone: 'info' | 'error' = 'info', ms = 3200) {
  const { x, y, width } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const bounds = { width: 340, height: 64, x: x + width - 360, y: y + (overlayWin ? 100 : 20) }
  if (!toastWin) {
    toastWin = new BrowserWindow({ ...bounds, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
      resizable: false, focusable: false, show: false, hasShadow: false,
      webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true } })
    toastWin.setIgnoreMouseEvents(true)
    toastWin.setAlwaysOnTop(true, 'screen-saver')
    toastWin.setContentProtection(true)
    toastWin.on('closed', () => { toastWin = null })
    loadPage(toastWin, 'toast.html')
  } else toastWin.setBounds(bounds)
  const target = toastWin
  const show = () => { target.webContents.send('toast', { message, tone }); target.showInactive() }
  if (target.webContents.isLoading()) target.webContents.once('did-finish-load', show)
  else show()
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastWin?.hide()
    toastTimer = setTimeout(() => toastWin?.destroy(), TOAST_IDLE_MS)
  }, ms)
}

/** A click-through border just outside a recorded region, excluded from capture. */
function showRegionFrame(target: CaptureTarget) {
  closeRegionFrame()
  if (!target.region || process.platform !== 'win32') return
  const dip = screen.screenToDipRect(null, target.region)
  frameWin = new BrowserWindow({ x: dip.x - 3, y: dip.y - 3, width: dip.width + 6, height: dip.height + 6,
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, resizable: false, focusable: false,
    hasShadow: false, enableLargerThanScreen: true, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } })
  frameWin.setIgnoreMouseEvents(true)
  frameWin.setAlwaysOnTop(true, 'screen-saver')
  frameWin.setContentProtection(true)
  frameWin.once('ready-to-show', () => frameWin?.showInactive())
  frameWin.on('closed', () => { frameWin = null })
  loadPage(frameWin, 'frame.html')
}

function closeRegionFrame() {
  frameWin?.close()
  frameWin = null
}

function electronDisplayFor(display: { x: number; y: number; width: number; height: number }): Display | undefined {
  return screen.getAllDisplays().find(d => {
    const rect = screen.dipToScreenRect(null, d.bounds)
    return rect.x === display.x && rect.y === display.y && rect.width === display.width && rect.height === display.height
  })
}

/**
 * A full-screen picker over one display: drag a rectangle, or click a window to take its
 * frame. Window rectangles arrive in physical pixels and are shown in the picker's DIPs; a
 * picked window returns its exact physical rectangle, a drawn one converts back.
 */
let picking = false
async function pickRegion(screenSourceId: string): Promise<CaptureRegion | null> {
  if (picking) throw new Error('A region picker is already open')
  picking = true
  try { return await openRegionPicker(screenSourceId) } finally { picking = false }
}

async function openRegionPicker(screenSourceId: string): Promise<CaptureRegion | null> {
  const source = (await captureSources('screens')).find(s => s.id === screenSourceId)
  const native = source?.nativeDisplay
  const display = native && electronDisplayFor(native)
  if (!native || !display) throw new Error('Region capture needs a screen with GPU capture')
  const windows = (await listWindowRects(displayHelper)).flatMap(w => {
    const dip = screen.screenToDipRect(null, w)
    const x = Math.max(dip.x, display.bounds.x)
    const y = Math.max(dip.y, display.bounds.y)
    const right = Math.min(dip.x + dip.width, display.bounds.x + display.bounds.width)
    const bottom = Math.min(dip.y + dip.height, display.bounds.y + display.bounds.height)
    return right - x >= 40 && bottom - y >= 40
      ? [{ title: w.title, physical: w, client: { x: x - display.bounds.x, y: y - display.bounds.y, width: right - x, height: bottom - y } }]
      : []
  })
  const picker = new BrowserWindow({ ...display.bounds, frame: false, transparent: true, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    hasShadow: false, enableLargerThanScreen: true, show: false,
    webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true } })
  picker.setAlwaysOnTop(true, 'screen-saver')
  picker.setBounds(display.bounds)
  loadPage(picker, 'region.html')
  return new Promise(resolve => {
    const init = (event: Electron.IpcMainInvokeEvent) => {
      if (event.sender !== picker.webContents) return undefined
      return { width: display.bounds.width, height: display.bounds.height, scaleFactor: display.scaleFactor,
        windows: windows.map(w => ({ title: w.title, ...w.client })) }
    }
    const done = (event: Electron.IpcMainEvent, result: { window?: number; rect?: Rectangle } | null) => {
      if (event.sender !== picker.webContents) return
      finish(result)
    }
    const finish = (result: { window?: number; rect?: Rectangle } | null) => {
      ipcMain.removeHandler('region-init')
      ipcMain.removeListener('region-done', done)
      if (!picker.isDestroyed()) picker.close()
      if (!result) return resolve(null)
      const chosen = result.window !== undefined ? windows[result.window]?.physical : undefined
      if (chosen) return resolve({ x: chosen.x, y: chosen.y, width: chosen.width, height: chosen.height })
      const r = result.rect
      if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)) return resolve(null)
      resolve(screen.dipToScreenRect(null, { x: display.bounds.x + r.x, y: display.bounds.y + r.y, width: r.width, height: r.height }))
    }
    ipcMain.removeHandler('region-init')
    ipcMain.handle('region-init', init)
    ipcMain.on('region-done', done)
    picker.once('ready-to-show', () => { picker.show(); picker.focus() })
    picker.on('closed', () => finish(null))
  })
}

/** Range requests let <video> seek without reading the whole master. */
function registerMediaProtocol() {
  protocol.handle('sleekrec-media', async request => {
    try {
      const file = libraryPath(loadSettings().outputFolder, decodeURIComponent(new URL(request.url).pathname.slice(1)))
      const { size } = await fs.promises.stat(file)
      const type = file.endsWith('.webm') ? 'video/webm' : file.endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4'
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '')
      if (!range || (!range[1] && !range[2])) {
        return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream,
          { headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } })
      }
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
      if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
      return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })) as ReadableStream, { status: 206,
        headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes' } })
    } catch (error) {
      return new Response(String(error), { status: 404 })
    }
  })
}

const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) {
  app.quit()
} else {
  app.on('second-instance', () => showMainWindow())
}

// Every page is local and gets the preload's IPC, so none may leave for or open anything else.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, url) => {
    if (!VITE_DEV_SERVER_URL || !url.startsWith(VITE_DEV_SERVER_URL)) event.preventDefault()
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
})

app.on('window-all-closed', () => {
  win = null
  app.quit()
})

app.on('activate', () => showMainWindow())

app.whenReady().then(() => {
  // app.quit() does not stop `ready`; going on would delete the running instance's replay buffer.
  if (!primaryInstance) return
  registerMediaProtocol()
  updateOnQuit().catch(error => console.error('Update failed:', error))
  // A write failure leaves the count unchanged, which keeps the Discord nudge closed.
  try {
    const counted = normalizeSettings({ ...loadSettings(), launchCount: loadSettings().launchCount + 1 }, defaultSettings)
    fs.writeFileSync(settingsPath, JSON.stringify(counted, null, 2))
    currentSettings = counted
  }
  catch (error) { console.error('Could not count this launch:', error) }
  const settings = loadSettings()
  createWindow(!(settings.startMinimized || process.argv.includes('--hidden')))
  tray = new AppTray({
    record: sendHotkeyRecord,
    stop: () => send('stop-recording'),
    pause: () => send('pause-recording'),
    replayToggle: () => send('hotkey-replay-toggle'),
    replaySave: () => { void saveReplay().catch(() => {}) }, // saveReplay reports failures in a toast.
    show: () => showMainWindow(),
    showRecordings: () => showMainWindow('recordings'),
    openFolder: () => { void shell.openPath(loadSettings().outputFolder) },
    quit: () => { quitting = true; app.quit() },
  })
  applySettings(settings)
  // Only SleekRec's own replay directory; recordings and capture parts are never removed here.
  void removeStaleReplayBuffers(settings.outputFolder).catch(error => console.error('Replay cleanup failed:', error))
})

app.on('before-quit', event => {
  quitting = true
  if (recordingBusy || queue.manualRunning) {
    event.preventDefault()
    quitAfterSave = true
    if (recordingBusy) send('stop-recording')
  } else if (queue.automaticQueued) {
    // Automatic jobs live in memory only: quitting drops them, and the masters stay as they are.
    event.preventDefault()
    void queue.discardAutomatic().finally(() => app.quit())
  } else if (replayBuffer || stoppingReplays.size) {
    event.preventDefault()
    void quitAfterReplay()
  }
})

let replayQuit: Promise<void> | undefined
/**
 * Turns replay off before quitting. The renderer does it when it is alive, so PCM keeps flowing
 * until FFmpeg handles q; without a renderer, main stops the buffer itself.
 */
function quitAfterReplay(): Promise<void> {
  if (!replayQuit) {
    replayQuit = (async () => {
      if (win && !win.webContents.isDestroyed()) {
        send('replay-off')
        const deadline = Date.now() + 15000
        while ((replayBuffer || stoppingReplays.size) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
      }
      await disarmReplay()
      await Promise.allSettled([...stoppingReplays].map(buffer => buffer.stop()))
    })().finally(() => app.quit())
  }
  return replayQuit
}
app.on('will-quit', () => {
  releaseHotkeys()
  tray?.destroy()
})

type ListedSource = Pick<Electron.DesktopCapturerSource, 'id' | 'name' | 'display_id'> & { thumbnail?: Electron.NativeImage }
/** The screens of the last listing and the display layout they were listed in. */
let listedScreens: { layout: string; screens: ListedSource[] } | undefined

/**
 * desktopCapturer takes about 400 ms even for screens alone without thumbnails, most of a start's
 * wait. A screen keeps its ID while the display layout stands, so a lookup reuses the last listing;
 * the helper (40 ms) still reports each display's current adapter, output and mode.
 */
async function listSources(scope: SourceScope): Promise<ListedSource[]> {
  const displayLayout = () => JSON.stringify(screen.getAllDisplays().map(d => [d.id, d.bounds, d.scaleFactor]))
  const layout = displayLayout()
  if (scope === 'screens' && process.platform === 'win32' && listedScreens?.layout === layout) return listedScreens.screens
  const sources = await desktopCapturer.getSources({ types: scope === 'screens' ? ['screen'] : ['window', 'screen'],
    thumbnailSize: scope === 'picker' ? { width: 480, height: 270 } : { width: 0, height: 0 } })
  const screens = sources.filter(source => source.id.startsWith('screen:'))
    .map(({ id, name, display_id }) => ({ id, name, display_id }))
  listedScreens = screens.length && layout === displayLayout() ? { layout, screens } : undefined
  return sources
}

async function captureSources(scope: SourceScope): Promise<CaptureSource[]> {
  const [sources, helperDisplays] = await Promise.all([listSources(scope), listNativeDisplays(displayHelper)])
  const probe = withEncoders(helperDisplays)
  const windows = await locateNativeWindows(displayHelper, sources.map(source => source.id))
  if (scope === 'picker') {
    // The first probe of a session runs real encodes for over a second; show the cards meanwhile.
    const known = await Promise.race([probe.then(() => true), new Promise<boolean>(resolve => setImmediate(() => resolve(false)))])
    if (!known) send('sources-checking', describeSources(sources, helperDisplays.map(d => ({ ...d, checking: true })), windows))
  }
  return describeSources(sources, await probe, windows)
}

/** Matches what desktopCapturer listed with the helper's displays and window locations, GPU screens first. */
function describeSources(sources: ListedSource[], nativeDisplays: NativeDisplay[], windows: WindowLocation[]): CaptureSource[] {
  const displays = screen.getAllDisplays()
  const result: CaptureSource[] = sources.map(source => {
    const display = source.id.startsWith('screen:') ? displays.find(d => String(d.id) === source.display_id) : undefined
    const rect = display && process.platform === 'win32' ? screen.dipToScreenRect(null, display.bounds) : undefined
    const nativeDisplay = rect ? nativeDisplays.find(d => d.x === rect.x && d.y === rect.y &&
      d.width === rect.width && d.height === rect.height) : undefined
    return { id: source.id, name: source.name, nativeDisplay,
      // JPEG, not toDataURL's PNG: 7 ms and 0.3 MB for eleven sources against 104 ms and 1.2 MB.
      thumbnail: source.thumbnail && !source.thumbnail.isEmpty() ? `data:image/jpeg;base64,${source.thumbnail.toJPEG(80).toString('base64')}` : '',
      ...(process.platform === 'win32' && source.id.startsWith('screen:') && !nativeDisplay ? {
        gpuUnavailableReason: 'GPU capture could not be matched to this screen. Refresh the sources and check the display connection. Choose Browser explicitly in Settings to use the slower recorder.'
      } : {}),
      ...(display ? { width: Math.round(display.size.width * display.scaleFactor),
        height: Math.round(display.size.height * display.scaleFactor), refreshRate: display.displayFrequency } : {}) }
  })
  for (const source of result) {
    const handle = /^window:(\d+):/.exec(source.id)?.[1]
    const window = windows.find(w => w.handle === handle)
    if (!window) continue
    const display = nativeDisplays.find(d => d.x === window.x && d.y === window.y)
    const monitor = display && result.find(s => s.nativeDisplay?.luid === display.luid && s.nativeDisplay.output === display.output)
    source.refreshRate = display?.refreshRate
    // This is only a recommendation: choosing a window must never silently
    // widen capture to include everything else visible on the monitor.
    source.recommendedScreenId = monitor?.id
  }
  return result.sort((a, b) => Number(!!b.nativeDisplay) - Number(!!a.nativeDisplay) ||
    Number(b.id.startsWith('screen:')) - Number(a.id.startsWith('screen:')) ||
    (b.refreshRate || 0) - (a.refreshRate || 0))
}

interface NativeOptions {
  region?: CaptureRegion
  windowArea?: boolean
}

function sourceRef(sourceId: unknown, options: unknown): SourceRef {
  if (typeof sourceId !== 'string') throw new Error('Invalid source')
  const { region, windowArea } = (options && typeof options === 'object' ? options : {}) as NativeOptions
  const ref: SourceRef = { id: sourceId, name: '' }
  if (region && [region.x, region.y, region.width, region.height].every(Number.isFinite)) ref.region = region
  if (windowArea === true && sourceId.startsWith('window:')) ref.windowArea = true
  return ref
}

/**
 * The display, encoder family and crop a GPU capture uses. A window area is the window's
 * frame when recording starts, on its monitor; it does not follow the window afterwards.
 */
async function resolveTarget(ref: SourceRef, settings: AppSettings): Promise<{ target: CaptureTarget; source: CaptureSource }> {
  const sources = await captureSources(ref.id.startsWith('screen:') ? 'screens' : 'all')
  const source = sources.find(s => s.id === ref.id)
  if (!source) throw new Error('This source is no longer available. Refresh the sources.')
  let display = source.nativeDisplay
  let region = ref.region
  if (ref.windowArea) {
    const [location] = await locateNativeWindows(displayHelper, [ref.id])
    if (!location) throw new Error('The window has closed.')
    if (location.minimized) throw new Error('Restore the window before recording its area.')
    display = sources.find(s => s.id === source.recommendedScreenId)?.nativeDisplay
    region = location.window
  }
  if (!display) throw new Error('This source does not support GPU screen recording. Select a supported screen or choose Browser in Settings.')
  const support = gpuSupport(display, settings)
  if (!support.ok) throw new Error(support.reason)
  const crop = region ? clampRegion(region, display) : null
  if (region && !crop) throw new Error('The selected area is outside the screen or smaller than 64 × 64 pixels.')
  const whole = crop && crop.width === display.width && crop.height === display.height
  return { target: { display, family: support.family, ...(crop && !whole ? { region: crop } : {}) }, source }
}

// Nobody sees thumbnails while the window is hidden (a login start, the tray); showing it refreshes them.
ipcMain.handle('get-sources', (_event, scope: unknown) =>
  captureSources(scope === 'all' || scope === 'screens' ? scope : win?.isVisible() ? 'picker' : 'all'))
ipcMain.handle('native-capabilities', async (): Promise<NativeCapabilities> => {
  if (process.platform !== 'win32') return { available: false, reason: 'GPU screen recording is currently available on Windows.' }
  const displays = await withEncoders(await listNativeDisplays(displayHelper))
  const adapters = [...new Map(displays.map(d => [d.luid, d])).values()].map(d => ({ name: d.adapterName,
    encoders: d.encoders ?? {}, ...(d.probeError ? { error: d.probeError } : {}) }))
  if (!displays.length) return { available: false, reason: 'The native display helper found no displays. Other sources use the browser recorder.', adapters }
  const ready = adapters.filter(a => a.encoders.h264?.length || a.encoders.hevc?.length)
  return ready.length ? { available: true, adapters } : { available: false, adapters,
    reason: `No GPU encoder initialized on ${adapters.map(a => a.name).join(', ')}. Choose Browser in Settings to record with the slower recorder.` }
})

function describeSource(info: CaptureInfo, source: CaptureSource, settings: AppSettings) {
  Object.assign(info, { sourceId: source.id, sourceName: source.name, appVersion: app.getVersion(), qualityPreset: settings.qualityPreset })
}

/** Opens the audio devices in the helper when the renderer asks for that; otherwise the renderer sends PCM. */
function startNativeAudio(settings: AppSettings, options: unknown): NativeAudio | undefined {
  const request = parseNativeAudioRequest(options)
  return request && new NativeAudio([displayHelper], settings, request, (text, tone) => toast(text, tone, 6000))
}

ipcMain.handle('prepare-native', async (_event, sourceId: unknown, options: unknown) => {
  await claimRecording()
  // Local reference: renderer death can release the session (nativeRecorder = null) mid-start,
  // and this handler must still abort the recorder it created.
  let recorder: NativeRecorder | undefined
  let audio: NativeAudio | undefined
  try {
    const settings = loadSettings()
    audio = startNativeAudio(settings, options) // First: the devices open during the lookup below.
    const { target, source } = await resolveTarget(sourceRef(sourceId, options), settings)
    stopRecordingDiskWatch = await watchDisk(settings.outputFolder, message => send('recording-error', message))
    await audio?.ready
    recorder = new NativeRecorder(target, settings,
      stats => {
        send('recording-stats', stats)
        overlayWin?.webContents.send('recording-stats', stats)
      }, message => {
        // Only the next start may pick another family: parts with different codec parameters
        // cannot be stream-copied into one file.
        forgetEncoders(target.display.luid)
        send('recording-error', message)
      }, displayHelper,
      fraction => send('finalize-progress', fraction), audio)
    nativeRecorder = recorder
    describeSource(recorder.info, source, settings)
    await recorder.startSegment()
    if (nativeRecorder !== recorder) throw new Error('The recording window closed while GPU capture was starting')
    showRegionFrame(target)
    updateTray()
    return { id: recorder.id, info: recorder.info }
  } catch (error) {
    await recorder?.abort()
    audio?.close()
    if (!nativeRecorder || nativeRecorder === recorder) releaseRecording()
    throw error
  }
})

function captureSession(id: string): NativeRecorder | ReplayBuffer {
  if (nativeRecorder && nativeRecorder.id === id) return nativeRecorder
  const replay = [replayBuffer, ...stoppingReplays].find(buffer => buffer?.id === id)
  if (replay) return replay
  throw new Error('The GPU recording session has ended')
}
function nativeSession(id: string): NativeRecorder {
  if (!nativeRecorder || nativeRecorder.id !== id) throw new Error('The GPU recording session has ended')
  return nativeRecorder
}
function browserSession(id: string): BrowserRecorder {
  if (!browserRecorder || browserRecorder.id !== id) throw new Error('The browser recording session has ended')
  return browserRecorder
}

ipcMain.handle('native-ready', (_event, id: string) => captureSession(id).waitUntilReady())
ipcMain.handle('native-audio', (_event, id: string, chunk: PCMChunk) => captureSession(id).writeAudio(chunk))
ipcMain.handle('native-mic-gain', (_event, id: string, gain: unknown) => captureSession(id).setMicGain(Number(gain)))
ipcMain.handle('native-pause', (_event, id: string) => nativeSession(id).pause())
ipcMain.handle('native-resume', async (_event, id: string) => {
  const recorder = nativeSession(id)
  await recorder.startSegment()
})
ipcMain.handle('native-stop', async (_event, id: string) => {
  const recorder = nativeSession(id)
  try {
    const result = await recorder.stop()
    send('library-changed')
    enqueueAfterRecording(result)
    return result
  } finally { releaseRecording() }
})

let replayArming = false
ipcMain.handle('replay-arm', async (_event, sourceId: unknown, options: unknown) => {
  if (replayBuffer || replayArming) throw new Error('Instant replay is already on')
  // An automatic job keeps running beside replay, as a manual one may once replay is on.
  if (recordingBusy || queue.manualRunning) throw new Error('Finish the current recording or export first')
  replayArming = true
  let audio: NativeAudio | undefined
  try {
    // A buffer still stopping may be finishing a save from its folder; let it end first. With
    // none alive, leftovers from a crash or a failed delete are safe to remove.
    await Promise.allSettled([...stoppingReplays].map(stopping => stopping.stop()))
    const settings = loadSettings()
    await removeStaleReplayBuffers(settings.outputFolder)
    audio = startNativeAudio(settings, options)
    const { target, source } = await resolveTarget(sourceRef(sourceId, options), settings)
    await audio?.ready
    const buffer = new ReplayBuffer(target, settings, seconds => send('replay-status', seconds),
      message => {
        forgetEncoders(target.display.luid)
        send('replay-error', message)
      }, displayHelper, audio)
    describeSource(buffer.info, source, settings)
    replayBuffer = buffer
    try {
      stopReplayDiskWatch = await watchDisk(settings.outputFolder, message => {
        send('replay-error', message)
        void disarmReplay()
      })
      await buffer.start()
    } catch (error) {
      await disarmReplay(buffer.id)
      throw error
    }
    updateTray()
    return { id: buffer.id, info: buffer.info }
  } catch (error) {
    audio?.close()
    throw error
  } finally {
    replayArming = false
  }
})

async function disarmReplay(id?: string): Promise<void> {
  const buffer = replayBuffer
  if (!buffer || (id && buffer.id !== id)) return
  replayBuffer = null
  stopReplayDiskWatch?.()
  stopReplayDiskWatch = undefined
  updateTray()
  stoppingReplays.add(buffer)
  try { await buffer.stop() } finally { stoppingReplays.delete(buffer) }
}
// Main may already be stopping this buffer (low disk). The renderer must still wait for FFmpeg to
// exit before it stops sending PCM, so a stopping buffer is awaited too.
ipcMain.handle('replay-disarm', async (_event, id: string) => {
  if (replayBuffer?.id === id) return disarmReplay(id)
  await [...stoppingReplays].find(buffer => buffer.id === id)?.stop()
})

const formatClock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`

async function saveReplay(): Promise<SavedRecording> {
  const buffer = replayBuffer
  if (!buffer) {
    toast('Instant replay is off. Turn it on in SleekRec or the tray menu.', 'error')
    throw new Error('Instant replay is off')
  }
  toast('Saving replay…', 'info', 15000)
  try {
    const saved = await buffer.save()
    toast(`Replay saved · ${formatClock(saved.stats?.seconds ?? 0)} · ${Math.round((saved.stats?.bytes ?? 0) / 1e6)} MB`)
    send('replay-saved', saved)
    send('library-changed')
    return saved
  } catch (error) {
    toast(`Replay not saved: ${String(error).replace(/^Error: /, '').split('\n')[0]}`, 'error', 6000)
    throw error
  }
}
ipcMain.handle('replay-save', () => saveReplay())

ipcMain.handle('start-save-stream', async (_event, codec: 'h264' | 'vp9', info: CaptureInfo) => {
  await claimRecording()
  try {
    if (!['h264', 'vp9'].includes(codec)) throw new Error('Unsupported capture codec')
    const settings = loadSettings()
    if (process.platform === 'win32' && settings.recordingEngine !== 'browser' && info.sourceId?.startsWith('screen:')) {
      throw new Error('Automatic screen recording requires GPU capture. Refresh the sources, or choose Browser explicitly in Settings.')
    }
    stopRecordingDiskWatch = await watchDisk(settings.outputFolder, message => send('recording-error', message))
    browserRecorder = new BrowserRecorder(settings, { ...info, appVersion: app.getVersion(),
      qualityPreset: settings.qualityPreset }, codec)
    await browserRecorder.start()
    updateTray()
    return browserRecorder.id
  } catch (error) {
    await browserRecorder?.abort()
    releaseRecording()
    throw error
  }
})
ipcMain.handle('save-chunk', (_event, id: string, chunk: ArrayBuffer) => browserSession(id).write(chunk))
ipcMain.handle('flush-chunks', (_event, id: string) => browserSession(id).flush())
ipcMain.handle('stop-and-save', async (_event, id: string) => {
  const recorder = browserSession(id)
  try {
    const result = await recorder.stop()
    send('library-changed')
    enqueueAfterRecording(result)
    return result
  } finally { releaseRecording() }
})
ipcMain.handle('abort-recording', async () => {
  try {
    await nativeRecorder?.abort()
    await browserRecorder?.abort()
  } finally { releaseRecording() }
})

ipcMain.handle('pick-region', (_event, screenSourceId: string) => pickRegion(screenSourceId))

// Recordings panel
const outputFolder = () => loadSettings().outputFolder
const details = new Map<string, Promise<MediaDetails>>()
let detailSlots = 2
const detailQueue: (() => void)[] = []
async function limited<T>(work: () => Promise<T>): Promise<T> {
  if (detailSlots === 0) await new Promise<void>(resolve => detailQueue.push(resolve))
  detailSlots--
  try { return await work() } finally {
    detailSlots++
    detailQueue.shift()?.()
  }
}

/** Probe facts and a JPEG thumbnail, cached on disk by path, size and modification time. */
async function mediaDetails(file: string): Promise<MediaDetails> {
  const stat = await fs.promises.stat(file)
  const key = createHash('sha1').update(`${file}|${stat.size}|${stat.mtimeMs}`).digest('hex')
  if (!details.has(key)) {
    const cache = path.join(app.getPath('userData'), 'thumbnails', `${key}.json`)
    // A cached card must not queue behind the probes of cards that are not cached yet.
    details.set(key, fs.promises.readFile(cache, 'utf8').then(text => JSON.parse(text) as MediaDetails).catch(() => limited(async () => {
      const info = await probeMedia(file)
      const result: MediaDetails = { seconds: info.seconds, width: info.video?.width, height: info.video?.height,
        codec: info.video?.codec, pixelFormat: info.video?.pixelFormat,
        audioTracks: info.audio.map((stream, i) => stream.title || `Track ${i + 1}`) }
      if (info.video?.width && info.video.height) {
        const width = 320
        const height = Math.max(2, Math.round(width * info.video.height / info.video.width / 2) * 2)
        const at = Math.min(Math.max(0.5, info.seconds * 0.1), Math.max(0, info.seconds - 0.1))
        const frame = await grabFrame(file, at, width, height).catch(() => grabFrame(file, 0, width, height))
        result.thumbnail = 'data:image/jpeg;base64,' + nativeImage.createFromBitmap(frame, { width, height }).toJPEG(78).toString('base64')
      }
      await fs.promises.mkdir(path.dirname(cache), { recursive: true })
      await fs.promises.writeFile(cache, JSON.stringify(result)).catch(() => {}) // The cache is an optimization.
      return result
    })))
    void details.get(key)!.catch(() => details.delete(key))
  }
  return details.get(key)!
}

ipcMain.handle('list-recordings', () => listLibrary(outputFolder()))
ipcMain.handle('media-details', (_event, file: unknown) => mediaDetails(libraryPath(outputFolder(), file)))
ipcMain.handle('media-frame', async (_event, file: unknown, seconds: number, width: number) => {
  const input = libraryPath(outputFolder(), file)
  const info = await mediaDetails(input)
  const w = Math.max(2, Math.min(1280, Math.round(width / 2) * 2))
  const h = Math.max(2, Math.round(w * (info.height || 9) / (info.width || 16) / 2) * 2)
  const frame = await grabFrame(input, Number(seconds) || 0, w, h)
  return 'data:image/jpeg;base64,' + nativeImage.createFromBitmap(frame, { width: w, height: h }).toJPEG(80).toString('base64')
})
ipcMain.handle('media-keyframes', (_event, file: unknown) => keyframeTimes(libraryPath(outputFolder(), file)))

function copyFiles(files: string[]): Promise<void> {
  if (process.platform !== 'win32') { clipboard.writeText(files.join('\n')); return Promise.resolve() }
  return new Promise((resolve, reject) => execFile(displayHelper, ['--copy-files', ...files], { windowsHide: true, timeout: 5000 },
    error => error ? reject(new Error(`Could not copy the file to the clipboard (${error.message})`)) : resolve()))
}

ipcMain.handle('recording-action', async (_event, file: unknown, action: string) => {
  const target = libraryPath(outputFolder(), file, { folder: action === 'trash' || action === 'reveal' })
  if (action === 'open') {
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
  } else if (action === 'reveal') shell.showItemInFolder(target)
  else if (action === 'copy') {
    await copyFiles([target])
    toast(process.platform === 'win32' ? 'Copied. Paste it into a chat or a folder.' : 'Copied the file path.')
  } else if (action === 'trash') {
    await shell.trashItem(target)
    if (fs.existsSync(`${target}.json`)) await shell.trashItem(`${target}.json`)
    send('library-changed')
  } else throw new Error('Unknown action')
})

ipcMain.on('start-drag', (event, file: unknown) => {
  try {
    event.sender.startDrag({ file: libraryPath(outputFolder(), file), icon: appIcon() })
  } catch (error) {
    send('recording-error', String(error))
  }
})

ipcMain.handle('open-output-folder', async () => {
  const error = await shell.openPath(outputFolder())
  if (error) throw new Error(error)
})

/** One export, trim or recovery at a time, never during a recording; replay may stay armed. */
async function runJob<T>(label: string, work: (options: JobOptions) => Promise<T>): Promise<T> {
  if (recordingBusy) throw new Error('Finish the current recording or export first')
  return queue.run(label, options => work(withEncoderPreference(options)))
}

/** Export encoders try the family chosen in Settings first, read when the job starts. */
function withEncoderPreference(options: JobOptions): JobOptions {
  const preference = loadSettings().encoderPreference
  return preference === 'auto' ? options : { ...options, preferredEncoder: preference }
}
ipcMain.handle('cancel-job', () => queue.cancel())

async function writeDerivedSidecar(output: string, sidecar: Omit<DerivedSidecar, 'path' | 'seconds' | 'width' | 'height'>) {
  const info = await probeMedia(output).catch(() => undefined)
  const data: DerivedSidecar = { path: output, ...sidecar, seconds: info?.seconds, width: info?.video?.width, height: info?.video?.height }
  await fs.promises.writeFile(`${output}.json`, JSON.stringify(data, null, 2)).catch(() => {}) // Only panel details depend on it.
}

ipcMain.handle('export-recording', async (_event, file: unknown, request: ExportRequest) => {
  if (!win) throw new Error('The window is closed')
  let input: string
  if (file === null) {
    const selected = await dialog.showOpenDialog(win, { title: 'Select a recording to export',
      defaultPath: outputFolder(), properties: ['openFile'], filters: [{ name: 'Recordings', extensions: ['mkv', 'webm', 'mp4'] }] })
    if (selected.canceled || !selected.filePaths[0]) return null
    input = selected.filePaths[0]
  } else input = libraryPath(outputFolder(), file)
  const valid = parseExportRequest(request, loadSettings().compression)
  const labels = { copy: 'Exporting MP4…', small: 'Making a compatible MP4…', compress: 'Compressing…' }
  return runJob(valid.mode === 'fit' ? `Fitting under ${valid.targetMB} MB…` : labels[valid.mode], async options => {
    const copy = await exportCopy(input, valid, options)
    await writeDerivedSidecar(copy.output, { derivedFrom: input, operation: 'export', detail: copy.detail })
    return copy.output
  })
})

/** Writes the copy a request asks for, verified when re-encoded, under a new name next to the input. */
async function exportCopy(input: string, request: ExportRequest, options: JobOptions): Promise<{ output: string; detail: string }> {
  if (request.mode === 'fit') {
    const output = await uniqueOutput(input, `_fit-${request.targetMB}MB`, '.mp4')
    const result = await fitToSize(input, output, request.targetMB * 1_000_000, options)
    return { output, detail: `Fits ${request.targetMB} MB · ${result.fps} fps · ${result.encoder === 'x264' ? 'x264 two-pass' : result.encoder.toUpperCase()}` }
  }
  if (request.mode === 'compress') {
    const output = await uniqueOutput(input, '_compressed', '.mp4')
    const { options: chosen } = request
    const result = await compressRecording(input, output, chosen, options)
    return { output, detail: [`Compressed ${chosen.codec === 'hevc' ? 'HEVC' : 'H.264'}`, `${chosen.quality} quality`,
      ...(result.height ? [`${result.height}p`] : []), ...(result.fps ? [`${Math.round(result.fps)} fps`] : []),
      result.encoder === 'x264' ? 'x264' : result.encoder.toUpperCase()].join(' · ') }
  }
  const output = await uniqueOutput(input, request.mode === 'copy' ? '_export' : '_compatible', '.mp4')
  await exportRecording(input, output, request.mode, options)
  return { output, detail: request.mode === 'copy' ? 'MP4 · same video' : 'Compatible H.264 MP4' }
}

const formatSize = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`

/**
 * Queues the job Settings > After recording asks for. Runs after the save result exists, outside
 * the recorders' stop sequence. Options are the ones in force when the recording ended; the
 * recycle opt-in is read when the copy is done, so turning it off meanwhile is honoured.
 */
function enqueueAfterRecording(saved: SavedRecording) {
  const settings = loadSettings()
  const request = automaticRequest(settings, saved)
  if (!request || quitting) return
  const master = saved.path
  queue.enqueue({
    label: request.mode === 'fit' ? `Fitting the new recording under ${request.targetMB} MB…` : 'Compressing the new recording…',
    run: async options => {
      const before = (await fs.promises.stat(master)).size
      const copy = await exportCopy(master, request, withEncoderPreference(options))
      const after = (await fs.promises.stat(copy.output)).size
      const recycle = await recycleMasterAfterCopy(master, copy.output,
        { enabled: loadSettings().recycleMasterAfterCompress, trash: file => shell.trashItem(file) })
      await writeDerivedSidecar(copy.output, { derivedFrom: master, operation: 'export', detail: copy.detail,
        ...(recycle.warning ? { warning: recycle.warning } : {}) })
      const verb = request.mode === 'fit' ? 'Fitted' : 'Compressed'
      toast(`${verb} ${formatSize(before)} to ${formatSize(after)}${recycle.recycled ? '. The original is in the Recycle Bin.' : ''}`
        + (recycle.warning ? ` ${recycle.warning}` : ''), recycle.warning ? 'error' : 'info', recycle.warning ? 8000 : 5000)
    },
  })
}

ipcMain.handle('trim-recording', async (_event, file: unknown, start: number, end: number, mode: 'fast' | 'exact') => {
  const input = libraryPath(outputFolder(), file)
  if (mode !== 'fast' && mode !== 'exact') throw new Error('Invalid trim mode')
  const output = await uniqueOutput(input, '_trim', mode === 'exact' ? '.mp4' : path.extname(input))
  const range = await runJob('Trimming…', options => trimRecording(input, output, Number(start), Number(end), mode, options))
  await writeDerivedSidecar(output, { derivedFrom: input, operation: 'trim',
    detail: `${formatClock(range.start)}–${formatClock(range.end)} · ${mode === 'fast' ? 'original quality' : 're-encoded, exact'}` })
  return output
})

ipcMain.handle('recover-recording', async (_event, file: unknown) => {
  const input = libraryPath(outputFolder(), file, { folder: true })
  const result = await runJob('Recovering…', options => recoverUnfinished(input, options.signal))
  const info = await probeMedia(result.path)
  Object.assign(result.info, { width: info.video?.width ?? 0, height: info.video?.height ?? 0, codec: info.video?.codec ?? 'unknown' })
  result.stats = { frames: 0, fps: info.video?.fps ?? 0, seconds: info.seconds, bytes: fs.statSync(result.path).size, speed: 1 }
  // The originals stay recoverable from the recycle bin. Failing to move them is no failed recovery.
  await shell.trashItem(input).catch((error: Error) => {
    result.warning = `${result.warning} The originals could not move to the recycle bin (${error.message}); they are safe to delete.`
  })
  await fs.promises.writeFile(`${result.path}.json`, JSON.stringify(result, null, 2)).catch(() => {}) // Panel details only.
  send('library-changed')
  return result
})

// Overlay window controls
ipcMain.on('show-overlay', () => {
  createOverlayWindow()
  if (win?.isVisible() && !win.isMinimized()) win.minimize()
})
ipcMain.on('hide-overlay', () => closeOverlayWindow())
ipcMain.on('sync-timer', (_event, data: { timer: number; isPaused: boolean; isMicMuted: boolean; hasMic: boolean }) => {
  overlayWin?.webContents.send('timer-update', { ...data, mkvOnStop: !!(nativeRecorder ?? browserRecorder)?.mkvOnStop })
  if (recordingBusy && data.isPaused !== recordingPaused) {
    recordingPaused = data.isPaused
    updateTray()
  }
})
ipcMain.on('overlay-pause', () => send('pause-recording'))
ipcMain.on('overlay-stop', () => send('stop-recording'))
ipcMain.on('overlay-mic-toggle', () => send('mic-toggle'))
ipcMain.on('minimize-window', () => win?.minimize())
ipcMain.on('restore-window', () => showMainWindow())
ipcMain.on('toast', (_event, message: unknown, tone: unknown) => {
  if (typeof message === 'string') toast(message.slice(0, 200), tone === 'error' ? 'error' : 'info')
})

// Settings handlers
ipcMain.handle('open-external', async (_event, url: unknown) => {
  if (!isCommunityUrl(url)) throw new Error('Only seveneves.ai links can be opened')
  await shell.openExternal(url)
})
ipcMain.handle('get-settings', () => loadSettings())
ipcMain.handle('save-settings', (_event, settings: Partial<AppSettings>) => saveSettings(settings))
ipcMain.handle('get-quality-presets', () => qualityPresets)
ipcMain.handle('get-hotkey-status', () => hotkeyStatus)
ipcMain.handle('suspend-hotkeys', (_event, suspended: boolean) => {
  if (suspended) releaseHotkeys()
  else hotkeyStatus = applyHotkeys(loadSettings().hotkeys, hotkeyHandlers)
  return hotkeyStatus
})
ipcMain.handle('select-output-folder', async () => {
  if (!win) return null
  const result = await dialog.showOpenDialog(win, {
    defaultPath: loadSettings().outputFolder,
    properties: ['openDirectory'],
    title: 'Select Output Folder'
  })
  return !result.canceled && result.filePaths[0] ? result.filePaths[0] : null
})

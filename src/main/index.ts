import { app, BrowserWindow, ipcMain, nativeImage, powerMonitor, shell, type IpcMainEvent } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { initStores, registerIpc } from './ipc'
import { checkAllConnections, shutdownAll } from './db/pool'
import { warnIfWeakEncryption } from './store/secrets'

// resources/ sits next to out/ when unpackaged; packaged builds get it in resourcesPath.
function resource(name: string): string {
  const dev = join(__dirname, '../../resources', name)
  return existsSync(dev) ? dev : join(process.resourcesPath, name)
}

const appIcon = nativeImage.createFromPath(resource('icon.png'))

/** Must match `--titlebar-h` in styles.css. */
const TITLE_BAR_HEIGHT = 34

/** Whether the renderer has unsaved row edits, as it last reported. Main only
 *  asks before closing when this is set, so a renderer that is gone or still
 *  loading can never hold up a quit. */
let hasUnsaved = false
ipcMain.on('app:set-unsaved', (_e, unsaved: boolean) => {
  hasUnsaved = unsaved
})

/** The question currently on screen. A second ⌘Q or close while it's up
 *  shares its answer instead of asking twice. */
let pendingConfirm: Promise<boolean> | null = null

/** Asks the renderer whether unsaved row edits may be discarded. True straight
 *  away when there's nothing to lose or no live renderer to ask. */
function confirmDiscard(win: BrowserWindow | undefined): Promise<boolean> {
  if (!hasUnsaved || !win || win.isDestroyed() || win.webContents.isCrashed()) return Promise.resolve(true)
  if (pendingConfirm) return pendingConfirm
  const contents = win.webContents
  pendingConfirm = new Promise<boolean>((resolve) => {
    const finish = (ok: boolean): void => {
      ipcMain.removeListener('app:quit-response', onResponse)
      contents.removeListener('render-process-gone', onGone)
      pendingConfirm = null
      resolve(ok)
    }
    const onResponse = (_e: IpcMainEvent, ok: boolean): void => finish(ok)
    // A renderer that dies mid-question can't answer, and its edits went with it.
    const onGone = (): void => finish(true)
    ipcMain.on('app:quit-response', onResponse)
    contents.on('render-process-gone', onGone)
    contents.send('app:confirm-quit')
  })
  return pendingConfirm
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#1e1e2e',
    title: 'Hopper',
    icon: appIcon,
    // The title bar is drawn by the renderer (TitleBar.tsx). macOS keeps its traffic
    // lights; Windows/Linux get the window-controls overlay.
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 11, y: 10 },
    titleBarOverlay: { color: '#181825', symbolColor: '#cad3f5', height: TITLE_BAR_HEIGHT },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.on('ready-to-show', () => win.show())

  // Closing the window (its close button, ⌘W, or how Linux quits) asks first
  // when there are unsaved row edits, same as ⌘Q.
  let closeConfirmed = false
  win.on('close', (e) => {
    if (closeConfirmed || !hasUnsaved) return
    e.preventDefault()
    void confirmDiscard(win).then((ok) => {
      if (!ok || win.isDestroyed()) return
      closeConfirmed = true
      win.close()
    })
  })
  // A reload or a closed window takes its edits with it; the next page reports afresh.
  win.webContents.on('did-navigate', () => {
    hasUnsaved = false
  })
  win.on('closed', () => {
    hasUnsaved = false
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  // electron-vite injects the dev server URL via this env var.
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    win.loadURL(devUrl)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(async () => {
  // Unpackaged macOS runs show the generic Electron dock icon unless set explicitly.
  if (process.platform === 'darwin' && !appIcon.isEmpty()) app.dock?.setIcon(appIcon)
  warnIfWeakEncryption()
  await initStores()
  registerIpc()
  createWindow()

  // Sleeping almost always kills a port-forward. Ping straight away rather than
  // waiting up to a health-check interval to notice and start recovering.
  powerMonitor.on('resume', checkAllConnections)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', async () => {
  await shutdownAll()
  if (process.platform !== 'darwin') app.quit()
})

// Set once a quit is past its confirmation and shutting down, so another ⌘Q
// in the meantime doesn't start a second shutdown.
let quitting = false

app.on('before-quit', async (e) => {
  e.preventDefault()
  if (quitting) return
  const ok = await confirmDiscard(BrowserWindow.getAllWindows()[0])
  if (!ok || quitting) return
  quitting = true
  // Ensure port-forward processes are reaped before exit.
  await shutdownAll()
  app.exit(0)
})

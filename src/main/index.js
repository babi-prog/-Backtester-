import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'

// Bundled market data lives in the renderer's public folder.
// Packaged builds: data is unpacked from the asar into app.asar.unpacked so the
// main process can use random-access fs.open reads (asar internals block that).
// Dev builds: read directly from the source public/data folder.
function datasetDirs() {
  const appPath = app.getAppPath()
  const resourcesPath = process.resourcesPath || join(appPath, '..')
  return [
    // Packaged (asarUnpack): resources/app.asar.unpacked/out/renderer/data
    join(resourcesPath, 'app.asar.unpacked', 'out', 'renderer', 'data'),
    // Dev: electron-vite copies public/ → out/renderer during dev
    join(appPath, 'out', 'renderer', 'data'),
    // Dev fallback: read straight from source
    join(appPath, 'src', 'renderer', 'public', 'data'),
    // Legacy fallback
    join(resourcesPath, 'data')
  ]
}

function createWindow() {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    // Open maximized, then reveal the window to avoid a visible resize.
    mainWindow.maximize()
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.jbacktest.app')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  // Serve bundled OHLC datasets to the renderer (file:// fetch is blocked, so
  // the renderer asks the main process for the CSV text instead).
  //
  // Send the complete file. Older builds tailed only the last 200k rows, which
  // silently hid most of a multi-year 1-minute dataset (5 years ≈ 2.6M rows):
  // a replay could never jump back past the tail window.
  async function readCsv(filePath) {
    return await readFile(filePath, 'utf8')
  }

  ipcMain.handle('dataset:read', async (_event, name) => {
    const safe = String(name || '').replace(/[^A-Za-z0-9_-]/g, '')
    if (!safe) throw new Error('Invalid dataset name')
    for (const dir of datasetDirs()) {
      try {
        return await readCsv(join(dir, `${safe}.csv`))
      } catch {
        /* try the next location */
      }
    }
    throw new Error(`Dataset ${safe} not found`)
  })

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.

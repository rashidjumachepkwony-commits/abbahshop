const path = require('node:path')
const { app, BrowserWindow, ipcMain } = require('electron')

function createWindow() {
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    show: false,
  })

  window.loadFile(path.join(__dirname, '..', 'dist', 'renderer', 'index.html'))
    .then(() => window.show())
    .catch((error) => console.error('Failed to load app:', error))
}

app.whenReady().then(() => {
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

ipcMain.handle('get-app-version', () => app.getVersion())
ipcMain.handle('login', () => ({
  success: false,
  error: 'Authentication is not configured in this package-only build.',
}))

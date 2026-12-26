const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const { assertPaymentReceived, createLifetimeLicense } = require('./offline-license-issuer.cjs')
const { createOnlineActivationCode, registerOnlineLicense } = require('./online-license.cjs')

const PUBLIC_KEY_PATH = path.join(__dirname, 'abbah-license-public-key.pem')
const ADMIN_HTML_PATH = path.join(__dirname, 'license-admin.html')
let mainWindow

function privateKeyPath() {
  return path.join(app.getPath('appData'), 'ABBAH SHOP', 'license-admin', 'license-private-key.pem')
}

app.setName('STARTECH AFRICA TECHNOLOGIES - ABBAH License Admin')
app.setAppUserModelId('startech.africa.abbah.licenseadmin')

function assertTrustedSender(event) {
  const senderUrl = event.senderFrame && event.senderFrame.url
  if (!senderUrl || !senderUrl.startsWith('file://')) throw new Error('Untrusted license admin origin.')
  const senderPath = path.resolve(fileURLToPath(senderUrl))
  const expectedPath = path.resolve(ADMIN_HTML_PATH)
  const matches = process.platform === 'win32'
    ? senderPath.toLowerCase() === expectedPath.toLowerCase()
    : senderPath === expectedPath
  if (!matches) throw new Error('Untrusted license admin origin.')
}

function getStatus() {
  const keyPath = privateKeyPath()
  return {
    signingKeyAvailable: fs.existsSync(keyPath) && fs.existsSync(PUBLIC_KEY_PATH),
    expectedPrivateKeyPath: keyPath,
    outputDirectory: path.join(app.getPath('documents'), 'ABBAH SHOP Licenses'),
  }
}

function registerHandlers() {
  ipcMain.handle('license-admin:get-status', (event) => {
    assertTrustedSender(event)
    return getStatus()
  })

  ipcMain.handle('license-admin:issue', async (event, request) => {
    assertTrustedSender(event)
    if (!request || typeof request !== 'object') throw new Error('Enter the activation request details.')
    assertPaymentReceived(request.paymentReceived, request.paymentAmountKes)
    if (typeof request.passphrase !== 'string' || request.passphrase.length === 0) {
      throw new Error('Enter the signing-key passphrase.')
    }
    let privateKeyPem
    let publicKeyPem
    try {
      privateKeyPem = fs.readFileSync(privateKeyPath(), 'utf8')
      publicKeyPem = fs.readFileSync(PUBLIC_KEY_PATH, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        throw new Error('Signing keys are missing. Run the license key setup on this administrator computer.')
      }
      throw error
    }
    const license = createLifetimeLicense({
      installationId: request.installationId,
      merchantName: request.merchantName,
      privateKeyPem,
      publicKeyPem,
      passphrase: request.passphrase,
      paymentReceived: request.paymentReceived,
      paymentAmountKes: request.paymentAmountKes,
    })
    request.passphrase = ''
    const suggestedName = `abbah-shop-license-${license.payload.licenseId}.json`
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save client activation file',
      defaultPath: path.join(getStatus().outputDirectory, suggestedName),
      buttonLabel: 'Save activation file',
      filters: [{ name: 'ABBAH SHOP activation file', extensions: ['json'] }],
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    fs.mkdirSync(path.dirname(result.filePath), { recursive: true })
    try {
      fs.writeFileSync(result.filePath, `${JSON.stringify(license, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (error && error.code === 'EEXIST') throw new Error('A file already exists at that location. Choose a new filename.')
      throw new Error(`Could not save the activation file: ${error instanceof Error ? error.message : String(error)}`)
    }
    const activationCode = createOnlineActivationCode()
    let onlineRegistration
    try {
      onlineRegistration = await registerOnlineLicense(activationCode, license)
    } catch (error) {
      throw new Error(`The offline activation file was saved to ${result.filePath}, but online activation registration failed: ${error instanceof Error ? error.message : String(error)}. The file can still be imported directly.`)
    }
    return {
      canceled: false,
      filePath: result.filePath,
      merchantName: license.payload.merchantName,
      activationCode,
      businessCode: onlineRegistration.businessCode,
      businessName: onlineRegistration.businessName,
      desktopSetupCode: onlineRegistration.desktopSetupCode,
      setupCodeExpiresAt: onlineRegistration.setupCodeExpiresAt,
      activationExpiresAt: onlineRegistration.expiresAt,
    }
  })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 650,
    height: 760,
    minWidth: 560,
    minHeight: 640,
    title: 'STARTECH AFRICA TECHNOLOGIES · ABBAH License Admin',
    autoHideMenuBar: true,
    backgroundColor: '#fff5f9',
    webPreferences: {
      preload: path.join(__dirname, 'license-admin-preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault()
  })
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.setTitle('STARTECH AFRICA TECHNOLOGIES · ABBAH License Admin')
  })
  mainWindow.on('closed', () => { mainWindow = null })
  mainWindow.loadFile(ADMIN_HTML_PATH).catch((error) => {
    dialog.showErrorBox('License Admin failed to open', error instanceof Error ? error.message : String(error))
    app.quit()
  })
}

app.whenReady().then(() => {
  registerHandlers()
  createWindow()
}).catch((error) => {
  dialog.showErrorBox('License Admin failed to start', error instanceof Error ? error.message : String(error))
  app.quit()
})

app.on('window-all-closed', () => app.quit())

module.exports = { assertTrustedSender }

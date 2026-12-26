const path = require('node:path')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { fileURLToPath } = require('node:url')
const { app, BrowserWindow, dialog, ipcMain, safeStorage } = require('electron')
const { readProductImportFile } = require('./product-import.cjs')
const { getAccessToken, initiateStkPush, queryStkStatus } = require('./daraja.cjs')
const { refreshSampleCatalogueImages } = require('./catalogue-images.cjs')
const { createRememberedLoginStore } = require('./remembered-login.cjs')
const { extractReceiptData, matchProduct } = require('./smart-purchase-parser.cjs')
const { recognizeReceiptPage } = require('./smart-purchase-ocr.cjs')
const { Store } = require('./store.cjs')
const { createDemoStore, disposeDemoStore } = require('./demo-store.cjs')
const {
  DEFAULT_RECEIPT_PRINTER_SETTINGS,
  buildReceiptPageSize,
  findPreferredReceiptPrinter,
  getPrintableWidthMm,
  validateReceiptPrinterSettings,
} = require('./receipt-printer-settings.cjs')
const {
  createOwnerActivationCode,
  normalizeCloudSyncConfig,
  runCloudSync,
  testCloudConnection,
} = require('./cloud-sync.cjs')
const { pairCloudTenant, redeemOnlineLicense } = require('./online-license.cjs')
const { BUSINESS_WRITE_CHANNELS, OfflineLicenseManager } = require('./offline-license.cjs')

const sessions = new Map()
const demoSessions = new Set()
const rendererFile = path.resolve(__dirname, '..', 'dist', 'renderer', 'index.html')
let mainWindow
let store
let activeDemo
let licenseManager
let cloudSyncRunning = false
const DEMO_BLOCKED_CHANNELS = new Set([
  'import-offline-license',
  'activate-online-license',
  'reset-account-password-with-recovery-key',
  'reset-owner-password-locally',
  'save-remembered-login',
  'clear-remembered-login',
  'create-owner-recovery-key',
  'reset-staff-password',
  'refresh-seed-catalogue-images',
  'print-receipt',
  'save-receipt-printer-settings',
  'save-financial-report-pdf',
  'save-repair-service-report-pdf',
  'test-mpesa-credentials',
  'save-mpesa-configuration',
  'initiate-mpesa-stk',
  'query-mpesa-stk',
  'initiate-job-mpesa',
  'query-job-mpesa',
  'save-cloud-sync-config',
  'pair-cloud-tenant',
  'test-cloud-sync',
  'run-cloud-sync',
  'create-owner-activation-code',
  'queue-sync',
  'select-import-file',
  'import-products',
  'download-import-template',
  'recognize-smart-purchase-page',
  'select-product-image',
  'create-backup',
  'restore-backup',
  'reset-business-data',
])

async function prepareThermalReceiptPrint(webContents, settings) {
  const rollWidthMm = settings.rollWidthMm
  const receiptHeightPixels = await webContents.executeJavaScript(`(() => {
    const appRoot = document.getElementById('root')
    const receipt = appRoot && appRoot.querySelector('.receipt-print')
    if (!appRoot || !receipt) throw new Error('The receipt content is not available for printing.')

    let wrapper
    try {
      wrapper = document.createElement('div')
      wrapper.className = 'thermal-receipt-measure-root thermal-receipt-width-${rollWidthMm}'
      const measuredReceipt = receipt.cloneNode(true)
      measuredReceipt.classList.add('thermal-receipt-measure')
      measuredReceipt.querySelectorAll('.no-print').forEach((element) => element.remove())
      wrapper.appendChild(measuredReceipt)
      document.body.appendChild(wrapper)

      const height = measuredReceipt.getBoundingClientRect().height
      if (!Number.isFinite(height) || height <= 0) throw new Error('The receipt layout could not be measured for printing.')

      const printRoot = document.createElement('div')
      printRoot.className = 'thermal-receipt-print-root thermal-receipt-width-${rollWidthMm}'
      const printReceipt = receipt.cloneNode(true)
      printReceipt.classList.add('thermal-receipt-measure')
      printReceipt.querySelectorAll('.no-print').forEach((element) => element.remove())
      printRoot.appendChild(printReceipt)
      appRoot.classList.add('thermal-receipt-app-hidden')
      document.body.appendChild(printRoot)
      return height
    } finally {
      if (wrapper) wrapper.remove()
    }
  })()`)

  if (typeof receiptHeightPixels !== 'number' || !Number.isFinite(receiptHeightPixels) || receiptHeightPixels <= 0) {
    throw new Error('The receipt layout could not be measured for printing.')
  }

  return buildReceiptPageSize(receiptHeightPixels, settings)
}

async function clearThermalReceiptPrint(webContents) {
  await webContents.executeJavaScript(`(() => {
    document.querySelector('.thermal-receipt-print-root')?.remove()
    document.getElementById('root')?.classList.remove('thermal-receipt-app-hidden')
  })()`)
}

app.setName('ABBAH SHOP')
app.setAppUserModelId('abbah.sh')
process.title = 'ABBAH SHOP'

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

function mpesaConfigurationPath() {
  return path.join(app.getPath('userData'), 'mpesa-credentials.enc')
}

function receiptPrinterSettingsPath() {
  return path.join(app.getPath('userData'), 'receipt-printer-settings.json')
}

function readReceiptPrinterSettings() {
  const settingsPath = receiptPrinterSettingsPath()
  if (!fs.existsSync(settingsPath)) return { ...DEFAULT_RECEIPT_PRINTER_SETTINGS }
  return validateReceiptPrinterSettings(JSON.parse(fs.readFileSync(settingsPath, 'utf8')))
}

function writeReceiptPrinterSettings(input) {
  const settings = validateReceiptPrinterSettings(input)
  const settingsPath = receiptPrinterSettingsPath()
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8')
  return settings
}

function rememberedLoginStorage() {
  return createRememberedLoginStore(path.join(app.getPath('userData'), 'remembered-login.enc'), safeStorage)
}

function cloudSyncConfigurationPath() {
  return path.join(app.getPath('userData'), 'cloud-sync.enc')
}

function readCloudSyncConfiguration() {
  const filename = cloudSyncConfigurationPath()
  if (!fs.existsSync(filename)) return null
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure cloud credential storage is unavailable on this device.')
  const config = JSON.parse(safeStorage.decryptString(fs.readFileSync(filename)))
  if (!config || typeof config !== 'object') throw new Error('Stored cloud sync configuration is invalid.')
  return config
}

function writeCloudSyncConfiguration(config) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure cloud credential storage is unavailable on this device.')
  fs.writeFileSync(cloudSyncConfigurationPath(), safeStorage.encryptString(JSON.stringify(config)))
}

function getCloudSyncStatus() {
  const config = readCloudSyncConfiguration()
  const counts = store.getCloudSyncCounts()
  return {
    configured: Boolean(config),
    apiBaseUrl: config?.apiBaseUrl || '',
    tenantId: config?.tenantId || null,
    businessCode: config?.businessCode || null,
    businessName: config?.businessName || null,
    initialSnapshotComplete: config?.initialSnapshotComplete === true,
    lastSyncAt: config?.lastSyncAt || null,
    lastError: config?.lastError || null,
    pending: Number(counts.pending || 0),
    synced: Number(counts.synced || 0),
  }
}

async function saveCloudSyncConfiguration(input) {
  const current = readCloudSyncConfiguration()
  const normalized = normalizeCloudSyncConfig(input, true)
  const token = normalized.token || current?.token
  if (!token || token.length < 32) throw new Error('Enter the cloud sync token.')
  const tenantId = normalized.tenantId || (!input.token && current?.apiBaseUrl === normalized.apiBaseUrl ? current?.tenantId : undefined)
  const sameConnection = current?.apiBaseUrl === normalized.apiBaseUrl
    && current?.token === token
    && current?.tenantId === tenantId
  if (!sameConnection) store.resetCloudSyncRecords()
  const config = {
    apiBaseUrl: normalized.apiBaseUrl,
    token,
    ...(tenantId ? { tenantId } : {}),
    ...(tenantId && typeof input.businessCode === 'string' ? { businessCode: input.businessCode } : {}),
    ...(tenantId && typeof input.businessName === 'string' ? { businessName: input.businessName } : {}),
    initialSnapshotComplete: sameConnection && current.initialSnapshotComplete === true,
    lastSyncAt: sameConnection ? current.lastSyncAt || null : null,
    lastError: null,
  }
  store.installCloudSyncTriggers()
  writeCloudSyncConfiguration(config)
  return getCloudSyncStatus()
}

async function runConfiguredCloudSync(allowInitialSnapshot = false) {
  if (cloudSyncRunning || !store || !fs.existsSync(cloudSyncConfigurationPath())) return null
  const config = readCloudSyncConfiguration()
  if (!allowInitialSnapshot && config.initialSnapshotComplete !== true) return null
  cloudSyncRunning = true
  try {
    const remoteStatus = await testCloudConnection(config)
    if (config.initialSnapshotComplete === true && remoteStatus.records === 0 && store.exportCloudSnapshot().length > 0) {
      config.initialSnapshotComplete = false
      store.resetCloudSyncRecords()
    }
    const result = await runCloudSync(store, config, async () => {
      config.initialSnapshotComplete = true
      config.lastError = null
      writeCloudSyncConfiguration(config)
    })
    config.initialSnapshotComplete = true
    config.lastSyncAt = result.lastSyncAt
    config.lastError = null
    writeCloudSyncConfiguration(config)
    return { ...result, ...getCloudSyncStatus() }
  } catch (error) {
    config.lastError = error.message
    writeCloudSyncConfiguration(config)
    throw error
  } finally {
    cloudSyncRunning = false
  }
}

function readMpesaConfiguration() {
  const filename = mpesaConfigurationPath()
  if (!fs.existsSync(filename)) return null
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this device.')
  const config = JSON.parse(safeStorage.decryptString(fs.readFileSync(filename)))
  if (!config || typeof config !== 'object') throw new Error('Stored Daraja configuration is invalid.')
  return config
}

function getPublicMpesaConfiguration() {
  const config = readMpesaConfiguration()
  if (!config) return { configured: false }
  return {
    configured: true,
    environment: config.environment,
    shortCode: config.shortCode,
    callbackUrl: config.callbackUrl,
    accountReference: config.accountReference,
    transactionType: config.transactionType,
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character])
}

function formatReportMoney(cents) {
  return `KES ${(Number(cents || 0) / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function financialReportHtml(report) {
  const rows = (items, columns) => items.length
    ? `<table><thead><tr>${columns.map((column) => `<th>${escapeHtml(column.label)}</th>`).join('')}</tr></thead><tbody>${items.map((item) => `<tr>${columns.map((column) => `<td>${escapeHtml(column.render(item))}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : '<p>No records for this period.</p>'
  const summary = [
    ['Sales', report.sales.count, formatReportMoney(report.sales.totalCents)],
    ['Paid at sale', '', formatReportMoney(report.sales.paidCents)],
    ['Customer balances due', '', formatReportMoney(report.sales.balanceCents)],
    ['Discounts', '', formatReportMoney(report.sales.discountCents)],
    ['Customer credit collected', report.creditCollections.count, formatReportMoney(report.creditCollections.amountCents)],
    ['Expenses', '', formatReportMoney(report.expenses.reduce((total, item) => total + Number(item.amountCents || 0), 0))],
    ['Refunds', report.refunds.count, formatReportMoney(report.refunds.amountCents)],
    ['Purchases', report.purchases.length, formatReportMoney(report.purchases.reduce((total, item) => total + Number(item.totalCents || 0), 0))],
    ['Stock movements', report.stockMovements.count, String(report.stockMovements.netQuantity)],
  ]
  return `<!doctype html><html><head><meta charset="utf-8"><title>ABBAH SHOP · Financial Report</title>
    <style>:root{--green:#176b4d;--background:#edf5f0;--text:#24342d;--muted:#6c7b73;--border:#d9e7df;--active:#e6f1ea}body{font:12px Arial,sans-serif;color:var(--text);background:#fff;margin:28px}h1{margin:0;color:var(--green)}h2{margin:24px 0 8px;color:var(--green);font-size:15px}.muted{color:var(--muted)}table{width:100%;border-collapse:collapse;margin:8px 0 18px}th,td{text-align:left;padding:7px;border:1px solid var(--border)}th{background:var(--active)}td:last-child{white-space:nowrap}.summary{width:auto}.summary td:last-child{text-align:right}</style>
    </head><body><h1>ABBAH SHOP</h1><p class="muted">RETAIL MANAGEMENT · Financial report · ${escapeHtml(report.startDate)} to ${escapeHtml(report.endDate)}</p>
    <h2>Period overview</h2><table class="summary"><tbody>${summary.map(([label, count, amount]) => `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(count)}</td><td>${escapeHtml(amount)}</td></tr>`).join('')}</tbody></table>
    <h2>Sales payments</h2>${rows(report.paymentsByMethod, [{ label: 'Method', render: (item) => item.method }, { label: 'Count', render: (item) => item.count }, { label: 'Amount', render: (item) => formatReportMoney(item.amountCents) }])}
    <h2>Expenses by category</h2>${rows(report.expenses, [{ label: 'Category', render: (item) => item.category }, { label: 'Transactions', render: (item) => item.count }, { label: 'Amount', render: (item) => formatReportMoney(item.amountCents) }])}
    <h2>Purchases</h2>${rows(report.purchases, [{ label: 'Date', render: (item) => item.date }, { label: 'Supplier', render: (item) => item.supplier }, { label: 'Invoice', render: (item) => item.invoice }, { label: 'Total', render: (item) => formatReportMoney(item.totalCents) }, { label: 'Paid', render: (item) => formatReportMoney(item.paidCents) }, { label: 'Balance', render: (item) => formatReportMoney(item.balanceCents) }])}
    <h2>Outstanding supplier balances</h2>${rows(report.supplierBalances, [{ label: 'Supplier', render: (item) => item.name }, { label: 'Balance', render: (item) => formatReportMoney(item.balanceCents) }])}
    <h2>Outstanding creditor balances</h2>${rows(report.creditorBalances, [{ label: 'Creditor', render: (item) => item.name }, { label: 'Balance', render: (item) => formatReportMoney(item.balanceCents) }])}
    <p class="muted">Generated ${escapeHtml(new Date().toLocaleString('en-KE'))}. Customer credit outstanding now: ${escapeHtml(formatReportMoney(report.creditCollections.currentOutstandingCents))}.</p>
    </body></html>`
}

function repairServiceReportHtml(report) {
  const rows = (items, columns) => items.length
    ? `<table><thead><tr>${columns.map((column) => `<th>${escapeHtml(column.label)}</th>`).join('')}</tr></thead><tbody>${items.map((item) => `<tr>${columns.map((column) => `<td>${escapeHtml(column.render(item))}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : '<p class="empty">No records for this period.</p>'
  const summary = [
    ['Completed repairs', report.repair.completedJobs, formatReportMoney(report.repair.completedRevenueCents)],
    ['Completed services', report.service.completedJobs, formatReportMoney(report.service.completedRevenueCents)],
    ['Net collections', '', formatReportMoney(report.collectedCents)],
    ['Outstanding balances', '', formatReportMoney(report.outstandingBalanceCents)],
    ['Parts cost', '', formatReportMoney(report.repair.partsCostCents)],
    ['Service labour cost', '', formatReportMoney(report.service.labourCostCents)],
    ['Estimated gross profit', '', formatReportMoney(report.grossProfitCents)],
  ]
  return `<!doctype html><html><head><meta charset="utf-8"><title>ABBAH SHOP · Repair & Service Report</title>
    <style>body{font:12px Arial,sans-serif;color:#24342d;margin:28px}h1{margin:0;color:#176b4d}h2{margin:24px 0 8px;color:#176b4d;font-size:15px}.muted,.empty{color:#6c7b73}table{width:100%;border-collapse:collapse;margin:8px 0 18px}th,td{text-align:left;padding:7px;border:1px solid #d9e7df}th{background:#e6f1ea}.summary{width:auto}.summary td:last-child{text-align:right}</style>
    </head><body><h1>ABBAH SHOP</h1><p class="muted">Repair & service operations report · ${escapeHtml(report.startDate)} to ${escapeHtml(report.endDate)}</p>
    <h2>Period summary</h2><table class="summary"><tbody>${summary.map(([label, count, amount]) => `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(count)}</td><td>${escapeHtml(amount)}</td></tr>`).join('')}</tbody></table>
    <h2>Completed repairs</h2>${rows(report.repair.jobs, [
      { label: 'Job', render: (item) => item.jobNumber }, { label: 'Customer', render: (item) => item.customerName },
      { label: 'Device', render: (item) => [item.brand, item.model, item.deviceType].filter(Boolean).join(' ') },
      { label: 'Completed', render: (item) => item.completedAt }, { label: 'Total', render: (item) => formatReportMoney(item.totalCents) },
    ])}
    <h2>Completed services</h2>${rows(report.service.jobs, [
      { label: 'Job', render: (item) => item.jobNumber }, { label: 'Customer', render: (item) => item.customerName || 'Walk-in' },
      { label: 'Service', render: (item) => item.serviceName }, { label: 'Completed', render: (item) => item.completedAt },
      { label: 'Total', render: (item) => formatReportMoney(item.totalCents) },
    ])}
    <h2>Collections and refunds</h2>${rows(report.paymentEntries, [
      { label: 'Date', render: (item) => item.createdAt }, { label: 'Job', render: (item) => item.jobNumber },
      { label: 'Customer', render: (item) => item.customerName }, { label: 'Type', render: (item) => item.entryType },
      { label: 'Method', render: (item) => item.method }, { label: 'Amount', render: (item) => formatReportMoney(item.amountCents) },
    ])}
    <h2>Repair stock movements</h2>${rows(report.stockMovements, [
      { label: 'Date', render: (item) => item.createdAt }, { label: 'Job', render: (item) => item.referenceNumber },
      { label: 'Product', render: (item) => item.productName }, { label: 'Movement', render: (item) => item.movementType },
      { label: 'Quantity', render: (item) => item.delta }, { label: 'Notes', render: (item) => item.reason },
    ])}
    <p class="muted">Generated ${escapeHtml(new Date().toLocaleString('en-KE'))}. All amounts are in Kenyan shillings.</p></body></html>`
}

function logError(message, error) {
  const detail = error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error)
  console.error(message, detail)
  try {
    const logDirectory = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(logDirectory, { recursive: true })
    fs.appendFileSync(path.join(logDirectory, 'app.log'), `${new Date().toISOString()} ${message}\n${detail}\n`)
  } catch (logError) {
    console.error('Unable to write application log:', logError)
  }
}

function assertTrustedSender(event) {
  const senderUrl = event.senderFrame && event.senderFrame.url
  if (!senderUrl || !senderUrl.startsWith('file://')) throw new Error('Untrusted application origin.')
  const filePath = path.resolve(fileURLToPath(senderUrl))
  const matches = process.platform === 'win32'
    ? filePath.toLowerCase() === rendererFile.toLowerCase()
    : filePath === rendererFile
  if (!matches) throw new Error('Untrusted application origin.')
}

function requireUser(event, roles = ['owner', 'cashier']) {
  assertTrustedSender(event)
  const user = sessions.get(event.sender.id)
  if (!user || !roles.includes(user.role)) throw new Error('Please sign in with an authorized account.')
  return user
}

function endDemoSession(senderId) {
  if (!demoSessions.has(senderId)) return
  const demo = activeDemo
  sessions.delete(senderId)
  demoSessions.delete(senderId)
  if (!demo) return

  store = demo.liveStore
  activeDemo = null
  disposeDemoStore(demo)
}

function handle(channel, callback, roles) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (roles) requireUser(event, roles)
    else assertTrustedSender(event)
    const isDemoSession = demoSessions.has(event.sender.id)
    if (isDemoSession && DEMO_BLOCKED_CHANNELS.has(channel)) {
      throw new Error('This action is unavailable in demo mode.')
    }
    if (isDemoSession && channel === 'get-cloud-sync-status') {
      return {
        configured: false,
        apiBaseUrl: '',
        tenantId: null,
        businessCode: null,
        businessName: null,
        initialSnapshotComplete: false,
        lastSyncAt: null,
        lastError: null,
        pending: 0,
        synced: 0,
      }
    }
    if (isDemoSession && channel === 'get-mpesa-configuration') return { configured: false }
    if (isDemoSession && channel === 'get-remembered-login') return null
    if (BUSINESS_WRITE_CHANNELS.has(channel) && !isDemoSession) licenseManager.assertWritable()
    return callback(event, ...args)
  })
}

function registerHandlers() {
  handle('get-setup-status', () => ({ setupRequired: store.setupRequired() }))
  handle('get-offline-license-status', () => licenseManager.getStatus())
  handle('get-demo-mode', (event) => demoSessions.has(event.sender.id))
  handle('start-demo', (event, role) => {
    if (!['owner', 'cashier'].includes(role)) throw new Error('Choose a supported demo role.')
    if (activeDemo || sessions.size > 0 || cloudSyncRunning) {
      throw new Error('Sign out and wait for any cloud sync to finish before starting a demo.')
    }

    const demo = createDemoStore()
    const liveStore = store
    activeDemo = { ...demo, liveStore, senderId: event.sender.id }
    store = demo.store
    const user = role === 'owner' ? demo.owner : demo.cashier
    sessions.set(event.sender.id, user)
    demoSessions.add(event.sender.id)
    return { user, demo: true }
  })
  handle('import-offline-license', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import ABBAH SHOP lifetime activation',
      properties: ['openFile'],
      filters: [{ name: 'ABBAH SHOP activation file', extensions: ['json'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }
    const license = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'))
    return { canceled: false, status: licenseManager.installLicense(license) }
  })
  handle('activate-online-license', async (_event, activationCode) => {
    const status = licenseManager.getStatus()
    if (!status.licensingReady) throw new Error('ABBAH SHOP license verification is not configured in this app build.')
    const license = await redeemOnlineLicense(activationCode, status.installationId)
    return licenseManager.installLicense(license)
  })
  handle('setup-owner', (event, input) => {
    if (activeDemo) throw new Error('Sign out of demo mode before setting up the shop.')
    const recoveryKey = crypto.randomBytes(24).toString('base64url')
    const user = store.createOwner({ ...input, recoveryKey })
    const licenseStatus = licenseManager.startTrial()
    sessions.set(event.sender.id, user)
    return { user, recoveryKey, licenseStatus }
  })
  handle('login', (event, input) => {
    if (activeDemo) throw new Error('Sign out of demo mode before signing in.')
    if (!input || typeof input.phone !== 'string' || typeof input.password !== 'string') {
      throw new Error('Enter your phone number and password.')
    }
    const user = store.login(input.phone, input.password)
    if (!user) throw new Error('Invalid phone number or password.')
    sessions.set(event.sender.id, user)
    return user
  })
  handle('get-remembered-login', () => rememberedLoginStorage().read())
  handle('save-remembered-login', (_event, credentials) => rememberedLoginStorage().save(credentials))
  handle('clear-remembered-login', () => rememberedLoginStorage().clear())
  handle('reset-account-password-with-recovery-key', (_event, input) => {
    if (!input || typeof input !== 'object') throw new Error('Enter the recovery details.')
    const result = store.resetAccountPasswordWithRecoveryKey(input.phone, input.recoveryKey, input.password)
    for (const [webContentsId, session] of sessions.entries()) {
      if (session.id === result.id) sessions.delete(webContentsId)
    }
    return result
  })
  handle('reset-owner-password-locally', async (_event, input) => {
    if (!input || typeof input !== 'object') throw new Error('Enter the owner phone number and a new password.')
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Reset owner password on this computer?',
      message: 'This will reset the owner password and create a full shop database backup first.',
      detail: 'Anyone with access to this Windows account and the app files can use this recovery option. Continue only if this is your computer and you are authorized to manage this shop.',
      buttons: ['Cancel', 'Back up and reset password'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (confirmation.response !== 1) return { canceled: true }

    const backupDirectory = path.join(app.getPath('userData'), 'backups')
    fs.mkdirSync(backupDirectory, { recursive: true })
    const backupPath = path.join(
      backupDirectory,
      `before-owner-password-reset-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}.sqlite`,
    )
    await store.backupTo(backupPath)
    const user = store.resetOwnerPasswordLocally(input.phone, input.password)
    sessions.clear()
    return { canceled: false, backupPath, user }
  })
  handle('logout', (event) => {
    if (demoSessions.has(event.sender.id)) {
      endDemoSession(event.sender.id)
      return { success: true }
    }
    sessions.delete(event.sender.id)
    return { success: true }
  })
  handle('get-current-user', (event) => {
    assertTrustedSender(event)
    return sessions.get(event.sender.id) || null
  })
  handle('get-staff', (event) => {
    requireUser(event, ['owner'])
    return store.listStaff()
  }, ['owner'])
  handle('get-owner-recovery-status', (event) => {
    requireUser(event, ['owner'])
    return { configured: store.hasOwnerRecoveryKey() }
  }, ['owner'])
  handle('create-owner-recovery-key', (event, currentPassword) => {
    const owner = requireUser(event, ['owner'])
    const recoveryKey = crypto.randomBytes(24).toString('base64url')
    store.saveOwnerRecoveryKey(owner.id, currentPassword, recoveryKey)
    return { recoveryKey }
  }, ['owner'])
  handle('create-cashier', (event, input) => store.createCashier(input, requireUser(event, ['owner']).id), ['owner'])
  handle('get-purchase-workflow', (event) => store.getPurchaseWorkflow(
    requireUser(event, ['owner', 'inventory_requester', 'purchasing_manager', 'warehouse_officer', 'accounts_payable']).id,
  ), ['owner', 'inventory_requester', 'purchasing_manager', 'warehouse_officer', 'accounts_payable'])
  handle('create-purchase-request', (event, input) => store.createPurchaseRequest(
    requireUser(event, ['owner', 'inventory_requester']).id,
    input,
  ), ['owner', 'inventory_requester'])
  handle('create-purchase-order', (event, input) => store.createPurchaseOrder(
    requireUser(event, ['owner', 'purchasing_manager']).id,
    input,
  ), ['owner', 'purchasing_manager'])
  handle('receive-purchase-order', (event, input) => store.receivePurchaseOrder(
    requireUser(event, ['owner', 'warehouse_officer']).id,
    input,
  ), ['owner', 'warehouse_officer'])
  handle('record-supplier-invoice', (event, input) => store.recordSupplierInvoice(
    requireUser(event, ['owner', 'accounts_payable']).id,
    input,
  ), ['owner', 'accounts_payable'])
  handle('record-supplier-invoice-payment', (event, input) => store.recordSupplierInvoicePayment(
    requireUser(event, ['owner', 'accounts_payable']).id,
    input,
  ), ['owner', 'accounts_payable'])
  handle('reset-staff-password', (event, input) => {
    const owner = requireUser(event, ['owner'])
    const result = store.resetStaffPassword(owner.id, input.staffId, input.password)
    for (const [webContentsId, session] of sessions.entries()) {
      if (session.id === result.id) sessions.delete(webContentsId)
    }
    return result
  }, ['owner'])
  handle('get-app-version', () => app.getVersion())
  handle('get-products', () => store.listProducts(true), ['owner', 'manager', 'cashier', 'technician'])
  handle('get-product-families', () => store.listProductFamilies(), ['owner', 'cashier'])
  handle('create-product-family', (event, name) => store.createProductFamily(name, requireUser(event, ['owner']).id), ['owner'])
  handle('assign-product-family', (event, productId, familyId) => store.assignProductFamily(
    productId,
    familyId,
    requireUser(event, ['owner']).id,
  ), ['owner'])
  handle('get-seed-catalogue', (_event, search, limit, offset) => store.listSeedCatalogue(search, limit, offset), ['owner'])
  handle('add-seed-product', (event, seedId, input) => store.addSeedProduct(seedId, input, requireUser(event, ['owner']).id), ['owner'])
  handle('refresh-seed-catalogue-images', async (_event, limit) => refreshSampleCatalogueImages(store, {
    limit: Number.isSafeInteger(limit) && limit > 0 ? limit : null,
  }), ['owner'])
  handle('add-product', (event, input) => store.createProduct(input, requireUser(event, ['owner']).id), ['owner'])
  handle('update-product', (_event, id, input) => store.updateProduct(id, input), ['owner'])
  handle('set-product-active', (_event, id, active) => store.setProductActive(id, active), ['owner'])
  handle('delete-product', (event, id) => store.deleteProduct(id, requireUser(event, ['owner']).id), ['owner'])
  handle('add-product-barcode', (event, input) => store.addProductBarcode(
    input.productId,
    input.barcode,
    input.barcodeType,
    requireUser(event, ['owner']).id,
  ), ['owner'])
  handle('get-product-barcodes', (_event, productId) => store.listProductBarcodes(productId), ['owner', 'cashier'])
  handle('save-unit-conversion', (event, input) => store.saveUnitConversion(
    requireUser(event, ['owner']).id,
    input.fromUnit,
    input.toUnit,
    input.factor,
  ), ['owner'])
  handle('convert-quantity', (_event, input) => store.convertQuantity(input.fromUnit, input.toUnit, input.quantity), ['owner', 'cashier'])
  handle('adjust-stock', (event, id, delta, reason) => store.adjustStock(id, delta, reason, requireUser(event).id), ['owner'])
  handle('get-small-item-dashboard', (_event, startDate, endDate) => store.getSmallItemDashboard(startDate, endDate), ['owner', 'manager', 'cashier'])
  handle('create-stock-count', (event, input) => store.createStockCount(requireUser(event).id, input), ['owner', 'manager', 'cashier'])
  handle('list-stock-counts', () => store.listStockCounts(), ['owner', 'manager', 'cashier'])
  handle('get-stock-count', (_event, id) => store.getStockCount(id), ['owner', 'manager', 'cashier'])
  handle('approve-stock-count', (event, id, approvalReason) => store.approveStockCount(requireUser(event).id, id, approvalReason), ['owner'])
  handle('reject-stock-count', (event, id, rejectionReason) => store.rejectStockCount(requireUser(event).id, id, rejectionReason), ['owner'])
  handle('checkout', (event, items) => store.checkout(requireUser(event).id, items), ['owner', 'cashier'])
  handle('complete-pos-sale', (event, items, payment) => store.completePosSale(requireUser(event).id, items, payment), ['owner', 'cashier'])
  handle('print-receipt', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { success: false, error: 'The application window is not available for printing.' }
    }

    const printers = await mainWindow.webContents.getPrintersAsync()
    let settings = readReceiptPrinterSettings()
    if (!settings.printerName) {
      const preferredPrinter = findPreferredReceiptPrinter(printers)
      if (preferredPrinter) settings = writeReceiptPrinterSettings({ ...settings, printerName: preferredPrinter.name })
    }
    if (settings.printerName && !printers.some((printer) => printer.name === settings.printerName)) {
      return { success: false, error: 'The selected receipt printer is no longer installed. Choose an available printer in System Settings.' }
    }

    const pageSize = await prepareThermalReceiptPrint(mainWindow.webContents, settings)
    let result
    try {
      result = await new Promise((resolve) => {
        mainWindow.webContents.print({
          silent: true,
          printBackground: true,
          copies: 1,
          ...(settings.printerName ? { deviceName: settings.printerName } : {}),
          pageSize,
          margins: { marginType: 'none' },
        }, (success, failureReason) => {
          resolve(success
            ? { success: true }
            : { success: false, error: failureReason || 'The default printer did not accept the receipt.' })
        })
      })
    } finally {
      await clearThermalReceiptPrint(mainWindow.webContents)
    }
    return result
  }, ['owner', 'cashier'])
  handle('advanced-checkout', (event, input) => store.advancedCheckout(requireUser(event).id, input.transactionId, input.items, input.payments, input.customerId, input.options), ['owner', 'cashier'])
  handle('open-shift', (event, input) => store.openShift(requireUser(event).id, input.openingBalanceCents, input.branchId, input.registerId), ['owner', 'cashier'])
  handle('get-open-shift', (event) => store.getOpenShift(requireUser(event).id), ['owner', 'cashier'])
  handle('get-registers', () => store.listRegisters(), ['owner', 'cashier'])
  handle('get-pos-configuration', () => store.getPosConfiguration(), ['owner', 'cashier'])
  handle('save-pos-configuration', (event, input) => store.savePosConfiguration(requireUser(event, ['owner']).id, input), ['owner'])
  handle('get-receipt-printer-settings', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The application window is not available.')
    const printers = await mainWindow.webContents.getPrintersAsync()
    let settings = readReceiptPrinterSettings()
    if (!settings.printerName) {
      const preferredPrinter = findPreferredReceiptPrinter(printers)
      if (preferredPrinter) settings = writeReceiptPrinterSettings({ ...settings, printerName: preferredPrinter.name })
    }
    return {
      settings,
      printers: printers.map((printer) => ({
        name: printer.name,
        displayName: printer.displayName || printer.name,
      })),
    }
  }, ['owner'])
  handle('save-receipt-printer-settings', async (_event, input) => {
    const settings = validateReceiptPrinterSettings(input)
    if (settings.printerName) {
      if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The application window is not available.')
      const printers = await mainWindow.webContents.getPrintersAsync()
      if (!printers.some((printer) => printer.name === settings.printerName)) {
        throw new Error('Select an installed printer before saving receipt settings.')
      }
    }
    return writeReceiptPrinterSettings(settings)
  }, ['owner'])
  handle('cancel-current-transaction', (event, input) => store.cancelCurrentTransaction(
    requireUser(event).id,
    input.reason,
    input.approverPhone,
    input.approverPassword,
  ), ['owner', 'cashier'])
  handle('close-shift', (event, input) => store.closeShift(requireUser(event).id, input.actualCashCents, input.notes), ['owner', 'cashier'])
  handle('record-shift-movement', (event, input) => store.recordShiftMovement(requireUser(event).id, input.type, input.amountCents, input.reason, input.paymentMethod, input.reference), ['owner', 'cashier'])
  handle('hold-transaction', (event, input) => store.holdTransaction(requireUser(event).id, input.transactionId, input.cartPayload, input.customerId), ['owner', 'cashier'])
  handle('get-held-transactions', (event) => store.listHeldTransactions(requireUser(event).id), ['owner', 'cashier'])
  handle('resume-held-transaction', (event, transactionId) => store.resumeHeldTransaction(requireUser(event).id, transactionId), ['owner', 'cashier'])
  handle('cancel-held-transaction', (event, input) => store.cancelHeldTransaction(requireUser(event).id, input.transactionId, input.reason), ['owner', 'cashier'])
  handle('create-refund', (event, input) => store.createRefund(requireUser(event).id, input.saleId, input.items, input.amountCents, input.method, input.reason, input.authorizedBy), ['owner'])
  handle('get-refund-records', () => store.listRefunds(), ['owner'])
  handle('get-payment-records', () => store.listPaymentRecords(), ['owner'])
  handle('get-sales-history', (_event, search) => store.listSalesHistory(search), ['owner', 'cashier'])
  handle('update-receipt-details', (event, saleId, input) => store.updateReceiptDetails(requireUser(event, ['owner']).id, saleId, input), ['owner'])
  handle('void-sale', (event, input) => store.voidSale(requireUser(event, ['owner']).id, input.saleId, input.method, input.reason), ['owner'])
  handle('get-customers', (_event, search) => store.listCustomers(search), ['owner', 'manager', 'cashier', 'technician'])
  handle('save-customer', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return user.role === 'technician'
      ? store.createRepairCustomer(input, user.id)
      : store.saveCustomer(input, user.id)
  }, ['owner', 'manager', 'cashier', 'technician'])
  handle('record-customer-payment', (event, input) => store.recordCustomerPayment(requireUser(event).id, input.customerId, input.amountCents, input.paymentMethod, input.reference, input.transactionDate), ['owner', 'cashier'])
  handle('record-customer-payments', (event, input) => store.recordCustomerPayments(
    requireUser(event).id,
    input.customerId,
    input.payments,
    input.saleIds,
    input.idempotencyKey,
    input.transactionDate,
  ), ['owner', 'cashier'])
  handle('get-credit-dashboard', () => store.getCreditDashboard(), ['owner', 'cashier'])
  handle('get-creditors', () => store.listCreditors(), ['owner'])
  handle('save-creditor', (event, input) => store.saveCreditor(input, requireUser(event, ['owner']).id), ['owner'])
  handle('get-branches', () => store.listBranches(), ['owner'])
  handle('create-branch', (event, input) => store.createBranch(requireUser(event, ['owner']).id, input), ['owner'])
  handle('write-off-expired-batch', (event, batchId, reason) => store.writeOffExpiredBatch(requireUser(event, ['owner']).id, batchId, reason), ['owner'])
  handle('record-creditor-transaction', (event, input) => store.recordCreditorTransaction(requireUser(event, ['owner']).id, input), ['owner'])
  handle('get-creditor-transactions', (_event, creditorId) => store.listCreditorTransactions(creditorId), ['owner'])
  handle('get-financial-report', (_event, startDate, endDate) => store.getFinancialReport(startDate, endDate), ['owner'])
  handle('get-overview-analytics', (_event, startDate, endDate) => store.getOverviewAnalytics(startDate, endDate), ['owner'])
  handle('save-financial-report-pdf', async (_event, input) => {
    const report = store.getFinancialReport(input.startDate, input.endDate)
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save ABBAH SHOP financial report',
      defaultPath: path.join(app.getPath('documents'), `abbah-shop-report-${input.startDate}-to-${input.endDate}.pdf`),
      filters: [{ name: 'PDF report', extensions: ['pdf'] }],
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    const pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true },
    })
    try {
      await pdfWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(financialReportHtml(report))}`)
      const pdf = await pdfWindow.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
      fs.writeFileSync(result.filePath, pdf)
      return { canceled: false, filePath: result.filePath }
    } finally {
      pdfWindow.destroy()
    }
  }, ['owner'])
  handle('get-mpesa-configuration', () => getPublicMpesaConfiguration(), ['owner', 'cashier'])
  handle('test-mpesa-credentials', async (_event, input) => {
    if (!input || typeof input !== 'object') throw new Error('Enter Daraja sandbox credentials to test.')
    const config = {
      environment: input.environment === 'production' ? 'production' : 'sandbox',
      consumerKey: typeof input.consumerKey === 'string' ? input.consumerKey.trim() : '',
      consumerSecret: typeof input.consumerSecret === 'string' ? input.consumerSecret.trim() : '',
    }
    await getAccessToken(config)
    return { success: true, environment: config.environment }
  }, ['owner'])
  handle('save-mpesa-configuration', (_event, input) => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this device.')
    if (!input || typeof input !== 'object') throw new Error('Daraja configuration is required.')
    const config = {
      environment: input.environment === 'production' ? 'production' : 'sandbox',
      consumerKey: typeof input.consumerKey === 'string' ? input.consumerKey.trim() : '',
      consumerSecret: typeof input.consumerSecret === 'string' ? input.consumerSecret.trim() : '',
      shortCode: typeof input.shortCode === 'string' ? input.shortCode.trim() : '',
      passkey: typeof input.passkey === 'string' ? input.passkey.trim() : '',
      callbackUrl: typeof input.callbackUrl === 'string' ? input.callbackUrl.trim() : '',
      accountReference: typeof input.accountReference === 'string' ? input.accountReference.trim().slice(0, 12) : 'ABBAH SHOP',
      transactionType: input.transactionType === 'CustomerBuyGoodsOnline' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    }
    if (!config.consumerKey || !config.consumerSecret || !config.shortCode || !config.passkey) {
      throw new Error('Consumer key, consumer secret, business short code and passkey are required.')
    }
    let callbackUrl
    try {
      callbackUrl = new URL(config.callbackUrl)
    } catch {
      throw new Error('Enter the deployed Daraja callback URL.')
    }
    if (callbackUrl.protocol !== 'https:') throw new Error('The Daraja callback URL must use public HTTPS.')
    const encrypted = safeStorage.encryptString(JSON.stringify(config))
    fs.writeFileSync(mpesaConfigurationPath(), encrypted, { mode: 0o600 })
    return getPublicMpesaConfiguration()
  }, ['owner'])
  handle('initiate-mpesa-stk', async (_event, input) => {
    const config = readMpesaConfiguration()
    if (!config) throw new Error('Ask the owner to configure Daraja in System Settings before using STK.')
    return initiateStkPush(config, input)
  }, ['owner', 'cashier'])
  handle('query-mpesa-stk', async (_event, checkoutRequestId) => {
    const config = readMpesaConfiguration()
    if (!config) throw new Error('Daraja credentials are not configured.')
    return queryStkStatus(config, checkoutRequestId)
  }, ['owner', 'cashier'])
  handle('get-customer-credit-profile', (_event, customerId) => store.getCustomerCreditProfile(customerId), ['owner', 'cashier'])
  handle('get-service-categories', (_event, includeInactive) => store.listServiceCategories(includeInactive === true), ['owner', 'manager', 'cashier', 'technician'])
  handle('get-services', (_event, includeUnavailable) => store.listServices(includeUnavailable === true), ['owner', 'manager', 'cashier', 'technician'])
  handle('save-service-category', (event, input) => store.saveServiceCategory(input, requireUser(event, ['owner']).id), ['owner'])
  handle('set-service-category-active', (event, id, active) => store.setServiceCategoryActive(id, active, requireUser(event, ['owner']).id), ['owner'])
  handle('save-service', (event, input) => store.saveService(input, requireUser(event, ['owner']).id), ['owner'])
  handle('set-service-available', (event, id, available) => store.setServiceAvailable(id, available, requireUser(event, ['owner']).id), ['owner'])
  handle('get-repair-technicians', (event) => store.listRepairTechnicians(requireUser(event, ['owner', 'manager']).id), ['owner', 'manager'])
  handle('get-repair-jobs', (event, search) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.listRepairJobs(search, user.id)
  }, ['owner', 'manager', 'cashier', 'technician'])
  handle('get-repair-job', (event, jobId) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.getRepairJob(jobId, user.id)
  }, ['owner', 'manager', 'cashier', 'technician'])
  handle('create-repair-job', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.createRepairJob(user.id, input)
  }, ['owner', 'manager', 'cashier'])
  handle('assign-repair-technician', (event, input) => {
    const user = requireUser(event, ['owner', 'manager'])
    return store.assignRepairTechnician(user.id, input.jobId, input.technicianId)
  }, ['owner', 'manager'])
  handle('update-repair-diagnosis', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'technician'])
    return store.updateRepairDiagnosis(user.id, input.jobId, input)
  }, ['owner', 'manager', 'technician'])
  handle('transition-repair-job', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'technician'])
    return store.transitionRepairJob(user.id, input.jobId, input.status, input)
  }, ['owner', 'manager', 'technician'])
  handle('add-repair-part', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'technician'])
    return store.addRepairPart(user.id, input.jobId, input)
  }, ['owner', 'manager', 'technician'])
  handle('update-repair-part-status', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'technician'])
    return store.updateRepairPartStatus(user.id, input.partId, input.status)
  }, ['owner', 'manager', 'technician'])
  handle('get-service-jobs', (event, search) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.listServiceJobs(search, user.id)
  }, ['owner', 'manager', 'cashier', 'technician'])
  handle('get-service-job', (event, jobId) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.getServiceJob(jobId, user.id)
  }, ['owner', 'manager', 'cashier', 'technician'])
  handle('create-service-job', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.createServiceJob(user.id, input)
  }, ['owner', 'manager', 'cashier'])
  handle('create-quick-service', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier'])
    return store.createQuickService(user.id, input)
  }, ['owner', 'manager', 'cashier'])
  handle('assign-service-technician', (event, input) => {
    const user = requireUser(event, ['owner', 'manager'])
    return store.assignServiceTechnician(user.id, input.jobId, input.technicianId)
  }, ['owner', 'manager'])
  handle('transition-service-job', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier', 'technician'])
    return store.transitionServiceJob(user.id, input.jobId, input.status, input)
  }, ['owner', 'manager', 'cashier', 'technician'])
  handle('record-job-payment', (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier'])
    return store.recordJobPayment(user.id, input)
  }, ['owner', 'manager', 'cashier'])
  handle('reverse-job-payment', (event, input) => {
    const user = requireUser(event, ['owner'])
    return store.reverseJobPayment(user.id, input)
  }, ['owner'])
  handle('complete-job-payment-reversal', (event, reversalId) => {
    const user = requireUser(event, ['owner'])
    return store.completeJobPaymentReversal(user.id, reversalId)
  }, ['owner'])
  handle('get-customer-history', (event, customerId) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier'])
    return store.getCustomerHistory(customerId, user.id)
  }, ['owner', 'manager', 'cashier'])
  handle('get-repair-service-report', (event, startDate, endDate) => {
    const user = requireUser(event, ['owner', 'manager'])
    return store.getRepairServiceReport(startDate, endDate, user.id)
  }, ['owner', 'manager'])
  handle('save-repair-service-report-pdf', async (event, input) => {
    const user = requireUser(event, ['owner', 'manager'])
    const report = store.getRepairServiceReport(input.startDate, input.endDate, user.id)
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save ABBAH SHOP repair and service report',
      defaultPath: path.join(app.getPath('documents'), `abbah-shop-repair-service-report-${report.startDate}-to-${report.endDate}.pdf`),
      filters: [{ name: 'PDF report', extensions: ['pdf'] }],
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    const pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true },
    })
    try {
      await pdfWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(repairServiceReportHtml(report))}`)
      const pdf = await pdfWindow.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
      fs.writeFileSync(result.filePath, pdf)
      return { canceled: false, filePath: result.filePath }
    } finally {
      pdfWindow.destroy()
    }
  }, ['owner', 'manager'])
  handle('initiate-job-mpesa', async (event, input) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier'])
    const payment = store.getJobPaymentContext(user.id, input.paymentId)
    if (payment.method !== 'mpesa' || payment.status !== 'pending' || payment.amountCents !== input.amountCents) {
      throw new Error('The pending M-Pesa payment does not match the selected amount.')
    }
    const config = readMpesaConfiguration()
    if (!config) throw new Error('Ask the owner to configure Daraja in System Settings before using STK.')
    let result
    try {
      result = await initiateStkPush({
        ...config,
        accountReference: payment.jobNumber.slice(0, 12),
      }, {
        ...input,
        description: `ABBAH ${payment.jobNumber}`,
      })
    } catch (error) {
      try {
        store.failPendingJobMpesaPayment(user.id, payment.id, error instanceof Error ? error.message : 'Daraja initiation failed.')
      } catch (stateError) {
        throw new AggregateError([error, stateError], 'Daraja initiation failed and the pending job payment could not be marked failed.')
      }
      throw error
    }
    store.attachJobPaymentCheckoutRequest(user.id, payment.id, result.CheckoutRequestID)
    return { paymentId: payment.id, checkoutRequestId: result.CheckoutRequestID, customerMessage: result.CustomerMessage || '' }
  }, ['owner', 'manager', 'cashier'])
  handle('query-job-mpesa', async (event, paymentId) => {
    const user = requireUser(event, ['owner', 'manager', 'cashier'])
    const payment = store.getJobPaymentContext(user.id, paymentId)
    if (payment.method !== 'mpesa' || payment.status !== 'pending' || !payment.reference) {
      throw new Error('A pending job M-Pesa payment with a Daraja request is required.')
    }
    const config = readMpesaConfiguration()
    if (!config) throw new Error('Daraja credentials are not configured.')
    const result = await queryStkStatus(config, payment.reference)
    const updated = store.reconcileJobMpesaPayment(user.id, payment.id, result.status, payment.reference)
    return { ...result, paymentStatus: updated.status }
  }, ['owner', 'manager', 'cashier'])
  handle('get-promotions', () => store.listPromotions(), ['owner', 'cashier'])
  handle('save-promotion', (event, input) => store.savePromotion(input, requireUser(event).id), ['owner'])
  handle('get-expenses', () => store.listExpenses(), ['owner'])
  handle('record-expense', (event, input) => store.recordExpense(requireUser(event).id, input), ['owner'])
  handle('get-financial-summary', () => store.getFinancialSummary(), ['owner'])
  handle('get-accounts', () => store.listAccounts(), ['owner'])
  handle('save-account', (event, input) => store.saveAccount(input, requireUser(event, ['owner']).id), ['owner'])
  handle('set-account-active', (event, id, active) => store.setAccountActive(id, active, requireUser(event, ['owner']).id), ['owner'])
  handle('get-permissions', (_event, role) => store.listPermissions(role), ['owner'])
  handle('set-permission', (_event, input) => store.setPermission(input.role, input.permission, input.allowed), ['owner'])
  handle('get-audit-log', () => store.listAuditLog(), ['owner'])
  handle('get-hardware-devices', () => store.listHardwareDevices(), ['owner'])
  handle('save-hardware-device', (_event, input) => store.saveHardwareDevice(input), ['owner'])
  handle('queue-sync', (_event, input) => store.queueSync(input.entityType, input.entityId, input.operation, input.payload, input.idempotencyKey), ['owner', 'cashier'])
  handle('get-sync-outbox', () => store.listSyncOutbox(), ['owner', 'cashier'])
  handle('get-cloud-sync-status', () => {
    return getCloudSyncStatus()
  }, ['owner'])
  handle('save-cloud-sync-config', (_event, input) => {
    return saveCloudSyncConfiguration(input)
  }, ['owner'])
  handle('pair-cloud-tenant', async (_event, input) => {
    const normalized = normalizeCloudSyncConfig({
      apiBaseUrl: input?.apiBaseUrl,
      token: 'x'.repeat(32),
    })
    const pairing = await pairCloudTenant(normalized.apiBaseUrl, input?.setupCode)
    const status = await saveCloudSyncConfiguration({
      apiBaseUrl: normalized.apiBaseUrl,
      token: pairing.token,
      tenantId: pairing.tenantId,
      businessCode: pairing.businessCode,
      businessName: pairing.businessName,
    })
    return { ...status, businessCode: pairing.businessCode, businessName: pairing.businessName }
  }, ['owner'])
  handle('test-cloud-sync', async () => {
    const config = readCloudSyncConfiguration()
    if (!config) throw new Error('Save cloud sync settings before testing the connection.')
    return testCloudConnection(config)
  }, ['owner'])
  handle('create-owner-activation-code', async () => {
    const config = readCloudSyncConfiguration()
    if (!config) throw new Error('Save cloud sync settings before creating an activation code.')
    if (config.initialSnapshotComplete !== true) throw new Error('Complete the first cloud sync before creating an activation code.')
    return createOwnerActivationCode(config)
  }, ['owner'])
  handle('run-cloud-sync', async () => {
    const result = await runConfiguredCloudSync(true)
    if (!result) throw new Error('Cloud sync is not configured or is already running.')
    return result
  }, ['owner'])
  handle('get-dashboard-data', () => store.getDashboard(), ['owner'])
  handle('get-cashier-overview', (event) => store.getCashierOverview(requireUser(event, ['cashier']).id), ['cashier'])
  handle('get-supermarket-dashboard', () => store.getSupermarketDashboard(), ['owner'])
  handle('get-departments', () => store.listDepartments(), ['owner', 'cashier'])
  handle('save-department', (_event, input) => store.saveDepartment(input), ['owner'])
  handle('get-categories', (_event, departmentId) => store.listCategories(departmentId), ['owner', 'cashier'])
  handle('save-category', (_event, input) => store.saveCategory(input), ['owner'])
  handle('get-suppliers', () => store.listSuppliers(), ['owner', 'cashier'])
  handle('save-supplier', (_event, input) => store.saveSupplier(input), ['owner'])
  handle('get-purchases', (_event, supplierId) => store.listPurchases(supplierId), ['owner', 'cashier'])
  handle('receive-purchase', (event, input) => store.receivePurchase(input, requireUser(event, ['owner']).id), ['owner'])
  handle('get-smart-purchase-drafts', (event) => store.listSmartPurchaseDrafts(requireUser(event, ['owner']).id), ['owner'])
  handle('get-smart-purchase-draft', (event, receiptId) => store.getSmartPurchaseDraft(requireUser(event, ['owner']).id, receiptId), ['owner'])
  handle('read-smart-purchase-receipt', (event, receiptId) => {
    const receipt = store.getSmartPurchaseDraft(requireUser(event, ['owner']).id, receiptId, true)
    return {
      fileName: receipt.fileName,
      mimeType: receipt.mimeType,
      imageData: new Uint8Array(receipt.imageData),
    }
  }, ['owner'])
  handle('save-smart-purchase-draft', (event, input) => {
    const owner = requireUser(event, ['owner'])
    if (!input || typeof input !== 'object') throw new Error('Receipt file is required.')
    return store.createSmartPurchaseDraft(owner.id, {
      fileName: input.fileName,
      mimeType: input.mimeType,
      imageData: input.imageData,
    })
  }, ['owner'])
  handle('save-smart-purchase-extraction', (event, input) => store.saveSmartPurchaseExtraction(
    requireUser(event, ['owner']).id,
    input.receiptId,
    input.extractedData,
    input.ocrStatus,
  ), ['owner'])
  handle('extract-smart-purchase-receipt', (_event, text) => extractReceiptData(text), ['owner'])
  handle('match-smart-purchase-products', (_event, descriptions) => {
    if (!Array.isArray(descriptions) || descriptions.length > 200 || descriptions.some((value) => typeof value !== 'string')) {
      throw new Error('Receipt product descriptions are invalid.')
    }
    const products = store.listProducts(true).filter((product) => product.active)
    return descriptions.map((description) => ({ description, ...matchProduct(description, products) }))
  }, ['owner'])
  handle('recognize-smart-purchase-page', async (event, input) => {
    const owner = requireUser(event, ['owner'])
    const receipt = store.getSmartPurchaseDraft(owner.id, input.receiptId)
    if (receipt.status !== 'draft') throw new Error('A posted receipt cannot be processed again.')
    return recognizeReceiptPage(input.imageData, path.join(app.getPath('userData'), 'smart-purchase-ocr-cache'), (progress) => {
      if (!event.sender.isDestroyed()) event.sender.send('smart-purchase-ocr-progress', {
        receiptId: input.receiptId,
        pageNumber: input.pageNumber,
        ...progress,
      })
    })
  }, ['owner'])
  handle('get-stock-movements', () => store.listStockMovements(), ['owner', 'cashier'])
  handle('get-batches', () => store.listBatches(), ['owner', 'cashier'])
  handle('preview-product-import', (_event, records) => store.previewProductImport(records), ['owner'])
  handle('import-products', (event, records) => store.importProducts(records, requireUser(event, ['owner']).id), ['owner'])
  handle('download-import-template', async () => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save electronics import template',
      defaultPath: path.join(app.getPath('documents'), 'abbah-shop-product-template.csv'),
      filters: [{ name: 'CSV template', extensions: ['csv'] }],
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    const header = 'Barcode,Name,Category,Department,Buying Price (KES),Selling Price (KES),Stock Count,Tax Category,VAT Rate (%),Tax Inclusive,Unit,SKU,Minimum Stock\n'
    fs.writeFileSync(result.filePath, header, 'utf8')
    return { canceled: false, filePath: result.filePath }
  }, ['owner'])
  handle('select-import-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose an electronics product import',
      properties: ['openFile'],
      filters: [{ name: 'Product imports', extensions: ['csv', 'xlsx', 'xls'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }
    const filePath = result.filePaths[0]
    const records = readProductImportFile(filePath)
    return { canceled: false, filePath, records }
  }, ['owner'])
  handle('select-product-image', async (_event, productId) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose product image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }
    const source = result.filePaths[0]
    const imagesDirectory = path.join(app.getPath('userData'), 'product-images')
    fs.mkdirSync(imagesDirectory, { recursive: true })
    const extension = path.extname(source).toLowerCase() || '.jpg'
    const destination = path.join(imagesDirectory, `${productId || crypto.randomUUID()}${extension}`)
    fs.copyFileSync(source, destination)
    if (productId) store.db.prepare('UPDATE products SET image_url=?, updated_at=? WHERE id=?')
      .run(destination, new Date().toISOString(), productId)
    return { canceled: false, filePath: destination }
  }, ['owner'])
  handle('create-backup', async () => {
    const defaultPath = path.join(app.getPath('documents'), `abbah-shop-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save ABBAH SHOP backup',
      defaultPath,
      filters: [{ name: 'SQLite backup', extensions: ['sqlite', 'db'] }],
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    await store.backupTo(result.filePath)
    return { canceled: false, filePath: result.filePath }
  }, ['owner'])
  handle('restore-backup', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose ABBAH SHOP backup',
      properties: ['openFile'],
      filters: [{ name: 'SQLite backup', extensions: ['sqlite', 'db'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }

    const safetyPath = path.join(app.getPath('userData'), 'backups', `before-restore-${Date.now()}-${crypto.randomUUID()}.sqlite`)
    await store.backupTo(safetyPath)
    await store.restoreFrom(result.filePaths[0])
    sessions.clear()
    return { canceled: false, signedOut: true }
  }, ['owner'])
  handle('reset-business-data', async (_event, confirmation) => {
    if (confirmation !== 'RESET') throw new Error('Type RESET exactly to confirm the fresh-start action.')
    if (cloudSyncRunning) throw new Error('Wait for cloud sync to finish before resetting this shop.')

    const backupPath = path.join(
      app.getPath('userData'),
      'backups',
      `before-fresh-start-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}.sqlite`,
    )
    await store.backupTo(backupPath)

    const credentialPaths = [
      cloudSyncConfigurationPath(),
      path.join(app.getPath('userData'), 'remembered-login.enc'),
      mpesaConfigurationPath(),
    ]
    const previousFiles = credentialPaths.map((filename) => ({
      filename,
      contents: fs.existsSync(filename) ? fs.readFileSync(filename) : null,
    }))
    try {
      for (const file of previousFiles) {
        if (file.contents) fs.rmSync(file.filename, { force: true })
      }
      store.resetBusinessData()
    } catch (error) {
      for (const file of previousFiles) {
        if (file.contents && !fs.existsSync(file.filename)) {
          fs.writeFileSync(file.filename, file.contents, { mode: 0o600 })
        }
      }
      throw error
    }

    sessions.clear()
    return { canceled: false, signedOut: true, backupPath }
  }, ['owner'])
}

function createWindow() {
  const window = new BrowserWindow({
    title: 'ABBAH SHOP – Retail Management System',
    icon: path.resolve(__dirname, '..', 'build', 'icon.ico'),
    width: 1440,
    height: 960,
    minWidth: 1050,
    minHeight: 700,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  mainWindow = window
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault()
  })
  window.once('ready-to-show', () => window.show())
  window.webContents.on('did-finish-load', () => {
    window.setTitle('ABBAH SHOP – Retail Management System')
  })
  window.on('closed', () => {
    if (demoSessions.has(window.webContents.id)) {
      try {
        endDemoSession(window.webContents.id)
      } catch (error) {
        logError('Failed to clean up the ABBAH SHOP demo database', error)
      }
    }
    sessions.delete(window.webContents.id)
    if (mainWindow === window) mainWindow = null
  })
  window.webContents.on('did-fail-load', (_event, code, description) => {
    logError(`Renderer failed to load (${code})`, description)
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    logError(`Renderer process exited (${details.reason})`, details.exitCode)
  })
  window.loadFile(rendererFile).catch((error) => logError('Failed to load app', error))
}

app.whenReady().then(() => {
  app.setName('ABBAH SHOP')
  const appDataDirectory = app.getPath('userData')
  fs.mkdirSync(appDataDirectory, { recursive: true })

  store = new Store(path.join(appDataDirectory, 'abbah-shop.sqlite'))
  if (fs.existsSync(cloudSyncConfigurationPath())) store.installCloudSyncTriggers()
  licenseManager = new OfflineLicenseManager({
    statePath: path.join(appDataDirectory, 'offline-license.enc'),
    publicKeyPath: path.join(__dirname, 'abbah-license-public-key.pem'),
    safeStorage,
  })
  licenseManager.initialize({ setupRequired: store.setupRequired() })
  registerHandlers()
  createWindow()
  const cloudSyncTimer = setInterval(() => {
    if (activeDemo || !fs.existsSync(cloudSyncConfigurationPath())) return
    void runConfiguredCloudSync().catch((error) => logError('Automatic cloud sync failed', error))
  }, 60_000)
  cloudSyncTimer.unref()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}).catch((error) => {
  logError('Failed to initialize ABBAH SHOP', error)
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  if (activeDemo) {
    try {
      endDemoSession(activeDemo.senderId)
    } catch (error) {
      logError('Failed to clean up the ABBAH SHOP demo database before quitting', error)
    }
  }
  if (!store) return
  try {
    store.close()
  } catch (error) {
    logError('Failed to close the ABBAH SHOP database cleanly', error)
  }
})

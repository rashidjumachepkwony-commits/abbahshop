const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000
const PRODUCT_ID = 'abbah-shop'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const LICENSE_FIELDS = ['schemaVersion', 'productId', 'licenseId', 'installationId', 'merchantName', 'licenseType', 'updatesPolicy', 'issuedAt']
const BUSINESS_WRITE_CHANNELS = new Set([
  'setup-owner',
  'create-cashier',
  'create-purchase-request',
  'create-purchase-order',
  'receive-purchase-order',
  'record-supplier-invoice',
  'record-supplier-invoice-payment',
  'create-product-family',
  'assign-product-family',
  'add-seed-product',
  'refresh-seed-catalogue-images',
  'add-product',
  'update-product',
  'set-product-active',
  'delete-product',
  'add-product-barcode',
  'save-unit-conversion',
  'adjust-stock',
  'checkout',
  'complete-pos-sale',
  'advanced-checkout',
  'open-shift',
  'save-pos-configuration',
  'cancel-current-transaction',
  'close-shift',
  'record-shift-movement',
  'hold-transaction',
  'resume-held-transaction',
  'cancel-held-transaction',
  'create-refund',
  'update-receipt-details',
  'void-sale',
  'save-customer',
  'record-customer-payment',
  'record-customer-payments',
  'save-service-category',
  'set-service-category-active',
  'save-service',
  'set-service-available',
  'create-repair-job',
  'assign-repair-technician',
  'update-repair-diagnosis',
  'transition-repair-job',
  'add-repair-part',
  'update-repair-part-status',
  'create-service-job',
  'create-quick-service',
  'assign-service-technician',
  'transition-service-job',
  'record-job-payment',
  'reverse-job-payment',
  'complete-job-payment-reversal',
  'initiate-job-mpesa',
  'query-job-mpesa',
  'save-creditor',
  'record-creditor-transaction',
  'save-mpesa-configuration',
  'initiate-mpesa-stk',
  'save-promotion',
  'record-expense',
  'save-account',
  'set-account-active',
  'set-permission',
  'save-hardware-device',
  'queue-sync',
  'save-department',
  'save-category',
  'save-supplier',
  'receive-purchase',
  'save-smart-purchase-draft',
  'save-smart-purchase-extraction',
  'import-products',
  'select-product-image',
  'restore-backup',
])

function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

function getPublicKey(filename) {
  try {
    return fs.readFileSync(filename, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

function validateLicense(license, publicKey) {
  if (!license || typeof license !== 'object' || Array.isArray(license)) {
    throw new Error('The activation file is not a valid ABBAH SHOP license.')
  }
  const { payload, signature } = license
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).sort().join(',') !== [...LICENSE_FIELDS].sort().join(',')
    || payload.schemaVersion !== 1
    || payload.productId !== PRODUCT_ID
    || !isUuid(payload.licenseId)
    || !isUuid(payload.installationId)
    || typeof payload.merchantName !== 'string'
    || payload.merchantName.trim().length < 1
    || payload.merchantName.length > 120
    || payload.licenseType !== 'lifetime'
    || payload.updatesPolicy !== 'minor'
    || typeof payload.issuedAt !== 'string'
    || !Number.isFinite(Date.parse(payload.issuedAt))
    || typeof signature !== 'string'
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) {
    throw new Error('The activation file is missing required license details.')
  }
  if (!publicKey) throw new Error('Offline license signing is not set up in this app build.')

  let validSignature = false
  try {
    validSignature = crypto.verify(
      'sha256',
      Buffer.from(JSON.stringify(payload), 'utf8'),
      publicKey,
      Buffer.from(signature, 'base64'),
    )
  } catch {
    validSignature = false
  }
  if (!validSignature) throw new Error('The activation file signature is invalid.')
  return payload
}

class OfflineLicenseManager {
  constructor({ statePath, publicKeyPath, safeStorage, now = () => Date.now() }) {
    if (typeof statePath !== 'string' || !statePath) throw new Error('A license state path is required.')
    if (!safeStorage || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
      throw new Error('Secure Windows storage is unavailable for trial protection.')
    }
    this.statePath = statePath
    this.recoveryPath = `${statePath}.recovery-id`
    this.publicKeyPath = publicKeyPath
    this.safeStorage = safeStorage
    this.now = now
    this.state = null
    this.recoveryRequired = false
  }

  initialize({ setupRequired }) {
    if (!this.safeStorage.isEncryptionAvailable()) {
      this.enterRecoveryMode()
      return this.getStatus()
    }
    if (fs.existsSync(this.statePath)) {
      let parsed
      try {
        parsed = JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.statePath)))
      } catch {
        this.enterRecoveryMode()
        return this.getStatus()
      }
      if (!parsed || parsed.schemaVersion !== 1 || !isUuid(parsed.installationId)
        || !(parsed.trialStartedAt === null || Number.isFinite(Date.parse(parsed.trialStartedAt)))
        || !(parsed.lastSeenAt === null || Number.isFinite(Date.parse(parsed.lastSeenAt)))
        || !(parsed.clockRollbackAt === null || Number.isFinite(Date.parse(parsed.clockRollbackAt)))
        || !(parsed.license === null || (parsed.license && typeof parsed.license === 'object'))) {
        this.enterRecoveryMode()
        return this.getStatus()
      }
      this.state = parsed
    } else if (fs.existsSync(this.recoveryPath)) {
      this.enterRecoveryMode()
      return this.getStatus()
    } else {
      this.state = {
        schemaVersion: 1,
        installationId: crypto.randomUUID(),
        trialStartedAt: null,
        lastSeenAt: null,
        clockRollbackAt: null,
        license: null,
      }
      this.persist()
    }

    if (!setupRequired && !this.state.trialStartedAt && !this.state.license) this.startTrial()
    return this.getStatus()
  }

  enterRecoveryMode() {
    let installationId
    try {
      const savedId = fs.readFileSync(this.recoveryPath, 'utf8').trim()
      if (isUuid(savedId)) installationId = savedId
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    if (!installationId) {
      installationId = crypto.randomUUID()
      fs.mkdirSync(path.dirname(this.recoveryPath), { recursive: true })
      const temporaryPath = `${this.recoveryPath}.${crypto.randomUUID()}.tmp`
      try {
        fs.writeFileSync(temporaryPath, `${installationId}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        fs.renameSync(temporaryPath, this.recoveryPath)
      } catch (error) {
        try { fs.rmSync(temporaryPath, { force: true }) } catch {}
        throw new Error(`Could not save the license recovery installation ID: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.state = {
      schemaVersion: 1,
      installationId,
      trialStartedAt: null,
      lastSeenAt: null,
      clockRollbackAt: null,
      license: null,
    }
    this.recoveryRequired = true
  }

  persist() {
    const encrypted = this.safeStorage.encryptString(JSON.stringify(this.state))
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true })
    const temporaryPath = `${this.statePath}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporaryPath, encrypted, { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporaryPath, this.statePath)
    } catch (error) {
      try { fs.rmSync(temporaryPath, { force: true }) } catch {}
      throw new Error(`Could not securely save trial/license status: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  startTrial() {
    if (!this.state) throw new Error('License manager has not been initialized.')
    if (this.state.trialStartedAt || this.state.license) return this.getStatus()
    const now = this.now()
    this.state.trialStartedAt = new Date(now).toISOString()
    this.state.lastSeenAt = this.state.trialStartedAt
    this.persist()
    return this.getStatus()
  }

  getStatus() {
    if (!this.state) throw new Error('License manager has not been initialized.')
    const publicKey = getPublicKey(this.publicKeyPath)
    const licensePayload = this.state.license && publicKey
      ? (() => {
        try { return validateLicense(this.state.license, publicKey) } catch { return null }
      })()
      : null
    const now = this.now()
    const previousSeen = this.state.lastSeenAt ? Date.parse(this.state.lastSeenAt) : null
    if (!licensePayload && previousSeen !== null && now + CLOCK_ROLLBACK_TOLERANCE_MS < previousSeen && !this.state.clockRollbackAt) {
      this.state.clockRollbackAt = new Date(now).toISOString()
    }
    if (previousSeen === null || now > previousSeen) this.state.lastSeenAt = new Date(now).toISOString()
    if (previousSeen === null || now > previousSeen || this.state.clockRollbackAt) this.persist()

    const common = {
      installationId: this.state.installationId,
      licensingReady: Boolean(publicKey),
      recoveryRequired: this.recoveryRequired,
      trialStartedAt: this.state.trialStartedAt,
      trialEndsAt: this.state.trialStartedAt
        ? new Date(Date.parse(this.state.trialStartedAt) + TRIAL_DURATION_MS).toISOString()
        : null,
      merchantName: licensePayload ? licensePayload.merchantName : null,
      updatesPolicy: licensePayload ? licensePayload.updatesPolicy : null,
    }
    if (this.recoveryRequired) return { ...common, status: 'invalid_license', daysRemaining: 0 }
    if (licensePayload) return { ...common, status: 'licensed', daysRemaining: null }
    if (this.state.license) return { ...common, status: 'invalid_license', daysRemaining: 0 }
    if (this.state.clockRollbackAt) return { ...common, status: 'clock_rollback', daysRemaining: 0 }
    if (!this.state.trialStartedAt) return { ...common, status: 'trial_available', daysRemaining: 14 }
    const remaining = Date.parse(common.trialEndsAt) - now
    if (remaining <= 0) return { ...common, status: 'expired', daysRemaining: 0 }
    return { ...common, status: 'trial_active', daysRemaining: Math.ceil(remaining / (24 * 60 * 60 * 1000)) }
  }

  assertWritable() {
    const status = this.getStatus()
    if (!['trial_available', 'trial_active', 'licensed'].includes(status.status)) {
      throw new Error('The 14-day trial has ended or license data needs attention. This shop is read-only. Import a valid ABBAH SHOP lifetime license file to restore sales and editing.')
    }
    return status
  }

  installLicense(license) {
    if (!this.state) throw new Error('License manager has not been initialized.')
    const publicKey = getPublicKey(this.publicKeyPath)
    const payload = validateLicense(license, publicKey)
    if (payload.installationId !== this.state.installationId) {
      throw new Error('This license belongs to a different ABBAH SHOP installation.')
    }
    const previousLicense = this.state.license
    const previousRollbackAt = this.state.clockRollbackAt
    this.state.license = license
    this.state.clockRollbackAt = null
    this.recoveryRequired = false
    try {
      this.persist()
    } catch (error) {
      this.state.license = previousLicense
      this.state.clockRollbackAt = previousRollbackAt
      this.recoveryRequired = true
      throw error
    }
    return this.getStatus()
  }
}

module.exports = {
  BUSINESS_WRITE_CHANNELS,
  CLOCK_ROLLBACK_TOLERANCE_MS,
  OfflineLicenseManager,
  PRODUCT_ID,
  TRIAL_DURATION_MS,
  validateLicense,
}

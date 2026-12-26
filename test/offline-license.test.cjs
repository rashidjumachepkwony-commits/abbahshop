const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { BUSINESS_WRITE_CHANNELS, OfflineLicenseManager, TRIAL_DURATION_MS } = require('../electron/offline-license.cjs')

function createManager(t, { now = () => Date.parse('2026-01-01T00:00:00.000Z'), publicKey = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-license-test-'))
  const statePath = path.join(directory, 'license-state.enc')
  const publicKeyPath = path.join(directory, 'abbah-license-public-key.pem')
  const key = crypto.randomBytes(32)
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
    },
    decryptString(value) {
      const iv = value.subarray(0, 12)
      const tag = value.subarray(12, 28)
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
  if (publicKey) fs.writeFileSync(publicKeyPath, publicKey)
  const manager = new OfflineLicenseManager({ statePath, publicKeyPath, safeStorage, now })
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return { manager, statePath, publicKeyPath, safeStorage, directory, now }
}

function makeLicense(privateKey, installationId, merchantName = 'Sample Electronics') {
  const payload = {
    schemaVersion: 1,
    productId: 'abbah-shop',
    licenseId: crypto.randomUUID(),
    installationId,
    merchantName,
    licenseType: 'lifetime',
    updatesPolicy: 'minor',
    issuedAt: '2026-01-01T00:00:00.000Z',
  }
  const signature = crypto.sign('sha256', Buffer.from(JSON.stringify(payload)), privateKey).toString('base64')
  return { payload, signature }
}

test('starts a 14-day trial only after first owner setup and expires at the exact boundary', (t) => {
  let now = Date.parse('2026-01-01T00:00:00.000Z')
  const { manager } = createManager(t, { now: () => now })
  assert.equal(manager.initialize({ setupRequired: true }).status, 'trial_available')
  assert.equal(manager.startTrial().status, 'trial_active')
  assert.equal(manager.getStatus().daysRemaining, 14)

  now += TRIAL_DURATION_MS - 1
  assert.equal(manager.getStatus().status, 'trial_active')
  assert.equal(manager.getStatus().daysRemaining, 1)
  now += 1
  assert.equal(manager.getStatus().status, 'expired')
  assert.throws(() => manager.assertWritable(), /read-only/)
})

test('starts the trial on first launch after upgrading an already registered shop', (t) => {
  const { manager } = createManager(t)
  assert.equal(manager.initialize({ setupRequired: false }).status, 'trial_active')
})

test('detects a material clock rollback and keeps business writes locked', (t) => {
  let now = Date.parse('2026-01-01T00:00:00.000Z')
  const { manager } = createManager(t, { now: () => now })
  manager.initialize({ setupRequired: true })
  manager.startTrial()
  now += 24 * 60 * 60 * 1000
  manager.getStatus()
  now -= 60 * 60 * 1000
  assert.equal(manager.getStatus().status, 'clock_rollback')
  assert.throws(() => manager.assertWritable(), /read-only/)
})

test('accepts a signed lifetime license for this install and rejects a different install', (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const keys = {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey,
  }
  const { manager } = createManager(t, { publicKey: keys.publicKey })
  const initial = manager.initialize({ setupRequired: true })
  assert.equal(initial.licensingReady, true)
  const license = makeLicense(keys.privateKey, initial.installationId)
  assert.equal(license.payload.productId, 'abbah-shop')
  assert.equal(manager.installLicense(license).status, 'licensed')
  assert.equal(manager.assertWritable().merchantName, 'Sample Electronics')

  const { manager: otherManager } = createManager(t, { publicKey: keys.publicKey })
  const otherInstall = otherManager.initialize({ setupRequired: true })
  assert.throws(() => otherManager.installLicense(license), /different ABBAH SHOP installation/)
  assert.equal(otherInstall.status, 'trial_available')
})

test('rejects invalid signatures and prevents trial reset by reinitializing existing state', (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
  const { manager, statePath, publicKeyPath, safeStorage, now } = createManager(t, { publicKey: publicKeyPem })
  const initial = manager.initialize({ setupRequired: true })
  const license = makeLicense(privateKey, initial.installationId)
  license.payload.merchantName = 'Forged Merchant'
  assert.throws(() => manager.installLicense(license), /signature is invalid/)

  const startedTrial = manager.startTrial()
  const reopened = new OfflineLicenseManager({ statePath, publicKeyPath, safeStorage, now })
  const reopenedStatus = reopened.initialize({ setupRequired: true })
  assert.equal(reopenedStatus.status, 'trial_active')
  assert.equal(reopenedStatus.trialStartedAt, startedTrial.trialStartedAt)
  assert.equal(reopened.startTrial().trialStartedAt, startedTrial.trialStartedAt)
})

test('opens in stable read-only recovery mode when secure storage or saved state is unavailable', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-license-unavailable-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const safeStorage = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' }
  const manager = new OfflineLicenseManager({
    statePath: path.join(directory, 'license-state.enc'),
    publicKeyPath: path.join(directory, 'public.pem'),
    safeStorage,
  })
  const unavailableStatus = manager.initialize({ setupRequired: true })
  assert.equal(unavailableStatus.status, 'invalid_license')
  assert.equal(unavailableStatus.recoveryRequired, true)
  assert.throws(() => manager.assertWritable(), /read-only/)

  const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' })
  const { manager: brokenManager, statePath, publicKeyPath, safeStorage: workingStorage, now } = createManager(t, { publicKey })
  brokenManager.initialize({ setupRequired: true })
  fs.writeFileSync(statePath, Buffer.from('not encrypted state'))
  const reopened = new OfflineLicenseManager({
    statePath,
    publicKeyPath,
    safeStorage: workingStorage,
    now,
  })
  const recoveryStatus = reopened.initialize({ setupRequired: true })
  assert.equal(recoveryStatus.status, 'invalid_license')
  assert.equal(recoveryStatus.recoveryRequired, true)
  assert.throws(() => reopened.assertWritable(), /read-only/)

  const reopenedAgain = new OfflineLicenseManager({ statePath, publicKeyPath, safeStorage: workingStorage, now })
  assert.equal(reopenedAgain.initialize({ setupRequired: true }).installationId, recoveryStatus.installationId)
  const license = makeLicense(keys.privateKey, recoveryStatus.installationId)
  assert.equal(reopenedAgain.installLicense(license).status, 'licensed')
  assert.equal(reopenedAgain.getStatus().recoveryRequired, false)

  const afterActivation = new OfflineLicenseManager({ statePath, publicKeyPath, safeStorage: workingStorage, now })
  assert.equal(afterActivation.initialize({ setupRequired: true }).status, 'licensed')
})

test('marks business mutations as license-gated while preserving recovery and backup access', () => {
  for (const channel of [
    'setup-owner',
    'add-product',
    'complete-pos-sale',
    'initiate-mpesa-stk',
    'save-customer',
    'create-repair-job',
    'create-service-job',
    'create-quick-service',
    'record-job-payment',
    'receive-purchase',
    'restore-backup',
  ]) assert.equal(BUSINESS_WRITE_CHANNELS.has(channel), true, `${channel} must require an active trial or license`)

  for (const channel of [
    'get-products',
    'get-financial-report',
    'get-repair-service-report',
    'save-repair-service-report-pdf',
    'create-backup',
    'import-offline-license',
    'reset-owner-password-locally',
    'reset-account-password-with-recovery-key',
    'reset-staff-password',
  ]) assert.equal(BUSINESS_WRITE_CHANNELS.has(channel), false, `${channel} must remain available in read-only/recovery mode`)
})

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const test = require('node:test')
const { createLifetimeLicense } = require('../electron/offline-license-issuer.cjs')

function keyPair(passphrase = 'admin-passphrase-for-tests') {
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
  })
  return { ...pair, passphrase }
}

const installationId = '1bc4426b-655f-410b-b373-a7d045b49ac9'

test('creates a signed lifetime license bound to the client installation and matching public key', () => {
  const keys = keyPair()
  const license = createLifetimeLicense({
    installationId,
    merchantName: '  Test Electronics  ',
    privateKeyPem: keys.privateKey,
    publicKeyPem: keys.publicKey,
    passphrase: keys.passphrase,
    paymentReceived: true,
    paymentAmountKes: 10000,
    now: Date.parse('2026-12-22T00:00:00.000Z'),
  })

  assert.equal(license.payload.installationId, installationId)
  assert.equal(license.payload.productId, 'abbah-shop')
  assert.equal(license.payload.merchantName, 'Test Electronics')
  assert.equal(license.payload.licenseType, 'lifetime')
  assert.equal(license.payload.issuedAt, '2026-12-22T00:00:00.000Z')
  assert.equal(crypto.verify(
    'sha256',
    Buffer.from(JSON.stringify(license.payload), 'utf8'),
    keys.publicKey,
    Buffer.from(license.signature, 'base64'),
  ), true)
})

test('rejects invalid client identifiers, wrong passphrases, and mismatched signing keys', () => {
  const keys = keyPair()
  const otherKeys = keyPair()
  const input = {
    installationId,
    merchantName: 'Test Electronics',
    privateKeyPem: keys.privateKey,
    publicKeyPem: keys.publicKey,
    passphrase: keys.passphrase,
    paymentReceived: true,
    paymentAmountKes: 10000,
  }

  assert.throws(() => createLifetimeLicense({ ...input, paymentReceived: false }), /Confirm receipt of KES 10,000/)
  assert.throws(() => createLifetimeLicense({ ...input, paymentReceived: undefined }), /Confirm receipt of KES 10,000/)
  assert.throws(() => createLifetimeLicense({ ...input, paymentAmountKes: 9999 }), /must be KES 10,000/)
  assert.throws(() => createLifetimeLicense({ ...input, paymentAmountKes: undefined }), /must be KES 10,000/)
  assert.throws(() => createLifetimeLicense({ ...input, installationId: 'not-an-id' }), /installation ID/)
  assert.throws(() => createLifetimeLicense({ ...input, passphrase: 'wrong-passphrase' }), /passphrase is incorrect/)
  assert.throws(() => createLifetimeLicense({ ...input, publicKeyPem: otherKeys.publicKey }), /does not match/)
})

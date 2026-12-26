const crypto = require('node:crypto')
const { PRODUCT_ID } = require('./offline-license.cjs')

const LIFETIME_LICENSE_PRICE_KES = 10000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function assertPaymentReceived(paymentReceived, paymentAmountKes) {
  if (paymentReceived !== true) {
    throw new Error(`Confirm receipt of KES ${LIFETIME_LICENSE_PRICE_KES.toLocaleString('en-KE')} before issuing a license.`)
  }
  if (paymentAmountKes !== LIFETIME_LICENSE_PRICE_KES) {
    throw new Error(`Lifetime license payment must be KES ${LIFETIME_LICENSE_PRICE_KES.toLocaleString('en-KE')}.`)
  }
}

function createLifetimeLicense({ installationId, merchantName, privateKeyPem, publicKeyPem, passphrase, paymentReceived, paymentAmountKes, now = Date.now() }) {
  assertPaymentReceived(paymentReceived, paymentAmountKes)
  const normalizedMerchantName = typeof merchantName === 'string' ? merchantName.trim() : ''
  if (!UUID_PATTERN.test(installationId || '')) {
    throw new Error('Enter the client installation ID exactly as shown in their app.')
  }
  if (!normalizedMerchantName || normalizedMerchantName.length > 120) {
    throw new Error('Enter a merchant name between 1 and 120 characters.')
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Enter the signing-key passphrase.')
  }
  if (typeof privateKeyPem !== 'string' || typeof publicKeyPem !== 'string') {
    throw new Error('The admin signing key pair is not available on this computer.')
  }

  let privateKey
  try {
    privateKey = crypto.createPrivateKey({ key: privateKeyPem, passphrase })
  } catch {
    throw new Error('The signing-key passphrase is incorrect or the private key is damaged.')
  }

  const derivedPublicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  let configuredPublicKey
  try {
    configuredPublicKey = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })
  } catch {
    throw new Error('The app verification key is invalid.')
  }
  if (!derivedPublicKey.equals(configuredPublicKey)) {
    throw new Error('The admin signing key does not match the verification key used by ABBAH SHOP.')
  }

  const payload = {
    schemaVersion: 1,
    productId: PRODUCT_ID,
    licenseId: crypto.randomUUID(),
    installationId,
    merchantName: normalizedMerchantName,
    licenseType: 'lifetime',
    updatesPolicy: 'minor',
    issuedAt: new Date(now).toISOString(),
  }
  const signature = crypto.sign('sha256', Buffer.from(JSON.stringify(payload), 'utf8'), privateKey).toString('base64')
  return { payload, signature }
}

module.exports = { LIFETIME_LICENSE_PRICE_KES, assertPaymentReceived, createLifetimeLicense }

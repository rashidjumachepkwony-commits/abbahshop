const crypto = require('node:crypto')

const ONLINE_LICENSE_API_URL = 'https://abbah-shop-online.rashidjumachepkwony.workers.dev'
const ACTIVATION_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ACTIVATION_CODE_LENGTH = 16
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function createOnlineActivationCode() {
  const code = Array.from({ length: ACTIVATION_CODE_LENGTH }, () =>
    ACTIVATION_CODE_ALPHABET[crypto.randomInt(ACTIVATION_CODE_ALPHABET.length)],
  ).join('')
  return code.match(/.{1,4}/g).join('-')
}

function normalizeOnlineActivationCode(value) {
  if (typeof value !== 'string') throw new Error('Enter the one-time activation code.')
  const normalized = value.replace(/[\s-]/g, '').toUpperCase()
  if (!new RegExp(`^[${ACTIVATION_CODE_ALPHABET}]{${ACTIVATION_CODE_LENGTH}}$`).test(normalized)) {
    throw new Error('The one-time activation code is not valid.')
  }
  return normalized
}

function hashOnlineActivationCode(value) {
  return crypto.createHash('sha256').update(normalizeOnlineActivationCode(value)).digest('hex')
}

async function postJson(url, requestBody) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`Could not connect to ABBAH SHOP online services: ${error instanceof Error ? error.message : String(error)}`)
  }
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(body && typeof body.error === 'string'
      ? body.error
      : `ABBAH SHOP online services returned HTTP ${response.status}.`)
  }
  if (!body || typeof body !== 'object') throw new Error('ABBAH SHOP online services returned an invalid response.')
  return body
}

async function registerOnlineLicense(activationCode, license) {
  const result = await postJson(`${ONLINE_LICENSE_API_URL}/api/licenses/issue-onboard`, { activationCode, license })
  if (typeof result.expiresAt !== 'string'
    || !Number.isFinite(Date.parse(result.expiresAt))
    || typeof result.businessCode !== 'string'
    || typeof result.businessName !== 'string'
    || typeof result.desktopSetupCode !== 'string'
    || result.desktopSetupCode.length < 24
    || typeof result.setupCodeExpiresAt !== 'string'
    || !Number.isFinite(Date.parse(result.setupCodeExpiresAt))) {
    throw new Error('The online service did not return valid activation and cloud setup details.')
  }
  return result
}

async function redeemOnlineLicense(activationCode, installationId) {
  if (typeof installationId !== 'string' || !UUID_PATTERN.test(installationId)) {
    throw new Error('This installation does not have a valid license installation ID.')
  }
  const result = await postJson(`${ONLINE_LICENSE_API_URL}/api/licenses/activate`, { activationCode, installationId })
  if (!result.license || typeof result.license !== 'object') {
    throw new Error('The online service did not return a signed ABBAH SHOP license.')
  }
  return result.license
}

async function pairCloudTenant(apiBaseUrl, setupCode) {
  if (typeof apiBaseUrl !== 'string' || !apiBaseUrl.trim()) throw new Error('Enter the cloud service URL.')
  let baseUrl
  try {
    baseUrl = new URL(apiBaseUrl.trim()).toString().replace(/\/+$/, '')
  } catch {
    throw new Error('Enter a valid cloud service URL.')
  }
  const result = await postJson(`${baseUrl}/api/tenants/pair`, { setupCode })
  if (typeof result.tenantId !== 'string'
    || !UUID_PATTERN.test(result.tenantId)
    || typeof result.token !== 'string'
    || result.token.length < 32
    || typeof result.businessCode !== 'string'
    || typeof result.businessName !== 'string') {
    throw new Error('The cloud service did not return valid business pairing details.')
  }
  return result
}

module.exports = {
  ACTIVATION_CODE_LENGTH,
  ONLINE_LICENSE_API_URL,
  createOnlineActivationCode,
  hashOnlineActivationCode,
  normalizeOnlineActivationCode,
  pairCloudTenant,
  redeemOnlineLicense,
  registerOnlineLicense,
}

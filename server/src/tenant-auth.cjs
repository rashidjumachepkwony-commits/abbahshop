const crypto = require('node:crypto')

const BUSINESS_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,31}$/
const PAIRING_CODE_TTL_MS = 24 * 60 * 60 * 1000

function normalizeBusinessCode(value) {
  if (typeof value !== 'string') throw new Error('Enter the business code.')
  const businessCode = value.trim().toUpperCase()
  if (!BUSINESS_CODE_PATTERN.test(businessCode)) {
    throw new Error('The business code must be 3 to 32 letters, numbers, or hyphens.')
  }
  return businessCode
}

function hashTenantSecret(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function createTenantPairingCode(now = Date.now()) {
  const code = crypto.randomBytes(24).toString('base64url')
  return { code, codeHash: hashTenantSecret(code), expiresAt: new Date(now + PAIRING_CODE_TTL_MS).toISOString() }
}

function createTenantSyncToken() {
  const token = crypto.randomBytes(32).toString('base64url')
  return { token, tokenHash: hashTenantSecret(token) }
}

function createBusinessCode(name, suffix = crypto.randomBytes(3).toString('hex')) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('A business name is required.')
  const slug = name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const prefix = slug.slice(0, 24).replace(/-+$/g, '') || 'BUSINESS'
  return normalizeBusinessCode(`${prefix}-${suffix.toUpperCase()}`)
}

module.exports = {
  createBusinessCode,
  createTenantPairingCode,
  createTenantSyncToken,
  hashTenantSecret,
  normalizeBusinessCode,
}

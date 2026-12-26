const crypto = require('node:crypto')

const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const ACTIVATION_TTL_MS = 15 * 60 * 1000
const OWNER_PASSWORD_KDF_ITERATIONS = 310000
const OWNER_PASSWORD_SALT_BYTES = 16
const OWNER_PASSWORD_VERIFIER_BYTES = 32

function decodeBase64Url(value, expectedBytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length !== expectedBytes || decoded.toString('base64url') !== value) return null
  return decoded
}

function getOwnerPasswordChallenge(encodedHash) {
  if (typeof encodedHash !== 'string') return null
  const [algorithm, digest, iterationsValue, salt, proof, extra] = encodedHash.split('$')
  const iterations = Number(iterationsValue)
  if (algorithm !== 'pbkdf2' || digest !== 'sha256' || extra !== undefined
    || iterations !== OWNER_PASSWORD_KDF_ITERATIONS
    || !decodeBase64Url(salt, OWNER_PASSWORD_SALT_BYTES)
    || !/^[a-f0-9]{64}$/i.test(proof || '')) return null
  return { algorithm: 'pbkdf2-sha256', iterations, salt }
}

function isValidOwnerPasswordVerifier(verifier, salt, iterations = OWNER_PASSWORD_KDF_ITERATIONS) {
  return iterations === OWNER_PASSWORD_KDF_ITERATIONS
    && Boolean(decodeBase64Url(salt, OWNER_PASSWORD_SALT_BYTES))
    && Boolean(decodeBase64Url(verifier, OWNER_PASSWORD_VERIFIER_BYTES))
}

function hashOwnerPasswordVerifier(verifier, salt, secret, iterations = OWNER_PASSWORD_KDF_ITERATIONS) {
  if (!isValidOwnerPasswordVerifier(verifier, salt, iterations)) {
    throw new Error('Owner password verifier is invalid.')
  }
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Owner dashboard session secret is not configured securely.')
  }
  const proof = crypto.createHmac('sha256', secret).update(verifier).digest('hex')
  return `pbkdf2$sha256$${iterations}$${salt}$${proof}`
}

function verifyOwnerPasswordVerifier(verifier, encodedHash, secret) {
  const challenge = getOwnerPasswordChallenge(encodedHash)
  if (!challenge || !isValidOwnerPasswordVerifier(verifier, challenge.salt, challenge.iterations)
    || typeof secret !== 'string' || secret.length < 32) return false
  const expectedHex = encodedHash.split('$')[4]
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = crypto.createHmac('sha256', secret).update(verifier).digest()
  return crypto.timingSafeEqual(actual, expected)
}

function hashOwnerPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  if (typeof password !== 'string' || password.length < 14 || password.length > 256) {
    throw new Error('Owner dashboard password must be between 14 and 256 characters.')
  }
  const hash = crypto.scryptSync(password, salt, 64).toString('hex')
  return `scrypt$${salt}$${hash}`
}

function verifyOwnerPassword(password, encodedHash) {
  if (typeof password !== 'string' || password.length < 14 || password.length > 256
    || typeof encodedHash !== 'string') return false
  const [algorithm, salt, expectedHex] = encodedHash.split('$')
  if (algorithm !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(salt || '')
    || !/^[a-f0-9]{128}$/i.test(expectedHex || '')) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = crypto.scryptSync(password, salt, expected.length)
  return crypto.timingSafeEqual(actual, expected)
}

function hashOwnerActivationCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex')
}

function createOwnerActivationCode(now = Date.now()) {
  const code = crypto.randomBytes(24).toString('base64url')
  return {
    code,
    codeHash: hashOwnerActivationCode(code),
    expiresAt: new Date(now + ACTIVATION_TTL_MS).toISOString(),
  }
}

function createOwnerSession(secret, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Owner dashboard session secret is not configured securely.')
  }
  const payload = Buffer.from(JSON.stringify({ expiresAt: now + SESSION_TTL_MS })).toString('base64url')
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

function createTenantOwnerSession(secret, tenantId, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('Owner dashboard session secret is not configured securely.')
  }
  if (typeof tenantId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw new Error('A valid business tenant is required for this owner session.')
  }
  const payload = Buffer.from(JSON.stringify({ expiresAt: now + SESSION_TTL_MS, tenantId })).toString('base64url')
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

function verifyOwnerSession(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || typeof secret !== 'string' || secret.length < 32) return false
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra) return false
  const expected = crypto.createHmac('sha256', secret).update(payload).digest()
  let actual
  try {
    actual = Buffer.from(signature, 'base64url')
  } catch {
    return false
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return Number.isSafeInteger(session.expiresAt) && session.expiresAt > now
  } catch {
    return false
  }
}

function verifyTenantOwnerSession(token, secret, tenantId, now = Date.now()) {
  if (typeof token !== 'string' || typeof secret !== 'string' || secret.length < 32
    || typeof tenantId !== 'string') return false
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra) return false
  const expected = crypto.createHmac('sha256', secret).update(payload).digest()
  let actual
  try {
    actual = Buffer.from(signature, 'base64url')
  } catch {
    return false
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return Number.isSafeInteger(session.expiresAt)
      && session.expiresAt > now
      && session.tenantId === tenantId
  } catch {
    return false
  }
}

module.exports = {
  createOwnerActivationCode,
  createOwnerSession,
  createTenantOwnerSession,
  getOwnerPasswordChallenge,
  hashOwnerPasswordVerifier,
  hashOwnerActivationCode,
  hashOwnerPassword,
  isValidOwnerPasswordVerifier,
  OWNER_PASSWORD_KDF_ITERATIONS,
  verifyOwnerPassword,
  verifyOwnerPasswordVerifier,
  verifyOwnerSession,
  verifyTenantOwnerSession,
}

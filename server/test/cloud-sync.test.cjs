const test = require('node:test')
const assert = require('node:assert/strict')
const {
  normalizeChangeEvents,
  normalizeSnapshotItems,
} = require('../src/cloud-sync.cjs')
const {
  createOwnerActivationCode,
  createOwnerSession,
  getOwnerPasswordChallenge,
  hashOwnerPasswordVerifier,
  hashOwnerActivationCode,
  hashOwnerPassword,
  OWNER_PASSWORD_KDF_ITERATIONS,
  verifyOwnerPassword,
  verifyOwnerPasswordVerifier,
  verifyOwnerSession,
} = require('../src/owner-auth.cjs')
const crypto = require('node:crypto')

test('owner admin activation codes are hashed and expire after fifteen minutes', () => {
  const activation = createOwnerActivationCode(1_000)
  assert.match(activation.code, /^[A-Za-z0-9_-]{32}$/)
  assert.equal(activation.codeHash, hashOwnerActivationCode(activation.code))
  assert.notEqual(activation.codeHash, activation.code)
  assert.equal(activation.expiresAt, new Date(1_000 + 15 * 60 * 1000).toISOString())
})

test('owner dashboard passwords use scrypt and reject short or incorrect passwords', () => {
  assert.throws(() => hashOwnerPassword('too-short'), /between 14 and 256/)
  const hash = hashOwnerPassword('correct owner password')
  assert.equal(verifyOwnerPassword('correct owner password', hash), true)
  assert.equal(verifyOwnerPassword('incorrect owner password', hash), false)
  assert.equal(verifyOwnerPassword('short', hash), false)
})

test('owner dashboard PBKDF2 verifiers are challenged and pepper-verified', () => {
  const secret = 'a-private-session-signing-secret-that-is-long-enough'
  const salt = crypto.randomBytes(16).toString('base64url')
  const verifier = crypto.pbkdf2Sync(
    'correct owner password',
    Buffer.from(salt, 'base64url'),
    OWNER_PASSWORD_KDF_ITERATIONS,
    32,
    'sha256',
  ).toString('base64url')
  const encodedHash = hashOwnerPasswordVerifier(verifier, salt, secret)
  assert.deepEqual(getOwnerPasswordChallenge(encodedHash), {
    algorithm: 'pbkdf2-sha256',
    iterations: OWNER_PASSWORD_KDF_ITERATIONS,
    salt,
  })
  assert.equal(verifyOwnerPasswordVerifier(verifier, encodedHash, secret), true)
  assert.equal(verifyOwnerPasswordVerifier('wrong-verifier', encodedHash, secret), false)
  assert.equal(verifyOwnerPasswordVerifier(verifier, encodedHash, 'wrong-session-secret-that-is-long-enough'), false)
  assert.throws(() => hashOwnerPasswordVerifier(verifier, salt, 'short'), /not configured securely/)
})

test('owner sessions are signed, expire, and reject tampering', () => {
  const secret = 'a-private-session-signing-secret-that-is-long-enough'
  const token = createOwnerSession(secret, 1_000)
  assert.equal(verifyOwnerSession(token, secret, 1_001), true)
  assert.equal(verifyOwnerSession(token, secret, 1_000 + 12 * 60 * 60 * 1000), false)
  assert.equal(verifyOwnerSession(`${token}x`, secret, 1_001), false)
  assert.equal(verifyOwnerSession(token, 'wrong-session-secret-that-is-long-enough', 1_001), false)
})

test('snapshot batches accept business rows and reject credential-bearing rows', () => {
  assert.deepEqual(normalizeSnapshotItems([{
    tableName: 'customers',
    recordId: '["customer-1"]',
    record: { id: 'customer-1', name: 'Test customer', phone: '254700000000' },
  }])[0].record.name, 'Test customer')
  assert.throws(() => normalizeSnapshotItems([{
    tableName: 'users',
    recordId: '["owner-1"]',
    record: { id: 'owner-1', password_hash: 'must-not-sync' },
  }]), /restricted field/)
  assert.throws(() => normalizeSnapshotItems([{
    tableName: 'users',
    recordId: '["owner-1"]',
    record: { id: 'owner-1', profile: { api_token: 'must-not-sync' } },
  }]), /restricted field/)
  assert.throws(() => normalizeSnapshotItems([{
    tableName: 'users; DROP TABLE users',
    recordId: 'owner-1',
    record: { id: 'owner-1' },
  }]), /table name is invalid/)
})

test('incremental changes validate event identity, operation, and payload', () => {
  const change = normalizeChangeEvents([{
    id: 'event-1',
    operation: 'upsert',
    createdAt: '2026-12-23T09:00:00.000Z',
    payload: JSON.stringify({
      tableName: 'products',
      recordId: '["product-1"]',
      record: { id: 'product-1', name: 'Phone charger' },
    }),
  }])[0]
  assert.equal(change.tableName, 'products')
  assert.equal(change.operation, 'upsert')
  assert.throws(() => normalizeChangeEvents([{
    id: 'event-2',
    operation: 'upsert',
    createdAt: '2026-12-23T09:00:00.000Z',
    payload: { tableName: 'users', recordId: 'owner-1', record: { password_salt: 'never-sync' } },
  }]), /restricted field/)
})

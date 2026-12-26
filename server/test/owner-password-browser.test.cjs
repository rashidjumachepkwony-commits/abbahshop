const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const test = require('node:test')

const passwordModule = import('../public/owner-password.mjs')

test('browser password derivation matches PBKDF2-SHA-256 and uses a random base64url salt', async () => {
  const {
    OWNER_PASSWORD_KDF_ITERATIONS,
    createOwnerPasswordSalt,
    deriveOwnerPasswordVerifier,
  } = await passwordModule
  const salt = createOwnerPasswordSalt()
  const password = 'correct owner password'
  const actual = await deriveOwnerPasswordVerifier(password, salt)
  const expected = crypto.pbkdf2Sync(
    password,
    Buffer.from(salt, 'base64url'),
    OWNER_PASSWORD_KDF_ITERATIONS,
    32,
    'sha256',
  ).toString('base64url')

  assert.match(salt, /^[A-Za-z0-9_-]{22}$/)
  assert.equal(OWNER_PASSWORD_KDF_ITERATIONS, 310000)
  assert.equal(actual, expected)
})

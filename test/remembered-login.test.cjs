const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createRememberedLoginStore } = require('../electron/remembered-login.cjs')

function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`encrypted:${Buffer.from(value).toString('base64')}`),
    decryptString: (value) => {
      const content = value.toString()
      if (!content.startsWith('encrypted:')) throw new Error('Stored data is not encrypted.')
      return Buffer.from(content.slice('encrypted:'.length), 'base64').toString()
    },
  }
}

test('remembers login details only in encrypted storage and clears them on request', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-remembered-login-'))
  const filename = path.join(directory, 'remembered-login.enc')
  const rememberedLogin = createRememberedLoginStore(filename, fakeSafeStorage())
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

  assert.deepEqual(rememberedLogin.read(), null)
  assert.deepEqual(rememberedLogin.save({ phone: ' 254712345678 ', password: 'private-pass' }), { saved: true })
  const encryptedFile = fs.readFileSync(filename, 'utf8')
  assert.equal(encryptedFile.includes('private-pass'), false)
  assert.equal(encryptedFile.includes('254712345678'), false)
  assert.deepEqual(rememberedLogin.read(), { phone: '254712345678', password: 'private-pass' })
  assert.deepEqual(rememberedLogin.clear(), { cleared: true })
  assert.deepEqual(rememberedLogin.read(), null)
})

test('rejects remembering passwords when secure OS storage is unavailable', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-remembered-login-no-crypto-'))
  const filename = path.join(directory, 'remembered-login.enc')
  const rememberedLogin = createRememberedLoginStore(filename, fakeSafeStorage())
  rememberedLogin.save({ phone: '254712345678', password: 'private-pass' })
  const unavailableStorage = createRememberedLoginStore(filename, fakeSafeStorage(false))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

  assert.throws(() => unavailableStorage.save({ phone: '254712345678', password: 'private-pass' }), /Secure password storage/)
  assert.throws(() => unavailableStorage.read(), /Secure password storage/)
})

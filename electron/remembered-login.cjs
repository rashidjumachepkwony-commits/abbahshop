const fs = require('node:fs')
const path = require('node:path')

function createRememberedLoginStore(filename, safeStorage, fileSystem = fs) {
  function requireEncryption() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure password storage is unavailable on this device.')
    }
  }

  return {
    read() {
      if (!fileSystem.existsSync(filename)) return null
      requireEncryption()
      const saved = JSON.parse(safeStorage.decryptString(fileSystem.readFileSync(filename)))
      if (!saved || typeof saved.phone !== 'string' || typeof saved.password !== 'string') {
        throw new Error('Saved login details are invalid. Clear them and sign in again.')
      }
      return { phone: saved.phone, password: saved.password }
    },
    save(credentials) {
      if (!credentials || typeof credentials.phone !== 'string' || typeof credentials.password !== 'string') {
        throw new Error('Phone number and password are required to remember this login.')
      }
      const phone = credentials.phone.trim()
      if (!phone || credentials.password.length < 6 || credentials.password.length > 256) {
        throw new Error('Enter a valid phone number and password before remembering this login.')
      }
      requireEncryption()
      fileSystem.mkdirSync(path.dirname(filename), { recursive: true })
      const encrypted = safeStorage.encryptString(JSON.stringify({ phone, password: credentials.password }))
      fileSystem.writeFileSync(filename, encrypted, { mode: 0o600 })
      return { saved: true }
    },
    clear() {
      if (fileSystem.existsSync(filename)) fileSystem.unlinkSync(filename)
      return { cleared: true }
    },
  }
}

module.exports = { createRememberedLoginStore }

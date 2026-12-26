const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const test = require('node:test')
const { createLifetimeLicense } = require('../../electron/offline-license-issuer.cjs')
const {
  createOnlineActivationCode,
  hashOnlineActivationCode,
  normalizeOnlineActivationCode,
} = require('../../electron/online-license.cjs')
const { hashTenantSecret } = require('../src/tenant-auth.cjs')
const {
  activateOnlineLicense,
  pairTenant,
  registerOnlineLicenseWithTenant,
} = require('../src/tenant-license-service.cjs')

function createFakePool() {
  const activations = new Map()
  const tenants = new Map()
  const pairingCodes = new Map()
  const credentials = new Map()
  return {
    activations,
    tenants,
    pairingCodes,
    credentials,
    async connect() {
      return {
        async query(sql, values = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rowCount: 0, rows: [] }
          if (sql.includes('FROM online_license_activations a')) {
            const rows = [...activations.values()]
              .filter((record) => record.activation_code_hash === values[0] || record.license_id === values[1])
              .map((record) => {
                const tenant = [...tenants.values()].find((item) => item.license_id === record.license_id)
                return { ...record, ...tenant }
              })
            return { rowCount: rows.length, rows }
          }
          if (sql.includes('INSERT INTO cloud_tenants')) {
            const [tenantId, businessCode, businessName, licenseId] = values
            if ([...tenants.values()].some((tenant) => tenant.business_code === businessCode || tenant.license_id === licenseId)) {
              return { rowCount: 0, rows: [] }
            }
            tenants.set(tenantId, { tenant_id: tenantId, business_code: businessCode, business_name: businessName, license_id: licenseId })
            return { rowCount: 1, rows: [{ tenant_id: tenantId }] }
          }
          if (sql.includes('FROM cloud_tenants WHERE license_id=$1')) {
            const tenant = [...tenants.values()].find((item) => item.license_id === values[0])
            return { rowCount: tenant ? 1 : 0, rows: tenant ? [tenant] : [] }
          }
          if (sql.includes('INSERT INTO online_license_activations')) {
            const [activationCodeHash, licenseId, installationId, licenseDocument, expiresAt] = values
            if (activations.has(activationCodeHash) || [...activations.values()].some((item) => item.license_id === licenseId)) {
              return { rowCount: 0, rows: [] }
            }
            activations.set(activationCodeHash, {
              activation_code_hash: activationCodeHash,
              license_id: licenseId,
              installation_id: installationId,
              license_document: JSON.parse(licenseDocument),
              expires_at: expiresAt,
              redeemed_installation_id: null,
            })
            return { rowCount: 1, rows: [{ license_id: licenseId }] }
          }
          if (sql.includes('FROM tenant_sync_credentials')) {
            const found = [...credentials.values()].some((entry) => entry.tenant_id === values[0] && entry.revoked_at === null)
            return { rowCount: found ? 1 : 0, rows: found ? [{ '?column?': 1 }] : [] }
          }
          if (sql.includes('DELETE FROM tenant_pairing_codes')) {
            pairingCodes.delete(values[0])
            return { rowCount: 1, rows: [] }
          }
          if (sql.includes('INSERT INTO tenant_pairing_codes')) {
            const [codeHash, tenantId, expiresAt] = values
            pairingCodes.set(tenantId, { code_hash: codeHash, tenant_id: tenantId, expires_at: expiresAt })
            return { rowCount: 1, rows: [] }
          }
          if (sql.includes('FROM tenant_pairing_codes p')) {
            const code = [...pairingCodes.values()].find((entry) =>
              entry.code_hash === values[0] && Date.parse(entry.expires_at) > Date.parse(values[1]),
            )
            const tenant = code && tenants.get(code.tenant_id)
            return { rowCount: tenant ? 1 : 0, rows: tenant ? [{ ...code, ...tenant }] : [] }
          }
          if (sql.includes('INSERT INTO tenant_sync_credentials')) {
            const [credentialId, tenantId, tokenHash] = values
            credentials.set(credentialId, { credential_id: credentialId, tenant_id: tenantId, token_hash: tokenHash, revoked_at: null })
            return { rowCount: 1, rows: [] }
          }
          if (sql.includes('FROM online_license_activations WHERE activation_code_hash=$1')) {
            const activation = activations.get(values[0])
            return { rowCount: activation ? 1 : 0, rows: activation ? [activation] : [] }
          }
          if (sql.includes('UPDATE online_license_activations')) {
            const activation = activations.get(values[0])
            if (activation) activation.redeemed_installation_id = values[1]
            return { rowCount: activation ? 1 : 0, rows: [] }
          }
          throw new Error(`Unexpected SQL in test: ${sql}`)
        },
        release() {},
      }
    },
  }
}

function signingKeys() {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const passphrase = 'test-key-passphrase'
  return {
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }),
    passphrase,
  }
}

function signedLicense(keys, installationId, merchantName = 'Sample Electronics') {
  return createLifetimeLicense({
    installationId,
    merchantName,
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    passphrase: keys.passphrase,
    paymentReceived: true,
    paymentAmountKes: 10000,
  })
}

test('online activation codes normalize consistently and are stored as hashes', () => {
  const code = createOnlineActivationCode()
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}$/)
  assert.equal(normalizeOnlineActivationCode(code.toLowerCase().replace(/-/g, ' ')), code.replace(/-/g, ''))
  assert.equal(hashOnlineActivationCode(code), hashOnlineActivationCode(code.toLowerCase()))
  assert.throws(() => hashOnlineActivationCode('invalid'), /not valid/)
})

test('registers ABBAH licenses into isolated businesses, redeems for one installation, and pairs once', async () => {
  const pool = createFakePool()
  const keys = signingKeys()
  const installationId = crypto.randomUUID()
  const license = signedLicense(keys, installationId)
  const activationCode = createOnlineActivationCode()
  const registered = await registerOnlineLicenseWithTenant(
    pool,
    { activationCode, license },
    keys.publicKeyPem,
    Date.parse('2026-01-01T00:00:00.000Z'),
  )

  assert.equal(pool.tenants.size, 1)
  assert.equal(registered.businessName, 'Sample Electronics')
  assert.equal(pool.activations.has(hashOnlineActivationCode(activationCode)), true)
  const tenantId = [...pool.tenants.keys()][0]
  const pairing = pool.pairingCodes.get(tenantId)
  assert.equal(pairing.code_hash, hashTenantSecret(registered.desktopSetupCode))
  assert.equal(pairing.tenant_id, tenantId)
  assert.equal(Date.parse(pairing.expires_at) > Date.parse('2026-01-01T01:00:00.000Z'), true)

  const redeemed = await activateOnlineLicense(pool, { activationCode, installationId }, Date.parse('2026-01-01T01:00:00.000Z'))
  assert.deepEqual(redeemed.license, license)
  await assert.rejects(
    activateOnlineLicense(pool, { activationCode, installationId: crypto.randomUUID() }, Date.parse('2026-01-01T01:00:00.000Z')),
    /different installation/,
  )

  const paired = await pairTenant(pool, registered.desktopSetupCode, Date.parse('2026-01-01T01:00:00.000Z'))
  assert.equal(paired.businessCode, registered.businessCode)
  assert.equal([...pool.credentials.values()][0].token_hash, hashTenantSecret(paired.token))
  assert.notEqual([...pool.credentials.values()][0].token_hash, paired.token)
  await assert.rejects(pairTenant(pool, registered.desktopSetupCode), /invalid or has expired/)
})

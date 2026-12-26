const crypto = require('node:crypto')
const { hashOnlineActivationCode, normalizeOnlineActivationCode } = require('../../electron/online-license.cjs')
const { createBusinessCode, createTenantPairingCode, createTenantSyncToken, hashTenantSecret } = require('./tenant-auth.cjs')

const LICENSE_ACTIVATION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const LICENSE_FIELDS = ['schemaVersion', 'productId', 'licenseId', 'installationId', 'merchantName', 'licenseType', 'updatesPolicy', 'issuedAt']

function validateAbbahLicense(license, publicKeyPem) {
  const payload = license && typeof license === 'object' && !Array.isArray(license) ? license.payload : null
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).sort().join(',') !== [...LICENSE_FIELDS].sort().join(',')
    || payload.schemaVersion !== 1
    || payload.productId !== 'abbah-shop'
    || !INSTALLATION_ID_PATTERN.test(payload.licenseId || '')
    || !INSTALLATION_ID_PATTERN.test(payload.installationId || '')
    || typeof payload.merchantName !== 'string'
    || payload.merchantName.trim().length < 1
    || payload.merchantName.length > 120
    || payload.licenseType !== 'lifetime'
    || payload.updatesPolicy !== 'minor'
    || typeof payload.issuedAt !== 'string'
    || !Number.isFinite(Date.parse(payload.issuedAt))
    || typeof license.signature !== 'string'
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(license.signature)) {
    throw new Error('The signed license is missing required ABBAH SHOP details.')
  }
  let validSignature = false
  try {
    validSignature = crypto.verify(
      'sha256',
      Buffer.from(JSON.stringify(payload), 'utf8'),
      publicKeyPem,
      Buffer.from(license.signature, 'base64'),
    )
  } catch {
    validSignature = false
  }
  if (!validSignature) throw new Error('The signed ABBAH SHOP license signature is invalid.')
  return payload
}

function serviceError(message, status) {
  const error = new Error(message)
  error.status = status
  return error
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function sameLicense(left, right) {
  return stableJson(left) === stableJson(right)
}

function validateLicenseRegistration(input, publicKeyPem) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw serviceError('The signed license and activation code are required.', 400)
  }
  let activationCodeHash
  try {
    activationCodeHash = hashOnlineActivationCode(normalizeOnlineActivationCode(input.activationCode))
  } catch (error) {
    throw serviceError(error.message, 400)
  }
  let payload
  try {
    payload = validateAbbahLicense(input.license, publicKeyPem)
  } catch {
    throw serviceError('The signed ABBAH SHOP license could not be verified.', 400)
  }
  return { activationCodeHash, license: input.license, payload }
}

async function createTenant(client, payload) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const businessCode = createBusinessCode(payload.merchantName)
    const inserted = await client.query(
      `INSERT INTO cloud_tenants (tenant_id,business_code,business_name,license_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING tenant_id`,
      [crypto.randomUUID(), businessCode, payload.merchantName, payload.licenseId],
    )
    if (inserted.rowCount === 1) {
      const tenant = await client.query('SELECT tenant_id,business_code,business_name FROM cloud_tenants WHERE license_id=$1', [payload.licenseId])
      return tenant.rows[0]
    }
  }
  throw serviceError('A unique business cloud space could not be created. Try issuing the activation again.', 503)
}

async function replacePairingCode(client, tenantId, setupCode) {
  await client.query('DELETE FROM tenant_pairing_codes WHERE tenant_id=$1', [tenantId])
  await client.query(
    'INSERT INTO tenant_pairing_codes (code_hash,tenant_id,expires_at) VALUES ($1,$2,$3)',
    [hashTenantSecret(setupCode.code), tenantId, setupCode.expiresAt],
  )
}

async function registerOnlineLicenseWithTenant(pool, input, publicKeyPem, now = Date.now()) {
  const { activationCodeHash, license, payload } = validateLicenseRegistration(input, publicKeyPem)
  const expiresAt = new Date(now + LICENSE_ACTIVATION_TTL_MS).toISOString()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query(
      `SELECT a.activation_code_hash,a.license_id,a.installation_id,a.license_document,a.expires_at,
              t.tenant_id,t.business_code,t.business_name
       FROM online_license_activations a
       LEFT JOIN cloud_tenants t ON t.license_id=a.license_id
       WHERE a.activation_code_hash=$1 OR a.license_id=$2
       FOR UPDATE OF a`,
      [activationCodeHash, payload.licenseId],
    )
    if (existing.rowCount > 0) {
      const row = existing.rows[0]
      if (existing.rowCount !== 1
        || row.activation_code_hash !== activationCodeHash
        || row.license_id !== payload.licenseId
        || row.installation_id !== payload.installationId
        || !sameLicense(row.license_document, license)) {
        throw serviceError('This license or activation code has already been registered.', 409)
      }
      const tenant = row.tenant_id
        ? row
        : await createTenant(client, payload)
      const active = await client.query(
        'SELECT 1 FROM tenant_sync_credentials WHERE tenant_id=$1 AND revoked_at IS NULL LIMIT 1',
        [tenant.tenant_id],
      )
      if (active.rowCount > 0) throw serviceError('This license is already paired with a business desktop.', 409)
      const setupCode = createTenantPairingCode(now)
      await replacePairingCode(client, tenant.tenant_id, setupCode)
      await client.query('COMMIT')
      return {
        licenseId: payload.licenseId,
        expiresAt: new Date(row.expires_at).toISOString(),
        businessCode: tenant.business_code,
        businessName: tenant.business_name,
        desktopSetupCode: setupCode.code,
        setupCodeExpiresAt: setupCode.expiresAt,
      }
    }

    const tenant = await createTenant(client, payload)
    const inserted = await client.query(
      `INSERT INTO online_license_activations
         (activation_code_hash,license_id,installation_id,license_document,expires_at)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING license_id`,
      [activationCodeHash, payload.licenseId, payload.installationId, JSON.stringify(license), expiresAt],
    )
    if (inserted.rowCount !== 1) throw serviceError('This license or activation code has already been registered.', 409)
    const setupCode = createTenantPairingCode(now)
    await replacePairingCode(client, tenant.tenant_id, setupCode)
    await client.query('COMMIT')
    return {
      licenseId: payload.licenseId,
      expiresAt,
      businessCode: tenant.business_code,
      businessName: tenant.business_name,
      desktopSetupCode: setupCode.code,
      setupCodeExpiresAt: setupCode.expiresAt,
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function activateOnlineLicense(pool, input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw serviceError('The activation code and installation ID are required.', 400)
  }
  let activationCodeHash
  try {
    activationCodeHash = hashOnlineActivationCode(input.activationCode)
  } catch (error) {
    throw serviceError(error.message, 400)
  }
  if (typeof input.installationId !== 'string' || !INSTALLATION_ID_PATTERN.test(input.installationId)) {
    throw serviceError('The installation ID is invalid.', 400)
  }
  const installationId = input.installationId.toLowerCase()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await client.query(
      `SELECT installation_id,license_document,expires_at,redeemed_installation_id
       FROM online_license_activations WHERE activation_code_hash=$1 FOR UPDATE`,
      [activationCodeHash],
    )
    const row = result.rows[0]
    if (!row || new Date(row.expires_at).getTime() <= now) {
      throw serviceError('The activation code is invalid or has expired.', 400)
    }
    if (row.installation_id !== installationId) {
      throw serviceError('This activation code belongs to a different installation.', 409)
    }
    if (row.redeemed_installation_id && row.redeemed_installation_id !== installationId) {
      throw serviceError('This activation code has already been used.', 409)
    }
    if (!row.redeemed_installation_id) {
      await client.query(
        `UPDATE online_license_activations SET redeemed_at=NOW(),redeemed_installation_id=$2
         WHERE activation_code_hash=$1`,
        [activationCodeHash, installationId],
      )
    }
    await client.query('COMMIT')
    return { license: row.license_document }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function pairTenant(pool, setupCode, now = Date.now()) {
  if (typeof setupCode !== 'string' || setupCode.length < 24 || setupCode.length > 128) {
    throw serviceError('Enter a valid business cloud setup code.', 400)
  }
  const codeHash = hashTenantSecret(setupCode.trim())
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const pairing = await client.query(
      `SELECT p.tenant_id,p.expires_at,t.business_code,t.business_name
       FROM tenant_pairing_codes p JOIN cloud_tenants t ON t.tenant_id=p.tenant_id
       WHERE p.code_hash=$1 AND p.expires_at > $2 FOR UPDATE OF p`,
      [codeHash, new Date(now).toISOString()],
    )
    const tenant = pairing.rows[0]
    if (!tenant) throw serviceError('The business setup code is invalid or has expired.', 400)
    const active = await client.query(
      'SELECT 1 FROM tenant_sync_credentials WHERE tenant_id=$1 AND revoked_at IS NULL LIMIT 1',
      [tenant.tenant_id],
    )
    if (active.rowCount > 0) throw serviceError('This business is already paired with a desktop.', 409)
    const token = createTenantSyncToken()
    await client.query(
      `INSERT INTO tenant_sync_credentials (credential_id,tenant_id,token_hash)
       VALUES ($1,$2,$3)`,
      [crypto.randomUUID(), tenant.tenant_id, token.tokenHash],
    )
    await client.query('DELETE FROM tenant_pairing_codes WHERE tenant_id=$1', [tenant.tenant_id])
    await client.query('COMMIT')
    return {
      tenantId: tenant.tenant_id,
      businessCode: tenant.business_code,
      businessName: tenant.business_name,
      token: token.token,
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

module.exports = {
  LICENSE_ACTIVATION_TTL_MS,
  activateOnlineLicense,
  pairTenant,
  registerOnlineLicenseWithTenant,
}

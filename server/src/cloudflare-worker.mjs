import crypto from 'node:crypto'
import pg from 'pg'
import ownerAuth from './owner-auth.cjs'
import cloudSync from './cloud-sync.cjs'
import tenantLicense from './tenant-license-service.cjs'
import tenantSchema from './tenant-schema.cjs'
import tenantAuth from './tenant-auth.cjs'

const { Client } = pg
const {
  createOwnerActivationCode,
  createOwnerSession,
  createTenantOwnerSession,
  getOwnerPasswordChallenge,
  hashOwnerActivationCode,
  hashOwnerPasswordVerifier,
  isValidOwnerPasswordVerifier,
  verifyOwnerPasswordVerifier,
  verifyOwnerSession,
  verifyTenantOwnerSession,
} = ownerAuth
const { normalizeChangeEvents, normalizeSnapshotItems } = cloudSync
const { activateOnlineLicense, pairTenant, registerOnlineLicenseWithTenant } = tenantLicense
const { ensureTenantSchema } = tenantSchema
const { normalizeBusinessCode } = tenantAuth

const MAX_BODY_BYTES = 5 * 1024 * 1024
const MAX_RECORDS = 2_000_000
const BUSINESS_LOCK_KEY = 'abbah-shop-business-store'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
}

function jsonResponse(body, status = 200, headers = {}) {
  const responseHeaders = new Headers({
    ...SECURITY_HEADERS,
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  })
  const headerEntries = Array.isArray(headers) ? headers : Object.entries(headers)
  for (const [name, value] of headerEntries) responseHeaders.append(name, value)
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders,
  })
}

function constantTimeEqual(left, right) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) return false
  let difference = 0
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index]
  return difference === 0
}

function normalizeOwnerPhone(value) {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : ''
  return digits.startsWith('0') ? `254${digits.slice(1)}` : digits
}

function getOwnerSessionSecret(passwordHash, configuredSecret) {
  if (!passwordHash || typeof configuredSecret !== 'string' || configuredSecret.length < 32) return null
  return crypto.createHmac('sha256', configuredSecret).update(passwordHash).digest('hex')
}

function getSessionToken(request) {
  const cookie = (request.headers.get('cookie') || '').split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('abbah_owner_session='))
  return cookie ? cookie.slice('abbah_owner_session='.length) : ''
}

function ownerSessionCookie(session, secure) {
  return `abbah_owner_session=${session}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=43200${secure ? '; Secure' : ''}`
}

function clearOwnerSessionCookie(path, secure) {
  return `abbah_owner_session=; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`
}

async function readJsonBody(request) {
  const declaredLength = Number(request.headers.get('content-length') || 0)
  if (declaredLength > MAX_BODY_BYTES) return { error: 'Request body exceeds the allowed size.' }
  const text = await request.text()
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    return { error: 'Request body exceeds the allowed size.' }
  }
  try {
    return { value: text ? JSON.parse(text) : {} }
  } catch {
    return { error: 'Request body must contain valid JSON.' }
  }
}

async function queryOwner(client, tenantId = null) {
  const result = tenantId
    ? await client.query(
      `SELECT payload FROM tenant_cloud_records
       WHERE tenant_id=$1 AND table_name='users' AND payload->>'role'='owner'
       ORDER BY COALESCE(payload->>'created_at','') ASC, record_id ASC LIMIT 1`,
      [tenantId],
    )
    : await client.query(
      `SELECT payload FROM cloud_records
       WHERE table_name='users' AND payload->>'role'='owner'
       ORDER BY COALESCE(payload->>'created_at','') ASC, record_id ASC LIMIT 1`,
    )
  return result.rows[0]?.payload || null
}

async function queryCredential(client, tenantId = null) {
  if (tenantId) {
    const result = await client.query(
      'SELECT password_hash FROM tenant_owner_credentials WHERE tenant_id=$1',
      [tenantId],
    )
    return result.rows[0]?.password_hash || null
  }
  const result = await client.query('SELECT password_hash FROM owner_credentials WHERE id=TRUE')
  return result.rows[0]?.password_hash || null
}

async function resolveOwnerTenant(client, request, body = null) {
  const requestedCode = request.headers.get('x-abbah-business-code')
    || body?.businessCode
    || new URL(request.url).searchParams.get('businessCode')
    || ''
  if (!requestedCode) return { tenantId: null, businessCode: null }
  let businessCode
  try {
    businessCode = normalizeBusinessCode(requestedCode)
  } catch (error) {
    return { error: error.message, status: 400 }
  }
  const result = await client.query(
    'SELECT tenant_id,business_code FROM cloud_tenants WHERE business_code=$1',
    [businessCode],
  )
  if (result.rowCount !== 1) return { error: 'The business code is invalid.', status: 404 }
  return { tenantId: result.rows[0].tenant_id, businessCode: result.rows[0].business_code }
}

function verifyOwnerSessionForTenant(request, sessionSecret, tenantId) {
  const token = getSessionToken(request)
  return tenantId
    ? verifyTenantOwnerSession(token, sessionSecret, tenantId)
    : verifyOwnerSession(token, sessionSecret)
}

async function withClient(env, createClient, callback) {
  const connectionString = env.HYPERDRIVE?.connectionString
  if (typeof connectionString !== 'string' || !connectionString) {
    return jsonResponse({ error: 'The Abbah PostgreSQL Hyperdrive binding is not configured.' }, 503)
  }
  const client = createClient(connectionString)
  try {
    await client.connect()
    return await callback(client)
  } finally {
    await client.end()
  }
}

function requestIsSecure(request, env) {
  return env.NODE_ENV !== 'production' || new URL(request.url).protocol === 'https:'
}

function apiTokenIsValid(request, env) {
  const configuredToken = env.SYNC_API_TOKEN
  if (typeof configuredToken !== 'string' || configuredToken.length < 32) return null
  const authorization = request.headers.get('authorization') || ''
  return constantTimeEqual(authorization, `Bearer ${configuredToken}`)
}

function getLoginAttempt(map, key, now) {
  const attempt = map.get(key)
  return attempt && attempt.expiresAt > now ? attempt : null
}

function recordFailedAttempt(map, key, now) {
  const attempt = getLoginAttempt(map, key, now) || { count: 0, expiresAt: now + 15 * 60 * 1000 }
  attempt.count += 1
  map.set(key, attempt)
  if (map.size > 2000) {
    for (const [storedKey, value] of map) {
      if (value.expiresAt <= now) map.delete(storedKey)
    }
  }
}

async function authenticateTenantSync(request, client) {
  const tenantId = request.headers.get('x-abbah-tenant') || ''
  const authorization = request.headers.get('authorization') || ''
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
  if (!UUID_PATTERN.test(tenantId) || token.length < 32 || token.length > 256) return null
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
  const credential = await client.query(
    `SELECT 1 FROM tenant_sync_credentials
     WHERE tenant_id=$1 AND token_hash=$2 AND revoked_at IS NULL`,
    [tenantId.toLowerCase(), tokenHash],
  )
  return credential.rowCount === 1 ? tenantId.toLowerCase() : null
}

async function handleTenantSyncRoute(request, client, path, tenantId) {
  if (path === '/api/tenant-sync/status' && request.method === 'GET') {
    const [records, events, lastSync] = await Promise.all([
      client.query('SELECT COUNT(*)::integer AS count FROM tenant_cloud_records WHERE tenant_id=$1', [tenantId]),
      client.query('SELECT COUNT(*)::integer AS count FROM tenant_cloud_change_events WHERE tenant_id=$1', [tenantId]),
      client.query(
        `SELECT completed_at FROM tenant_cloud_sync_runs
         WHERE tenant_id=$1 AND status='completed' ORDER BY completed_at DESC LIMIT 1`,
        [tenantId],
      ),
    ])
    return jsonResponse({
      ready: true,
      records: records.rows[0].count,
      changes: events.rows[0].count,
      lastSyncedAt: lastSync.rows[0]?.completed_at || null,
    })
  }

  if (path === '/api/tenant-sync/snapshots' && request.method === 'POST') {
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)
    const expectedRecords = body.value?.expectedRecords
    if (!Number.isSafeInteger(expectedRecords) || expectedRecords < 0 || expectedRecords > MAX_RECORDS) {
      return jsonResponse({ error: 'Expected record count is invalid.' }, 400)
    }
    const runId = crypto.randomUUID()
    await client.query(
      `INSERT INTO tenant_cloud_sync_runs (tenant_id,run_id,status,expected_records)
       VALUES ($1,$2,'uploading',$3)`,
      [tenantId, runId, expectedRecords],
    )
    return jsonResponse({ runId }, 201)
  }

  const snapshotMatch = path.match(/^\/api\/tenant-sync\/snapshots\/([^/]+)\/(batch|complete|cancel)$/)
  if (snapshotMatch) {
    const [, runId, action] = snapshotMatch
    if (!UUID_PATTERN.test(runId)) return jsonResponse({ error: 'Snapshot identifier is invalid.' }, 400)
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)

    if (action === 'batch' && request.method === 'POST') {
      let items
      try {
        items = normalizeSnapshotItems(body.value?.items)
      } catch (error) {
        return jsonResponse({ error: error.message }, 400)
      }
      const run = await client.query(
        `SELECT status,expected_records FROM tenant_cloud_sync_runs
         WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId],
      )
      if (run.rowCount === 0) return jsonResponse({ error: 'Cloud sync snapshot was not found.' }, 404)
      if (run.rows[0].status !== 'uploading') {
        return jsonResponse({ error: 'Cloud sync snapshot is not accepting records.' }, 409)
      }
      await client.query('BEGIN')
      try {
        for (const item of items) {
          await client.query(
            `INSERT INTO tenant_cloud_sync_stage (tenant_id,run_id,table_name,record_id,payload)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (tenant_id,run_id,table_name,record_id) DO UPDATE SET payload=EXCLUDED.payload`,
            [tenantId, runId, item.tableName, item.recordId, item.record],
          )
        }
        const count = await client.query(
          'SELECT COUNT(*)::integer AS count FROM tenant_cloud_sync_stage WHERE tenant_id=$1 AND run_id=$2',
          [tenantId, runId],
        )
        if (count.rows[0].count > run.rows[0].expected_records) {
          await client.query('ROLLBACK')
          return jsonResponse({ error: 'Snapshot contains more records than declared.' }, 400)
        }
        await client.query('COMMIT')
        return jsonResponse({ receivedRecords: count.rows[0].count })
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }

    if (action === 'complete' && request.method === 'POST') {
      await client.query('BEGIN')
      try {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`abbah-shop-tenant:${tenantId}`])
        const run = await client.query(
          `SELECT status,expected_records FROM tenant_cloud_sync_runs
           WHERE tenant_id=$1 AND run_id=$2 FOR UPDATE`,
          [tenantId, runId],
        )
        if (run.rowCount === 0 || run.rows[0].status !== 'uploading') {
          await client.query('ROLLBACK')
          return jsonResponse({ error: 'Cloud sync snapshot is missing or is no longer active.' }, 409)
        }
        const count = await client.query(
          'SELECT COUNT(*)::integer AS count FROM tenant_cloud_sync_stage WHERE tenant_id=$1 AND run_id=$2',
          [tenantId, runId],
        )
        if (count.rows[0].count !== run.rows[0].expected_records) {
          await client.query('ROLLBACK')
          return jsonResponse({ error: 'Snapshot is incomplete; cloud records were not replaced.' }, 409)
        }
        await client.query('DELETE FROM tenant_cloud_records WHERE tenant_id=$1', [tenantId])
        await client.query(
          `INSERT INTO tenant_cloud_records (tenant_id,table_name,record_id,payload)
           SELECT tenant_id,table_name,record_id,payload FROM tenant_cloud_sync_stage
           WHERE tenant_id=$1 AND run_id=$2`,
          [tenantId, runId],
        )
        await client.query(
          'DELETE FROM tenant_cloud_sync_stage WHERE tenant_id=$1 AND run_id=$2',
          [tenantId, runId],
        )
        await client.query(
          `UPDATE tenant_cloud_sync_runs SET status='completed',completed_at=NOW()
           WHERE tenant_id=$1 AND run_id=$2`,
          [tenantId, runId],
        )
        await client.query('COMMIT')
        return jsonResponse({ completed: true, recordCount: count.rows[0].count })
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }

    if (action === 'cancel' && request.method === 'POST') {
      await client.query('BEGIN')
      try {
        await client.query(
          `UPDATE tenant_cloud_sync_runs SET status='failed'
           WHERE tenant_id=$1 AND run_id=$2 AND status='uploading'`,
          [tenantId, runId],
        )
        await client.query(
          'DELETE FROM tenant_cloud_sync_stage WHERE tenant_id=$1 AND run_id=$2',
          [tenantId, runId],
        )
        await client.query('COMMIT')
        return jsonResponse({ cancelled: true })
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
  }

  if (path === '/api/tenant-sync/changes' && request.method === 'POST') {
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)
    let changes
    try {
      changes = normalizeChangeEvents(body.value?.changes)
    } catch (error) {
      return jsonResponse({ error: error.message }, 400)
    }
    await client.query('BEGIN')
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`abbah-shop-tenant:${tenantId}`])
      for (const change of changes) {
        const payload = {
          tableName: change.tableName,
          recordId: change.recordId,
          ...(change.record ? { record: change.record } : {}),
        }
        const inserted = await client.query(
          `INSERT INTO tenant_cloud_change_events
             (tenant_id,event_id,table_name,record_id,operation,payload,occurred_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (tenant_id,event_id) DO NOTHING RETURNING event_id`,
          [tenantId, change.id, change.tableName, change.recordId, change.operation, payload, change.occurredAt],
        )
        if (inserted.rowCount === 0) continue
        if (change.operation === 'delete') {
          await client.query(
            'DELETE FROM tenant_cloud_records WHERE tenant_id=$1 AND table_name=$2 AND record_id=$3',
            [tenantId, change.tableName, change.recordId],
          )
        } else {
          await client.query(
            `INSERT INTO tenant_cloud_records (tenant_id,table_name,record_id,payload,updated_at)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (tenant_id,table_name,record_id) DO UPDATE
             SET payload=EXCLUDED.payload,updated_at=EXCLUDED.updated_at`,
            [tenantId, change.tableName, change.recordId, change.record, change.occurredAt],
          )
        }
      }
      await client.query('COMMIT')
      return jsonResponse({ accepted: changes.length })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }

  return null
}

async function handleOwnerRoute(request, env, client, path, failedLogins, failedActivations) {
  const secure = new URL(request.url).protocol === 'https:'
  if (env.NODE_ENV === 'production' && !secure) {
    return jsonResponse({ error: 'Owner sign-in requires an HTTPS connection.' }, 400)
  }

  if (path === '/api/owner/login-challenge' && request.method === 'GET') {
    const tenant = await resolveOwnerTenant(client, request)
    if (tenant.error) return jsonResponse({ error: tenant.error }, tenant.status)
    const passwordHash = await queryCredential(client, tenant.tenantId)
    const challenge = getOwnerPasswordChallenge(passwordHash)
    if (challenge) return jsonResponse(challenge)
    if (passwordHash?.startsWith('scrypt$')) {
      return jsonResponse({
        error: 'This owner password must be reset with a new activation code before using the Cloudflare service.',
      }, 409)
    }
    return jsonResponse({ error: 'Owner dashboard credentials are not configured.' }, 503)
  }

  if (path === '/api/owner/login' && request.method === 'POST') {
    if (!requestIsSecure(request, env)) {
      return jsonResponse({ error: 'Owner sign-in requires an HTTPS connection.' }, 400)
    }
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)
    const tenant = await resolveOwnerTenant(client, request, body.value)
    if (tenant.error) return jsonResponse({ error: tenant.error }, tenant.status)
    const passwordHash = await queryCredential(client, tenant.tenantId)
    const sessionSecret = getOwnerSessionSecret(passwordHash, env.OWNER_SESSION_SECRET)
    if (!sessionSecret) {
      return jsonResponse({ error: 'Owner dashboard credentials are not configured.' }, 503)
    }
    const now = Date.now()
    const clientKey = `${tenant.tenantId || 'legacy'}:${request.headers.get('CF-Connecting-IP') || 'unknown'}`
    const attempts = getLoginAttempt(failedLogins, clientKey, now)
    if (attempts && attempts.count >= 10) {
      return jsonResponse({ error: 'Too many sign-in attempts. Try again later.' }, 429)
    }
    if (!verifyOwnerPasswordVerifier(
      body.value?.passwordVerifier,
      passwordHash,
      env.OWNER_SESSION_SECRET,
    )) {
      recordFailedAttempt(failedLogins, clientKey, now)
      return jsonResponse({ error: 'The owner password is incorrect.' }, 401)
    }
    const owner = await queryOwner(client, tenant.tenantId)
    if (!owner) {
      return jsonResponse({ error: 'Cloud business data is not ready for owner sign-in.' }, 409)
    }
    if (normalizeOwnerPhone(body.value?.phone) !== normalizeOwnerPhone(owner.phone)) {
      return jsonResponse({ error: 'The owner phone number is incorrect.' }, 401)
    }
    failedLogins.delete(clientKey)
    const session = tenant.tenantId
      ? createTenantOwnerSession(sessionSecret, tenant.tenantId)
      : createOwnerSession(sessionSecret)
    return jsonResponse({ authenticated: true, user: owner }, 200, {
      'Set-Cookie': ownerSessionCookie(session, secure),
    })
  }

  if (path === '/api/owner/activation-code' && request.method === 'POST') {
    const token = apiTokenIsValid(request, env)
    if (token === null) return jsonResponse({ error: 'Server API token is not configured.' }, 503)
    if (!token) return jsonResponse({ error: 'Unauthorized.' }, 401)
    const owner = await queryOwner(client)
    if (owner?.role !== 'owner' || !owner.phone) {
      return jsonResponse({ error: 'Sync the owner account before creating an activation code.' }, 409)
    }
    const activation = createOwnerActivationCode()
    await client.query(
      `INSERT INTO owner_activation_codes (id,code_hash,expires_at,created_at)
       VALUES (TRUE,$1,$2,NOW())
       ON CONFLICT (id) DO UPDATE SET
         code_hash=EXCLUDED.code_hash,
         expires_at=EXCLUDED.expires_at,
         created_at=NOW()`,
      [activation.codeHash, activation.expiresAt],
    )
    return jsonResponse({ activationCode: activation.code, expiresAt: activation.expiresAt })
  }

  if (path === '/api/owner/activate' && request.method === 'POST') {
    if (!requestIsSecure(request, env)) {
      return jsonResponse({ error: 'Owner activation requires an HTTPS connection.' }, 400)
    }
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)
    const { phone, activationCode, passwordLength, passwordSalt, passwordVerifier } = body.value || {}
    const tenant = await resolveOwnerTenant(client, request, body.value)
    if (tenant.error) return jsonResponse({ error: tenant.error }, tenant.status)
    if (typeof phone !== 'string' || typeof activationCode !== 'string'
      || activationCode.length < 24 || activationCode.length > 128
      || !Number.isInteger(passwordLength) || passwordLength < 14 || passwordLength > 256
      || !isValidOwnerPasswordVerifier(passwordVerifier, passwordSalt)) {
      return jsonResponse({
        error: 'Enter the owner phone, valid activation code, and a password of at least 14 characters.',
      }, 400)
    }
    const now = Date.now()
    const clientKey = `${tenant.tenantId || 'legacy'}:${request.headers.get('CF-Connecting-IP') || 'unknown'}`
    const attempts = getLoginAttempt(failedActivations, clientKey, now)
    if (attempts && attempts.count >= 10) {
      return jsonResponse({ error: 'Too many activation attempts. Try again later.' }, 429)
    }
    const owner = await queryOwner(client, tenant.tenantId)
    if (!owner?.phone || normalizeOwnerPhone(phone) !== normalizeOwnerPhone(owner.phone)) {
      recordFailedAttempt(failedActivations, clientKey, now)
      return jsonResponse({ error: 'The owner phone or activation code is incorrect or expired.' }, 401)
    }

    await client.query('BEGIN')
    try {
      const activation = tenant.tenantId
        ? await client.query(
          'SELECT code_hash FROM tenant_owner_activation_codes WHERE tenant_id=$1 AND expires_at > NOW() FOR UPDATE',
          [tenant.tenantId],
        )
        : await client.query(
          'SELECT code_hash FROM owner_activation_codes WHERE id=TRUE AND expires_at > NOW() FOR UPDATE',
        )
      const submittedCodeHash = hashOwnerActivationCode(activationCode)
      if (activation.rowCount === 0
        || !constantTimeEqual(activation.rows[0].code_hash, submittedCodeHash)) {
        await client.query('ROLLBACK')
        recordFailedAttempt(failedActivations, clientKey, now)
        return jsonResponse({ error: 'The owner phone or activation code is incorrect or expired.' }, 401)
      }
      const passwordHash = hashOwnerPasswordVerifier(
        passwordVerifier,
        passwordSalt,
        env.OWNER_SESSION_SECRET,
      )
      if (tenant.tenantId) {
        await client.query(
          `INSERT INTO tenant_owner_credentials (tenant_id,password_hash,updated_at)
           VALUES ($1,$2,NOW())
           ON CONFLICT (tenant_id) DO UPDATE SET password_hash=EXCLUDED.password_hash,updated_at=NOW()`,
          [tenant.tenantId, passwordHash],
        )
        await client.query('DELETE FROM tenant_owner_activation_codes WHERE tenant_id=$1', [tenant.tenantId])
      } else {
        await client.query(
          `INSERT INTO owner_credentials (id,password_hash,updated_at)
           VALUES (TRUE,$1,NOW())
           ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash,updated_at=NOW()`,
          [passwordHash],
        )
        await client.query('DELETE FROM owner_activation_codes WHERE id=TRUE')
      }
      await client.query('COMMIT')
      failedActivations.delete(clientKey)
      return jsonResponse({ activated: true })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }

  if (path === '/api/owner/session' && request.method === 'GET') {
    const tenant = await resolveOwnerTenant(client, request)
    if (tenant.error) return jsonResponse({ error: tenant.error }, tenant.status)
    const passwordHash = await queryCredential(client, tenant.tenantId)
    const sessionSecret = getOwnerSessionSecret(passwordHash, env.OWNER_SESSION_SECRET)
    if (!sessionSecret || !verifyOwnerSessionForTenant(request, sessionSecret, tenant.tenantId)) {
      return jsonResponse(null)
    }
    const owner = await queryOwner(client, tenant.tenantId)
    if (!owner) return jsonResponse({ error: 'Cloud business data is not ready.' }, 409)
    return jsonResponse(owner)
  }

  if (path === '/api/owner/logout' && request.method === 'POST') {
    const tenant = await resolveOwnerTenant(client, request)
    if (tenant.error) return jsonResponse({ error: tenant.error }, tenant.status)
    const passwordHash = await queryCredential(client, tenant.tenantId)
    const sessionSecret = getOwnerSessionSecret(passwordHash, env.OWNER_SESSION_SECRET)
    if (!sessionSecret || !verifyOwnerSessionForTenant(request, sessionSecret, tenant.tenantId)) {
      return jsonResponse({ error: 'Owner sign-in is required.' }, 401)
    }
    return jsonResponse({ authenticated: false }, 200, [
      ['Set-Cookie', clearOwnerSessionCookie('/api', secure)],
      ['Set-Cookie', clearOwnerSessionCookie('/api/owner', secure)],
    ])
  }

  if (path === '/api/owner/overview' || path === '/api/owner/records' || path === '/api/owner/changes') {
    const tenant = await resolveOwnerTenant(client, request)
    if (tenant.error) return jsonResponse({ error: tenant.error }, tenant.status)
    const passwordHash = await queryCredential(client, tenant.tenantId)
    const sessionSecret = getOwnerSessionSecret(passwordHash, env.OWNER_SESSION_SECRET)
    if (!sessionSecret || !verifyOwnerSessionForTenant(request, sessionSecret, tenant.tenantId)) {
      return jsonResponse({ error: 'Owner sign-in is required.' }, 401)
    }
    if (request.method === 'GET' && path === '/api/owner/overview') {
      const tableName = tenant.tenantId ? 'tenant_cloud_records' : 'cloud_records'
      const eventTable = tenant.tenantId ? 'tenant_cloud_change_events' : 'cloud_change_events'
      const runTable = tenant.tenantId ? 'tenant_cloud_sync_runs' : 'cloud_sync_runs'
      const tenantFilter = tenant.tenantId ? ' WHERE tenant_id=$1' : ''
      const tenantArgs = tenant.tenantId ? [tenant.tenantId] : []
      const salesFilter = tenant.tenantId ? " WHERE tenant_id=$1 AND table_name='sales'" : " WHERE table_name='sales'"
      const auditFilter = tenant.tenantId ? " WHERE tenant_id=$1 AND table_name='audit_log'" : " WHERE table_name='audit_log'"
      const runFilter = tenant.tenantId ? " WHERE tenant_id=$1 AND status='completed'" : " WHERE status='completed'"
      const [countsResult, recentSalesResult, recentAuditResult, recentChangesResult, changeCountResult, lastSyncResult] = await Promise.all([
        client.query(`SELECT table_name, COUNT(*)::integer AS count FROM ${tableName}${tenantFilter} GROUP BY table_name`, tenantArgs),
        client.query(
          `SELECT record_id, payload FROM ${tableName}${salesFilter}
           ORDER BY COALESCE(payload->>'created_at', payload->>'sold_at', '') DESC LIMIT 10`,
          tenantArgs,
        ),
        client.query(
          `SELECT record_id, payload FROM ${tableName}${auditFilter}
           ORDER BY COALESCE(payload->>'created_at', '') DESC LIMIT 20`,
          tenantArgs,
        ),
        client.query(
          `SELECT event_id, table_name, record_id, operation, payload, occurred_at
           FROM ${eventTable}${tenantFilter} ORDER BY occurred_at DESC LIMIT 20`,
          tenantArgs,
        ),
        client.query(`SELECT COUNT(*)::integer AS count FROM ${eventTable}${tenantFilter}`, tenantArgs),
        client.query(
          `SELECT completed_at FROM ${runTable}${runFilter}
           ORDER BY completed_at DESC LIMIT 1`,
          tenantArgs,
        ),
      ])
      const counts = Object.fromEntries(countsResult.rows.map((row) => [row.table_name, row.count]))
      counts.cloud_change_events = changeCountResult.rows[0].count
      return jsonResponse({
        counts,
        recentSales: recentSalesResult.rows.map((row) => ({ id: row.record_id, ...row.payload })),
        recentAudit: recentAuditResult.rows.map((row) => ({ id: row.record_id, ...row.payload })),
        recentChanges: recentChangesResult.rows.map((row) => ({ ...row, ...(row.payload?.record || {}) })),
        lastSyncedAt: lastSyncResult.rows[0]?.completed_at || null,
      })
    }
    if (request.method === 'GET' && path === '/api/owner/records') {
      const url = new URL(request.url)
      const tableName = url.searchParams.get('table')
      const limit = Number(url.searchParams.get('limit') || 50)
      const offset = Number(url.searchParams.get('offset') || 0)
      if (typeof tableName !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(tableName)) {
        return jsonResponse({ error: 'A valid table name is required.' }, 400)
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 100
        || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
        return jsonResponse({ error: 'Record pagination is invalid.' }, 400)
      }
      const recordTable = tenant.tenantId ? 'tenant_cloud_records' : 'cloud_records'
      const recordsTenantWhere = tenant.tenantId ? 'tenant_id=$1 AND table_name=$2' : 'table_name=$1'
      const recordParams = tenant.tenantId
        ? [tenant.tenantId, tableName, limit, offset]
        : [tableName, limit, offset]
      const result = await client.query(
        `SELECT record_id, payload FROM ${recordTable} WHERE ${recordsTenantWhere}
         ORDER BY record_id LIMIT $${tenant.tenantId ? 3 : 2} OFFSET $${tenant.tenantId ? 4 : 3}`,
        recordParams,
      )
      return jsonResponse({
        table: tableName,
        records: result.rows.map((row) => ({ id: row.record_id, ...row.payload })),
      })
    }
    if (request.method === 'GET' && path === '/api/owner/changes') {
      const limit = Number(new URL(request.url).searchParams.get('limit') || 100)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return jsonResponse({ error: 'Activity limit must be between 1 and 200.' }, 400)
      }
      const result = tenant.tenantId
        ? await client.query(
          `SELECT event_id, table_name, record_id, operation, occurred_at
           FROM tenant_cloud_change_events WHERE tenant_id=$1 ORDER BY occurred_at DESC LIMIT $2`,
          [tenant.tenantId, limit],
        )
        : await client.query(
          `SELECT event_id, table_name, record_id, operation, occurred_at
           FROM cloud_change_events ORDER BY occurred_at DESC LIMIT $1`,
          [limit],
        )
      return jsonResponse({ changes: result.rows })
    }
  }

  return null
}

async function handleSyncRoute(request, env, client, path) {
  const token = apiTokenIsValid(request, env)
  if (token === null) return jsonResponse({ error: 'Server API token is not configured.' }, 503)
  if (!token) return jsonResponse({ error: 'Unauthorized.' }, 401)
  if (!requestIsSecure(request, env)) {
    return jsonResponse({ error: 'Cloud sync requires an HTTPS connection.' }, 400)
  }

  if (path === '/api/sync/status' && request.method === 'GET') {
    const [records, events, lastSync] = await Promise.all([
      client.query('SELECT COUNT(*)::integer AS count FROM cloud_records'),
      client.query('SELECT COUNT(*)::integer AS count FROM cloud_change_events'),
      client.query("SELECT completed_at FROM cloud_sync_runs WHERE status='completed' ORDER BY completed_at DESC LIMIT 1"),
    ])
    return jsonResponse({
      ready: true,
      records: records.rows[0].count,
      changes: events.rows[0].count,
      lastSyncedAt: lastSync.rows[0]?.completed_at || null,
    })
  }

  if (path === '/api/sync/snapshots' && request.method === 'POST') {
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)
    const expectedRecords = body.value?.expectedRecords
    if (!Number.isSafeInteger(expectedRecords) || expectedRecords < 0 || expectedRecords > MAX_RECORDS) {
      return jsonResponse({ error: 'Expected record count is invalid.' }, 400)
    }
    const runId = crypto.randomUUID()
    await client.query(
      `INSERT INTO cloud_sync_runs (run_id,status,expected_records)
       VALUES ($1,'uploading',$2)`,
      [runId, expectedRecords],
    )
    return jsonResponse({ runId }, 201)
  }

  const snapshotMatch = path.match(/^\/api\/sync\/snapshots\/([^/]+)\/(batch|complete|cancel)$/)
  if (snapshotMatch) {
    const [, runId, action] = snapshotMatch
    if (!UUID_PATTERN.test(runId)) return jsonResponse({ error: 'Snapshot identifier is invalid.' }, 400)
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)

    if (action === 'batch' && request.method === 'POST') {
      let items
      try {
        items = normalizeSnapshotItems(body.value?.items)
      } catch (error) {
        return jsonResponse({ error: error.message }, 400)
      }
      const run = await client.query(
        'SELECT status,expected_records FROM cloud_sync_runs WHERE run_id=$1',
        [runId],
      )
      if (run.rowCount === 0) return jsonResponse({ error: 'Cloud sync snapshot was not found.' }, 404)
      if (run.rows[0].status !== 'uploading') {
        return jsonResponse({ error: 'Cloud sync snapshot is not accepting records.' }, 409)
      }
      await client.query('BEGIN')
      try {
        for (const item of items) {
          await client.query(
            `INSERT INTO cloud_sync_stage (run_id,table_name,record_id,payload)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (run_id,table_name,record_id) DO UPDATE SET payload=EXCLUDED.payload`,
            [runId, item.tableName, item.recordId, item.record],
          )
        }
        const count = await client.query(
          'SELECT COUNT(*)::integer AS count FROM cloud_sync_stage WHERE run_id=$1',
          [runId],
        )
        if (count.rows[0].count > run.rows[0].expected_records) {
          await client.query('ROLLBACK')
          return jsonResponse({ error: 'Snapshot contains more records than declared.' }, 400)
        }
        await client.query('COMMIT')
        return jsonResponse({ receivedRecords: count.rows[0].count })
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }

    if (action === 'complete' && request.method === 'POST') {
      await client.query('BEGIN')
      try {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [BUSINESS_LOCK_KEY])
        const run = await client.query(
          'SELECT status,expected_records FROM cloud_sync_runs WHERE run_id=$1 FOR UPDATE',
          [runId],
        )
        if (run.rowCount === 0 || run.rows[0].status !== 'uploading') {
          await client.query('ROLLBACK')
          return jsonResponse({ error: 'Cloud sync snapshot is missing or is no longer active.' }, 409)
        }
        const count = await client.query(
          'SELECT COUNT(*)::integer AS count FROM cloud_sync_stage WHERE run_id=$1',
          [runId],
        )
        if (count.rows[0].count !== run.rows[0].expected_records) {
          await client.query('ROLLBACK')
          return jsonResponse({ error: 'Snapshot is incomplete; cloud records were not replaced.' }, 409)
        }
        await client.query('DELETE FROM cloud_records')
        await client.query(
          `INSERT INTO cloud_records (table_name,record_id,payload)
           SELECT table_name,record_id,payload FROM cloud_sync_stage WHERE run_id=$1`,
          [runId],
        )
        await client.query('DELETE FROM cloud_sync_stage WHERE run_id=$1', [runId])
        await client.query(
          "UPDATE cloud_sync_runs SET status='completed',completed_at=NOW() WHERE run_id=$1",
          [runId],
        )
        await client.query('COMMIT')
        return jsonResponse({ completed: true, recordCount: count.rows[0].count })
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }

    if (action === 'cancel' && request.method === 'POST') {
      await client.query('BEGIN')
      try {
        await client.query(
          "UPDATE cloud_sync_runs SET status='failed' WHERE run_id=$1 AND status='uploading'",
          [runId],
        )
        await client.query('DELETE FROM cloud_sync_stage WHERE run_id=$1', [runId])
        await client.query('COMMIT')
        return jsonResponse({ cancelled: true })
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
  }

  if (path === '/api/sync/changes' && request.method === 'POST') {
    const body = await readJsonBody(request)
    if (body.error) return jsonResponse({ error: body.error }, 400)
    let changes
    try {
      changes = normalizeChangeEvents(body.value?.changes)
    } catch (error) {
      return jsonResponse({ error: error.message }, 400)
    }
    await client.query('BEGIN')
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [BUSINESS_LOCK_KEY])
      for (const change of changes) {
        const payload = {
          tableName: change.tableName,
          recordId: change.recordId,
          ...(change.record ? { record: change.record } : {}),
        }
        const inserted = await client.query(
          `INSERT INTO cloud_change_events (event_id,table_name,record_id,operation,payload,occurred_at)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [change.id, change.tableName, change.recordId, change.operation, payload, change.occurredAt],
        )
        if (inserted.rowCount === 0) continue
        if (change.operation === 'delete') {
          await client.query(
            'DELETE FROM cloud_records WHERE table_name=$1 AND record_id=$2',
            [change.tableName, change.recordId],
          )
        } else {
          await client.query(
            `INSERT INTO cloud_records (table_name,record_id,payload,updated_at)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (table_name,record_id) DO UPDATE
             SET payload=EXCLUDED.payload,updated_at=EXCLUDED.updated_at`,
            [change.tableName, change.recordId, change.record, change.occurredAt],
          )
        }
      }
      await client.query('COMMIT')
      return jsonResponse({ accepted: changes.length })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }

  return null
}

export function createCloudflareWorker({ createClient = (connectionString) => new Client({ connectionString }) } = {}) {
  const failedLogins = new Map()
  const failedActivations = new Map()
  let tenantSchemaReady = false
  let tenantSchemaPromise = null

  async function ensureTenantDatabase(client) {
    if (tenantSchemaReady) return
    if (!tenantSchemaPromise) {
      tenantSchemaPromise = ensureTenantSchema(client)
        .then(() => { tenantSchemaReady = true })
        .catch((error) => {
          tenantSchemaPromise = null
          throw error
        })
    }
    await tenantSchemaPromise
  }

  async function fetch(request, env) {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/') {
      return Response.redirect(new URL('/online', request.url), 302)
    }
    if (url.pathname === '/health' || url.pathname === '/api/health') {
      if (request.method !== 'GET') return jsonResponse({ error: 'Method not allowed.' }, 405)
      try {
        return await withClient(env, createClient, async (client) => {
          const schema = await client.query(
            'SELECT EXISTS (SELECT 1 FROM migration_state WHERE version=4) AS migrations_ready',
          )
          if (!schema.rows[0]?.migrations_ready) {
            return jsonResponse({ error: 'Abbah database migrations have not been applied.' }, 503)
          }
          return jsonResponse({ status: 'ok' })
        })
      } catch (error) {
        console.error('Cloudflare health check failed:', error?.name || 'Error', error?.code || '')
        return jsonResponse({ error: 'The Abbah database health check failed.' }, 503)
      }
    }
    if (!url.pathname.startsWith('/api/')) {
      if (env.ASSETS) return env.ASSETS.fetch(request)
      return jsonResponse({ error: 'Not found.' }, 404)
    }
    if (url.pathname.startsWith('/api/business/')) {
      return jsonResponse({
        error: 'The Cloudflare deployment supports cloud sync and the read-only owner dashboard, not browser POS operations.',
      }, 501)
    }
    if (url.pathname.startsWith('/api/sync/') || url.pathname === '/api/sync/status') {
      const token = apiTokenIsValid(request, env)
      if (token === null) return jsonResponse({ error: 'Server API token is not configured.' }, 503)
      if (!token) return jsonResponse({ error: 'Unauthorized.' }, 401)
      if (!requestIsSecure(request, env)) {
        return jsonResponse({ error: 'Cloud sync requires an HTTPS connection.' }, 400)
      }
    }
    if (url.pathname.startsWith('/api/tenant-sync/')) {
      if (!requestIsSecure(request, env)) {
        return jsonResponse({ error: 'Cloud sync requires an HTTPS connection.' }, 400)
      }
    }
    if (url.pathname === '/api/owner/activation-code' && request.method === 'POST') {
      const token = apiTokenIsValid(request, env)
      if (token === null) return jsonResponse({ error: 'Server API token is not configured.' }, 503)
      if (!token) return jsonResponse({ error: 'Unauthorized.' }, 401)
      if (!requestIsSecure(request, env)) {
        return jsonResponse({ error: 'Cloud sync requires an HTTPS connection.' }, 400)
      }
    }
    try {
      return await withClient(env, createClient, async (client) => {
        if (url.pathname.startsWith('/api/tenant-sync/')) {
          await ensureTenantDatabase(client)
          const tenantId = await authenticateTenantSync(request, client)
          if (!tenantId) return jsonResponse({ error: 'Unauthorized.' }, 401)
          const syncResponse = await handleTenantSyncRoute(request, client, url.pathname, tenantId)
          if (syncResponse) return syncResponse
          return jsonResponse({ error: 'Not found.' }, 404)
        }
        if (url.pathname === '/api/licenses/issue-onboard' && request.method === 'POST') {
          if (!requestIsSecure(request, env)) return jsonResponse({ error: 'Online license registration requires HTTPS.' }, 400)
          if (typeof env.ABBAH_LICENSE_PUBLIC_KEY !== 'string' || !env.ABBAH_LICENSE_PUBLIC_KEY.includes('BEGIN PUBLIC KEY')) {
            return jsonResponse({ error: 'Online license verification is not configured.' }, 503)
          }
          await ensureTenantDatabase(client)
          const body = await readJsonBody(request)
          if (body.error) return jsonResponse({ error: body.error }, 400)
          const result = await registerOnlineLicenseWithTenant(
            { connect: async () => ({ query: client.query.bind(client), release() {} }) },
            body.value,
            env.ABBAH_LICENSE_PUBLIC_KEY,
          )
          return jsonResponse(result, 201)
        }
        if (url.pathname === '/api/licenses/activate' && request.method === 'POST') {
          if (!requestIsSecure(request, env)) return jsonResponse({ error: 'Online license activation requires HTTPS.' }, 400)
          await ensureTenantDatabase(client)
          const body = await readJsonBody(request)
          if (body.error) return jsonResponse({ error: body.error }, 400)
          const result = await activateOnlineLicense(
            { connect: async () => ({ query: client.query.bind(client), release() {} }) },
            body.value,
          )
          return jsonResponse(result)
        }
        if (url.pathname === '/api/tenants/pair' && request.method === 'POST') {
          if (!requestIsSecure(request, env)) return jsonResponse({ error: 'Business cloud pairing requires HTTPS.' }, 400)
          await ensureTenantDatabase(client)
          const body = await readJsonBody(request)
          if (body.error) return jsonResponse({ error: body.error }, 400)
          const result = await pairTenant(
            { connect: async () => ({ query: client.query.bind(client), release() {} }) },
            body.value?.setupCode,
          )
          return jsonResponse(result)
        }
        if (url.pathname === '/api/tenant-owner/activation-code' && request.method === 'POST') {
          if (!requestIsSecure(request, env)) return jsonResponse({ error: 'Owner activation requires HTTPS.' }, 400)
          await ensureTenantDatabase(client)
          const tenantId = await authenticateTenantSync(request, client)
          if (!tenantId) return jsonResponse({ error: 'Unauthorized.' }, 401)
          const owner = await queryOwner(client, tenantId)
          if (owner?.role !== 'owner' || !owner.phone) {
            return jsonResponse({ error: 'Complete the first sync so the owner account is available.' }, 409)
          }
          const activation = createOwnerActivationCode()
          await client.query(
            `INSERT INTO tenant_owner_activation_codes (tenant_id,code_hash,expires_at,created_at)
             VALUES ($1,$2,$3,NOW())
             ON CONFLICT (tenant_id) DO UPDATE SET
               code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,created_at=NOW()`,
            [tenantId, activation.codeHash, activation.expiresAt],
          )
          return jsonResponse({ activationCode: activation.code, expiresAt: activation.expiresAt })
        }
        let hasTenantOwnerCode = request.headers.has('x-abbah-business-code')
          || url.searchParams.has('businessCode')
        if (!hasTenantOwnerCode && request.method === 'POST'
          && ['/api/owner/login', '/api/owner/activate'].includes(url.pathname)) {
          const body = await request.clone().json().catch(() => null)
          hasTenantOwnerCode = typeof body?.businessCode === 'string' && body.businessCode.length > 0
        }
        if (hasTenantOwnerCode) {
          await ensureTenantDatabase(client)
        }
        if (url.pathname.startsWith('/api/owner/')) {
          const ownerResponse = await handleOwnerRoute(
            request,
            env,
            client,
            url.pathname,
            failedLogins,
            failedActivations,
          )
          if (ownerResponse) return ownerResponse
        }
        if (url.pathname.startsWith('/api/sync/')) {
          const syncResponse = await handleSyncRoute(request, env, client, url.pathname)
          if (syncResponse) return syncResponse
        }
        return jsonResponse({ error: 'Not found.' }, 404)
      })
    } catch (error) {
      console.error('Cloudflare API request failed:', error?.name || 'Error', error?.code || '')
      if (Number.isInteger(error?.status)
        && error.status >= 400
        && error.status < 600
        && (error.status < 500 || error.expose === true)) {
        return jsonResponse({ error: error.message }, error.status)
      }
      return jsonResponse({ error: 'The cloud request could not be completed.' }, 500)
    }
  }

  return { fetch }
}

export default createCloudflareWorker()

const express = require('express')
const crypto = require('node:crypto')
const path = require('node:path')
const { openDatabase } = require('./db.cjs')
const { initiateStkPush, parseCallback } = require('./daraja.cjs')
const { normalizeChangeEvents, normalizeSnapshotItems } = require('./cloud-sync.cjs')
const {
  createOwnerActivationCode,
  createOwnerSession,
  getOwnerPasswordChallenge,
  hashOwnerPasswordVerifier,
  hashOwnerActivationCode,
  hashOwnerPassword,
  isValidOwnerPasswordVerifier,
  verifyOwnerPassword,
  verifyOwnerPasswordVerifier,
  verifyOwnerSession,
} = require('./owner-auth.cjs')
const { runBusinessOperation } = require('./business-api.cjs')
const { createCloudStoreRuntime, lockCloudBusinessData } = require('./cloud-store.cjs')

async function createApplication() {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '5mb' }))
  app.use((_request, response, next) => {
    response.set('X-Content-Type-Options', 'nosniff')
    response.set('Referrer-Policy', 'no-referrer')
    response.set('X-Frame-Options', 'DENY')
    response.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'")
    if (_request.secure) response.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
    next()
  })
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }))

  const pool = await openDatabase(process.env.DATABASE_URL)
  const businessRuntime = createCloudStoreRuntime(pool)
  const failedOwnerLogins = new Map()
  const failedOwnerActivations = new Map()

  app.get('/health', (_request, response) => response.json({ status: 'ok' }))
  app.get('/api/health', (_request, response) => response.json({ status: 'ok' }))
  app.get('/', (_request, response) => response.redirect('/online'))
  app.get('/online', (_request, response) => response.sendFile(path.join(__dirname, '..', 'public', 'online.html')))

  function requireApiToken(request, response, next) {
    if (process.env.NODE_ENV === 'production' && !request.secure) {
      response.status(400).json({ error: 'Cloud sync requires an HTTPS connection.' })
      return
    }
    const configuredToken = process.env.SYNC_API_TOKEN
    if (!configuredToken || configuredToken.length < 32) {
      response.status(503).json({ error: 'Server API token is not configured.' })
      return
    }
    const authorization = request.get('authorization') || ''
    const expectedAuthorization = Buffer.from(`Bearer ${configuredToken}`)
    const actualAuthorization = Buffer.from(authorization)
    if (actualAuthorization.length !== expectedAuthorization.length
      || !crypto.timingSafeEqual(actualAuthorization, expectedAuthorization)) {
      response.status(401).json({ error: 'Unauthorized.' })
      return
    }
    next()
  }

  function getOwnerSessionSecret(passwordHash) {
    const sessionSecret = process.env.OWNER_SESSION_SECRET
    if (!passwordHash || !sessionSecret) return null
    return crypto.createHmac('sha256', sessionSecret).update(passwordHash).digest('hex')
  }

  async function requireOwner(request, response, next) {
    let passwordHash
    try {
      const credential = await pool.query('SELECT password_hash FROM owner_credentials WHERE id=TRUE')
      passwordHash = credential.rows[0]?.password_hash
    } catch (error) {
      next(error)
      return
    }
    const derivedSessionSecret = getOwnerSessionSecret(passwordHash)
    if (!derivedSessionSecret) {
      response.status(503).json({ error: 'Owner dashboard credentials are not configured.' })
      return
    }
    if (process.env.NODE_ENV === 'production' && !request.secure) {
      response.status(400).json({ error: 'Owner sign-in requires an HTTPS connection.' })
      return
    }
    const cookieHeader = request.get('cookie') || ''
    const sessionCookie = cookieHeader.split(';').map((part) => part.trim())
      .find((part) => part.startsWith('abbah_owner_session='))
    const token = sessionCookie ? sessionCookie.slice('abbah_owner_session='.length) : ''
    if (!verifyOwnerSession(token, derivedSessionSecret)) {
      response.status(401).json({ error: 'Owner sign-in is required.' })
      return
    }
    response.set('Cache-Control', 'no-store')
    response.set('Pragma', 'no-cache')
    next()
  }

  function normalizeOwnerPhone(value) {
    const digits = typeof value === 'string' ? value.replace(/\D/g, '') : ''
    return digits.startsWith('0') ? `254${digits.slice(1)}` : digits
  }

  app.get('/api/owner/login-challenge', async (_request, response) => {
    response.set('Cache-Control', 'no-store')
    response.set('Pragma', 'no-cache')
    const credential = await pool.query('SELECT password_hash FROM owner_credentials WHERE id=TRUE')
    const challenge = getOwnerPasswordChallenge(credential.rows[0]?.password_hash)
    if (challenge) {
      response.json(challenge)
      return
    }
    if (credential.rows[0]?.password_hash?.startsWith('scrypt$')) {
      response.json({ algorithm: 'legacy-scrypt' })
      return
    }
    response.status(503).json({ error: 'Owner dashboard credentials are not configured.' })
  })

  app.post('/api/owner/login', async (request, response) => {
    response.set('Cache-Control', 'no-store')
    response.set('Pragma', 'no-cache')
    const credential = await pool.query('SELECT password_hash FROM owner_credentials WHERE id=TRUE')
    const passwordHash = credential.rows[0]?.password_hash
    const derivedSessionSecret = getOwnerSessionSecret(passwordHash)
    if (!derivedSessionSecret) {
      response.status(503).json({ error: 'Owner dashboard credentials are not configured.' })
      return
    }
    if (process.env.NODE_ENV === 'production' && !request.secure) {
      response.status(400).json({ error: 'Owner sign-in requires an HTTPS connection.' })
      return
    }
    const now = Date.now()
    const clientKey = request.ip || 'unknown'
    const attempts = failedOwnerLogins.get(clientKey)
    if (attempts && attempts.expiresAt > now && attempts.count >= 10) {
      response.status(429).json({ error: 'Too many sign-in attempts. Try again later.' })
      return
    }
    const passwordMatches = typeof request.body?.passwordVerifier === 'string'
      ? verifyOwnerPasswordVerifier(
        request.body.passwordVerifier,
        passwordHash,
        process.env.OWNER_SESSION_SECRET,
      )
      : verifyOwnerPassword(request.body?.password, passwordHash)
    if (!passwordMatches) {
      const current = attempts && attempts.expiresAt > now
        ? attempts
        : { count: 0, expiresAt: now + 15 * 60 * 1000 }
      current.count += 1
      failedOwnerLogins.set(clientKey, current)
      if (failedOwnerLogins.size > 2000) {
        for (const [key, value] of failedOwnerLogins) {
          if (value.expiresAt <= now) failedOwnerLogins.delete(key)
        }
      }
      response.status(401).json({ error: 'The owner password is incorrect.' })
      return
    }
    failedOwnerLogins.delete(clientKey)
    let owner
    try {
      owner = await businessRuntime.withBusinessStore(({ user }) => user)
    } catch (error) {
      response.status(409).json({
        error: error instanceof Error ? error.message : 'Cloud business data is not ready for owner sign-in.',
      })
      return
    }
    if (normalizeOwnerPhone(request.body?.phone) !== normalizeOwnerPhone(owner.phone)) {
      response.status(401).json({ error: 'The owner phone number is incorrect.' })
      return
    }
    const session = createOwnerSession(derivedSessionSecret)
    response.cookie('abbah_owner_session', session, {
      httpOnly: true,
      sameSite: 'strict',
      secure: request.secure,
      path: '/api',
      maxAge: 12 * 60 * 60 * 1000,
    })
    response.clearCookie('abbah_owner_session', {
      httpOnly: true,
      sameSite: 'strict',
      secure: request.secure,
      path: '/api/owner',
    })
    response.json({ authenticated: true, user: owner })
  })

  app.post('/api/owner/activation-code', requireApiToken, async (_request, response) => {
    response.set('Cache-Control', 'no-store')
    response.set('Pragma', 'no-cache')
    try {
      const owner = await businessRuntime.withBusinessStore(({ user }) => user)
      if (owner?.role !== 'owner' || !owner.phone) {
        response.status(409).json({ error: 'Sync the owner account before creating an activation code.' })
        return
      }
      const activation = createOwnerActivationCode()
      await pool.query(
        `INSERT INTO owner_activation_codes (id,code_hash,expires_at,created_at)
         VALUES (TRUE,$1,$2,NOW())
         ON CONFLICT (id) DO UPDATE SET
           code_hash=EXCLUDED.code_hash,
           expires_at=EXCLUDED.expires_at,
           created_at=NOW()`,
        [activation.codeHash, activation.expiresAt],
      )
      response.json({ activationCode: activation.code, expiresAt: activation.expiresAt })
    } catch (error) {
      response.status(409).json({
        error: error instanceof Error ? error.message : 'Sync the owner account before creating an activation code.',
      })
    }
  })

  app.post('/api/owner/activate', async (request, response) => {
    response.set('Cache-Control', 'no-store')
    response.set('Pragma', 'no-cache')
    if (process.env.NODE_ENV === 'production' && !request.secure) {
      response.status(400).json({ error: 'Owner activation requires an HTTPS connection.' })
      return
    }
    const now = Date.now()
    const clientKey = request.ip || 'unknown'
    const attempts = failedOwnerActivations.get(clientKey)
    if (attempts && attempts.expiresAt > now && attempts.count >= 10) {
      response.status(429).json({ error: 'Too many activation attempts. Try again later.' })
      return
    }
    const {
      phone,
      activationCode,
      password,
      passwordLength,
      passwordSalt,
      passwordVerifier,
    } = request.body || {}
    const hasPasswordVerifier = typeof passwordVerifier === 'string'
      && isValidOwnerPasswordVerifier(passwordVerifier, passwordSalt)
    if (typeof phone !== 'string' || typeof activationCode !== 'string'
      || activationCode.length < 24 || activationCode.length > 128
      || (hasPasswordVerifier
        ? !Number.isInteger(passwordLength) || passwordLength < 14 || passwordLength > 256
        : typeof password !== 'string' || password.length < 14 || password.length > 256)) {
      response.status(400).json({ error: 'Enter the owner phone, valid activation code, and a password of at least 14 characters.' })
      return
    }

    let owner
    try {
      owner = await businessRuntime.withBusinessStore(({ user }) => user)
    } catch (error) {
      response.status(409).json({
        error: error instanceof Error ? error.message : 'Cloud business data is not ready for owner activation.',
      })
      return
    }
    if (!owner?.phone || normalizeOwnerPhone(phone) !== normalizeOwnerPhone(owner.phone)) {
      const current = attempts && attempts.expiresAt > now
        ? attempts
        : { count: 0, expiresAt: now + 15 * 60 * 1000 }
      current.count += 1
      failedOwnerActivations.set(clientKey, current)
      response.status(401).json({ error: 'The owner phone or activation code is incorrect or expired.' })
      return
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const activation = await client.query(
        'SELECT code_hash FROM owner_activation_codes WHERE id=TRUE AND expires_at > NOW() FOR UPDATE',
      )
      const codeHash = hashOwnerActivationCode(activationCode)
      if (activation.rowCount === 0 || activation.rows[0].code_hash !== codeHash) {
        await client.query('ROLLBACK')
        const current = attempts && attempts.expiresAt > now
          ? attempts
          : { count: 0, expiresAt: now + 15 * 60 * 1000 }
        current.count += 1
        failedOwnerActivations.set(clientKey, current)
        response.status(401).json({ error: 'The owner phone or activation code is incorrect or expired.' })
        return
      }

      const passwordHash = hasPasswordVerifier
        ? hashOwnerPasswordVerifier(
          passwordVerifier,
          passwordSalt,
          process.env.OWNER_SESSION_SECRET,
        )
        : hashOwnerPassword(password)
      await client.query(
        `INSERT INTO owner_credentials (id,password_hash,updated_at)
         VALUES (TRUE,$1,NOW())
         ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash,updated_at=NOW()`,
        [passwordHash],
      )
      await client.query('DELETE FROM owner_activation_codes WHERE id=TRUE')
      await client.query('COMMIT')
      failedOwnerActivations.delete(clientKey)
      response.json({ activated: true })
    } catch (error) {
      await client.query('ROLLBACK')
      response.status(500).json({ error: 'Owner dashboard activation could not be completed.' })
    } finally {
      client.release()
    }
  })

  app.post('/api/owner/logout', requireOwner, (_request, response) => {
    response.clearCookie('abbah_owner_session', {
      httpOnly: true,
      sameSite: 'strict',
      secure: _request.secure,
      path: '/api',
    })
    response.clearCookie('abbah_owner_session', {
      httpOnly: true,
      sameSite: 'strict',
      secure: _request.secure,
      path: '/api/owner',
    })
    response.json({ authenticated: false })
  })

  app.get('/api/owner/session', async (request, response) => {
    response.set('Cache-Control', 'no-store')
    response.set('Pragma', 'no-cache')
    const credential = await pool.query('SELECT password_hash FROM owner_credentials WHERE id=TRUE')
    const derivedSessionSecret = getOwnerSessionSecret(credential.rows[0]?.password_hash)
    const cookieHeader = request.get('cookie') || ''
    const sessionCookie = cookieHeader.split(';').map((part) => part.trim())
      .find((part) => part.startsWith('abbah_owner_session='))
    const token = sessionCookie ? sessionCookie.slice('abbah_owner_session='.length) : ''
    if (!derivedSessionSecret || !verifyOwnerSession(token, derivedSessionSecret)) {
      response.json(null)
      return
    }
    try {
      const user = await businessRuntime.withBusinessStore(({ user: owner }) => owner)
      response.json(user)
    } catch (error) {
      response.status(409).json({
        error: error instanceof Error ? error.message : 'Cloud business data is not ready.',
      })
    }
  })

  app.post('/api/business/:operation', requireOwner, async (request, response) => {
    try {
      const result = await runBusinessOperation(
        businessRuntime,
        request.params.operation,
        request.body?.args,
        request.body?.requestId,
      )
      response.json(result)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The business operation failed.'
      const isDatabaseError = typeof error?.code === 'string'
        && (error.code.startsWith('ERR_SQLITE') || /^[0-9A-Z]{5}$/.test(error.code))
      const status = error?.code === 'UNSUPPORTED_BUSINESS_OPERATION'
        ? 404
        : ['INVALID_BUSINESS_REQUEST_ID', 'BUSINESS_REQUEST_CONFLICT'].includes(error?.code) ? 409
        : message.startsWith('No owner account is synced') ? 409
          : isDatabaseError || error instanceof TypeError ? 500 : 400
      response.status(status).json({
        error: status === 500 ? 'The business operation could not be completed.' : message,
      })
    }
  })

  app.get('/api/owner/overview', requireOwner, async (_request, response) => {
    const countsResult = await pool.query(
      'SELECT table_name, COUNT(*)::integer AS count FROM cloud_records GROUP BY table_name',
    )
    const recentSalesResult = await pool.query(
      `SELECT record_id, payload FROM cloud_records WHERE table_name='sales'
       ORDER BY COALESCE(payload->>'created_at', payload->>'sold_at', '') DESC LIMIT 10`,
    )
    const recentAuditResult = await pool.query(
      `SELECT record_id, payload FROM cloud_records WHERE table_name='audit_log'
       ORDER BY COALESCE(payload->>'created_at', '') DESC LIMIT 20`,
    )
    const recentChangesResult = await pool.query(
      `SELECT event_id, table_name, record_id, operation, payload, occurred_at
       FROM cloud_change_events ORDER BY occurred_at DESC LIMIT 20`,
    )
    const changeCountResult = await pool.query('SELECT COUNT(*)::integer AS count FROM cloud_change_events')
    const lastSyncResult = await pool.query(
      `SELECT completed_at FROM cloud_sync_runs WHERE status='completed'
       ORDER BY completed_at DESC LIMIT 1`,
    )
    const counts = Object.fromEntries(countsResult.rows.map((row) => [row.table_name, row.count]))
    counts.cloud_change_events = changeCountResult.rows[0].count
    response.json({
      counts,
      recentSales: recentSalesResult.rows.map((row) => ({ id: row.record_id, ...row.payload })),
      recentAudit: recentAuditResult.rows.map((row) => ({ id: row.record_id, ...row.payload })),
      recentChanges: recentChangesResult.rows.map((row) => ({
        ...row,
        ...(row.payload?.record || {}),
      })),
      lastSyncedAt: lastSyncResult.rows[0]?.completed_at || null,
    })
  })

  app.get('/api/owner/records', requireOwner, async (request, response) => {
    const tableName = request.query.table
    if (typeof tableName !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(tableName)) {
      response.status(400).json({ error: 'A valid table name is required.' })
      return
    }
    const limit = Number(request.query.limit || 50)
    const offset = Number(request.query.offset || 0)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
      response.status(400).json({ error: 'Record pagination is invalid.' })
      return
    }
    const result = await pool.query(
      `SELECT record_id, payload FROM cloud_records WHERE table_name=$1
       ORDER BY record_id LIMIT $2 OFFSET $3`,
      [tableName, limit, offset],
    )
    response.json({ table: tableName, records: result.rows.map((row) => ({ id: row.record_id, ...row.payload })) })
  })

  app.get('/api/owner/changes', requireOwner, async (request, response) => {
    const limit = Number(request.query.limit || 100)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      response.status(400).json({ error: 'Activity limit must be between 1 and 200.' })
      return
    }
    const result = await pool.query(
      `SELECT event_id, table_name, record_id, operation, occurred_at
       FROM cloud_change_events ORDER BY occurred_at DESC LIMIT $1`,
      [limit],
    )
    response.json({ changes: result.rows })
  })

  app.post('/api/sync/snapshots', requireApiToken, async (request, response) => {
    const expectedRecords = request.body?.expectedRecords
    if (!Number.isSafeInteger(expectedRecords) || expectedRecords < 0 || expectedRecords > 2_000_000) {
      response.status(400).json({ error: 'Expected record count is invalid.' })
      return
    }
    const runId = crypto.randomUUID()
    await pool.query(
      `INSERT INTO cloud_sync_runs (run_id,status,expected_records)
       VALUES ($1,'uploading',$2)`,
      [runId, expectedRecords],
    )
    response.status(201).json({ runId })
  })

  app.get('/api/sync/status', requireApiToken, async (_request, response) => {
    const [records, events, lastSync] = await Promise.all([
      pool.query('SELECT COUNT(*)::integer AS count FROM cloud_records'),
      pool.query('SELECT COUNT(*)::integer AS count FROM cloud_change_events'),
      pool.query("SELECT completed_at FROM cloud_sync_runs WHERE status='completed' ORDER BY completed_at DESC LIMIT 1"),
    ])
    response.json({
      ready: true,
      records: records.rows[0].count,
      changes: events.rows[0].count,
      lastSyncedAt: lastSync.rows[0]?.completed_at || null,
    })
  })

  app.post('/api/sync/snapshots/:runId/batch', requireApiToken, async (request, response) => {
    if (!/^[0-9a-f-]{36}$/i.test(request.params.runId)) {
      response.status(400).json({ error: 'Snapshot identifier is invalid.' })
      return
    }
    let items
    try {
      items = normalizeSnapshotItems(request.body?.items)
    } catch (error) {
      response.status(400).json({ error: error.message })
      return
    }
    const run = await pool.query(
      "SELECT status,expected_records FROM cloud_sync_runs WHERE run_id=$1",
      [request.params.runId],
    )
    if (run.rowCount === 0) {
      response.status(404).json({ error: 'Cloud sync snapshot was not found.' })
      return
    }
    if (run.rows[0].status !== 'uploading') {
      response.status(409).json({ error: 'Cloud sync snapshot is not accepting records.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      for (const item of items) {
        await client.query(
          `INSERT INTO cloud_sync_stage (run_id,table_name,record_id,payload)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (run_id,table_name,record_id) DO UPDATE SET payload=EXCLUDED.payload`,
          [request.params.runId, item.tableName, item.recordId, item.record],
        )
      }
      const count = await client.query(
        'SELECT COUNT(*)::integer AS count FROM cloud_sync_stage WHERE run_id=$1',
        [request.params.runId],
      )
      if (count.rows[0].count > run.rows[0].expected_records) {
        throw new Error('Snapshot contains more records than declared.')
      }
      await client.query('COMMIT')
      response.json({ receivedRecords: count.rows[0].count })
    } catch (error) {
      await client.query('ROLLBACK')
      response.status(400).json({ error: error.message })
    } finally {
      client.release()
    }
  })

  app.post('/api/sync/snapshots/:runId/complete', requireApiToken, async (request, response) => {
    if (!/^[0-9a-f-]{36}$/i.test(request.params.runId)) {
      response.status(400).json({ error: 'Snapshot identifier is invalid.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await lockCloudBusinessData(client)
      const run = await client.query(
        'SELECT status,expected_records FROM cloud_sync_runs WHERE run_id=$1 FOR UPDATE',
        [request.params.runId],
      )
      if (run.rowCount === 0 || run.rows[0].status !== 'uploading') {
        throw new Error('Cloud sync snapshot is missing or is no longer active.')
      }
      const count = await client.query(
        'SELECT COUNT(*)::integer AS count FROM cloud_sync_stage WHERE run_id=$1',
        [request.params.runId],
      )
      if (count.rows[0].count !== run.rows[0].expected_records) {
        throw new Error('Snapshot is incomplete; cloud records were not replaced.')
      }
      await client.query('DELETE FROM cloud_records')
      await client.query(
        `INSERT INTO cloud_records (table_name,record_id,payload)
         SELECT table_name,record_id,payload FROM cloud_sync_stage WHERE run_id=$1`,
        [request.params.runId],
      )
      await client.query('DELETE FROM cloud_sync_stage WHERE run_id=$1', [request.params.runId])
      await client.query(
        "UPDATE cloud_sync_runs SET status='completed',completed_at=NOW() WHERE run_id=$1",
        [request.params.runId],
      )
      await client.query('COMMIT')
      response.json({ completed: true, recordCount: count.rows[0].count })
    } catch (error) {
      await client.query('ROLLBACK')
      response.status(409).json({ error: error.message })
    } finally {
      client.release()
    }
  })

  app.post('/api/sync/snapshots/:runId/cancel', requireApiToken, async (request, response) => {
    if (!/^[0-9a-f-]{36}$/i.test(request.params.runId)) {
      response.status(400).json({ error: 'Snapshot identifier is invalid.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        "UPDATE cloud_sync_runs SET status='failed' WHERE run_id=$1 AND status='uploading'",
        [request.params.runId],
      )
      await client.query('DELETE FROM cloud_sync_stage WHERE run_id=$1', [request.params.runId])
      await client.query('COMMIT')
      response.json({ cancelled: true })
    } catch (error) {
      await client.query('ROLLBACK')
      response.status(500).json({ error: 'Cloud sync snapshot cleanup failed.' })
    } finally {
      client.release()
    }
  })

  app.post('/api/sync/changes', requireApiToken, async (request, response) => {
    let changes
    try {
      changes = normalizeChangeEvents(request.body?.changes)
    } catch (error) {
      response.status(400).json({ error: error.message })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await lockCloudBusinessData(client)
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
      response.json({ accepted: changes.length })
    } catch (error) {
      await client.query('ROLLBACK')
      response.status(500).json({ error: 'Cloud changes could not be saved.' })
    } finally {
      client.release()
    }
  })

  app.post('/api/sales/sync', requireApiToken, async (request, response) => {
    const sale = request.body
    if (!sale?.transactionId || !sale?.terminalId || !sale?.registerId) {
      response.status(400).json({ error: 'transactionId, terminalId and registerId are required.' })
      return
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const existing = await client.query(
        'SELECT sale_id, status, payload, error FROM sync_inbox WHERE transaction_id=$1',
        [sale.transactionId],
      )
      if (existing.rowCount > 0) {
        await client.query('COMMIT')
        response.json(existing.rows[0].status === 'processed'
          ? { status: 'processed', saleId: existing.rows[0].sale_id }
          : existing.rows[0])
        return
      }

      await client.query(
        `INSERT INTO sync_inbox
          (transaction_id, terminal_id, register_id, payload, status)
         VALUES ($1,$2,$3,$4,'received')`,
        [sale.transactionId, sale.terminalId, sale.registerId, sale],
      )
      await client.query('COMMIT')
      response.status(202).json({ status: 'received', transactionId: sale.transactionId })
    } catch (error) {
      await client.query('ROLLBACK')
      response.status(500).json({ error: 'Sale synchronization failed.' })
    } finally {
      client.release()
    }
  })

  app.post('/api/payments/mpesa/stk-push', requireApiToken, async (request, response) => {
    try {
      const transactionId = String(request.body.transactionId || crypto.randomUUID())
      const daraja = await initiateStkPush({
        environment: process.env.MPESA_ENVIRONMENT || 'sandbox',
        consumerKey: process.env.MPESA_CONSUMER_KEY,
        consumerSecret: process.env.MPESA_CONSUMER_SECRET,
        shortCode: process.env.MPESA_BUSINESS_SHORT_CODE,
        passkey: process.env.MPESA_PASSKEY,
        callbackUrl: process.env.MPESA_CALLBACK_URL,
        accountReference: process.env.MPESA_ACCOUNT_REFERENCE || 'ABBAH SHOP',
        transactionType: process.env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline',
      }, request.body)

      await pool.query(
        `INSERT INTO mpesa_payments
          (transaction_id, merchant_request_id, checkout_request_id, phone_number, amount_cents, status)
         VALUES ($1,$2,$3,$4,$5,'pending')
         ON CONFLICT (transaction_id) DO UPDATE SET
           merchant_request_id=EXCLUDED.merchant_request_id,
           checkout_request_id=EXCLUDED.checkout_request_id,
           phone_number=EXCLUDED.phone_number,
           amount_cents=EXCLUDED.amount_cents,
           status='pending'`,
        [
          transactionId,
          daraja.MerchantRequestID,
          daraja.CheckoutRequestID,
          String(request.body.phone || '').replace(/\D/g, ''),
          Number(request.body.amountCents),
        ],
      )
      response.status(202).json({
        transactionId,
        merchantRequestId: daraja.MerchantRequestID,
        checkoutRequestId: daraja.CheckoutRequestID,
        status: 'pending',
      })
    } catch (error) {
      response.status(400).json({ error: error.message })
    }
  })

  app.post('/api/payments/mpesa/callback', async (request, response) => {
    const parsed = parseCallback(request.body)
    if (!parsed.checkoutRequestId) {
      response.status(400).json({ error: 'Missing CheckoutRequestID.' })
      return
    }
    await pool.query(
      `INSERT INTO mpesa_callbacks (checkout_request_id,payload)
       VALUES ($1,$2)
       ON CONFLICT (checkout_request_id) DO NOTHING`,
      [parsed.checkoutRequestId, request.body],
    )

    const verifiedSuccess = parsed.resultCode === '0'
    await pool.query(
      `INSERT INTO mpesa_payments
         (transaction_id,merchant_request_id,checkout_request_id,phone_number,amount_cents,status,
          mpesa_receipt,result_code,result_description,raw_callback,completed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         CASE WHEN $6='successful' THEN NOW() ELSE NULL END)
       ON CONFLICT (checkout_request_id) DO UPDATE SET
         status=EXCLUDED.status,
         mpesa_receipt=EXCLUDED.mpesa_receipt,
         result_code=EXCLUDED.result_code,
         result_description=EXCLUDED.result_description,
         phone_number=COALESCE(EXCLUDED.phone_number,mpesa_payments.phone_number),
         amount_cents=COALESCE(EXCLUDED.amount_cents,mpesa_payments.amount_cents),
         raw_callback=EXCLUDED.raw_callback,
         completed_at=CASE WHEN EXCLUDED.status='successful' THEN NOW() ELSE mpesa_payments.completed_at END`,
      [
        `daraja-${parsed.checkoutRequestId}`,
        parsed.merchantRequestId,
        parsed.checkoutRequestId,
        parsed.phoneNumber,
        parsed.amountCents,
        verifiedSuccess ? 'successful' : 'failed',
        parsed.mpesaReceipt,
        parsed.resultCode,
        parsed.resultDescription,
        request.body,
      ],
    )
    response.json({ resultCode: 0, resultDesc: 'Callback received.' })
  })

  app.get('/api/payments/mpesa/:transactionId', async (request, response) => {
    const result = await pool.query(
      `SELECT transaction_id, merchant_request_id, checkout_request_id, phone_number,
              amount_cents, status, mpesa_receipt, result_code, result_description,
              created_at, completed_at
       FROM mpesa_payments WHERE transaction_id=$1 OR checkout_request_id=$1
       ORDER BY created_at DESC LIMIT 1`,
      [request.params.transactionId],
    )
    if (result.rowCount === 0) {
      response.status(404).json({ error: 'Payment was not found.' })
      return
    }
    response.json(result.rows[0])
  })

  return { app, pool, businessRuntime }
}

async function start() {
  const { app, pool, businessRuntime } = await createApplication()
  const port = Number(process.env.PORT || 3000)
  const server = app.listen(port, () => console.log(`ABBAH SHOP server listening on port ${port}`))
  const shutdown = () => {
    server.close(async () => {
      try {
        await businessRuntime.close()
        await pool.end()
      } catch (error) {
        console.error('Unable to close cloud business storage cleanly:', error)
        process.exitCode = 1
      }
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return server
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}

module.exports = { createApplication, start }

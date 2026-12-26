const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const test = require('node:test')
const ownerAuth = require('../src/owner-auth.cjs')

const workerModule = import('../src/cloudflare-worker.mjs')
const testSecret = 'a-private-session-signing-secret-that-is-long-enough'
const testToken = 'a-private-sync-api-token-that-is-at-least-thirty-two-characters'
const hyperdrive = { connectionString: 'postgresql://test.invalid/abbah' }

function createWorkerWithClient(queryHandler) {
  let connectionCount = 0
  const worker = workerModule.then(({ createCloudflareWorker }) => createCloudflareWorker({
    createClient: () => ({
      async connect() { connectionCount += 1 },
      async query(sql, params) { return queryHandler(sql, params) },
      async end() {},
    }),
  }))
  return {
    worker,
    connectionCount: () => connectionCount,
  }
}

test('Cloudflare Worker health verifies database connectivity', async () => {
  const state = createWorkerWithClient(async (sql) => {
    assert.match(sql, /migration_state WHERE version=4/)
    return { rows: [{ migrations_ready: true }] }
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/health'), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
  })

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'ok' })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(state.connectionCount(), 1)
})

test('Cloudflare Worker does not report healthy before database migrations exist', async () => {
  const state = createWorkerWithClient(async () => ({ rows: [{ migrations_ready: false }] }))
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/health'), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
  })

  assert.equal(response.status, 503)
  assert.match((await response.json()).error, /migrations have not been applied/)
})

test('Cloudflare Worker reports a missing tenant schema migration without attempting runtime DDL', async () => {
  const state = createWorkerWithClient(async (sql) => {
    assert.match(sql, /migration_state WHERE version=5/)
    return { rows: [{ ready: false }] }
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/licenses/activate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
  })

  assert.equal(response.status, 503)
  assert.match((await response.json()).error, /migrations\/005_tenant_schema\.sql/)
})

test('Cloudflare Worker rejects sync requests before opening the database when token is invalid', async () => {
  const state = createWorkerWithClient(async () => {
    throw new Error('Database should not be reached.')
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/sync/status'), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
    SYNC_API_TOKEN: testToken,
  })

  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { error: 'Unauthorized.' })
  assert.equal(state.connectionCount(), 0)
})

test('tenant sync authenticates a tenant-specific token and scopes status queries to that tenant', async () => {
  const tenantId = '4f832e7a-b1fa-47c6-a09b-7cf07121a900'
  const token = 'tenant-specific-secret-token-that-is-long-enough'
  const tenantTokenHash = crypto.createHash('sha256').update(token).digest('hex')
  const queries = []
  const state = createWorkerWithClient(async (sql, params) => {
    queries.push({ sql, params })
    if (sql.includes('migration_state WHERE version=5')) return { rows: [{ ready: true }] }
    if (sql.includes('FROM tenant_sync_credentials')) {
      assert.deepEqual(params, [tenantId, tenantTokenHash])
      return { rows: [{ '?column?': 1 }], rowCount: 1 }
    }
    if (sql.includes('FROM tenant_cloud_records WHERE tenant_id=$1')) return { rows: [{ count: 3 }] }
    if (sql.includes('FROM tenant_cloud_change_events WHERE tenant_id=$1')) return { rows: [{ count: 2 }] }
    if (sql.includes('FROM tenant_cloud_sync_runs')) return { rows: [{ completed_at: '2026-01-01T00:00:00.000Z' }] }
    throw new Error(`Unexpected tenant sync query: ${sql}`)
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/tenant-sync/status', {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Abbah-Tenant': tenantId,
    },
  }), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
  })

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ready: true,
    records: 3,
    changes: 2,
    lastSyncedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(queries.some((query) => query.sql.includes('FROM cloud_records WHERE tenant_id')), false)
})

test('Cloudflare Worker refuses to replace synced data when a snapshot is incomplete', async () => {
  const statements = []
  const state = createWorkerWithClient(async (sql) => {
    statements.push(sql)
    if (sql.includes('SELECT status,expected_records')) {
      return { rows: [{ status: 'uploading', expected_records: 2 }], rowCount: 1 }
    }
    if (sql.includes('SELECT COUNT(*)::integer AS count FROM cloud_sync_stage')) {
      return { rows: [{ count: 1 }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request(
    'https://abbah-shop.workers.dev/api/sync/snapshots/123e4567-e89b-12d3-a456-426614174000/complete',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    },
  ), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
    SYNC_API_TOKEN: testToken,
  })

  assert.equal(response.status, 409)
  assert.match((await response.json()).error, /Snapshot is incomplete/)
  assert.ok(statements.includes('ROLLBACK'))
  assert.equal(statements.some((sql) => sql.includes('DELETE FROM cloud_records')), false)
})

test('Cloudflare Worker starts a snapshot only with the configured bearer token', async () => {
  let inserted
  const state = createWorkerWithClient(async (sql, params) => {
    if (sql.includes('INSERT INTO cloud_sync_runs')) inserted = params
    return { rows: [], rowCount: 1 }
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/sync/snapshots', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${testToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expectedRecords: 3 }),
  }), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
    SYNC_API_TOKEN: testToken,
  })

  assert.equal(response.status, 201)
  const body = await response.json()
  assert.match(body.runId, /^[0-9a-f-]{36}$/i)
  assert.deepEqual(inserted, [body.runId, 3])
})

test('Cloudflare Worker clearly rejects unsupported browser POS operations', async () => {
  const state = createWorkerWithClient(async () => {
    throw new Error('Unsupported routes must not open the database.')
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/business/getProducts'), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
  })

  assert.equal(response.status, 501)
  assert.match((await response.json()).error, /read-only owner dashboard/)
  assert.equal(state.connectionCount(), 0)
})

test('Cloudflare Worker challenges the owner password and signs an HTTPS session', async () => {
  const salt = crypto.randomBytes(16).toString('base64url')
  const verifier = crypto.randomBytes(32).toString('base64url')
  const passwordHash = ownerAuth.hashOwnerPasswordVerifier(verifier, salt, testSecret)
  const owner = {
    id: 'owner-1',
    name: 'Abbah Shop Owner',
    phone: '254700000001',
    role: 'owner',
  }
  const state = createWorkerWithClient(async (sql) => {
    if (sql.includes('SELECT password_hash FROM owner_credentials')) {
      return { rows: [{ password_hash: passwordHash }], rowCount: 1 }
    }
    if (sql.includes("WHERE table_name='users'")) {
      return { rows: [{ payload: owner }], rowCount: 1 }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
  const worker = await state.worker
  const env = {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
    OWNER_SESSION_SECRET: testSecret,
  }
  const challengeResponse = await worker.fetch(
    new Request('https://abbah-shop.workers.dev/api/owner/login-challenge'),
    env,
  )
  assert.deepEqual(await challengeResponse.json(), {
    algorithm: 'pbkdf2-sha256',
    iterations: ownerAuth.OWNER_PASSWORD_KDF_ITERATIONS,
    salt,
  })

  const loginResponse = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/owner/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0700000001', passwordVerifier: verifier }),
  }), env)
  assert.equal(loginResponse.status, 200)
  assert.deepEqual(await loginResponse.json(), { authenticated: true, user: owner })
  const cookie = loginResponse.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Secure/)
  assert.match(cookie, /SameSite=Strict/)
})

test('Cloudflare Worker activates an owner from the one-time code and stores only a peppered verifier', async () => {
  const activation = ownerAuth.createOwnerActivationCode()
  const salt = crypto.randomBytes(16).toString('base64url')
  const verifier = crypto.randomBytes(32).toString('base64url')
  const owner = { id: 'owner-1', phone: '254700000001', role: 'owner' }
  let savedPasswordHash
  const state = createWorkerWithClient(async (sql, params) => {
    if (sql.includes("WHERE table_name='users'")) {
      return { rows: [{ payload: owner }], rowCount: 1 }
    }
    if (sql.includes('SELECT code_hash FROM owner_activation_codes')) {
      return { rows: [{ code_hash: activation.codeHash }], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO owner_credentials')) savedPasswordHash = params[0]
    return { rows: [], rowCount: 1 }
  })
  const worker = await state.worker
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/api/owner/activate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '0700000001',
      activationCode: activation.code,
      passwordLength: 22,
      passwordSalt: salt,
      passwordVerifier: verifier,
    }),
  }), {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
    OWNER_SESSION_SECRET: testSecret,
  })

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { activated: true })
  assert.equal(typeof savedPasswordHash, 'string')
  assert.equal(savedPasswordHash.includes(verifier), false)
  assert.equal(ownerAuth.verifyOwnerPasswordVerifier(verifier, savedPasswordHash, testSecret), true)
})

test('tenant owner dashboard scopes sessions and overview queries to the selected business', async () => {
  const tenantId = '4f832e7a-b1fa-47c6-a09b-7cf07121a900'
  const otherTenantId = 'a3c6b7f8-55de-4cdf-9c2c-bdd953ce0930'
  const passwordHash = ownerAuth.hashOwnerPasswordVerifier(
    crypto.randomBytes(32).toString('base64url'),
    crypto.randomBytes(16).toString('base64url'),
    testSecret,
  )
  const sessionSecret = crypto.createHmac('sha256', testSecret).update(passwordHash).digest('hex')
  const session = ownerAuth.createTenantOwnerSession(sessionSecret, tenantId)
  const queries = []
  const state = createWorkerWithClient(async (sql, params = []) => {
    queries.push({ sql, params })
    if (sql.includes('migration_state WHERE version=5')) return { rows: [{ ready: true }] }
    if (sql.includes('FROM cloud_tenants WHERE business_code=$1')) {
      const id = params[0] === 'SHOP-ONE' ? tenantId : otherTenantId
      return { rows: [{ tenant_id: id, business_code: params[0] }], rowCount: 1 }
    }
    if (sql.includes('FROM tenant_owner_credentials')) {
      return { rows: [{ password_hash: passwordHash }], rowCount: 1 }
    }
    if (sql.includes('FROM tenant_cloud_records') && sql.includes('GROUP BY table_name')) {
      assert.deepEqual(params, [tenantId])
      return { rows: [{ table_name: 'products', count: 2 }] }
    }
    if (sql.includes('FROM tenant_cloud_records') && sql.includes("table_name='sales'")) {
      assert.deepEqual(params, [tenantId])
      return { rows: [{ record_id: 'sale-1', payload: { total: 50 } }] }
    }
    if (sql.includes('FROM tenant_cloud_records') && sql.includes("table_name='audit_log'")) {
      assert.deepEqual(params, [tenantId])
      return { rows: [] }
    }
    if (sql.includes('FROM tenant_cloud_change_events') && sql.includes('ORDER BY occurred_at')) {
      assert.deepEqual(params, [tenantId])
      return { rows: [{ event_id: 'event-1', table_name: 'products', record_id: 'product-1', operation: 'upsert', payload: { record: { name: 'Tenant product' } }, occurred_at: '2026-01-01T00:00:00.000Z' }] }
    }
    if (sql.includes('FROM tenant_cloud_change_events') && sql.includes('COUNT(*)')) {
      assert.deepEqual(params, [tenantId])
      return { rows: [{ count: 1 }] }
    }
    if (sql.includes('FROM tenant_cloud_sync_runs')) {
      assert.deepEqual(params, [tenantId])
      return { rows: [{ completed_at: '2026-01-01T00:00:00.000Z' }] }
    }
    throw new Error(`Unexpected tenant dashboard query: ${sql}`)
  })
  const worker = await state.worker
  const env = {
    NODE_ENV: 'production',
    HYPERDRIVE: hyperdrive,
    OWNER_SESSION_SECRET: testSecret,
  }
  const request = (businessCode) => new Request('https://abbah-shop.workers.dev/api/owner/overview', {
    headers: {
      Cookie: `abbah_owner_session=${session}`,
      'X-Abbah-Business-Code': businessCode,
    },
  })

  const response = await worker.fetch(request('SHOP-ONE'), env)
  assert.equal(response.status, 200)
  const overview = await response.json()
  assert.equal(overview.counts.products, 2)
  assert.equal(overview.counts.cloud_change_events, 1)
  assert.equal(overview.recentSales[0].total, 50)
  assert.equal(overview.recentChanges[0].name, 'Tenant product')

  const queriesBeforeOtherTenant = queries.length
  const otherResponse = await worker.fetch(request('SHOP-TWO'), env)
  assert.equal(otherResponse.status, 401)
  assert.match((await otherResponse.json()).error, /sign-in/)
  assert.equal(queries.slice(queriesBeforeOtherTenant).some(({ sql }) => sql.includes('FROM tenant_cloud_records')), false)
})

test('Cloudflare Worker passes static paths to its assets binding', async () => {
  let requestedAsset
  const worker = await workerModule.then(({ createCloudflareWorker }) => createCloudflareWorker())
  const response = await worker.fetch(new Request('https://abbah-shop.workers.dev/online'), {
    ASSETS: {
      async fetch(request) {
        requestedAsset = new URL(request.url).pathname
        return new Response('dashboard')
      },
    },
  })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'dashboard')
  assert.equal(requestedAsset, '/online')
})

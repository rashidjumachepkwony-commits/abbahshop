const test = require('node:test')
const assert = require('node:assert/strict')
const {
  createOwnerActivationCode,
  normalizeCloudSyncConfig,
  runCloudSync,
  testCloudConnection,
} = require('../electron/cloud-sync.cjs')

test('cloud sync requires HTTPS except for local development endpoints', () => {
  assert.equal(normalizeCloudSyncConfig({
    apiBaseUrl: 'https://cloud.example.test/',
    token: 'x'.repeat(32),
  }).apiBaseUrl, 'https://cloud.example.test')
  assert.equal(normalizeCloudSyncConfig({
    apiBaseUrl: 'http://localhost:3000',
    token: 'x'.repeat(32),
  }).apiBaseUrl, 'http://localhost:3000')
  assert.throws(() => normalizeCloudSyncConfig({
    apiBaseUrl: 'http://public.example.test',
    token: 'x'.repeat(32),
  }), /requires HTTPS/)
  assert.throws(() => normalizeCloudSyncConfig({
    apiBaseUrl: 'https://user:password@cloud.example.test',
    token: 'x'.repeat(32),
  }), /must not contain credentials/)
})

test('routes tenant-paired connections to isolated sync endpoints with the tenant identifier', async () => {
  const originalFetch = global.fetch
  const calls = []
  const tenantId = '4f832e7a-b1fa-47c6-a09b-7cf07121a900'
  const config = normalizeCloudSyncConfig({
    apiBaseUrl: 'https://cloud.example.test/',
    token: 't'.repeat(32),
    tenantId: tenantId.toUpperCase(),
  })
  assert.equal(config.tenantId, tenantId)
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    return {
      ok: true,
      json: async () => String(url).endsWith('/health')
        ? { status: 'ok' }
        : { ready: true, records: 0, changes: 0 },
    }
  }

  try {
    await testCloudConnection(config)
    const syncCall = calls.find((call) => call.url.endsWith('/api/tenant-sync/status'))
    assert.ok(syncCall)
    assert.equal(syncCall.options.headers['X-Abbah-Tenant'], tenantId)
    assert.equal(syncCall.options.headers.Authorization, `Bearer ${'t'.repeat(32)}`)
    assert.equal(calls.some((call) => call.url.endsWith('/api/sync/status')), false)
  } finally {
    global.fetch = originalFetch
  }
})

test('creates owner activation codes through the paired tenant endpoint', async () => {
  const originalFetch = global.fetch
  const calls = []
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    return {
      ok: true,
      json: async () => ({
        activationCode: 'one-time-owner-activation-code',
        expiresAt: '2026-12-23T09:15:00.000Z',
      }),
    }
  }

  try {
    const result = await createOwnerActivationCode({
      apiBaseUrl: 'https://cloud.example.test',
      token: 't'.repeat(32),
      tenantId: '4f832e7a-b1fa-47c6-a09b-7cf07121a900',
    })
    assert.equal(result.activationCode, 'one-time-owner-activation-code')
    assert.equal(calls[0].url, 'https://cloud.example.test/api/tenant-owner/activation-code')
    assert.equal(calls[0].options.headers['X-Abbah-Tenant'], '4f832e7a-b1fa-47c6-a09b-7cf07121a900')
  } finally {
    global.fetch = originalFetch
  }
})

test('initial snapshot and queued changes use the authenticated cloud API', async () => {
  const originalFetch = global.fetch
  const calls = []
  let synced = false
  let snapshotMarkedComplete = false
  const store = {
    exportCloudSnapshot: () => [{
      tableName: 'products',
      recordId: '["product-1"]',
      record: { id: 'product-1', name: 'Test item' },
    }],
    getPendingCloudChanges: () => synced ? [] : [{
      id: 'change-1',
      operation: 'upsert',
      payload: JSON.stringify({
        tableName: 'products',
        recordId: '["product-1"]',
        record: { id: 'product-1', name: 'Updated item' },
      }),
      created_at: '2026-12-23T09:00:00.000Z',
    }],
    markCloudChangesSynced: (ids) => {
      synced = ids.length === 1
      return ids.length
    },
    deferCloudChanges: () => 0,
    getCloudSyncCounts: () => ({ pending: 0, synced: 1 }),
  }
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    let response = {}
    if (String(url).endsWith('/api/sync/snapshots')) response = { runId: 'snapshot-run-1' }
    if (String(url).includes('/batch')) response = { receivedRecords: 1 }
    if (String(url).endsWith('/api/sync/changes')) response = { accepted: 1 }
    return { ok: true, json: async () => response }
  }

  try {
    const result = await runCloudSync(store, {
      apiBaseUrl: 'https://cloud.example.test',
      token: 't'.repeat(32),
      initialSnapshotComplete: false,
    }, async () => { snapshotMarkedComplete = true })
    assert.equal(snapshotMarkedComplete, true)
    assert.equal(result.snapshotRecords, 1)
    assert.equal(result.uploadedChanges, 1)
    assert.equal(result.pending, 0)
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${'t'.repeat(32)}`)
    assert.equal(calls.some((call) => call.url.endsWith('/api/sync/snapshots/snapshot-run-1/complete')), true)
  } finally {
    global.fetch = originalFetch
  }
})

const SNAPSHOT_BATCH_SIZE = 10
const CHANGE_BATCH_SIZE = 50

function normalizeCloudSyncConfig(input, allowEmptyToken = false) {
  if (!input || typeof input !== 'object') throw new Error('Cloud sync settings are required.')
  if (typeof input.apiBaseUrl !== 'string') throw new Error('Enter the cloud server URL.')
  let url
  try {
    url = new URL(input.apiBaseUrl.trim())
  } catch {
    throw new Error('Enter a valid cloud server URL.')
  }
  const localHost = ['localhost', '127.0.0.1', '::1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(localHost && url.protocol === 'http:')) {
    throw new Error('Cloud sync requires HTTPS. HTTP is allowed only for a local test server.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The cloud server URL must not contain credentials, query parameters, or a fragment.')
  }
  const token = typeof input.token === 'string' ? input.token.trim() : ''
  if (!allowEmptyToken && token.length < 32) throw new Error('The cloud sync token must be at least 32 characters.')
  if (token && token.length > 256) throw new Error('The cloud sync token is too long.')
  const tenantId = typeof input.tenantId === 'string' ? input.tenantId.trim() : ''
  if (tenantId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw new Error('The paired business identifier is invalid.')
  }
  return {
    apiBaseUrl: url.toString().replace(/\/+$/, ''),
    ...(token ? { token } : {}),
    ...(tenantId ? { tenantId: tenantId.toLowerCase() } : {}),
  }
}

async function requestCloud(config, route, options = {}) {
  const requestRoute = config.tenantId ? route.replace(/^\/api\/sync(?=\/|$)/, '/api/tenant-sync') : route
  let response
  try {
    response = await fetch(`${config.apiBaseUrl}${requestRoute}`, {
      ...options,
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(config.tenantId ? { 'X-Abbah-Tenant': config.tenantId } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    })
  } catch (error) {
    throw new Error(`Cloud sync connection failed: ${error.message}`)
  }
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(body.error || `Cloud sync server returned HTTP ${response.status}.`)
  }
  return body
}

async function testCloudConnection(config) {
  const health = await requestCloud(config, '/health')
  if (health.status !== 'ok') throw new Error('The cloud server health check did not succeed.')
  const syncStatus = await requestCloud(config, '/api/sync/status')
  if (syncStatus.ready !== true) throw new Error('The cloud sync endpoint is not ready.')
  return syncStatus
}

async function createOwnerActivationCode(config) {
  const route = config.tenantId
    ? '/api/tenant-owner/activation-code'
    : '/api/owner/activation-code'
  const result = await requestCloud(config, route, {
    method: 'POST',
    body: JSON.stringify({}),
  })
  if (typeof result.activationCode !== 'string' || typeof result.expiresAt !== 'string') {
    throw new Error('Cloud server did not create an owner activation code.')
  }
  return { activationCode: result.activationCode, expiresAt: result.expiresAt }
}

async function uploadCloudSnapshot(store, config, onSnapshotComplete) {
  const records = store.exportCloudSnapshot()
  const { runId } = await requestCloud(config, '/api/sync/snapshots', {
    method: 'POST',
    body: JSON.stringify({ expectedRecords: records.length }),
  })
  if (typeof runId !== 'string') throw new Error('Cloud server did not start a snapshot upload.')

  try {
    for (let index = 0; index < records.length; index += SNAPSHOT_BATCH_SIZE) {
      const items = records.slice(index, index + SNAPSHOT_BATCH_SIZE)
      await requestCloud(config, `/api/sync/snapshots/${encodeURIComponent(runId)}/batch`, {
        method: 'POST',
        body: JSON.stringify({ items }),
      })
    }
    await requestCloud(config, `/api/sync/snapshots/${encodeURIComponent(runId)}/complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  } catch (error) {
    try {
      await requestCloud(config, `/api/sync/snapshots/${encodeURIComponent(runId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
    } catch (cancelError) {
      throw new Error(`${error.message} Snapshot cleanup also failed: ${cancelError.message}`)
    }
    throw error
  }
  if (onSnapshotComplete) await onSnapshotComplete()
  return records.length
}

async function syncPendingCloudChanges(store, config) {
  let uploaded = 0
  for (let batchNumber = 0; batchNumber < 20; batchNumber += 1) {
    const changes = store.getPendingCloudChanges(CHANGE_BATCH_SIZE)
    if (changes.length === 0) break
    try {
      const response = await requestCloud(config, '/api/sync/changes', {
        method: 'POST',
        body: JSON.stringify({
          changes: changes.map((change) => ({
            id: change.id,
            operation: change.operation,
            payload: change.payload,
            createdAt: change.created_at,
          })),
        }),
      })
      if (response.accepted !== changes.length) throw new Error('The cloud server did not accept the complete change batch.')
      store.markCloudChangesSynced(changes.map((change) => change.id))
      uploaded += changes.length
    } catch (error) {
      store.deferCloudChanges(changes.map((change) => change.id), error.message)
      throw error
    }
  }
  return uploaded
}

async function runCloudSync(store, config, onSnapshotComplete) {
  const normalized = normalizeCloudSyncConfig(config)
  const snapshotRecords = config.initialSnapshotComplete
    ? 0
    : await uploadCloudSnapshot(store, normalized, onSnapshotComplete)
  const uploadedChanges = await syncPendingCloudChanges(store, normalized)
  return {
    snapshotRecords,
    uploadedChanges,
    ...store.getCloudSyncCounts(),
    lastSyncAt: new Date().toISOString(),
    initialSnapshotComplete: true,
  }
}

module.exports = {
  createOwnerActivationCode,
  normalizeCloudSyncConfig,
  runCloudSync,
  testCloudConnection,
}

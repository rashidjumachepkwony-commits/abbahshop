const TABLE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,79}$/
const SENSITIVE_FIELD_PATTERN = /password|secret|credential|passkey|consumer.?key|api.?key|access.?key|private.?key|token|recovery|license|licence|encrypted|configuration|attachment|image|blob|binary|ip_address|file_path/i

function assertTableName(value) {
  if (typeof value !== 'string' || !TABLE_NAME_PATTERN.test(value) || value.startsWith('sqlite_')) {
    throw new Error('Cloud sync table name is invalid.')
  }
  return value
}

function assertRecordId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) {
    throw new Error('Cloud sync record identifier is invalid.')
  }
  return value
}

function assertSafeValue(value) {
  if (Array.isArray(value)) {
    for (const item of value) assertSafeValue(item)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, nestedValue] of Object.entries(value)) {
    if (SENSITIVE_FIELD_PATTERN.test(key)) throw new Error('Cloud sync record contains a restricted field.')
    assertSafeValue(nestedValue)
  }
}

function assertSafeRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Cloud sync record must be an object.')
  }
  assertSafeValue(value)
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 200_000) {
    throw new Error('Cloud sync record exceeds the allowed size.')
  }
  return value
}

function normalizeSnapshotItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    throw new Error('Cloud sync batch must contain between 1 and 100 records.')
  }
  return items.map((item) => ({
    tableName: assertTableName(item?.tableName),
    recordId: assertRecordId(item?.recordId),
    record: assertSafeRecord(item?.record),
  }))
}

function normalizeChangeEvents(events) {
  if (!Array.isArray(events) || events.length === 0 || events.length > 200) {
    throw new Error('Cloud sync batch must contain between 1 and 200 changes.')
  }
  return events.map((event) => {
    const payload = typeof event?.payload === 'string' ? JSON.parse(event.payload) : event?.payload
    const tableName = assertTableName(payload?.tableName)
    const recordId = assertRecordId(payload?.recordId)
    if (!['upsert', 'delete'].includes(event.operation)) throw new Error('Cloud sync operation is invalid.')
    const record = event.operation === 'upsert' ? assertSafeRecord(payload?.record) : null
    if (typeof event.id !== 'string' || event.id.length === 0 || event.id.length > 100) {
      throw new Error('Cloud sync event identifier is invalid.')
    }
    const occurredAt = new Date(event.createdAt)
    if (!Number.isFinite(occurredAt.getTime())) throw new Error('Cloud sync event timestamp is invalid.')
    return { id: event.id, tableName, recordId, operation: event.operation, record, occurredAt }
  })
}

module.exports = { assertRecordId, assertSafeRecord, assertTableName, normalizeChangeEvents, normalizeSnapshotItems }

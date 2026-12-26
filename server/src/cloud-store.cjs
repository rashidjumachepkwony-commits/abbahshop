const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require(path.join(__dirname, '..', '..', 'electron', 'store.cjs'))

const MAX_SNAPSHOT_RECORDS = 2_000_000
const ADVISORY_LOCK_KEY = 'abbah-shop-business-store'

async function lockCloudBusinessData(client) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ADVISORY_LOCK_KEY])
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function parsePrimaryKey(recordId, table) {
  let values
  try {
    values = JSON.parse(recordId)
  } catch {
    throw new Error(`Cloud record key for "${table.name}" is invalid.`)
  }
  if (!Array.isArray(values) || values.length !== table.primaryKey.length) {
    throw new Error(`Cloud record key for "${table.name}" does not match its schema.`)
  }
  return values
}

function hydrateSnapshot(store, snapshot) {
  if (!Array.isArray(snapshot) || snapshot.length > MAX_SNAPSHOT_RECORDS) {
    throw new Error('Cloud business snapshot is invalid or exceeds the supported record limit.')
  }
  const tables = new Map(store.cloudSyncTables().map((table) => [table.name, table]))
  const schemaColumns = new Map()
  for (const table of tables.values()) {
    schemaColumns.set(table.name, store.db.prepare(
      `PRAGMA table_info(${quoteIdentifier(table.name)})`,
    ).all())
  }

  const normalized = snapshot.map((item) => {
    if (!item || typeof item.tableName !== 'string' || typeof item.recordId !== 'string'
      || !item.record || typeof item.record !== 'object' || Array.isArray(item.record)) {
      throw new Error('A cloud business snapshot record is malformed.')
    }
    const table = tables.get(item.tableName)
    if (!table) throw new Error(`Cloud business snapshot contains unsupported table "${item.tableName}".`)
    const allowedColumns = new Set(table.exportColumns.map((column) => column.name))
    for (const [columnName, value] of Object.entries(item.record)) {
      if (!allowedColumns.has(columnName)) {
        throw new Error(`Cloud record "${item.tableName}" contains unsupported or sensitive column "${columnName}".`)
      }
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
        throw new Error(`Cloud record "${item.tableName}.${columnName}" has an unsupported value.`)
      }
    }
    return { ...item, table }
  })

  store.db.exec('PRAGMA foreign_keys = OFF')
  try {
    store.db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of tables.values()) {
        store.db.exec(`DELETE FROM ${quoteIdentifier(table.name)}`)
      }
      for (const item of normalized) {
        const values = { ...item.record }
        const primaryKeyValues = item.table.usesRowId
          ? []
          : parsePrimaryKey(item.recordId, item.table)
        item.table.primaryKey.forEach((column, index) => {
          if (values[column.name] === undefined) values[column.name] = primaryKeyValues[index]
        })
        if (item.table.name === 'users') {
          const columns = schemaColumns.get(item.table.name)
          if (columns.some((column) => column.name === 'password_salt' && values.password_salt === undefined)) {
            values.password_salt = crypto.randomBytes(16).toString('hex')
          }
          if (columns.some((column) => column.name === 'password_hash' && values.password_hash === undefined)) {
            values.password_hash = crypto.randomBytes(64)
          }
        }

        const insertColumns = []
        if (item.table.usesRowId) {
          const rowId = Number(item.recordId)
          if (!Number.isSafeInteger(rowId) || rowId < 1) {
            throw new Error(`Cloud row identifier for "${item.table.name}" is invalid.`)
          }
          insertColumns.push(['rowid', rowId])
        }
        for (const column of schemaColumns.get(item.table.name)) {
          if (values[column.name] !== undefined) insertColumns.push([column.name, values[column.name]])
        }
        const columnSql = insertColumns.map(([name]) => quoteIdentifier(name)).join(',')
        const placeholders = insertColumns.map(() => '?').join(',')
        store.db.prepare(
          `INSERT INTO ${quoteIdentifier(item.table.name)} (${columnSql}) VALUES (${placeholders})`,
        ).run(...insertColumns.map(([, value]) => value))
      }
      store.db.exec('COMMIT')
    } catch (error) {
      store.db.exec('ROLLBACK')
      throw error
    }
  } finally {
    store.db.exec('PRAGMA foreign_keys = ON')
  }

  const violations = store.db.prepare('PRAGMA foreign_key_check').all()
  if (violations.length > 0) {
    throw new Error(`Cloud business snapshot has ${violations.length} invalid foreign-key reference(s).`)
  }
}

function diffSnapshots(previous, current) {
  const keyOf = (item) => `${item.tableName}\0${item.recordId}`
  const previousByKey = new Map(previous.map((item) => [keyOf(item), item]))
  const currentByKey = new Map(current.map((item) => [keyOf(item), item]))
  const changes = []

  for (const [key, item] of currentByKey) {
    const prior = previousByKey.get(key)
    if (!prior || stableJson(prior.record) !== stableJson(item.record)) {
      changes.push({ operation: 'upsert', ...item })
    }
  }
  for (const [key, item] of previousByKey) {
    if (!currentByKey.has(key)) {
      changes.push({ operation: 'delete', tableName: item.tableName, recordId: item.recordId })
    }
  }
  return changes
}

function createCloudStoreRuntime(pool) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('A PostgreSQL pool is required.')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-cloud-store-'))
  const store = new Store(path.join(directory, 'business.sqlite'))
  let queue = Promise.resolve()
  let closed = false

  function serialize(operation) {
    const result = queue.then(operation, operation)
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  async function persistChanges(client, changes) {
    for (const change of changes) {
      const occurredAt = new Date().toISOString()
      const payload = {
        tableName: change.tableName,
        recordId: change.recordId,
        ...(change.operation === 'upsert' ? { record: change.record } : {}),
      }
      await client.query(
        `INSERT INTO cloud_change_events (event_id,table_name,record_id,operation,payload,occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_id) DO NOTHING`,
        [crypto.randomUUID(), change.tableName, change.recordId, change.operation, payload, occurredAt],
      )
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
          [change.tableName, change.recordId, change.record, occurredAt],
        )
      }
    }
  }

  async function withBusinessStore(callback, requestMetadata = null) {
    if (typeof callback !== 'function') throw new Error('A business-store callback is required.')
    return serialize(async () => {
      if (closed) throw new Error('Cloud business store is closed.')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await lockCloudBusinessData(client)
        const result = await client.query(
          'SELECT table_name,record_id,payload FROM cloud_records ORDER BY table_name,record_id LIMIT $1',
          [MAX_SNAPSHOT_RECORDS + 1],
        )
        if (result.rowCount > MAX_SNAPSHOT_RECORDS) {
          throw new Error('Cloud business data exceeds the supported record limit.')
        }
        const previous = result.rows.map((row) => ({
          tableName: row.table_name,
          recordId: row.record_id,
          record: row.payload,
        }))
        hydrateSnapshot(store, previous)
        const user = store.db.prepare(
          `SELECT id,name,phone,role FROM users WHERE role='owner' ORDER BY created_at LIMIT 1`,
        ).get()
        if (!user) {
          throw new Error('No owner account is synced to the cloud yet. Sign in on the desktop and run the initial cloud sync first.')
        }
        let requestHash
        if (requestMetadata) {
          requestHash = crypto.createHash('sha256').update(stableJson({
            operation: requestMetadata.operation,
            args: requestMetadata.args,
          })).digest('hex')
          const previousRequest = await client.query(
            `SELECT owner_user_id,operation,request_hash,response
             FROM cloud_business_requests WHERE request_id=$1`,
            [requestMetadata.requestId],
          )
          if (previousRequest.rowCount > 0) {
            const previous = previousRequest.rows[0]
            if (previous.owner_user_id !== user.id
              || previous.operation !== requestMetadata.operation
              || previous.request_hash !== requestHash) {
              const error = new Error('This request identifier was already used for a different business operation.')
              error.code = 'BUSINESS_REQUEST_CONFLICT'
              throw error
            }
            await client.query('COMMIT')
            return previous.response
          }
        }
        const value = await callback({ store, user })
        const current = store.exportCloudSnapshot()
        await persistChanges(client, diffSnapshots(previous, current))
        if (requestMetadata) {
          await client.query(
            `INSERT INTO cloud_business_requests
              (request_id,owner_user_id,operation,request_hash,response)
             VALUES ($1,$2,$3,$4,$5)`,
            [requestMetadata.requestId, user.id, requestMetadata.operation, requestHash, value],
          )
        }
        await client.query('COMMIT')
        return value
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    })
  }

  async function close() {
    return serialize(async () => {
      if (closed) return
      closed = true
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })
  }

  return { close, withBusinessStore }
}

module.exports = { createCloudStoreRuntime, diffSnapshots, hydrateSnapshot, lockCloudBusinessData }

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../../electron/store.cjs')
const { diffSnapshots, hydrateSnapshot } = require('../src/cloud-store.cjs')

function withTemporaryStore(callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-cloud-store-test-'))
  const store = new Store(path.join(directory, 'business.sqlite'))
  try {
    return callback(store)
  } finally {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test('hydrates sanitized owner records without restoring password credentials', () => {
  withTemporaryStore((store) => {
    hydrateSnapshot(store, [{
      tableName: 'users',
      recordId: JSON.stringify(['owner-1']),
      record: {
        id: 'owner-1',
        name: 'ABBAH SHOP Owner',
        phone: '254700000001',
        role: 'owner',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    }])

    const user = store.db.prepare('SELECT id,name,phone,role,password_salt,password_hash FROM users').get()
    assert.equal(user.id, 'owner-1')
    assert.equal(user.role, 'owner')
    assert.match(user.password_salt, /^[a-f0-9]{32}$/)
    assert.ok(user.password_hash instanceof Uint8Array)
    assert.equal(user.password_hash.length, 64)
  })
})

test('rejects cloud records that contain credential columns', () => {
  withTemporaryStore((store) => {
    assert.throws(() => hydrateSnapshot(store, [{
      tableName: 'users',
      recordId: JSON.stringify(['owner-1']),
      record: { id: 'owner-1', password_hash: 'secret' },
    }]), /unsupported or sensitive column/)
  })
})

test('diffs cloud snapshots into upserts and deletes independent of object key order', () => {
  const previous = [
    { tableName: 'products', recordId: '["p1"]', record: { id: 'p1', name: 'Radio', stock: 2 } },
    { tableName: 'products', recordId: '["p2"]', record: { id: 'p2', name: 'Cable', stock: 4 } },
  ]
  const current = [
    { tableName: 'products', recordId: '["p1"]', record: { stock: 3, name: 'Radio', id: 'p1' } },
  ]

  assert.deepEqual(diffSnapshots(previous, current), [
    { operation: 'upsert', ...current[0] },
    { operation: 'delete', tableName: 'products', recordId: '["p2"]' },
  ])
})

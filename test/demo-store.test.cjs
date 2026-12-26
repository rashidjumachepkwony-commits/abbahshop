const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const test = require('node:test')
const { createDemoStore, disposeDemoStore } = require('../electron/demo-store.cjs')

test('demo data is seeded in a disposable temporary store', () => {
  const demo = createDemoStore()
  try {
    assert.equal(demo.store.setupRequired(), false)
    assert.equal(demo.store.listProducts().length, 3)
    assert.equal(demo.store.listSalesHistory().length, 1)
    assert.ok(demo.store.getOpenShift(demo.cashier.id))
    assert.ok(demo.store.listStaff().some((staff) => staff.role === 'cashier'))
    assert.equal(demo.directory.startsWith(os.tmpdir()), true)
  } finally {
    disposeDemoStore(demo)
  }
  assert.equal(fs.existsSync(demo.directory), false)
})

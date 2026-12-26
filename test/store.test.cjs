const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../electron/store.cjs')
const XLSX = require('xlsx')
const { readProductImportFile } = require('../electron/product-import.cjs')

function createStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-shop-test-'))
  const store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { store, directory }
}

test('requires first-run owner setup and verifies the privately created password', (t) => {
  const { store } = createStore(t)
  assert.equal(store.setupRequired(), true)
  assert.throws(() => store.createOwner({ name: 'Owner', phone: '12345', password: 'secret1' }), /254XXXXXXXXX/)
  const user = store.createOwner({ name: 'Shop Owner', phone: '+254 712 345 678', password: 'private-pass' })
  assert.equal(user.role, 'owner')
  assert.equal(user.phone, '254712345678')
  assert.equal(store.setupRequired(), false)
  assert.equal(store.login('254712345678', 'private-pass').id, user.id)
  assert.equal(store.login('254712345678', 'wrong-password'), null)
  assert.throws(() => store.createOwner({ name: 'Second Owner', phone: '254700000001', password: 'private-pass' }), /already been completed/)
})

test('deletes only unused zero-stock products and records the action', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Unused product',
    barcode: '',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 200,
    stock: 0,
    minimumStock: 0,
    unit: 'each',
  })

  assert.deepEqual(store.deleteProduct(product.id, owner.id), { id: product.id, deleted: true })
  assert.equal(store.getProduct(product.id), null)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='product.deleted' AND entity_id=?").get(product.id).count, 1)
})

test('blocks deleting products with stock or recorded movement history', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Tracked product',
    barcode: '',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 200,
    stock: 1,
    minimumStock: 0,
    unit: 'each',
  }, owner.id)

  assert.throws(() => store.deleteProduct(product.id, owner.id), /stock is zero/)
  store.adjustStock(product.id, -1, 'Count correction', owner.id)
  assert.equal(store.getProduct(product.id).stock, 0)
  assert.throws(() => store.deleteProduct(product.id, owner.id), /recorded history/)
  assert.equal(store.getProduct(product.id).id, product.id)
})

test('fresh-start reset clears shop records but preserves app/device reference data', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Reset product',
    barcode: '',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 200,
    stock: 0,
    minimumStock: 0,
    unit: 'each',
  })
  store.db.prepare('INSERT INTO system_settings (key,value,updated_at) VALUES (?,?,?)')
    .run('terminal_id', 'ABBAH-TEST', new Date().toISOString())
  const sampleCount = store.db.prepare('SELECT COUNT(*) AS count FROM supermarket_sample_products').get().count
  const systemAccountCount = store.db.prepare('SELECT COUNT(*) AS count FROM accounts WHERE is_system=1').get().count

  const result = store.resetBusinessData()

  assert.equal(result.clearedTables > 0, true)
  assert.equal(store.setupRequired(), true)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM products').get().count, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM system_settings WHERE key=? AND value=?').get('terminal_id', 'ABBAH-TEST').count, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM supermarket_sample_products').get().count, sampleCount)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM accounts WHERE is_system=1').get().count, systemAccountCount)
  assert.equal(store.getProduct(product.id), null)
  assert.equal(store.login(owner.phone, 'private-pass'), null)
})

test('rejects ambiguous non-boolean staff permission updates', (t) => {
  const { store } = createStore(t)
  store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  assert.throws(() => store.setPermission('cashier', 'stock.adjust', 'false'), /true or false/)
  assert.equal(store.listPermissions('cashier').find((entry) => entry.permission === 'stock.adjust').allowed, 0)
  assert.equal(store.setPermission('cashier', 'stock.adjust', true).find((entry) => entry.permission === 'stock.adjust').allowed, 1)
})

test('backfills transaction business dates from the recorded timestamp during v22 migration', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-shop-transaction-date-migration-'))
  const filename = path.join(directory, 'shop.sqlite')
  const store = new Store(filename)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const customer = store.saveCustomer({ name: 'Credit customer', creditLimitCents: 100000 }, owner.id)
  const product = store.createProduct({
    name: 'Credit migration item',
    barcode: '',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 10000,
    stock: 2,
    minimumStock: 0,
    unit: 'each',
  })
  const sale = store.advancedCheckout(owner.id, 'date-migration-sale', [
    { productId: product.id, quantity: 1 },
  ], [{ method: 'credit', amountCents: 0 }], customer.id)
  store.recordCustomerPayments(owner.id, customer.id, [{ method: 'cash', amountCents: 1000 }], [sale.id], 'date-migration-payment', '2020-01-02')
  const creditor = store.saveCreditor({ name: 'Migration creditor', openingBalanceCents: 1000 }, owner.id)
  const paymentId = store.db.prepare('SELECT id FROM customer_payments').get().id
  const creditorTransactionId = store.db.prepare('SELECT id FROM creditor_transactions WHERE creditor_id=?').get(creditor.id).id
  store.close()

  const database = new (require('node:sqlite').DatabaseSync)(filename)
  database.prepare("UPDATE customer_payments SET transaction_date='',created_at=? WHERE id=?")
    .run('2020-01-01T22:30:00.000Z', paymentId)
  database.prepare("UPDATE creditor_transactions SET transaction_date='',created_at=? WHERE id=?")
    .run('2020-01-01T22:30:00.000Z', creditorTransactionId)
  database.exec('PRAGMA user_version=21')
  database.close()

  const upgraded = new Store(filename)
  t.after(() => {
    upgraded.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 26)
  assert.equal(upgraded.db.prepare('SELECT transaction_date FROM customer_payments WHERE id=?').get(paymentId).transaction_date, '2020-01-02')
  assert.equal(upgraded.db.prepare('SELECT transaction_date FROM creditor_transactions WHERE id=?').get(creditorTransactionId).transaction_date, '2020-01-02')
  assert.equal(upgraded.db.prepare('SELECT balance_cents FROM sales WHERE id=?').get(sale.id).balance_cents, 9000)
  const backupName = fs.readdirSync(path.join(directory, 'backups')).find((name) => /^before-v22-.+\.sqlite$/.test(name))
  assert.ok(backupName)
  const backup = new (require('node:sqlite').DatabaseSync)(path.join(directory, 'backups', backupName))
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 21)
  assert.equal(backup.prepare('SELECT transaction_date FROM customer_payments WHERE id=?').get(paymentId).transaction_date, '')
  backup.close()
})

test('migrates v17 databases to a seeded Chart of Accounts without changing existing records', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-shop-account-migration-'))
  const filename = path.join(directory, 'shop.sqlite')
  const store = new Store(filename)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Existing stock item',
    barcode: 'ACCOUNT-MIGRATION-001',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 200,
    stock: 7,
    minimumStock: 0,
    unit: 'each',
  })
  store.close()

  const database = new (require('node:sqlite').DatabaseSync)(filename)
  database.exec('PRAGMA foreign_keys = OFF; DROP TABLE accounts; PRAGMA user_version = 17')
  database.close()

  const upgraded = new Store(filename)
  t.after(() => {
    upgraded.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 26)
  assert.equal(upgraded.login('254712345678', 'private-pass').id, owner.id)
  assert.equal(upgraded.getProduct(product.id).stock, 7)
  assert.equal(upgraded.listAccounts().length >= 45, true)
  assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS count FROM accounts WHERE code=?').get('1150').count, 1)
  const backupPath = fs.readdirSync(path.join(directory, 'backups')).find((name) => /^before-v18-.+\.sqlite$/.test(name))
  assert.ok(backupPath)
  const backup = new (require('node:sqlite').DatabaseSync)(path.join(directory, 'backups', backupPath))
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 17)
  assert.equal(backup.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='accounts'").get().count, 0)
  backup.close()
})

test('manages Chart of Accounts hierarchy with immutable types and audit records', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const parent = store.saveAccount({ code: '8100', name: 'New operating expenses', accountType: 'expense', isPostable: false }, owner.id)
  const child = store.saveAccount({ code: '8110', name: 'Delivery expense group', accountType: 'expense', parentId: parent.id, isPostable: false }, owner.id)
  store.saveAccount({ code: '8111', name: 'Local delivery expense', accountType: 'expense', parentId: child.id }, owner.id)

  assert.equal(store.listAccounts().find((account) => account.id === child.id).parentCode, '8100')
  assert.throws(() => store.saveAccount({ code: '8110', name: 'Duplicate', accountType: 'expense' }, owner.id), /already exists/)
  assert.throws(() => store.saveAccount({ id: parent.id, code: '8100', name: 'Expense group', accountType: 'income', isPostable: false }, owner.id), /cannot be changed/)
  assert.throws(() => store.saveAccount({ id: parent.id, code: '8100', name: 'Expense group', accountType: 'expense', isPostable: true }, owner.id), /child accounts/)
  assert.throws(() => store.saveAccount({ id: child.id, code: '8110', name: 'Delivery expense group', accountType: 'expense', parentId: parent.id, isPostable: true }, owner.id), /child accounts/)
  assert.throws(() => store.setAccountActive(parent.id, false, owner.id), /child accounts/)
  assert.throws(() => store.saveAccount({ id: parent.id, code: '8100', name: 'Expense group', accountType: 'expense', parentId: child.id, isPostable: false }, owner.id), /cycle/)
  assert.throws(() => store.setAccountActive('account-1150', false, owner.id), /System account status/)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE entity_type='account' AND action='account.created'").get().count, 3)
})

test('adds enterprise schema v9 safely and creates a pre-migration backup', (t) => {
  const { store, directory } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Migration item',
    barcode: 'MIGRATE-001',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 200,
    stock: 2,
    minimumStock: 0,
    unit: 'each',
  })

  const filename = store.filename
  store.close()

  const database = new (require('node:sqlite').DatabaseSync)(filename)
  database.exec('PRAGMA user_version = 8')
  database.close()

  const upgraded = new Store(filename)
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 26)
    assert.equal(upgraded.getProduct(product.id).barcode, 'MIGRATE-001')
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM registers WHERE id IN ('ABBAH1','ABBAH2')").get().count, 2)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM product_barcodes WHERE product_id=? AND barcode=?").get(product.id, 'MIGRATE-001').count, 1)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM roles").get().count, 9)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM roles WHERE id IN ('manager','technician')").get().count, 2)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM user_role_assignments WHERE user_id=?").get(owner.id).count, 1)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM units").get().count >= 10, true)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM sync_conflicts").get().count, 0)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM login_events").get().count, 0)
    const backups = fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v9-.+\.sqlite$/.test(name))
    assert.equal(backups.length >= 1, true)
    assert.equal(fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v10-.+\.sqlite$/.test(name)).length >= 1, true)
    assert.equal(fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v11-.+\.sqlite$/.test(name)).length >= 1, true)
    assert.equal(fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v12-.+\.sqlite$/.test(name)).length >= 1, true)
    assert.equal(fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v13-.+\.sqlite$/.test(name)).length >= 1, true)
    assert.equal(fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v17-.+\.sqlite$/.test(name)).length >= 1, true)
    assert.equal(fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v18-.+\.sqlite$/.test(name)).length >= 1, true)
  } finally {
    upgraded.close()
  }
})

test('backs up an existing empty database before its first schema migration', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-shop-first-migration-'))
  const filename = path.join(directory, 'shop.sqlite')
  fs.writeFileSync(filename, '')
  const store = new Store(filename)
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)
  const backups = fs.readdirSync(path.join(directory, 'backups')).filter((name) => /^before-v1-.+\.sqlite$/.test(name))
  assert.equal(backups.length, 1)
})

test('allows the owner to create and authenticate a cashier account', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const cashier = store.createCashier({
    name: 'Cashier One',
    phone: '+254 700 111 222',
    password: 'cashier-pass',
  }, owner.id)
  assert.equal(cashier.role, 'cashier')
  assert.equal(store.login(cashier.phone, 'cashier-pass').id, cashier.id)
  assert.equal(store.listStaff().some((member) => member.id === cashier.id), true)
  assert.throws(() => store.createCashier({
    name: 'Unauthorized',
    phone: '254700111223',
    password: 'cashier-pass',
  }, cashier.id), /owner/i)
})

test('allows only an owner to reset a cashier password and records the approval', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const cashier = store.createCashier({ name: 'Cashier', phone: '254700111222', password: 'cashier-pass' }, owner.id)

  assert.throws(() => store.resetStaffPassword(cashier.id, cashier.id, 'new-secure-pass'), /owner/i)
  assert.throws(() => store.resetStaffPassword(owner.id, owner.id, 'new-secure-pass'), /staff/i)
  assert.throws(() => store.resetStaffPassword(owner.id, cashier.id, 'short'), /8 characters/i)

  const result = store.resetStaffPassword(owner.id, cashier.id, 'new-secure-pass')
  assert.deepEqual(result, { id: cashier.id, name: cashier.name })
  assert.equal(store.login(cashier.phone, 'cashier-pass'), null)
  assert.equal(store.login(cashier.phone, 'new-secure-pass').id, cashier.id)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE user_id=? AND action='staff.password_reset' AND entity_id=?").get(owner.id, cashier.id).count, 1)
})

test('enforces additional barcodes and validated unit conversions', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Barcode item',
    barcode: 'PRIMARY-1',
    category: 'Test',
    purchasePriceCents: 100,
    sellingPriceCents: 200,
    stock: 1,
    minimumStock: 0,
    unit: 'each',
  })
  assert.deepEqual(store.addProductBarcode(product.id, 'SECONDARY-1', 'alternate', owner.id), {
    productId: product.id,
    barcode: 'SECONDARY-1',
    barcodeType: 'alternate',
    isPrimary: false,
  })
  assert.throws(() => store.addProductBarcode(product.id, 'PRIMARY-1', 'alternate', owner.id), /already/i)
  assert.deepEqual(store.saveUnitConversion(owner.id, 'carton', 'bottle', 24), {
    fromUnit: 'carton',
    toUnit: 'bottle',
    factor: 24,
  })
  assert.throws(() => store.saveUnitConversion(owner.id, 'carton', 'bottle', 0), /greater than zero/i)
  assert.equal(store.convertQuantity('carton', 'bottle', 2), 48)
  assert.throws(() => store.convertQuantity('carton', 'kg', 1), /conversion/i)
})

test('stores per-terminal POS configuration and authorizes transaction cancellation', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const cashier = store.createCashier({
    name: 'Cashier',
    phone: '254700111222',
    password: 'cashier-pass',
  }, owner.id)
  const registers = store.listRegisters()
  assert.deepEqual(registers.filter((register) => register.id.startsWith('ABBAH')).map((register) => register.id), ['ABBAH1', 'ABBAH2'])
  assert.deepEqual(store.getPosConfiguration(), {
    terminalId: 'ABBAH1',
    scannerSuffix: 'Enter',
    duplicateScanWindowMs: 800,
  })

  test('records customer assignment and owner-authorized transaction discount atomically', (t) => {
    const { store } = createStore(t)
    const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
    store.openShift(owner.id, 0)
    const customer = store.saveCustomer({
      name: 'Customer',
      phone: '254700222333',
      membershipNumber: 'MEM-2',
    }, owner.id)
    const product = store.createProduct({
      name: 'Discount item',
      barcode: '',
      category: '',
      purchasePriceCents: 100,
      sellingPriceCents: 500,
      stock: 2,
      minimumStock: 0,
      unit: 'each',
    })
    assert.throws(() => store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
      method: 'cash',
      cashReceivedCents: 400,
      transactionId: 'discount-no-approval',
      transactionDiscountCents: 100,
      discountReason: 'Customer promotion',
    }), /owner|approval/i)
    const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
      method: 'cash',
      cashReceivedCents: 400,
      transactionId: 'discount-approved',
      customerId: customer.id,
      transactionDiscountCents: 100,
      discountReason: 'Customer promotion',
      supervisorPhone: owner.phone,
      supervisorPassword: 'private-pass',
    })
    const recorded = store.db.prepare(`
      SELECT customer_id, discount_cents, discount_reason, discount_authorized_by
      FROM sales WHERE id=?
    `).get(sale.id)
    assert.equal(sale.totalCents, 400)
    assert.equal(recorded.customer_id, customer.id)
    assert.equal(recorded.discount_cents, 100)
    assert.equal(recorded.discount_reason, 'Customer promotion')
    assert.equal(recorded.discount_authorized_by, owner.id)
    assert.equal(store.db.prepare('SELECT loyalty_points FROM customers WHERE id=?').get(customer.id).loyalty_points, 4)
  })
  store.savePosConfiguration(owner.id, {
    terminalId: 'ABBAH2',
    scannerSuffix: 'Tab',
    duplicateScanWindowMs: 1200,
  })
  assert.deepEqual(store.getPosConfiguration(), {
    terminalId: 'ABBAH2',
    scannerSuffix: 'Tab',
    duplicateScanWindowMs: 1200,
  })
  assert.throws(() => store.cancelCurrentTransaction(cashier.id, 'Wrong reason', '254712345678', 'wrong-password'), /owner/i)
  assert.deepEqual(store.cancelCurrentTransaction(cashier.id, 'Customer left', owner.phone, 'private-pass'), {
    canceled: true,
  })
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='transaction.cancel_current'").get().count, 1)
})

test('records cash checkout atomically and decrements stock', (t) => {
  const { store } = createStore(t)
  const user = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Tea',
    barcode: 'TEA-1',
    category: 'Grocery',
    purchasePriceCents: 10000,
    sellingPriceCents: 15000,
    stock: 3,
    minimumStock: 1,
    unit: 'pack',
  })

  const sale = store.checkout(user.id, [{ productId: product.id, quantity: 2 }])
  assert.equal(sale.receiptNumber, 'ABB00001')
  assert.equal(sale.totalCents, 30000)
  assert.equal(sale.paymentMethod, 'cash')
  assert.equal(store.getProduct(product.id).stock, 1)
  assert.equal(store.getDashboard().todaySalesCents, 30000)
  assert.equal(store.getDashboard().todayProfitCents, 10000)

  assert.throws(() => store.checkout(user.id, [{ productId: product.id, quantity: 2 }]), /Not enough stock/)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM sales').get().count, 1)
  assert.equal(store.getProduct(product.id).stock, 1)
})

test('lists receipts, edits receipt-only customer details, and preserves sale values', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const customer = store.saveCustomer({ name: 'Original Customer', phone: '254700000001' }, owner.id)
  const product = store.createProduct({
    name: 'Receipt item', barcode: '', category: '', purchasePriceCents: 100,
    sellingPriceCents: 250, stock: 3, minimumStock: 0, unit: 'each',
  })
  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    method: 'cash', cashReceivedCents: 250, customerId: customer.id, transactionId: 'receipt-history-test',
  })
  const originalTotal = store.db.prepare('SELECT total_cents FROM sales WHERE id=?').get(sale.id).total_cents
  const updated = store.updateReceiptDetails(owner.id, sale.id, {
    customerName: 'Receipt Copy Name',
    customerPhone: '254711111111',
    receiptNote: 'Gift receipt',
  })
  assert.equal(updated.customerName, 'Receipt Copy Name')
  assert.equal(updated.receiptNote, 'Gift receipt')
  assert.equal(store.db.prepare('SELECT total_cents FROM sales WHERE id=?').get(sale.id).total_cents, originalTotal)
  assert.equal(store.db.prepare('SELECT name FROM customers WHERE id=?').get(customer.id).name, 'Original Customer')
  assert.equal(store.listSalesHistory('Receipt Copy Name')[0].id, sale.id)
  assert.equal(store.listSalesHistory('254711111111')[0].id, sale.id)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='sale.receipt_details_updated'").get().count, 1)
})

test('voids an eligible paid sale as an audited full refund without deleting its receipt', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Voidable item', barcode: '', category: '', purchasePriceCents: 100,
    sellingPriceCents: 250, stock: 3, minimumStock: 0, unit: 'each',
  })
  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 2 }], {
    method: 'cash', cashReceivedCents: 500, transactionId: 'void-history-test',
  })
  const result = store.voidSale(owner.id, sale.id, 'cash', 'Duplicate transaction')
  assert.equal(result.sale_id, sale.id)
  assert.equal(store.getProduct(product.id).stock, 3)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM sales WHERE id=?').get(sale.id).count, 1)
  const receipt = store.listSalesHistory().find((item) => item.id === sale.id)
  assert.equal(receipt.voided, true)
  assert.equal(receipt.refundedCents, sale.totalCents)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='sale.void'").get().count, 1)
  assert.throws(() => store.voidSale(owner.id, sale.id, 'cash', 'Second void'), /existing refund/i)
})

test('records a manually confirmed POS payment with its method and reference atomically', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Scanned item',
    barcode: '0012345678905',
    category: 'Grocery',
    purchasePriceCents: 5000,
    sellingPriceCents: 7500,
    stock: 4,
    minimumStock: 0,
    unit: 'each',
  })
  const payment = { method: 'mpesa', reference: 'QWE123ASD9', transactionId: 'pos-sale-001' }
  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 2 }], payment)

  assert.equal(sale.totalCents, 15000)
  assert.equal(sale.paymentMethod, 'mpesa')
  assert.equal(store.getProduct(product.id).stock, 2)
  const recordedPayment = store.db.prepare('SELECT payment_method, amount_cents, reference, status FROM transaction_payments WHERE sale_id=?').get(sale.id)
  assert.equal(recordedPayment.payment_method, 'mpesa')
  assert.equal(recordedPayment.amount_cents, 15000)
  assert.equal(recordedPayment.reference, 'QWE123ASD9')
  assert.equal(recordedPayment.status, 'completed')
  assert.equal(store.getDashboard().recentTransactions[0].paymentMethod, 'mpesa')

  const retried = store.completePosSale(owner.id, [{ productId: product.id, quantity: 2 }], payment)
  assert.equal(retried.id, sale.id)
  assert.equal(store.getProduct(product.id).stock, 2)
})

test('rejects unverified non-cash payment without creating a sale or decrementing stock', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Payment test item',
    barcode: '',
    category: 'Grocery',
    purchasePriceCents: 5000,
    sellingPriceCents: 7500,
    stock: 3,
    minimumStock: 0,
    unit: 'each',
  })

  assert.throws(() => store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    method: 'mpesa',
    reference: '',
    transactionId: 'pos-no-reference',
  }), /reference/i)
  assert.equal(store.getProduct(product.id).stock, 3)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM sales').get().count, 0)
})

test('records cash tender and change in the receipt while putting only the sale amount in the till', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Cash change item',
    barcode: '',
    category: 'Grocery',
    purchasePriceCents: 5000,
    sellingPriceCents: 1250,
    stock: 5,
    minimumStock: 0,
    unit: 'each',
  })
  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 2 }], {
    method: 'cash',
    cashReceivedCents: 5000,
    transactionId: 'pos-cash-001',
  })

  assert.equal(sale.totalCents, 2500)
  assert.equal(sale.cashReceivedCents, 5000)
  assert.equal(sale.changeCents, 2500)
  assert.equal(store.db.prepare('SELECT amount_cents FROM transaction_payments WHERE sale_id=?').get(sale.id).amount_cents, 2500)
})

test('backs up and restores the local shop database', async (t) => {
  const { store, directory } = createStore(t)
  store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const backupPath = path.join(directory, 'backup.sqlite')
  await store.backupTo(backupPath)
  store.createProduct({
    name: 'Temporary product',
    barcode: '',
    category: '',
    purchasePriceCents: 0,
    sellingPriceCents: 100,
    stock: 1,
    minimumStock: 0,
    unit: 'each',
  })
  await store.restoreFrom(backupPath)
  assert.equal(store.listProducts(true).length, 0)
  assert.equal(store.login('254712345678', 'private-pass').role, 'owner')
})

test('supports supplier purchases and prevents duplicate goods receipts', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const supplier = store.saveSupplier({ name: 'Demo Supplier', phone: '254700000000' })
  const product = store.createProduct({
    name: 'Cooking Oil',
    barcode: '',
    category: 'Cooking Oils',
    purchasePriceCents: 20000,
    sellingPriceCents: 25000,
    stock: 0,
    minimumStock: 2,
    unit: 'bottle',
  })

  const purchase = store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'INV-001',
    reference: 'GRN-001',
    paidCents: 120000,
    purchaseDate: new Date().toISOString(),
    items: [{
      productId: product.id,
      quantity: 1,
      buyingPriceCents: 240000,
      sellingUnitsReceived: 12,
      batchNumber: 'LOT-1',
      expiryDate: '2027-12-31',
    }],
  }, owner.id)

  assert.equal(purchase.status, 'partially_paid')
  assert.equal(store.getProduct(product.id).stock, 12)
  const retried = store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'INV-001',
    reference: 'GRN-001',
    paidCents: 240000,
    items: [],
  }, owner.id)
  assert.equal(retried.id, purchase.id)
  assert.equal(retried.alreadyRecorded, true)
  assert.equal(store.getProduct(product.id).stock, 12)
})

test('creates a new product from an unmatched supplier invoice and records received stock atomically', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const supplier = store.saveSupplier({ name: 'Invoice Supplier', phone: '254700000000' })
  const purchase = store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'SUP-INV-22',
    reference: 'SUP-GRN-22',
    paidCents: 50000,
    items: [{
      newProduct: {
        name: 'Supplier invoice tea',
        barcode: '0001234567890',
        sku: 'TEA-22',
        category: 'Tea',
        department: 'Beverages',
        sellingPriceCents: 60000,
        taxCategory: 'VAT',
        vatRateBasisPoints: 1600,
      },
      quantity: 5,
      buyingPriceCents: 10000,
      batchNumber: 'TEA-LOT-22',
      expiryDate: '2027-12-31',
    }],
  }, owner.id)

  const product = store.db.prepare("SELECT id FROM products WHERE sku='TEA-22'").get()
  assert.ok(product)
  assert.equal(store.getProduct(product.id).stock, 5)
  assert.equal(store.getProduct(product.id).barcode, '0001234567890')
  assert.equal(store.getProduct(product.id).taxCategory, 'VAT')
  assert.equal(store.getProduct(product.id).vatRateBasisPoints, 1600)
  assert.equal(store.db.prepare("SELECT delta, movement_type FROM stock_movements WHERE product_id=?").get(product.id).delta, 5)
  assert.equal(store.listPurchases().some((row) => row.id === purchase.id), true)
  assert.equal(store.listBatches().some((batch) => batch.batchNumber === 'TEA-LOT-22'), true)
  const retry = store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'SUP-INV-22',
    reference: 'SUP-GRN-22',
    paidCents: 50000,
    items: [],
  }, owner.id)
  assert.equal(retry.id, purchase.id)
  assert.equal(retry.alreadyRecorded, true)
  assert.equal(store.getProduct(product.id).stock, 5)
})

test('stores receipt drafts offline and posts stock exactly once after review', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const supplier = store.saveSupplier({ name: 'Scanner Supplier' }, owner.id)
  const product = store.createProduct({
    name: 'Scanner matched product',
    category: 'Grocery',
    purchasePriceCents: 500,
    sellingPriceCents: 800,
    stock: 3,
    minimumStock: 0,
    unit: 'each',
    purchaseUnit: 'carton',
    sellingUnit: 'each',
    purchaseToSellingQuantity: 24,
  })
  const receiptImage = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01])
  const draft = store.createSmartPurchaseDraft(owner.id, {
    fileName: 'supplier-invoice.jpg',
    mimeType: 'image/jpeg',
    imageData: receiptImage,
  })
  const duplicateCapture = store.createSmartPurchaseDraft(owner.id, {
    fileName: 'same-image.jpg',
    mimeType: 'image/jpeg',
    imageData: receiptImage,
  })
  assert.equal(duplicateCapture.id, draft.id)
  assert.equal(store.getProduct(product.id).stock, 3)
  assert.deepEqual(Buffer.from(store.getSmartPurchaseDraft(owner.id, draft.id, true).imageData), receiptImage)

  const extractedData = {
    supplierName: 'Scanner Supplier',
    supplierPhone: '',
    supplierEmail: '',
    invoiceNumber: 'SCAN-INV-01',
    purchaseDate: '2026-12-15',
    subtotalCents: 20000,
    discountCents: 0,
    taxCents: 0,
    receiptTotalCents: 20000,
    lines: [{
      description: product.name,
      quantity: 2,
      purchaseUnit: 'carton',
      unitCostCents: 10000,
      lineTotalCents: 20000,
      unitCostSource: 'printed',
      productId: product.id,
      matchStatus: 'exact',
      sellingUnitsPerPurchaseUnit: 24,
    }],
    unparsedLines: [],
    rawText: 'Scanner Supplier\\nSCAN-INV-01',
  }
  store.saveSmartPurchaseExtraction(owner.id, draft.id, extractedData)
  assert.equal(store.getProduct(product.id).stock, 3)

  const purchaseInput = {
    supplierId: supplier.id,
    invoiceNumber: 'SCAN-INV-01',
    reference: `${supplier.id}:SCAN-INV-01`,
    purchaseDate: '2026-12-15',
    paidCents: 0,
    items: [{
      productId: product.id,
      quantity: 2,
      buyingPriceCents: 10000,
      purchaseUnit: 'carton',
      sellingUnitsReceived: 48,
    }],
    taxCents: 0,
    discountCents: 0,
    receiptTotalCents: 20000,
    smartPurchaseDraftId: draft.id,
  }
  assert.throws(() => store.receivePurchase({ ...purchaseInput, receiptTotalCents: 19900 }, owner.id), /Receipt total must match/)
  assert.equal(store.getProduct(product.id).stock, 3)
  assert.equal(store.getSmartPurchaseDraft(owner.id, draft.id).status, 'draft')
  const posted = store.receivePurchase(purchaseInput, owner.id)
  assert.equal(store.getProduct(product.id).stock, 51)
  assert.equal(posted.total_cents, 20000)
  assert.equal(store.getSmartPurchaseDraft(owner.id, draft.id).status, 'posted')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE reason='Purchase SCAN-INV-01'").get().count, 1)

  const retry = store.receivePurchase(purchaseInput, owner.id)
  assert.equal(retry.id, posted.id)
  assert.equal(retry.alreadyRecorded, true)
  assert.equal(store.getProduct(product.id).stock, 51)

  const secondDraft = store.createSmartPurchaseDraft(owner.id, {
    fileName: 'duplicate-invoice.png',
    mimeType: 'image/png',
    imageData: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]),
  })
  store.saveSmartPurchaseExtraction(owner.id, secondDraft.id, extractedData)
  assert.throws(() => store.receivePurchase({
    ...purchaseInput,
    reference: `${supplier.id}:DUPLICATE-REF`,
    smartPurchaseDraftId: secondDraft.id,
  }, owner.id), /invoice number has already been recorded/)
  assert.equal(store.getProduct(product.id).stock, 51)
})

test('creates unmatched scanner products with verified purchase-unit conversions', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const supplier = store.saveSupplier({ name: 'New Product Supplier' }, owner.id)
  const draft = store.createSmartPurchaseDraft(owner.id, {
    fileName: 'new-product.png',
    mimeType: 'image/png',
    imageData: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]),
  })
  store.saveSmartPurchaseExtraction(owner.id, draft.id, {
    supplierName: 'New Product Supplier',
    supplierPhone: '',
    supplierEmail: '',
    invoiceNumber: 'NEW-ITEM-01',
    purchaseDate: '2026-12-15',
    subtotalCents: 2400,
    discountCents: 0,
    taxCents: 0,
    receiptTotalCents: 2400,
    lines: [{ description: 'Manual scan item', quantity: 2, purchaseUnit: 'box', unitCostCents: 1200, lineTotalCents: 2400, unitCostSource: 'printed' }],
    unparsedLines: [],
    rawText: 'Manual scan item',
  })

  const purchase = store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'NEW-ITEM-01',
    reference: `${supplier.id}:NEW-ITEM-01`,
    purchaseDate: '2026-12-15',
    paidCents: 0,
    taxCents: 0,
    discountCents: 0,
    receiptTotalCents: 2400,
    smartPurchaseDraftId: draft.id,
    items: [{
      newProduct: {
        name: 'Manual scan item',
        category: 'Snacks',
        sellingPriceCents: 2000,
        purchaseUnit: 'box',
        sellingUnit: 'each',
        purchaseToSellingQuantity: 12,
      },
      quantity: 2,
      buyingPriceCents: 1200,
      purchaseUnit: 'box',
      sellingUnitsReceived: 24,
    }],
  }, owner.id)
  const created = store.db.prepare("SELECT * FROM products WHERE name='Manual scan item'").get()
  assert.ok(purchase.id)
  assert.equal(created.stock, 24)
  assert.equal(created.purchase_unit, 'box')
  assert.equal(created.purchase_to_selling_quantity, 12)
})

test('previews and imports supermarket products with duplicate validation', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const preview = store.previewProductImport([
    { name: 'Sample Flour', sku: 'SMP-1', barcode: '', department: 'Cereals', category: 'Flour', purchasePriceCents: '10000', sellingPriceCents: '15000', isSample: 'true' },
  ])
  assert.equal(preview[0].errors.length, 0)
  const imported = store.importProducts([
    { name: 'Sample Flour', sku: 'SMP-1', barcode: '', department: 'Cereals', category: 'Flour', purchasePriceCents: '10000', sellingPriceCents: '15000', isSample: 'true' },
  ], owner.id)
  assert.equal(imported.successful.length, 1)
  const importedProduct = store.db.prepare("SELECT is_sample FROM products WHERE sku='SMP-1'").get()
  assert.equal(Boolean(importedProduct.is_sample), false)
})

test('imports standard supermarket spreadsheet columns as client products with opening stock and tax metadata', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const records = [{
    'Barcode': '0012345678905',
    'Item Name': 'Client stock item',
    'Category': 'Beverages',
    'Buying Price': '85.50',
    'Selling Price': '100.00',
    'Stock Count': '12',
    'Tax Category': 'VAT',
    'VAT Rate (%)': '16',
    'Tax Inclusive': 'true',
  }]

  const preview = store.previewProductImport(records)
  assert.equal(preview[0].errors.length, 0)
  const imported = store.importProducts(records, owner.id)
  assert.equal(imported.successful.length, 1)
  const product = store.getProduct(imported.successful[0])
  assert.equal(product.barcode, '0012345678905')
  assert.equal(product.purchasePriceCents, 8550)
  assert.equal(product.sellingPriceCents, 10000)
  assert.equal(product.stock, 12)
  assert.equal(product.isSample, false)
  assert.equal(product.taxCategory, 'VAT')
  assert.equal(product.vatRateBasisPoints, 1600)
  assert.equal(product.taxInclusive, true)
  const movement = store.db.prepare("SELECT delta, movement_type FROM stock_movements WHERE product_id=?").get(product.id)
  assert.equal(movement.delta, 12)
  assert.equal(movement.movement_type, 'opening')
})

test('reads CSV and Excel inventory files while preserving quoted text and barcode strings', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-import-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const csvPath = path.join(directory, 'supplier.csv')
  fs.writeFileSync(csvPath, '\uFEFFBarcode,Item Name,Buying Price (KES),Stock Count\r\n0012345678905,"Tea, ""Premium""\n1 kg",85.50,12\r\n', 'utf8')
  assert.deepEqual(readProductImportFile(csvPath), [{
    Barcode: '0012345678905',
    'Item Name': 'Tea, "Premium"\n1 kg',
    'Buying Price (KES)': '85.50',
    'Stock Count': '12',
  }])

  const workbook = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Barcode', 'Item Name', 'Buying Price (KES)', 'Stock Count'],
    ['0012345678905', 'Tea', 85.5, 12],
  ])
  sheet.A2.t = 's'
  sheet.A2.v = '0012345678905'
  XLSX.utils.book_append_sheet(workbook, sheet, 'Products')
  const excelPath = path.join(directory, 'supplier.xlsx')
  XLSX.writeFile(workbook, excelPath)
  const excelRecords = readProductImportFile(excelPath)
  assert.equal(excelRecords[0].Barcode, '0012345678905')
  assert.equal(excelRecords[0]['Item Name'], 'Tea')
  assert.equal(excelRecords[0]['Buying Price (KES)'], '85.5')
})

test('rejects invalid opening quantities and never imports sample templates as live sample products', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const invalid = store.previewProductImport([{
    name: 'Bad quantity',
    purchasePriceCents: '0',
    sellingPriceCents: '100',
    stockCount: '-2',
  }])
  assert.ok(invalid[0].errors.some((error) => /stock/i.test(error)))

  const imported = store.importProducts([{
    name: 'Client supplied product',
    purchasePriceCents: '100',
    sellingPriceCents: '150',
    stock: '0',
    isSample: 'true',
  }], owner.id)
  const product = store.getProduct(imported.successful[0])
  assert.equal(product.isSample, false)
})

test('creates Stage 5 POS and ERP foundation tables', (t) => {
  const { store } = createStore(t)
  const requiredTables = [
    'branches',
    'branch_inventory',
    'customers',
    'customer_payments',
    'cashier_shifts',
    'shift_cash_movements',
    'held_transactions',
    'transaction_payments',
    'sales_refunds',
    'refund_items',
    'promotion_rules',
    'promotion_usage',
    'audit_log',
    'pos_idempotency',
  ]
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
  for (const table of requiredTables) assert.equal(tables.includes(table), true, `Missing ${table}`)
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)
  assert.equal(store.db.prepare("SELECT name FROM branches WHERE id = 'main'").get().name, 'Main Branch')
})

test('creates Stage 6-12 operation tables and shift methods', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const shift = store.openShift(owner.id, 10000, 'main')
  assert.equal(shift.status, 'open')
  store.recordShiftMovement(owner.id, 'deposit', 5000, 'Float deposit')
  const closed = store.closeShift(owner.id, 15000, 'Balanced')
  assert.equal(closed.status, 'closed')
  assert.equal(closed.expected_cash_cents, 15000)
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)
})

test('supports customer, promotion and expense operations', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const customer = store.saveCustomer({ name: 'Asha', phone: '254700000111', membershipNumber: 'MEM-1', creditLimitCents: 100000 }, owner.id)
  assert.equal(customer.membership_number, 'MEM-1')
  const promotion = store.savePromotion({ name: 'Weekend 10%', discountType: 'percentage', discountValue: 10, active: true }, owner.id)
  assert.equal(promotion.discount_value, 10)
  const expense = store.recordExpense(owner.id, { category: 'Transport', description: 'Delivery fuel', amountCents: 50000, paymentMethod: 'cash' })
  assert.equal(expense.amount_cents, 50000)
  assert.equal(store.getFinancialSummary().operatingExpensesCents, 50000)
})

test('holds, resumes and cancels transactions safely', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Held item', barcode: '', category: '', purchasePriceCents: 100,
    sellingPriceCents: 200, stock: 2, minimumStock: 0, unit: 'each',
  })
  store.holdTransaction(owner.id, 'TX-001', [{ productId: product.id, quantity: 1 }])
  assert.equal(store.listHeldTransactions(owner.id).length, 1)
  const resumed = store.resumeHeldTransaction(owner.id, 'TX-001')
  assert.equal(resumed.status, 'resumed')
  assert.equal(store.listHeldTransactions(owner.id).length, 0)
})

test('prevents duplicate advanced checkout transactions', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Milk',
    barcode: '',
    category: 'Dairy',
    purchasePriceCents: 5000,
    sellingPriceCents: 7000,
    stock: 5,
    minimumStock: 1,
    unit: 'packet',
  })
  const input = {
    transactionId: 'POS-IDEMP-001',
    items: [{ productId: product.id, quantity: 1 }],
    payments: [{ method: 'cash', amountCents: 7000 }],
  }
  const first = store.advancedCheckout(owner.id, input.transactionId, input.items, input.payments)
  const second = store.advancedCheckout(owner.id, input.transactionId, input.items, input.payments)
  assert.equal(first.receiptNumber, second.receiptNumber)
  assert.equal(store.getProduct(product.id).stock, 4)
})

test('requires an open cashier shift and records the shift and register on POS sales', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Shift item', barcode: '', category: '', purchasePriceCents: 500,
    sellingPriceCents: 1000, stock: 2, minimumStock: 0, unit: 'each',
  })
  assert.throws(() => store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    method: 'cash', cashReceivedCents: 1000, transactionId: 'without-shift',
  }), /shift/i)
  assert.equal(store.getProduct(product.id).stock, 2)

  const shift = store.openShift(owner.id, 2000, 'main')
  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    method: 'cash', cashReceivedCents: 1000, transactionId: 'with-shift',
  })
  const recorded = store.db.prepare('SELECT shift_id, register_id FROM sales WHERE id=?').get(sale.id)
  assert.equal(recorded.shift_id, shift.id)
  assert.equal(recorded.register_id, 'main')
  assert.equal(store.getOpenShift(owner.id).id, shift.id)
})

test('supports measured stock, weighted sales and fractional stock adjustments', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Rice', barcode: '', category: 'Grains', purchasePriceCents: 10000,
    sellingPriceCents: 15000, stock: 3.5, minimumStock: 0, unit: 'kg', quantityPrecision: 3,
  })

  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1.25 }], {
    method: 'cash', cashReceivedCents: 20000, transactionId: 'weighted-sale',
  })
  assert.equal(sale.totalCents, 18750)
  assert.equal(sale.items[0].quantity, 1.25)
  assert.equal(store.getProduct(product.id).stock, 2.25)
  assert.equal(store.listStockMovements(100)[0].delta, -1.25)
  assert.throws(() => store.completePosSale(owner.id, [{ productId: product.id, quantity: 0.0001 }], {
    method: 'cash', cashReceivedCents: 100, transactionId: 'too-precise',
  }), /quantity/i)
  assert.equal(store.adjustStock(product.id, 0.5, 'Count correction', owner.id).stock, 2.75)
})

test('converts received cartons to selling units and stores cost per selling unit', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const supplier = store.saveSupplier({ name: 'Supplier' }, owner.id)
  const product = store.createProduct({
    name: 'Water bottle', barcode: '', category: 'Drinks', purchasePriceCents: 0,
    sellingPriceCents: 250, stock: 0, minimumStock: 0, unit: 'bottle',
    purchaseUnit: 'carton', sellingUnit: 'bottle', purchaseToSellingQuantity: 12,
  })
  store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'CARTON-001',
    items: [{ productId: product.id, quantity: 2, buyingPriceCents: 1200, batchNumber: 'CARTON-LOT' }],
    paidCents: 2400,
  }, owner.id)
  assert.equal(store.getProduct(product.id).stock, 24)
  assert.equal(store.getProduct(product.id).purchasePriceCents, 100)
  assert.equal(store.listBatches()[0].quantity, 24)
})

test('blocks sales from expired batches and requires owner approval for price overrides', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const supplier = store.saveSupplier({ name: 'Supplier' }, owner.id)
  const product = store.createProduct({
    name: 'Short-life food', barcode: '', category: 'Food', purchasePriceCents: 100,
    sellingPriceCents: 200, stock: 0, minimumStock: 0, unit: 'each',
  })
  store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'EXPIRED-001',
    items: [{ productId: product.id, quantity: 2, buyingPriceCents: 100, batchNumber: 'OLD', expiryDate: '2000-01-01' }],
    paidCents: 200,
  }, owner.id)
  assert.throws(() => store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    method: 'cash', cashReceivedCents: 200, transactionId: 'expired-sale',
  }), /expired|unexpired|batch/i)

  const fresh = store.createProduct({
    name: 'Override item', barcode: '', category: '', purchasePriceCents: 100,
    sellingPriceCents: 200, stock: 3, minimumStock: 0, unit: 'each',
  })
  assert.throws(() => store.completePosSale(owner.id, [{ productId: fresh.id, quantity: 1 }], {
    method: 'cash', cashReceivedCents: 150, transactionId: 'override-no-approval',
    priceOverrides: [{ productId: fresh.id, unitPriceCents: 150, reason: 'Customer request' }],
  }), /owner|approval/i)
  const sale = store.completePosSale(owner.id, [{ productId: fresh.id, quantity: 1 }], {
    method: 'cash', cashReceivedCents: 150, transactionId: 'override-approved',
    supervisorPhone: owner.phone, supervisorPassword: 'private-pass',
    priceOverrides: [{ productId: fresh.id, unitPriceCents: 150, reason: 'Customer request' }],
  })
  assert.equal(sale.totalCents, 150)
  assert.equal(store.db.prepare('SELECT override_price_cents FROM pos_price_overrides WHERE sale_id=?').get(sale.id).override_price_cents, 150)
  assert.equal(store.login(owner.phone, 'private-pass').role, 'owner')
})

test('seeds exactly 3000 clearly marked sample products without commercial barcodes', (t) => {
  const { store } = createStore(t)
  const sampleCount = store.db.prepare('SELECT COUNT(*) AS count FROM supermarket_sample_products').get().count
  const barcodeCount = store.db.prepare(`
    SELECT COUNT(*) AS count
    FROM supermarket_sample_products
    WHERE json_extract(product_data, '$.barcode') IS NOT NULL
      AND json_extract(product_data, '$.barcode') <> ''
  `).get().count
  const sampleSkuCount = store.db.prepare("SELECT COUNT(*) AS count FROM supermarket_sample_products WHERE source_sku LIKE 'SMP-%'").get().count
  const seedMarker = store.db.prepare("SELECT product_count FROM supermarket_catalogue_seed WHERE id='sample-v1-3000'").get()
  const firstTemplate = store.listSeedCatalogue('', 1, 0).items[0]

  assert.equal(sampleCount, 3000)
  assert.equal(barcodeCount, 0)
  assert.equal(sampleSkuCount, 3000)
  assert.equal(seedMarker.product_count, 3000)
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM products').get().count, 0)
  assert.equal(store.listProducts(true).length, 0, 'seed templates are not live products for POS')
  const imageStats = store.db.prepare(`
    SELECT COUNT(*) AS count,
           SUM(CASE WHEN image_data LIKE 'data:image/svg+xml;base64,%' THEN 1 ELSE 0 END) AS illustrativeImages
    FROM supermarket_sample_product_images
  `).get()
  assert.equal(imageStats.count, 3000)
  assert.equal(imageStats.illustrativeImages, 3000)
  assert.match(firstTemplate.imageData, /^data:image\/svg\+xml;base64,/)
  assert.equal(firstTemplate.imageKind, 'generated_illustration')
})

test('sample catalogue seeding is not duplicated when the database is reopened', (t) => {
  const { store, directory } = createStore(t)
  const filename = store.filename
  store.close()
  const reopened = new Store(filename)
  const sampleCount = reopened.db.prepare('SELECT COUNT(*) AS count FROM supermarket_sample_products').get().count
  assert.equal(sampleCount, 3000)
  assert.equal(reopened.db.prepare("SELECT COUNT(*) AS count FROM supermarket_catalogue_seed WHERE id='sample-v1-3000'").get().count, 1)
  reopened.close()
})

test('adding a sample template moves it into live products with client-entered prices and stock', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const first = store.listSeedCatalogue('', 1, 0).items[0]
  const before = store.listSeedCatalogue('', 1, 0).total
  const product = store.addSeedProduct(first.id, {
    name: 'Client verified rice 1 kg',
    purchasePriceCents: 15000,
    sellingPriceCents: 20000,
    stock: 8,
  }, owner.id)

  assert.equal(product.name, 'Client verified rice 1 kg')
  assert.equal(product.purchasePriceCents, 15000)
  assert.equal(product.sellingPriceCents, 20000)
  assert.equal(product.stock, 8)
  assert.equal(product.barcode, '')
  assert.equal(product.isSample, false)
  assert.match(product.imageUrl, /^data:image\/svg\+xml;base64,/)
  assert.equal(store.listProducts(true).length, 1)
  assert.equal(store.listSeedCatalogue('', 1, 0).total, before - 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=? AND movement_type='opening'").get(product.id).count, 1)
})

test('upgrades a version 5 database by moving unused sample products out of live stock', (t) => {
  const { store, directory } = createStore(t)
  const product = store.createProduct({
    name: 'Sample Legacy Product',
    barcode: '',
    category: 'Legacy',
    purchasePriceCents: 500,
    sellingPriceCents: 1700,
    stock: 0,
    minimumStock: 5,
    unit: 'each',
    sku: 'SMP-LEGACY',
    department: 'Other Retail Products',
  })
  store.db.prepare('UPDATE products SET is_sample=1 WHERE id=?').run(product.id)
  store.db.exec('PRAGMA user_version = 5')
  const filename = store.filename
  store.close()

  const upgraded = new Store(filename)
  try {
    assert.equal(upgraded.getProduct(product.id), null)
    assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS count FROM supermarket_sample_products WHERE source_sku='SMP-LEGACY'").get().count, 1)
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 26)
  } finally {
    upgraded.close()
  }
})

test('tracks separate creditor balances and includes them in date-bounded financial reports', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const creditor = store.saveCreditor({
    name: 'Equipment lender',
    phone: '254700000000',
    openingBalanceCents: 100000,
  }, owner.id)
  store.recordCreditorTransaction(owner.id, {
    creditorId: creditor.id,
    transactionType: 'debt',
    amountCents: 50000,
    description: 'Equipment repair',
    transactionDate: '2020-01-02',
  })
  const updated = store.recordCreditorTransaction(owner.id, {
    creditorId: creditor.id,
    transactionType: 'payment',
    amountCents: 30000,
    paymentMethod: 'cash',
    description: 'First installment',
  })
  assert.equal(updated.balance_cents, 120000)
  assert.equal(store.listCreditorTransactions(creditor.id).length, 3)
  assert.equal(store.listCreditorTransactions(creditor.id).find((entry) => entry.description === 'Equipment repair').transaction_date, '2020-01-02')
  assert.throws(() => store.recordCreditorTransaction(owner.id, {
    creditorId: creditor.id,
    transactionType: 'debt',
    amountCents: 100,
    transactionDate: '2099-01-01',
  }), /cannot be in the future/)
  assert.throws(() => store.recordCreditorTransaction(owner.id, {
    creditorId: creditor.id,
    transactionType: 'payment',
    amountCents: 120001,
    paymentMethod: 'cash',
  }), /cannot exceed/)

  store.recordExpense(owner.id, {
    category: 'Utilities',
    description: 'Power bill',
    amountCents: 24000,
    paymentMethod: 'cash',
  })
  const today = new Date().toISOString().slice(0, 10)
  const report = store.getFinancialReport(today, today)
  assert.equal(report.expenses.length, 1)
  assert.equal(report.expenses[0].amountCents, 24000)
  assert.equal(report.creditorBalances[0].balanceCents, 120000)
  assert.equal(report.startDate, today)
  assert.throws(() => store.getFinancialReport('2026-12-15', '2026-12-14'), /chronological order/)
})

test('builds owner overview analytics with Nairobi-local dates, refund-adjusted profit, and comparison periods', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const product = store.createProduct({
    name: 'Analytics item',
    barcode: '',
    category: 'Grocery',
    purchasePriceCents: 1000,
    sellingPriceCents: 2500,
    stock: 20,
    minimumStock: 1,
    unit: 'each',
  })
  const today = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const shiftDate = (value, days) => new Date(Date.parse(`${value}T00:00:00.000Z`) + days * 86400000).toISOString().slice(0, 10)
  const startDate = shiftDate(today, -1)
  const previousDate = shiftDate(startDate, -1)
  const previousSale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    method: 'cash',
    cashReceivedCents: 2500,
    transactionId: 'overview-previous-sale',
  })
  const sale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 2 }], {
    method: 'cash',
    cashReceivedCents: 5000,
    transactionId: 'overview-current-sale',
  })
  const previousTimestamp = `${previousDate}T10:00:00.000Z`
  const currentTimestamp = `${startDate}T22:00:00.000Z`
  store.db.prepare('UPDATE sales SET created_at=? WHERE id=?').run(previousTimestamp, previousSale.id)
  store.db.prepare('UPDATE transaction_payments SET created_at=? WHERE sale_id=?').run(previousTimestamp, previousSale.id)
  store.db.prepare('UPDATE sales SET created_at=? WHERE id=?').run(currentTimestamp, sale.id)
  store.db.prepare('UPDATE transaction_payments SET created_at=? WHERE sale_id=?').run(currentTimestamp, sale.id)
  const saleItem = store.db.prepare('SELECT id FROM sale_items WHERE sale_id=?').get(sale.id)
  store.createRefund(owner.id, sale.id, [{ saleItemId: saleItem.id, quantity: 1 }], 2500, 'cash', 'Returned item')
  store.recordExpense(owner.id, {
    category: 'Utilities',
    description: 'Analytics period expense',
    amountCents: 700,
    paymentMethod: 'cash',
  })

  const report = store.getOverviewAnalytics(startDate, today)
  assert.equal(report.granularity, 'day')
  assert.equal(report.comparisonStartDate, shiftDate(startDate, -2))
  assert.equal(report.comparisonEndDate, shiftDate(startDate, -1))
  assert.equal(report.current.transactionCount, 1)
  assert.equal(report.current.salesBeforeRefundsCents, 5000)
  assert.equal(report.current.refundCents, 2500)
  assert.equal(report.current.netSalesCents, 2500)
  assert.equal(report.current.costOfGoodsSoldCents, 1000)
  assert.equal(report.current.grossProfitCents, 1500)
  assert.equal(report.current.operatingExpensesCents, 700)
  assert.equal(report.current.estimatedNetProfitCents, 800)
  assert.equal(report.current.costedSaleLines, 1)
  assert.equal(report.current.totalSaleLines, 1)
  assert.equal(report.previous.salesBeforeRefundsCents, 2500)
  assert.equal(report.salesSeries.length, 2)
  assert.equal(report.salesSeries.find((period) => period.period === today).netSalesCents, 2500)
  assert.equal(report.salesSeries.find((period) => period.period === startDate).count, 0)
  assert.equal(report.paymentMix.find((payment) => payment.method === 'cash').amountCents, 5000)
  assert.equal(report.topProducts[0].salesCents, 2500)
  assert.equal(report.topProducts[0].quantity, 1)
  const weekly = store.getOverviewAnalytics(shiftDate(today, -31), today)
  assert.equal(weekly.granularity, 'week')
  assert.equal(weekly.salesSeries.length >= 4, true)
  const monthly = store.getOverviewAnalytics(shiftDate(today, -181), today)
  assert.equal(monthly.granularity, 'month')
  assert.equal(monthly.salesSeries.length >= 6, true)
  assert.throws(() => store.getOverviewAnalytics('2026-02-30', '2026-03-01'), /valid YYYY-MM-DD/)
})

test('builds a cashier overview scoped to their sales and reconciles the open shift till', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const cashier = store.createCashier({ name: 'Cashier One', phone: '254700111222', password: 'cashier-pass' }, owner.id)
  const otherCashier = store.createCashier({ name: 'Cashier Two', phone: '254700111223', password: 'cashier-pass-2' }, owner.id)
  const emptyOverview = store.getCashierOverview(cashier.id)
  assert.equal(emptyOverview.today.transactionCount, 0)
  assert.equal(emptyOverview.today.salesCents, 0)
  assert.equal(emptyOverview.shift, null)
  store.openShift(cashier.id, 12000)
  store.openShift(otherCashier.id, 5000, 'main', 'ABBAH2')
  const product = store.createProduct({
    name: 'Cashier overview item',
    barcode: '',
    category: 'Grocery',
    purchasePriceCents: 1000,
    sellingPriceCents: 2500,
    stock: 20,
    minimumStock: 1,
    unit: 'each',
  })
  const ownSale = store.completePosSale(cashier.id, [{ productId: product.id, quantity: 2 }], {
    method: 'cash',
    cashReceivedCents: 6000,
    transactionId: 'cashier-overview-own',
  })
  store.completePosSale(otherCashier.id, [{ productId: product.id, quantity: 1 }], {
    method: 'cash',
    cashReceivedCents: 2500,
    transactionId: 'cashier-overview-other',
  })
  store.holdTransaction(cashier.id, 'cashier-overview-held', [{ productId: product.id, quantity: 1 }])

  const summary = store.getCashierOverview(cashier.id)
  assert.equal(summary.cashierName, 'Cashier One')
  assert.equal(summary.today.transactionCount, 1)
  assert.equal(summary.today.salesCents, 5000)
  assert.equal(summary.today.itemsSold, 2)
  assert.equal(summary.today.averageSaleCents, 5000)
  assert.equal(summary.shift.transactionCount, 1)
  assert.equal(summary.shift.salesCents, 5000)
  assert.equal(summary.shift.cashSalesCents, 5000)
  assert.equal(summary.shift.expectedCashCents, 17000)
  assert.equal(summary.paymentMix.length, 1)
  assert.equal(summary.paymentMix[0].method, 'cash')
  assert.equal(summary.paymentMix[0].amountCents, 5000)
  assert.equal(summary.heldTransactions, 1)
  assert.equal(summary.recentSales.length, 1)
  assert.equal(summary.recentSales[0].id, ownSale.id)
  assert.equal('costOfGoodsSoldCents' in summary.today, false)
  assert.throws(() => store.getCashierOverview('unknown-user'), /account was not found/)
})

test('records full credit and partial mixed credit sales with customer balances', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const customer = store.saveCustomer({
    name: 'John Mwangi',
    phone: '254700000001',
    creditLimitCents: 100000,
  }, owner.id)
  const product = store.createProduct({
    name: 'Credit item',
    barcode: '',
    category: 'Grocery',
    purchasePriceCents: 1000,
    sellingPriceCents: 5000,
    stock: 10,
    minimumStock: 0,
    unit: 'each',
  })

  const creditSale = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    transactionId: 'full-credit-001',
    method: 'credit',
    customerId: customer.id,
  })
  assert.equal(creditSale.totalCents, 5000)
  assert.equal(creditSale.amountPaidCents, 0)
  assert.equal(creditSale.balanceCents, 5000)
  assert.equal(creditSale.paymentStatus, 'unpaid_credit')
  assert.equal(store.getProduct(product.id).stock, 9)
  assert.equal(store.db.prepare('SELECT credit_balance_cents FROM customers WHERE id=?').get(customer.id).credit_balance_cents, 5000)

  const mixedSale = store.advancedCheckout(owner.id, 'mixed-credit-001', [
    { productId: product.id, quantity: 1 },
  ], [
    { method: 'cash', amountCents: 2000 },
    { method: 'mpesa', amountCents: 2000, reference: 'MIXED-CREDIT-001' },
  ], customer.id, { dueDate: '2099-01-01' })
  assert.equal(mixedSale.totalCents, 5000)
  assert.equal(mixedSale.amountPaidCents, 4000)
  assert.equal(mixedSale.balanceCents, 1000)
  assert.equal(mixedSale.paymentStatus, 'partially_paid')
  assert.equal(store.getProduct(product.id).stock, 8)
  assert.equal(store.db.prepare('SELECT credit_balance_cents FROM customers WHERE id=?').get(customer.id).credit_balance_cents, 6000)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM transaction_payments WHERE sale_id=?').get(mixedSale.id).count, 2)
  assert.equal(store.db.prepare('SELECT due_date FROM sales WHERE id=?').get(mixedSale.id).due_date, '2099-01-01')
  assert.equal(store.listSalesHistory().find((sale) => sale.id === mixedSale.id).dueDate, '2099-01-01')
  assert.throws(() => store.advancedCheckout(owner.id, 'invalid-credit-due-date', [
    { productId: product.id, quantity: 1 },
  ], [{ method: 'credit', amountCents: 0 }], customer.id, { dueDate: '2024-02-30' }), /valid date/)
})

test('receives customer payments and allocates to oldest debt first without restocking', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const customer = store.saveCustomer({
    name: 'Mary Atieno',
    phone: '254700000002',
    creditLimitCents: 100000,
  }, owner.id)
  const product = store.createProduct({
    name: 'Debt item',
    barcode: '',
    category: 'Grocery',
    purchasePriceCents: 1000,
    sellingPriceCents: 4000,
    stock: 10,
    minimumStock: 0,
    unit: 'each',
  })

  const first = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    transactionId: 'debt-sale-1',
    method: 'credit',
    customerId: customer.id,
  })
  const second = store.completePosSale(owner.id, [{ productId: product.id, quantity: 1 }], {
    transactionId: 'debt-sale-2',
    method: 'credit',
    customerId: customer.id,
  })
  const stockAfterSales = store.getProduct(product.id).stock

  assert.throws(() => store.recordCustomerPayments(owner.id, customer.id, [
    { method: 'cash', amountCents: 3000 },
  ], null, 'customer-payment-future-date', '2099-01-01'), /cannot be in the future/)
  const firstPayment = store.recordCustomerPayments(owner.id, customer.id, [
    { method: 'cash', amountCents: 3000 },
  ], null, 'customer-payment-1', '2020-01-02')
  assert.equal(firstPayment.newBalanceCents, 5000)
  assert.equal(store.db.prepare('SELECT transaction_date FROM customer_payments WHERE idempotency_key=?').get('customer-payment-1:cash:cash').transaction_date, '2020-01-02')
  assert.equal(store.getFinancialReport('2020-01-02', '2020-01-02').creditCollections.amountCents, 3000)
  assert.equal(store.getCreditDashboard().customersOwing, 1)
  assert.equal(store.db.prepare('SELECT balance_cents FROM sales WHERE id=?').get(first.id).balance_cents, 1000)
  assert.equal(store.db.prepare('SELECT payment_status FROM sales WHERE id=?').get(first.id).payment_status, 'partially_paid')

  store.recordCustomerPayments(owner.id, customer.id, [
    { method: 'bank', amountCents: 500, reference: 'DEBT-PARTIAL-002' },
  ], null, 'customer-payment-partial', '2020-01-03')
  assert.equal(store.getCreditDashboard().customers[0].outstanding_transactions, 2)
  assert.equal(store.db.prepare('SELECT balance_cents FROM sales WHERE id=?').get(first.id).balance_cents, 500)

  const finalPayment = store.recordCustomerPayments(owner.id, customer.id, [
    { method: 'cash', amountCents: 500 },
    { method: 'mpesa', amountCents: 4000, reference: 'DEBT-CLEAR-001' },
  ], null, 'customer-payment-2')
  assert.equal(finalPayment.newBalanceCents, 0)
  assert.equal(store.db.prepare('SELECT credit_balance_cents FROM customers WHERE id=?').get(customer.id).credit_balance_cents, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM sales WHERE customer_id=? AND balance_cents>0").get(customer.id).count, 0)
  assert.equal(store.getProduct(product.id).stock, stockAfterSales)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM credit_payment_allocations').get().count, 4)
})

test('classifies small items and applies owner-approved stock-count variance to the shared ledger', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'KSh 1 Sweet', barcode: 'SWEET-001', category: 'Sweets and Confectionery',
    subcategory: 'Hard sweets', brand: 'Local', sku: 'SWT-001', smallItem: true,
    purchasePriceCents: 200, sellingPriceCents: 300, stock: 100, minimumStock: 10,
    unit: 'each', stockUnit: 'piece', purchaseUnit: 'packet', sellingUnit: 'piece',
    purchaseToSellingQuantity: 100, quantityPrecision: 0,
  }, owner.id)
  assert.equal(product.smallItem, true)
  assert.equal(product.purchaseToSellingQuantity, 100)

  const count = store.createStockCount(owner.id, {
    reason: 'Evening physical count',
    items: [{ productId: product.id, countedQuantity: 97 }],
  })
  assert.equal(count.status, 'pending_approval')
  assert.equal(count.items[0].variance, -3)
  assert.equal(count.items[0].varianceValueCents, -600)
  assert.equal(store.getProduct(product.id).stock, 100)

  const approved = store.approveStockCount(owner.id, count.id, 'Three sweets missing; packaging checked')
  assert.equal(approved.status, 'approved')
  assert.equal(store.getProduct(product.id).stock, 97)
  const movement = store.db.prepare("SELECT delta,reason,movement_type FROM stock_movements WHERE product_id=? AND movement_type='stock_count' ORDER BY created_at DESC LIMIT 1").get(product.id)
  assert.equal(movement.delta, -3)
  assert.match(movement.reason, /Approved stock count/)

  const dashboard = store.getSmallItemDashboard()
  assert.equal(dashboard.productCount, 1)
  assert.equal(dashboard.unitsInStock, 97)
})

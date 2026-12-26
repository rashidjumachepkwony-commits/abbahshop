const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../electron/store.cjs')

test('completes a 500-packet sugar request, order, partial deliveries, invoice and AP payment', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-procurement-test-'))
  let store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    if (store.isOpen) store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'owner-private-pass' })
  const inventory = store.createCashier({
    name: 'Inventory Officer',
    phone: '254700000001',
    password: 'inventory-pass',
    jobRole: 'inventory_requester',
  }, owner.id)
  const manager = store.createCashier({
    name: 'Purchasing Manager',
    phone: '254700000002',
    password: 'purchasing-pass',
    jobRole: 'purchasing_manager',
  }, owner.id)
  const warehouse = store.createCashier({
    name: 'Warehouse Officer',
    phone: '254700000003',
    password: 'warehouse-pass',
    jobRole: 'warehouse_officer',
  }, owner.id)
  const accountsPayable = store.createCashier({
    name: 'Accounts Payable',
    phone: '254700000004',
    password: 'accounts-pass',
    jobRole: 'accounts_payable',
  }, owner.id)
  const supplier = store.saveSupplier({ name: 'Sugar Supplier Ltd', paymentTerms: 'Net 30' })
  const sugar = store.createProduct({
    name: 'White Sugar 1kg Packet',
    category: 'Sugar',
    department: 'Grocery',
    purchasePriceCents: 0,
    sellingPriceCents: 18000,
    stock: 20,
    minimumStock: 5,
    unit: 'packet',
    purchaseUnit: 'packet',
    sellingUnit: 'packet',
    purchaseToSellingQuantity: 1,
  })

  assert.equal(store.login(inventory.phone, 'inventory-pass').role, 'inventory_requester')
  assert.equal(store.login(manager.phone, 'purchasing-pass').role, 'purchasing_manager')
  assert.equal(store.login(warehouse.phone, 'warehouse-pass').role, 'warehouse_officer')
  assert.equal(store.login(accountsPayable.phone, 'accounts-pass').role, 'accounts_payable')
  assert.throws(() => store.createPurchaseRequest(manager.id, {
    department: 'Grocery',
    items: [{ productId: sugar.id, quantity: 500 }],
  }), /authorized/i)

  const request = store.createPurchaseRequest(inventory.id, {
    department: 'Grocery',
    notes: 'Replenish sugar stock',
    items: [{ productId: sugar.id, quantity: 500 }],
  })
  assert.equal(request.status, 'pending')
  assert.equal(request.items[0].quantity, 500)
  assert.equal(store.getProduct(sugar.id).stock, 20)
  assert.equal(store.getPurchaseWorkflow(manager.id).requests[0].request_number, request.request_number)

  const order = store.createPurchaseOrder(manager.id, {
    purchaseRequestId: request.id,
    supplierId: supplier.id,
    expectedDeliveryDate: '2026-12-22',
    items: [{ productId: sugar.id, unitCostCents: 1250 }],
  })
  assert.equal(order.status, 'submitted')
  assert.equal(order.total_cents, 625000)
  assert.equal(store.getProduct(sugar.id).stock, 20)
  assert.equal(store.db.prepare('SELECT status FROM purchase_requests WHERE id=?').get(request.id).status, 'ordered')
  assert.throws(() => store.createPurchaseOrder(manager.id, {
    purchaseRequestId: request.id,
    supplierId: supplier.id,
    items: [{ productId: sugar.id, unitCostCents: 1250 }],
  }), /pending purchase request/i)
  assert.throws(() => store.recordSupplierInvoice(accountsPayable.id, {
    purchaseOrderId: order.id,
    invoiceNumber: 'SUGAR-INV-01',
    amountCents: 625000,
  }), /full purchase order/i)

  const orderItemId = order.items[0].id
  const firstDelivery = store.receivePurchaseOrder(warehouse.id, {
    purchaseOrderId: order.id,
    deliveryNote: 'Delivery note DN-101',
    items: [{ purchaseOrderItemId: orderItemId, quantity: 200 }],
  })
  assert.equal(firstDelivery.status, 'partial')
  assert.equal(store.getProduct(sugar.id).stock, 220)
  assert.equal(store.getPurchaseWorkflow(warehouse.id).orders[0].items[0].receivedQuantity, 200)

  assert.throws(() => store.receivePurchaseOrder(warehouse.id, {
    purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: orderItemId, quantity: 301 }],
  }), /exceeds the outstanding/i)
  assert.equal(store.getProduct(sugar.id).stock, 220)

  const finalDelivery = store.receivePurchaseOrder(warehouse.id, {
    purchaseOrderId: order.id,
    deliveryNote: 'Delivery note DN-102',
    items: [{ purchaseOrderItemId: orderItemId, quantity: 300 }],
  })
  assert.equal(finalDelivery.status, 'received')
  assert.equal(store.getProduct(sugar.id).stock, 520)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE product_id=? AND movement_type='purchase'").get(sugar.id).count, 2)

  const invoice = store.recordSupplierInvoice(accountsPayable.id, {
    purchaseOrderId: order.id,
    invoiceNumber: 'SUGAR-INV-01',
    invoiceDate: '2026-12-19',
    dueDate: '2027-01-18',
    amountCents: 630000,
    notes: 'Supplier invoice checked',
  })
  assert.equal(invoice.status, 'unpaid')
  assert.equal(invoice.amount_cents, 630000)
  assert.equal(store.listSuppliers().find((item) => item.id === supplier.id).outstanding_balance_cents, 630000)

  const payment = store.recordSupplierInvoicePayment(accountsPayable.id, {
    invoiceId: invoice.id,
    amountCents: 150000,
    paymentMethod: 'bank',
    reference: 'BANK-TRX-001',
  })
  assert.equal(payment.status, 'partially_paid')
  assert.equal(payment.balanceCents, 480000)
  assert.equal(store.getPurchaseWorkflow(accountsPayable.id).invoices[0].balanceCents, 480000)
  assert.equal(store.listSuppliers().find((item) => item.id === supplier.id).outstanding_balance_cents, 480000)
  assert.throws(() => store.recordSupplierInvoicePayment(accountsPayable.id, {
    invoiceId: invoice.id,
    amountCents: 480001,
    paymentMethod: 'bank',
  }), /cannot exceed/i)
  assert.equal(store.getPurchaseWorkflow(accountsPayable.id).invoices[0].balanceCents, 480000)

  const filename = store.filename
  store.close()
  store = new Store(filename)
  assert.equal(store.getProduct(sugar.id).stock, 520)
  assert.equal(store.getPurchaseWorkflow(accountsPayable.id).invoices[0].balanceCents, 480000)
  assert.equal(store.listSuppliers().find((item) => item.id === supplier.id).outstanding_balance_cents, 480000)
  assert.equal(store.listAuditLog().filter((entry) => entry.action.startsWith('purchase_') || entry.action.startsWith('goods_receipt.') || entry.action.startsWith('supplier_invoice.')).length >= 5, true)
})

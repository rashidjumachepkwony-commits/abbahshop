const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../electron/store.cjs')

function createStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-repair-management-'))
  const store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { store, directory }
}

test('creates the additive repair, service, and payment schema at the latest version', (t) => {
  const { store } = createStore(t)
  const tables = new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name))

  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)
  for (const table of [
    'service_categories',
    'services',
    'repair_jobs',
    'repair_job_parts',
    'repair_status_history',
    'service_jobs',
    'service_job_status_history',
    'payment_reversals',
  ]) {
    assert.equal(tables.has(table), true, `${table} should be created by the migration`)
  }

  const paymentColumns = new Set(store.db.prepare('PRAGMA table_info(transaction_payments)').all().map((column) => column.name))
  const customerPaymentColumns = new Set(store.db.prepare('PRAGMA table_info(customer_payments)').all().map((column) => column.name))
  const creditorTransactionColumns = new Set(store.db.prepare('PRAGMA table_info(creditor_transactions)').all().map((column) => column.name))
  const userColumns = new Set(store.db.prepare('PRAGMA table_info(users)').all().map((column) => column.name))
  assert.equal(paymentColumns.has('repair_job_id'), true)
  assert.equal(paymentColumns.has('service_job_id'), true)
  assert.equal(customerPaymentColumns.has('transaction_date'), true)
  assert.equal(creditorTransactionColumns.has('transaction_date'), true)
  assert.equal(userColumns.has('primary_role'), true)
  assert.equal(store.db.prepare("SELECT id FROM roles WHERE id='technician'").get().id, 'technician')
})

test('backs up version 20 data before applying the repair and service migration', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-repair-migration-'))
  let store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const product = store.createProduct({
    name: 'Repair screen',
    barcode: 'REPAIR-SCREEN-001',
    category: 'Parts',
    purchasePriceCents: 500,
    sellingPriceCents: 1000,
    stock: 5,
    minimumStock: 0,
    unit: 'each',
  })
  const filename = store.filename
  store.close()

  const database = new (require('node:sqlite').DatabaseSync)(filename)
  database.exec(`
    DROP TABLE payment_reversals;
    DROP TABLE service_job_status_history;
    DROP TABLE service_jobs;
    DROP TABLE repair_status_history;
    DROP TABLE repair_job_parts;
    DROP TABLE repair_jobs;
    DROP TABLE services;
    DROP TABLE service_categories;
    PRAGMA user_version = 20;
  `)
  database.close()

  store = new Store(filename)
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)
  assert.equal(store.db.prepare('SELECT id FROM users WHERE id=?').get(owner.id).id, owner.id)
  assert.equal(store.getProduct(product.id).name, 'Repair screen')
  const backupName = fs.readdirSync(path.join(directory, 'backups')).find((name) => /^before-v21-.+\.sqlite$/.test(name))
  assert.ok(backupName)
  const backup = new (require('node:sqlite').DatabaseSync)(path.join(directory, 'backups', backupName))
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 20)
  assert.equal(backup.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='repair_jobs'").get().count, 0)
  backup.close()
})

test('creates repair jobs with assigned staff, approval gates, atomic parts issues and balance-controlled collection', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const manager = store.createCashier({
    name: 'Manager',
    phone: '254712345679',
    password: 'private-pass',
    jobRole: 'manager',
  }, owner.id)
  const technician = store.createCashier({
    name: 'Technician',
    phone: '254712345680',
    password: 'private-pass',
    jobRole: 'technician',
  }, owner.id)
  const customer = store.saveCustomer({ name: 'Customer', phone: '254712345681' }, owner.id)
  const product = store.createProduct({
    name: 'Replacement screen',
    barcode: 'SCREEN-001',
    category: 'Parts',
    purchasePriceCents: 500,
    sellingPriceCents: 2000,
    stock: 2,
    minimumStock: 0,
    unit: 'each',
  }, owner.id)
  const job = store.createRepairJob(owner.id, {
    customerId: customer.id,
    deviceType: 'Phone',
    brand: 'TestBrand',
    model: 'X1',
    reportedProblem: 'Screen is cracked',
    labourChargeCents: 10000,
    estimatedRepairCostCents: 12000,
  })

  assert.equal(manager.role, 'manager')
  assert.equal(technician.role, 'technician')
  assert.equal(store.login('254712345679', 'private-pass').role, 'manager')
  store.assignRepairTechnician(manager.id, job.id, technician.id)
  const secondJob = store.createRepairJob(owner.id, {
    customerId: customer.id,
    deviceType: 'Tablet',
    reportedProblem: 'Charging issue',
  })
  assert.equal(store.getRepairJob(secondJob.id, technician.id), null)
  assert.throws(() => store.transitionRepairJob(technician.id, secondJob.id, 'UNDER_DIAGNOSIS'), /not authorized/)
  const technicianIntake = store.createRepairJob(technician.id, {
    customerId: customer.id,
    deviceType: 'Laptop',
    reportedProblem: 'Battery not charging',
  })
  assert.equal(technicianIntake.assignedTechnicianId, technician.id)
  assert.equal(store.getRepairJob(technicianIntake.id, technician.id).id, technicianIntake.id)
  store.transitionRepairJob(technician.id, job.id, 'UNDER_DIAGNOSIS')
  store.updateRepairDiagnosis(technician.id, job.id, { diagnosis: 'Replace display', estimatedRepairCostCents: 12000 })
  store.transitionRepairJob(technician.id, job.id, 'AWAITING_CUSTOMER_APPROVAL')
  assert.throws(() => store.transitionRepairJob(technician.id, job.id, 'IN_REPAIR'), /customer approval/i)
  store.transitionRepairJob(manager.id, job.id, 'IN_REPAIR', { customerApproved: true, approvalNotes: 'Approved by customer' })
  const part = store.addRepairPart(technician.id, job.id, { productId: product.id, quantity: 1 })
  store.updateRepairPartStatus(technician.id, part.id, 'issued')
  assert.equal(store.getProduct(product.id).stock, 1)
  store.updateRepairPartStatus(technician.id, part.id, 'consumed')
  assert.equal(store.getProduct(product.id).stock, 1)
  const returnedPart = store.addRepairPart(technician.id, job.id, { productId: product.id, quantity: 1 })
  store.updateRepairPartStatus(technician.id, returnedPart.id, 'issued')
  assert.equal(store.getProduct(product.id).stock, 0)
  store.updateRepairPartStatus(technician.id, returnedPart.id, 'returned')
  assert.equal(store.getProduct(product.id).stock, 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE reference_number=? AND movement_type IN ('repair_issue','repair_return')").get(job.jobNumber).count, 3)

  store.recordJobPayment(manager.id, { repairJobId: job.id, amountCents: 5000, method: 'cash' })
  assert.equal(store.getRepairJob(job.id, manager.id).balanceCents, 7000)
  store.transitionRepairJob(technician.id, job.id, 'COMPLETED', { completionNotes: 'Display replaced' })
  store.transitionRepairJob(manager.id, job.id, 'READY_FOR_COLLECTION')
  assert.throws(() => store.transitionRepairJob(manager.id, job.id, 'COLLECTED', { collectionName: 'Customer' }), /outstanding balance/)
  store.recordJobPayment(manager.id, { repairJobId: job.id, amountCents: 7000, method: 'bank', reference: 'BANK-001' })
  store.transitionRepairJob(manager.id, job.id, 'COLLECTED', { collectionName: 'Customer' })

  assert.equal(store.getRepairJob(job.id, manager.id).status, 'COLLECTED')
  assert.equal(store.getRepairJob(job.id, manager.id).balanceCents, 0)
  const listedRepair = store.listRepairJobs('', manager.id).find((item) => item.id === job.id)
  assert.equal('parts' in listedRepair, false)
  const repairDetails = store.getRepairJob(job.id, manager.id)
  assert.equal(repairDetails.parts.length, 2)
  assert.equal(repairDetails.payments.length, 2)
  assert.ok(repairDetails.statusHistory.length > 0)
  assert.equal(store.getCustomerHistory(customer.id, manager.id).repairJobs.length, 3)
  const report = store.getRepairServiceReport('2000-01-01', '2999-12-31', owner.id)
  assert.equal(report.repair.completedRevenueCents, 12000)
  assert.equal(report.repair.jobs[0].jobNumber, job.jobNumber)
  assert.equal(report.stockMovements.length, 3)
})

test('supports service catalogue, tracked and quick service records, pending M-Pesa and authorized reversals', (t) => {
  const { store } = createStore(t)
  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const manager = store.createCashier({
    name: 'Manager',
    phone: '254712345679',
    password: 'private-pass',
    jobRole: 'manager',
  }, owner.id)
  const customer = store.saveCustomer({ name: 'Customer', phone: '254712345681' }, owner.id)
  const category = store.saveServiceCategory({ name: 'Technical services' }, owner.id)
  assert.throws(() => store.saveServiceCategory({ name: 'Restricted category' }, manager.id), /not authorized/)
  const service = store.saveService({
    categoryId: category.id,
    name: 'Device setup',
    description: 'Initial setup',
    defaultPriceCents: 2500,
    labourCostCents: 500,
  }, owner.id)
  const technician = store.createCashier({
    name: 'Technician',
    phone: '254712345680',
    password: 'private-pass',
    jobRole: 'technician',
  }, owner.id)
  const technicianCustomer = store.createRepairCustomer({ name: 'New service customer', phone: '254712345682' }, technician.id)
  assert.equal(technicianCustomer.name, 'New service customer')
  assert.throws(() => store.createRepairCustomer({ name: 'Changed name', id: technicianCustomer.id }, technician.id), /cannot edit existing/)
  assert.throws(() => store.createRepairCustomer({ name: 'Duplicate phone', phone: '254712345682' }, technician.id), /already exists/)
  const technicianJob = store.createServiceJob(technician.id, {
    serviceId: service.id,
    customerId: technicianCustomer.id,
    description: 'Technician-created tracked service',
  })
  assert.equal(technicianJob.assignedTechnicianId, technician.id)
  assert.equal(store.listServiceJobs('', technician.id).some((item) => item.id === technicianJob.id), true)
  store.transitionServiceJob(manager.id, technicianJob.id, 'CANCELLED')
  const job = store.createServiceJob(manager.id, {
    serviceId: service.id,
    customerId: customer.id,
    description: 'Configure new device',
  })
  const payment = store.recordJobPayment(manager.id, {
    serviceJobId: job.id,
    amountCents: 2500,
    method: 'mpesa',
  })

  assert.equal(payment[0].status, 'pending')
  store.attachJobPaymentCheckoutRequest(manager.id, payment[0].id, 'CHECKOUT-001')
  store.transitionServiceJob(manager.id, job.id, 'UNDER_DIAGNOSIS')
  store.transitionServiceJob(manager.id, job.id, 'AWAITING_CUSTOMER_APPROVAL')
  store.transitionServiceJob(manager.id, job.id, 'IN_PROGRESS', { customerApproved: true })
  assert.throws(() => store.transitionServiceJob(manager.id, job.id, 'COMPLETED'), /pending M-Pesa/)
  store.reconcileJobMpesaPayment(manager.id, payment[0].id, 'successful', 'CHECKOUT-001')
  store.transitionServiceJob(manager.id, job.id, 'COMPLETED', { completionNotes: 'Setup complete' })
  const reversal = store.reverseJobPayment(owner.id, {
    paymentId: payment[0].id,
    amountCents: 500,
    refundMethod: 'cash',
    reason: 'Customer adjustment',
  })

  assert.equal(reversal.amount_cents, 500)
  assert.equal(store.getServiceJob(job.id, manager.id).balanceCents, 500)
  const pendingReversal = store.reverseJobPayment(owner.id, {
    paymentId: payment[0].id,
    amountCents: 200,
    refundMethod: 'mpesa',
    reason: 'M-Pesa refund requested',
  })
  assert.equal(pendingReversal.status, 'pending')
  assert.throws(() => store.reverseJobPayment(owner.id, {
    paymentId: payment[0].id,
    amountCents: 1801,
    refundMethod: 'cash',
    reason: 'Exceeds remaining payment',
  }), /exceed/)
  assert.equal(store.getServiceJob(job.id, manager.id).balanceCents, 500)
  store.completeJobPaymentReversal(owner.id, pendingReversal.id)
  assert.equal(store.getServiceJob(job.id, manager.id).balanceCents, 700)
  assert.equal(store.getCustomerHistory(customer.id, manager.id).serviceJobs.length, 1)
  const report = store.getRepairServiceReport('2000-01-01', '2999-12-31', owner.id)
  assert.equal(report.service.completedRevenueCents, 2500)
  assert.equal(report.service.jobs[0].jobNumber, job.jobNumber)
  assert.equal(report.collectedCents, 1800)
  assert.equal(report.paymentEntries.length, 3)
  assert.equal(report.outstandingBalanceCents, 700)
  assert.equal(report.grossProfitCents, 2000)

  const quickJob = store.createQuickService(manager.id, {
    serviceId: service.id,
    customerId: customer.id,
  })
  assert.equal(quickJob.status, 'COMPLETED')
  const listedQuickJob = store.listServiceJobs('', manager.id).find((item) => item.id === quickJob.id)
  assert.equal('payments' in listedQuickJob, false)
  const quickJobDetails = store.getServiceJob(quickJob.id, manager.id)
  assert.equal(quickJobDetails.payments.length, 0)
  assert.equal(quickJobDetails.statusHistory[0].newStatus, 'COMPLETED')
  const quickPayment = store.recordJobPayment(manager.id, {
    serviceJobId: quickJob.id,
    amountCents: 2500,
    method: 'cash',
  })
  assert.equal(quickPayment[0].status, 'completed')
  const paidQuickJob = store.getServiceJob(quickJob.id, manager.id)
  assert.equal(paidQuickJob.balanceCents, 0)
  assert.equal(paidQuickJob.payments[0].amountCents, 2500)
})

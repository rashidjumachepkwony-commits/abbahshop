const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require('./store.cjs')

function createDemoStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-shop-demo-'))
  let store
  try {
    store = new Store(path.join(directory, 'demo.sqlite'))
    const owner = store.createOwner({
      name: 'Demo Shop Owner',
      phone: '254700000001',
      password: crypto.randomBytes(32).toString('base64url'),
    })
    const cashier = store.createCashier({
      name: 'Demo Cashier',
      phone: '254700000002',
      password: crypto.randomBytes(32).toString('base64url'),
      jobRole: 'cashier',
    }, owner.id)

    const products = [
      {
        name: 'Wireless Earbuds',
        category: 'Audio',
        department: 'Electronics',
        brand: 'Demo brand',
        purchasePriceCents: 210000,
        sellingPriceCents: 359900,
        stock: 12,
        minimumStock: 3,
        unit: 'each',
        sku: 'DEMO-AUD-001',
      },
      {
        name: 'Bluetooth Speaker',
        category: 'Audio',
        department: 'Electronics',
        brand: 'Demo brand',
        purchasePriceCents: 320000,
        sellingPriceCents: 499900,
        stock: 8,
        minimumStock: 2,
        unit: 'each',
        sku: 'DEMO-AUD-002',
      },
      {
        name: 'USB-C Fast Charger',
        category: 'Accessories',
        department: 'Electronics',
        brand: 'Demo brand',
        purchasePriceCents: 95000,
        sellingPriceCents: 179900,
        stock: 2,
        minimumStock: 4,
        unit: 'each',
        sku: 'DEMO-ACC-001',
      },
    ].map((product) => store.createProduct(product, owner.id))

    store.openShift(cashier.id, 500000)
    store.completePosSale(cashier.id, [
      { productId: products[0].id, quantity: 1 },
      { productId: products[2].id, quantity: 1 },
    ], {
      method: 'cash',
      cashReceivedCents: 1000000,
      transactionId: `demo-${crypto.randomUUID()}`,
    })

    return { directory, store, owner, cashier }
  } catch (error) {
    if (store) store.close()
    fs.rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

function disposeDemoStore(demo) {
  if (!demo || !demo.store || typeof demo.directory !== 'string') {
    throw new Error('Demo store details are required for cleanup.')
  }
  demo.store.close()
  fs.rmSync(demo.directory, { recursive: true, force: true })
}

module.exports = { createDemoStore, disposeDemoStore }

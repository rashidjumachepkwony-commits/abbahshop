const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../electron/store.cjs')

test('converts package purchases, mixed-unit sales and refunds using transaction snapshots', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-multi-unit-test-'))
  const store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    if (store.isOpen) store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  store.openShift(owner.id, 0)
  const supplier = store.saveSupplier({ name: 'Beverage supplier' }, owner.id)
  const product = store.createProduct({
    name: 'Coca-Cola bottle',
    category: 'Drinks',
    purchasePriceCents: 5000,
    sellingPriceCents: 6000,
    stock: 0,
    minimumStock: 0,
    unit: 'bottle',
    stockUnit: 'bottle',
    purchaseUnit: 'carton',
    sellingUnit: 'bottle',
    purchaseToSellingQuantity: 24,
    baseUnitType: 'count',
    units: [{
      unitCode: 'carton',
      unitName: 'Carton',
      unitType: 'packaging',
      conversionToBase: 24,
      isPurchase: true,
      isSelling: true,
      purchasePriceCents: 120000,
      sellingPriceCents: 135000,
    }],
  }, owner.id)

  store.receivePurchase({
    supplierId: supplier.id,
    invoiceNumber: 'COCA-CARTONS',
    items: [{ productId: product.id, quantity: 5, buyingPriceCents: 120000 }],
    paidCents: 600000,
  }, owner.id)
  assert.equal(store.getProduct(product.id).stock, 120)
  assert.equal(store.getProduct(product.id).purchasePriceCents, 5000)

  const sale = store.completePosSale(owner.id, [
    { productId: product.id, quantity: 2, unit: 'carton' },
    { productId: product.id, quantity: 5, unit: 'bottle' },
  ], {
    method: 'cash',
    cashReceivedCents: 300000,
    transactionId: 'mixed-unit-sale',
  })
  assert.equal(sale.totalCents, 300000)
  assert.equal(store.getProduct(product.id).stock, 67)
  assert.deepEqual(sale.items.map((item) => [item.unit, item.unitQuantity, item.quantity, item.unitPriceCents]), [
    ['carton', 2, 48, 135000],
    ['bottle', 5, 5, 6000],
  ])
  assert.throws(() => store.completePosSale(owner.id, [
    { productId: product.id, quantity: 3, unit: 'carton' },
  ], {
    method: 'cash',
    cashReceivedCents: 405000,
    transactionId: 'insufficient-mixed-unit-stock',
  }), /stock/i)

  store.db.prepare("UPDATE product_units SET conversion_to_base=20 WHERE product_id=? AND unit_code='carton'").run(product.id)
  const historicalItem = store.listSalesHistory().find((record) => record.id === sale.id).items[0]
  assert.equal(historicalItem.conversionFactor, 24)

  store.createRefund(owner.id, sale.id, [{
    saleItemId: historicalItem.saleItemId,
    quantity: 24,
    restock: true,
  }], 135000, 'cash', 'Returned one carton', owner.id)
  assert.equal(store.getProduct(product.id).stock, 91)
  const refundMovement = store.db.prepare(
    "SELECT delta,unit_name,unit_quantity,conversion_factor FROM stock_movements WHERE product_id=? AND movement_type='refund'",
  ).get(product.id)
  assert.deepEqual({ ...refundMovement }, {
    delta: 24,
    unit_name: 'Carton',
    unit_quantity: 1,
    conversion_factor: 24,
  })
  assert.equal(store.listRefunds()[0].items[0].unitQuantity, 1)
})

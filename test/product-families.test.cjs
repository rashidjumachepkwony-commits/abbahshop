const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../electron/store.cjs')

test('groups only explicitly assigned variants and keeps barcode and stock data per product', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-product-families-'))
  const store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const owner = store.createOwner({ name: 'Owner', phone: '254712345678', password: 'private-pass' })
  const createProduct = (name, barcode, stock, price, attributes = {}) => store.createProduct({
    name,
    barcode,
    category: 'Grocery',
    purchasePriceCents: price / 2,
    sellingPriceCents: price,
    stock,
    minimumStock: 2,
    unit: 'pack',
    ...attributes,
  }, owner.id)
  const sugarOneKg = createProduct('Sugar 1kg', 'SUGAR-1KG', 10, 6000, { size: '1 kg', packagingType: 'Bag' })
  const sugarTwoKg = createProduct('Sugar 2kg', 'SUGAR-2KG', 6, 12000, { size: '2 kg', packagingType: 'Bag' })
  const unrelatedSugar = createProduct('Sugar-free drink', 'SUGAR-FREE', 4, 8000)

  const family = store.createProductFamily('Sugar', owner.id)
  store.assignProductFamily(sugarOneKg.id, family.id, owner.id)
  store.assignProductFamily(sugarTwoKg.id, family.id, owner.id)
  store.addProductBarcode(sugarTwoKg.id, 'ALT-SUGAR-2KG', 'alternate', owner.id)

  const listed = new Map(store.listProducts(true).map((product) => [product.id, product]))
  assert.equal(listed.get(sugarOneKg.id).familyName, 'Sugar')
  assert.equal(listed.get(sugarTwoKg.id).familyId, family.id)
  assert.equal(listed.get(sugarOneKg.id).size, '1 kg')
  assert.equal(listed.get(sugarOneKg.id).packagingType, 'Bag')
  assert.deepEqual(listed.get(sugarTwoKg.id).barcodes, ['SUGAR-2KG', 'ALT-SUGAR-2KG'])
  assert.equal(listed.get(unrelatedSugar.id).familyId, '')
  assert.throws(() => store.createProductFamily('sugar', owner.id), /already exists/)
  const metadataUpdated = store.updateProduct(unrelatedSugar.id, {
    ...unrelatedSugar,
    volume: '250 ml',
    packagingType: 'Can',
    colour: 'Silver',
    material: 'Aluminum',
    ingredients: 'Water',
    warranty: '12 months',
    notes: 'Catalogue round-trip',
  })
  assert.equal(metadataUpdated.volume, '250 ml')
  assert.equal(metadataUpdated.packagingType, 'Can')
  assert.equal(metadataUpdated.colour, 'Silver')
  assert.equal(metadataUpdated.ingredients, 'Water')
  assert.equal(metadataUpdated.warranty, '12 months')
  assert.equal(metadataUpdated.notes, 'Catalogue round-trip')

  store.adjustStock(sugarOneKg.id, -2, 'Variant stock test', owner.id)
  assert.equal(store.getProduct(sugarOneKg.id).stock, 8)
  assert.equal(store.getProduct(sugarTwoKg.id).stock, 6)
  assert.equal(store.getProduct(unrelatedSugar.id).stock, 4)

  store.openShift(owner.id, 0)
  const sale = store.completePosSale(owner.id, [{ productId: sugarTwoKg.id, quantity: 2 }], {
    method: 'cash',
    cashReceivedCents: 24000,
    transactionId: 'explicit-sugar-variant',
  })
  assert.equal(sale.totalCents, 24000)
  assert.equal(sale.items[0].productId, sugarTwoKg.id)
  assert.equal(store.getProduct(sugarOneKg.id).stock, 8)
  assert.equal(store.getProduct(sugarTwoKg.id).stock, 4)
})

'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { extractReceiptData, matchProduct } = require('../electron/smart-purchase-parser.cjs')

test('extracts receipt totals, dates and explicit purchase lines without fabricating missing fields', () => {
  const parsed = extractReceiptData([
    'Acme Wholesale',
    'Tel: 0712345678',
    'Invoice No: INV-2026-01',
    'Date: 15/12/2026',
    'Maize Flour 2 bags x 1,200.00 2,400.00',
    'VAT 384.00',
    'Discount 100.00',
    'Grand Total 2,684.00',
  ].join('\n'))

  assert.equal(parsed.supplierName, 'Acme Wholesale')
  assert.equal(parsed.supplierPhone, '0712345678')
  assert.equal(parsed.invoiceNumber, 'INV-2026-01')
  assert.equal(parsed.purchaseDate, '2026-12-15')
  assert.deepEqual(parsed.lines[0], {
    description: 'Maize Flour',
    quantity: 2,
    purchaseUnit: 'bags',
    unitCostCents: 120000,
    lineTotalCents: 240000,
    unitCostSource: 'printed',
  })
  assert.equal(parsed.taxCents, 38400)
  assert.equal(parsed.discountCents, 10000)
  assert.equal(parsed.receiptTotalCents, 268400)
})

test('classifies exact, possible and unmatched product descriptions', () => {
  const products = [
    { id: 'flour', name: 'Maize Flour 2kg', sku: 'FLOUR-2KG', barcode: '12345', alternativeBarcode: '' },
    { id: 'tea', name: 'Kericho Tea', sku: 'TEA-1', barcode: '', alternativeBarcode: '' },
  ]

  assert.equal(matchProduct('Maize Flour 2kg', products).status, 'exact')
  assert.equal(matchProduct('Maize Flour 2kgs', products).status, 'possible')
  assert.deepEqual(matchProduct('Imported Dragon Fruit', products), {
    status: 'new',
    productId: '',
    candidates: [],
  })
})

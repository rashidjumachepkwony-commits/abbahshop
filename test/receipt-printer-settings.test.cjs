const test = require('node:test')
const assert = require('node:assert/strict')
const {
  DEFAULT_RECEIPT_PRINTER_SETTINGS,
  buildReceiptPageSize,
  findPreferredReceiptPrinter,
  getPrintableWidthMm,
  validateReceiptPrinterSettings,
} = require('../electron/receipt-printer-settings.cjs')

test('defaults to an 80 mm roll with a short 2 mm cut gap', () => {
  assert.deepEqual(DEFAULT_RECEIPT_PRINTER_SETTINGS, {
    printerName: '',
    rollWidthMm: 80,
    cutGapMm: 2,
  })
})

test('validates per-computer printer settings and trims the printer queue name', () => {
  assert.deepEqual(validateReceiptPrinterSettings({
    printerName: '  Xprinter XP-80  ',
    rollWidthMm: 80,
    cutGapMm: 2,
  }), {
    printerName: 'Xprinter XP-80',
    rollWidthMm: 80,
    cutGapMm: 2,
  })
  assert.equal(getPrintableWidthMm(80), 72)
  assert.equal(getPrintableWidthMm(58), 48)
})

test('automatically prefers an installed Xprinter XP-T80Q printer', () => {
  const xprinter = { name: 'Xprinter XP-80', displayName: 'Xprinter XP-80' }
  assert.equal(findPreferredReceiptPrinter([
    { name: 'Microsoft Print to PDF', displayName: 'Microsoft Print to PDF' },
    xprinter,
  ]), xprinter)
  assert.equal(findPreferredReceiptPrinter([
    { name: 'Microsoft Print to PDF', displayName: 'Microsoft Print to PDF' },
  ]), null)
})

test('rejects unsupported roll widths, cut gaps, and printer names', () => {
  assert.throws(() => validateReceiptPrinterSettings({ printerName: '', rollWidthMm: 72, cutGapMm: 2 }), /58 mm or 80 mm/)
  assert.throws(() => validateReceiptPrinterSettings({ printerName: '', rollWidthMm: 80, cutGapMm: 3 }), /0, 2, 4, or 6 mm/)
  assert.throws(() => validateReceiptPrinterSettings({ printerName: 7, rollWidthMm: 80, cutGapMm: 2 }), /installed receipt printer/)
})

test('sizes the page from measured receipt height plus the configured cut gap', () => {
  assert.deepEqual(buildReceiptPageSize(96, {
    printerName: '',
    rollWidthMm: 80,
    cutGapMm: 2,
  }), {
    width: 72_000,
    height: 27_400,
  })
})

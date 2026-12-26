const DEFAULT_RECEIPT_PRINTER_SETTINGS = Object.freeze({
  printerName: '',
  rollWidthMm: 80,
  cutGapMm: 2,
})

const CUT_GAP_MM_OPTIONS = Object.freeze([0, 2, 4, 6])

function validateReceiptPrinterSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Receipt printer settings must be an object.')
  }

  const printerName = typeof input.printerName === 'string' ? input.printerName.trim() : null
  if (printerName === null || printerName.length > 256) {
    throw new Error('Choose a valid installed receipt printer.')
  }
  if (input.rollWidthMm !== 58 && input.rollWidthMm !== 80) {
    throw new Error('Receipt paper width must be 58 mm or 80 mm.')
  }
  if (!CUT_GAP_MM_OPTIONS.includes(input.cutGapMm)) {
    throw new Error('Receipt cut gap must be 0, 2, 4, or 6 mm.')
  }

  return {
    printerName,
    rollWidthMm: input.rollWidthMm,
    cutGapMm: input.cutGapMm,
  }
}

function getPrintableWidthMm(rollWidthMm) {
  if (rollWidthMm === 80) return 72
  if (rollWidthMm === 58) return 48
  throw new Error('Receipt paper width must be 58 mm or 80 mm.')
}

function findPreferredReceiptPrinter(printers) {
  return printers.find((printer) => {
    const description = `${printer.name || ''} ${printer.displayName || ''} ${printer.description || ''}`.toLowerCase()
    const normalizedName = description.replace(/[^a-z0-9]/g, '')
    return description.includes('xprinter')
      || normalizedName.includes('xpt80q')
      || normalizedName.includes('xp80')
  }) || null
}

function buildReceiptPageSize(heightPixels, inputSettings) {
  const settings = validateReceiptPrinterSettings(inputSettings)
  if (!Number.isFinite(heightPixels) || heightPixels <= 0) {
    throw new Error('The receipt layout could not be measured for printing.')
  }

  return {
    width: getPrintableWidthMm(settings.rollWidthMm) * 1_000,
    height: Math.ceil(heightPixels * 25_400 / 96) + settings.cutGapMm * 1_000,
  }
}

module.exports = {
  DEFAULT_RECEIPT_PRINTER_SETTINGS,
  buildReceiptPageSize,
  findPreferredReceiptPrinter,
  getPrintableWidthMm,
  validateReceiptPrinterSettings,
}

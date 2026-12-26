'use strict'

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function moneyCents(value) {
  const cleaned = String(value || '').replace(/[^\d,.]/g, '')
  if (!/^\d[\d,]*(?:\.\d{1,2})?$/.test(cleaned)) return null
  const amount = Number(cleaned.replace(/,/g, ''))
  const cents = Math.round(amount * 100)
  return Number.isSafeInteger(cents) ? cents : null
}

function dateIso(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function parseDate(text) {
  const iso = /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(text)
  if (iso) return dateIso(Number(iso[1]), Number(iso[2]), Number(iso[3]))
  const local = /\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/.exec(text)
  return local ? dateIso(Number(local[3]), Number(local[2]), Number(local[1])) : null
}

function amountOnLine(line) {
  const matches = [...line.matchAll(/(?:KES|KSHS?|KSH)?\s*(\d[\d,]*(?:\.\d{1,2})?)/gi)]
  if (!matches.length) return null
  return moneyCents(matches[matches.length - 1][1])
}

function parseReceiptLine(line) {
  const explicit = [
    /^(.+?)\s+(\d+(?:\.\d{1,3})?)\s*(?:([a-zA-Z][a-zA-Z.-]{0,15})\s+)?(?:x|@)\s*([\d,]+(?:\.\d{1,2})?)\s+([\d,]+(?:\.\d{1,2})?)$/i,
    /^(\d+(?:\.\d{1,3})?)\s*[xX]\s+(.+?)\s+([\d,]+(?:\.\d{1,2})?)\s+([\d,]+(?:\.\d{1,2})?)$/,
  ]
  let match = explicit[0].exec(line.trim())
  if (match) {
    const quantity = Number(match[2])
    const unitCostCents = moneyCents(match[4])
    const lineTotalCents = moneyCents(match[5])
    if (Number.isFinite(quantity) && quantity > 0 && unitCostCents !== null && lineTotalCents !== null) {
      return {
        description: match[1].trim(),
        quantity,
        purchaseUnit: match[3] || '',
        unitCostCents,
        lineTotalCents,
        unitCostSource: 'printed',
      }
    }
  }
  match = explicit[1].exec(line.trim())
  if (match) {
    const quantity = Number(match[1])
    const unitCostCents = moneyCents(match[3])
    const lineTotalCents = moneyCents(match[4])
    if (Number.isFinite(quantity) && quantity > 0 && unitCostCents !== null && lineTotalCents !== null) {
      return {
        description: match[2].trim(),
        quantity,
        purchaseUnit: '',
        unitCostCents,
        lineTotalCents,
        unitCostSource: 'printed',
      }
    }
  }

  const totalOnly = /^(.+?)\s+(\d+(?:\.\d{1,3})?)\s+([\d,]+(?:\.\d{1,2})?)$/.exec(line.trim())
  if (!totalOnly) return null
  const quantity = Number(totalOnly[2])
  const lineTotalCents = moneyCents(totalOnly[3])
  if (!Number.isFinite(quantity) || quantity <= 0 || lineTotalCents === null) return null
  return {
    description: totalOnly[1].trim(),
    quantity,
    purchaseUnit: '',
    unitCostCents: Math.round(lineTotalCents / quantity),
    lineTotalCents,
    unitCostSource: 'calculated',
  }
}

function extractReceiptData(text) {
  if (typeof text !== 'string') throw new Error('Receipt text must be a string.')
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const joined = lines.join('\n')
  const invoiceMatch = /\b(?:invoice|inv|receipt|bill|reference|ref)\s*(?:number|no\.?|#)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]{2,})\b/i.exec(joined)
  const phoneMatch = /(?:\+?254|0)(?:[\s()-]*\d){9,10}\b/.exec(joined)
  const emailMatch = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(joined)
  const header = lines.slice(0, 8).find((line) => (
    line.length >= 2
    && line.length <= 100
    && !/\b(tel|phone|pin|vat|kra|invoice|receipt|date|cashier|customer|tax)\b/i.test(line)
    && !/^[\d\s.,:/#-]+$/.test(line)
  )) || ''

  const findLabelAmount = (labels) => {
    const pattern = new RegExp(`(?:^|\\\\b)(?:${labels.join('|')})\\\\b`, 'i')
    const candidates = lines.filter((line) => pattern.test(line)).map((line) => amountOnLine(line)).filter((value) => value !== null)
    return candidates.length ? candidates[candidates.length - 1] : null
  }
  const taxRows = lines.filter((line) => /\b(?:vat|tax)\b/i.test(line)).map(amountOnLine).filter((value) => value !== null)
  const discountRows = lines.filter((line) => /\bdiscount\b/i.test(line)).map(amountOnLine).filter((value) => value !== null)
  const grandTotalRows = lines.filter((line) => /\b(?:grand\s+total|total\s+amount|amount\s+due|net\s+total|balance\s+due|total)\b/i.test(line))
  const receiptTotalCents = grandTotalRows.length ? amountOnLine(grandTotalRows[grandTotalRows.length - 1]) : null
  const ignored = /\b(?:subtotal|sub-total|grand\s+total|total\s+amount|amount\s+due|net\s+total|balance\s+due|discount|vat|tax|cash|change|tendered|payment|thank|invoice|receipt|date|tel|phone|pin|customer|cashier)\b/i
  const parsedLines = []
  const unparsedLines = []
  for (const line of lines) {
    if (ignored.test(line) || line.length < 3) continue
    const parsed = parseReceiptLine(line)
    if (parsed) parsedLines.push(parsed)
    else if (/\d/.test(line) && /[a-z]/i.test(line)) unparsedLines.push(line)
  }
  return {
    supplierName: header,
    supplierPhone: phoneMatch ? phoneMatch[0].replace(/[^\d+]/g, '') : '',
    supplierEmail: emailMatch ? emailMatch[0] : '',
    invoiceNumber: invoiceMatch ? invoiceMatch[1] : '',
    purchaseDate: parseDate(joined),
    subtotalCents: findLabelAmount(['subtotal', 'sub-total']),
    discountCents: discountRows.length ? discountRows.reduce((sum, amount) => sum + amount, 0) : 0,
    taxCents: taxRows.length ? taxRows.reduce((sum, amount) => sum + amount, 0) : 0,
    receiptTotalCents,
    lines: parsedLines,
    unparsedLines: [...new Set(unparsedLines)],
    rawText: joined.slice(0, 100000),
  }
}

function levenshtein(left, right) {
  if (left === right) return 0
  if (!left.length) return right.length
  if (!right.length) return left.length
  let previous = Array.from({ length: right.length + 1 }, (_unused, index) => index)
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[right.length]
}

function similarity(left, right) {
  if (!left || !right) return 0
  const edit = 1 - levenshtein(left, right) / Math.max(left.length, right.length)
  const leftTokens = new Set(left.split(' '))
  const rightTokens = new Set(right.split(' '))
  const overlap = [...leftTokens].filter((token) => rightTokens.has(token)).length
  const tokenScore = overlap / Math.max(leftTokens.size, rightTokens.size, 1)
  return edit * 0.65 + tokenScore * 0.35
}

function matchProduct(description, products) {
  const normalized = normalizeText(description)
  const exact = products.filter((product) => (
    [product.name, product.sku, product.barcode, product.alternativeBarcode]
      .some((value) => normalizeText(value) === normalized)
  ))
  if (exact.length === 1) return { status: 'exact', productId: exact[0].id, candidates: exact }

  const scored = products
    .map((product) => ({
      product,
      score: Math.max(...[product.name, product.sku, product.barcode, product.alternativeBarcode]
        .map((value) => similarity(normalized, normalizeText(value || '')))),
    }))
    .filter((entry) => entry.score >= 0.52)
    .sort((left, right) => right.score - left.score)
    .slice(0, 3)
  return {
    status: scored.length ? 'possible' : 'new',
    productId: '',
    candidates: scored.map((entry) => ({ ...entry.product, matchScore: Math.round(entry.score * 100) })),
  }
}

module.exports = {
  extractReceiptData,
  matchProduct,
  moneyCents,
  normalizeText,
  parseDate,
}

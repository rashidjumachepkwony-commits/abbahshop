const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const CURRENT_SCHEMA_VERSION = 26

function nairobiDate(value = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value)
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${fields.year}-${fields.month}-${fields.day}`
}

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function requireTransactionDate(value, label) {
  const date = value === undefined || value === null || value === '' ? nairobiDate() : value
  if (!isValidDateOnly(date)) throw new Error(`${label} must be a valid date in YYYY-MM-DD format.`)
  if (date > nairobiDate()) throw new Error(`${label} cannot be in the future.`)
  return date
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64)
}

function normalizePhone(phone) {
  return phone.trim().replace(/[\s+-]/g, '')
}

function requireText(value, label, maxLength = 120) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > maxLength) {
    throw new Error(`${label} is required and must be at most ${maxLength} characters.`)
  }
  return value.trim()
}

function requirePositiveInteger(value, label, allowZero = false) {
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} whole number.`)
  }
  return value
}

function requireQuantity(value, label, precision = 0, allowZero = false) {
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0) || value > 1000000000) {
    throw new Error(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} quantity.`)
  }
  const scale = 10 ** precision
  if (Math.abs(Math.round(value * scale) - value * scale) > 1e-7) {
    throw new Error(`${label} supports at most ${precision} decimal places.`)
  }
  return value
}

const PRODUCT_UNIT_TYPES = new Set([
  'count', 'packaging', 'weight', 'liquid', 'length', 'custom',
])

function normalizeProductUnits(input, baseUnit) {
  const base = typeof baseUnit === 'string' && baseUnit.trim()
    ? baseUnit.trim().toLowerCase().slice(0, 30)
    : 'piece'
  const baseType = PRODUCT_UNIT_TYPES.has(input?.baseUnitType) ? input.baseUnitType : 'custom'
  const rawUnits = Array.isArray(input?.units) ? input.units : []
  const units = [{
    unitCode: base,
    unitName: base,
    unitType: baseType,
    conversionToBase: 1,
    isBase: true,
    isPurchase: true,
    isSelling: true,
    purchasePriceCents: 0,
    sellingPriceCents: Number.isSafeInteger(input?.sellingPriceCents) ? input.sellingPriceCents : 0,
  }]
  const seen = new Set([base])
  for (const [index, raw] of rawUnits.entries()) {
    if (!raw || typeof raw !== 'object') throw new Error(`Unit ${index + 1} is invalid.`)
    const unitCode = typeof raw.unitCode === 'string' && raw.unitCode.trim()
      ? raw.unitCode.trim().toLowerCase().slice(0, 30)
      : typeof raw.code === 'string' ? raw.code.trim().toLowerCase().slice(0, 30) : ''
    if (!unitCode) throw new Error(`Unit ${index + 1} needs a unit code.`)
    if (seen.has(unitCode)) {
      if (unitCode === base && raw.isBase === true && Number(raw.conversionToBase) === 1) continue
      throw new Error(`Unit code "${unitCode}" is already configured.`)
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,29}$/.test(unitCode)) {
      throw new Error(`Unit code "${unitCode}" is invalid.`)
    }
    const conversionToBase = Number(raw.conversionToBase)
    if (!Number.isFinite(conversionToBase) || conversionToBase <= 0 || conversionToBase > 1000000000) {
      throw new Error(`Conversion for ${unitCode} must be greater than zero.`)
    }
    const unitType = typeof raw.unitType === 'string' && PRODUCT_UNIT_TYPES.has(raw.unitType)
      ? raw.unitType
      : 'custom'
    const physicalTypes = new Set(['count', 'weight', 'liquid', 'length'])
    if (physicalTypes.has(baseType) && physicalTypes.has(unitType) && baseType !== unitType) {
      throw new Error(`${raw.unitName || unitCode} is not compatible with the ${baseType} base unit.`)
    }
    const purchasePriceCents = Number.isSafeInteger(raw.purchasePriceCents) && raw.purchasePriceCents >= 0
      ? raw.purchasePriceCents
      : 0
    const sellingPriceCents = Number.isSafeInteger(raw.sellingPriceCents) && raw.sellingPriceCents >= 0
      ? raw.sellingPriceCents
      : 0
    units.push({
      unitCode,
      unitName: typeof raw.unitName === 'string' && raw.unitName.trim()
        ? raw.unitName.trim().slice(0, 60)
        : unitCode,
      unitType,
      conversionToBase,
      isBase: false,
      isPurchase: raw.isPurchase !== false,
      isSelling: raw.isSelling !== false,
      purchasePriceCents,
      sellingPriceCents,
      sortOrder: index,
    })
    seen.add(unitCode)
  }
  return units
}

const ACCOUNT_NORMAL_BALANCE = {
  asset: 'debit',
  liability: 'credit',
  equity: 'credit',
  income: 'credit',
  contra_income: 'debit',
  cogs: 'debit',
  expense: 'debit',
  contra_asset: 'credit',
  contra_equity: 'debit',
}

const DEFAULT_CHART_OF_ACCOUNTS = [
  ['1000', 'Assets', 'asset', null, false],
  ['1100', 'Current Assets', 'asset', '1000', false],
  ['1110', 'Cash on Hand', 'asset', '1100', true],
  ['1120', 'Bank Accounts', 'asset', '1100', true],
  ['1130', 'M-Pesa Clearing', 'asset', '1100', true],
  ['1140', 'Accounts Receivable', 'asset', '1100', true],
  ['1150', 'Inventory', 'asset', '1100', true],
  ['1160', 'Prepaid Expenses', 'asset', '1100', true],
  ['1200', 'Fixed Assets', 'asset', '1000', false],
  ['1210', 'Equipment', 'asset', '1200', true],
  ['1220', 'Furniture', 'asset', '1200', true],
  ['1230', 'Vehicles', 'asset', '1200', true],
  ['1240', 'Other Fixed Assets', 'asset', '1200', true],
  ['1300', 'Accumulated Depreciation', 'contra_asset', null, true],
  ['2000', 'Liabilities', 'liability', null, false],
  ['2100', 'Current Liabilities', 'liability', '2000', false],
  ['2110', 'Accounts Payable', 'liability', '2100', true],
  ['2120', 'VAT Payable', 'liability', '2100', true],
  ['2130', 'Payroll Liabilities', 'liability', '2100', true],
  ['2140', 'Customer Deposits', 'liability', '2100', true],
  ['2200', 'Long-term Liabilities', 'liability', '2000', false],
  ['2210', 'Loans Payable', 'liability', '2200', true],
  ['3000', 'Equity', 'equity', null, false],
  ['3100', 'Owner Capital', 'equity', '3000', true],
  ['3200', 'Retained Earnings', 'equity', '3000', true],
  ['3300', 'Current-year Earnings', 'equity', '3000', false],
  ['3400', 'Owner Withdrawals', 'contra_equity', null, true],
  ['4000', 'Income', 'income', null, false],
  ['4100', 'Retail Sales Revenue', 'income', '4000', true],
  ['4200', 'Wholesale Sales Revenue', 'income', '4000', true],
  ['4300', 'Other Income', 'income', '4000', true],
  ['5000', 'Contra-income', 'contra_income', null, false],
  ['5100', 'Sales Returns', 'contra_income', '5000', true],
  ['5200', 'Sales Discounts', 'contra_income', '5000', true],
  ['6000', 'Cost of Goods Sold', 'cogs', null, false],
  ['6100', 'Product Costs', 'cogs', '6000', true],
  ['6200', 'Other Direct Costs', 'cogs', '6000', true],
  ['7000', 'Expenses', 'expense', null, false],
  ['7100', 'Rent', 'expense', '7000', true],
  ['7110', 'Electricity', 'expense', '7000', true],
  ['7120', 'Water', 'expense', '7000', true],
  ['7130', 'Salaries', 'expense', '7000', true],
  ['7140', 'Transport', 'expense', '7000', true],
  ['7150', 'Repairs', 'expense', '7000', true],
  ['7160', 'Advertising', 'expense', '7000', true],
  ['7170', 'Internet', 'expense', '7000', true],
  ['7180', 'Security', 'expense', '7000', true],
  ['7190', 'Bank Charges', 'expense', '7000', true],
  ['7200', 'M-Pesa Charges', 'expense', '7000', true],
  ['7210', 'Depreciation', 'expense', '7000', true],
  ['7290', 'Other Operating Expenses', 'expense', '7000', true],
]

const CLOUD_EXCLUDED_TABLES = new Set([
  'hardware_devices',
  'migration_state',
  'owner_recovery_keys',
  'pos_idempotency',
  'system_settings',
  'sync_conflicts',
  'sync_inbox',
  'sync_outbox',
  'cloud_sync_trigger_state',
  'supermarket_catalogue_seed',
  'supermarket_sample_product_images',
  'supermarket_sample_products',
])
const CLOUD_EXCLUDED_COLUMN = /password|secret|credential|passkey|consumer.?key|api.?key|access.?key|private.?key|token|recovery|license|licence|encrypted|configuration|attachment|image|blob|binary|ip_address|file_path/i

function quoteSqlIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

function quoteSqlText(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function importHeaderKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '')
}

function importMoneyCents(value, alreadyCents) {
  if (value === undefined || value === null || String(value).trim() === '') return NaN
  const text = String(value).trim()
  if (alreadyCents) {
    const cents = Number(text)
    return Number.isSafeInteger(cents) ? cents : NaN
  }
  const normalized = text.replace(/^KES\s*/i, '').replace(/,/g, '')
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return NaN
  const [whole, fraction = ''] = normalized.split('.')
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(cents) ? cents : NaN
}

function normalizeProductImportRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {}
  const aliases = {
    barcode: 'barcode', ean: 'barcode', ean13: 'barcode', upc: 'barcode', gtin: 'barcode',
    productbarcode: 'barcode', itembarcode: 'barcode',
    name: 'name', product: 'name', productname: 'name', itemname: 'name',
    description: 'description', itemdescription: 'name', productdescription: 'name',
    sku: 'sku', itemcode: 'sku', itemnumber: 'sku', productcode: 'sku', supplieritemcode: 'sku',
    alternativebarcode: 'alternativeBarcode', secondarybarcode: 'alternativeBarcode',
    department: 'department', division: 'department', category: 'category', productcategory: 'category',
    subcategory: 'subcategory', brand: 'brand', manufacturer: 'manufacturer',
    unit: 'unit', sellingunit: 'unit',
    purchasepricecents: 'purchasePriceCents', buyingpricecents: 'purchasePriceCents',
    costcents: 'purchasePriceCents',
    purchaseprice: 'purchasePrice', purchasepricekes: 'purchasePrice',
    buyingprice: 'purchasePrice', buyingpricekes: 'purchasePrice', buyingcostkes: 'purchasePrice',
    unitcost: 'purchasePrice', cost: 'purchasePrice', unitprice: 'purchasePrice',
    sellingpricecents: 'sellingPriceCents', retailpricecents: 'sellingPriceCents',
    sellingprice: 'sellingPrice', sellingpricekes: 'sellingPrice',
    retailprice: 'sellingPrice', retailpricekes: 'sellingPrice',
    stock: 'stock', stockcount: 'stock', quantity: 'stock', qty: 'stock', openingstock: 'stock',
    minimumstock: 'minimumStock', lowstockalert: 'minimumStock',
    maximumstock: 'maximumStock', reorderlevel: 'reorderLevel', reorderquantity: 'reorderQuantity',
    stockunit: 'stockUnit', purchaseunit: 'purchaseUnit', sellingunit: 'sellingUnit',
    purchasetosellingquantity: 'purchaseToSellingQuantity', purchaseconversion: 'purchaseToSellingQuantity',
    taxcategory: 'taxCategory', taxcode: 'taxCategory', etimscode: 'taxCategory',
    vatratebasispoints: 'vatRateBasisPoints', taxratebasispoints: 'vatRateBasisPoints',
    vatrate: 'vatRatePercent', taxrate: 'vatRatePercent',
    taxinclusive: 'taxInclusive', imageurl: 'imageUrl', productnotes: 'notes',
    wholesalepricecents: 'wholesalePriceCents', retailpricecents: 'retailPriceCents',
  }
  const output = {}
  for (const [header, value] of Object.entries(record)) {
    const key = importHeaderKey(header)
    const canonical = aliases[key]
    if (canonical && (output[canonical] === undefined || output[canonical] === '')) output[canonical] = value
  }
  if (output.purchasePriceCents === undefined && output.purchasePrice !== undefined) {
    output.purchasePriceCents = importMoneyCents(output.purchasePrice, false)
  }
  if (output.sellingPriceCents === undefined && output.sellingPrice !== undefined) {
    output.sellingPriceCents = importMoneyCents(output.sellingPrice, false)
  }
  if (output.vatRateBasisPoints === undefined && output.vatRatePercent !== undefined) {
    const rate = Number(String(output.vatRatePercent).replace(/%$/, '').trim())
    output.vatRateBasisPoints = Number.isFinite(rate) ? Math.round(rate * 100) : NaN
  }
  for (const field of ['barcode', 'sku', 'alternativeBarcode', 'department', 'category', 'subcategory', 'brand', 'manufacturer', 'unit', 'stockUnit', 'purchaseUnit', 'sellingUnit', 'taxCategory', 'description', 'imageUrl', 'size', 'weight', 'volume', 'colour', 'material', 'packagingType', 'countryOfOrigin', 'storageInstructions', 'ingredients', 'warranty', 'notes']) {
    if (output[field] !== undefined && output[field] !== null) output[field] = String(output[field]).trim()
  }
  for (const field of ['purchasePriceCents', 'sellingPriceCents', 'stock', 'minimumStock', 'maximumStock', 'reorderLevel', 'reorderQuantity', 'purchaseToSellingQuantity', 'vatRateBasisPoints', 'wholesalePriceCents', 'retailPriceCents']) {
    if (output[field] !== undefined && output[field] !== null && output[field] !== '') {
      output[field] = Number(output[field])
    }
  }
  if (output.taxInclusive !== undefined) {
    const taxInclusive = String(output.taxInclusive).trim().toLowerCase()
    if (!taxInclusive) delete output.taxInclusive
    else if (['true', '1', 'yes', 'inclusive'].includes(taxInclusive)) output.taxInclusive = true
    else if (['false', '0', 'no', 'exclusive'].includes(taxInclusive)) output.taxInclusive = false
    else output.taxInclusive = null
  }
  return output
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
  })[character])
}

function createSampleProductIllustration(sample) {
  const hash = [...`${sample.source_sku}${sample.category}`].reduce((value, character) => (
    (value * 31 + character.charCodeAt(0)) >>> 0
  ), 7)
  const palettes = [
    { color: '#E83E8C', light: '#FFF1F7' },
    { color: '#70265F', light: '#F9D2E5' },
    { color: '#FF6B8A', light: '#FCE2EF' },
  ]
  const { color, light: lightColor } = palettes[hash % palettes.length]
  const categoryName = sample.category.toLowerCase()
  let artwork = `<rect x="119" y="52" width="82" height="96" rx="13" fill="${color}"/><rect x="128" y="62" width="64" height="72" rx="7" fill="${lightColor}"/><circle cx="160" cy="141" r="3" fill="#70265F"/>`
  if (/laptop|computer|tablet|television/.test(categoryName)) {
    artwork = `<rect x="84" y="39" width="152" height="98" rx="8" fill="${color}"/><rect x="92" y="47" width="136" height="82" rx="4" fill="${lightColor}"/><path d="M75 148h170l-12 12H87z" fill="#70265F"/><path d="M137 148h46" stroke="#FFF1F7" stroke-width="3" stroke-linecap="round"/>`
  } else if (/audio|speaker|headphone|earphone/.test(categoryName)) {
    artwork = `<path d="M103 110V94a57 57 0 0 1 114 0v16" fill="none" stroke="${color}" stroke-width="14" stroke-linecap="round"/><rect x="91" y="103" width="31" height="50" rx="13" fill="#70265F"/><rect x="198" y="103" width="31" height="50" rx="13" fill="#70265F"/><rect x="99" y="111" width="15" height="33" rx="7" fill="${lightColor}"/><rect x="206" y="111" width="15" height="33" rx="7" fill="${lightColor}"/>`
  } else if (/printer|scanner/.test(categoryName)) {
    artwork = `<rect x="92" y="73" width="136" height="72" rx="10" fill="${color}"/><rect x="113" y="45" width="94" height="47" rx="5" fill="${lightColor}"/><path d="M111 119h98v45h-98z" fill="#FFF1F7"/><path d="M126 132h68m-68 9h52" stroke="#70265F" stroke-width="3" stroke-linecap="round"/><circle cx="207" cy="96" r="4" fill="#FFF1F7"/>`
  } else if (/network/.test(categoryName)) {
    artwork = `<rect x="91" y="83" width="138" height="65" rx="12" fill="${color}"/><path d="M111 82V51m98 31V51" stroke="#70265F" stroke-width="7" stroke-linecap="round"/><path d="M133 71a39 39 0 0 1 54 0m-44-11a24 24 0 0 1 34 0" fill="none" stroke="${lightColor}" stroke-width="4" stroke-linecap="round"/><circle cx="121" cy="132" r="4" fill="#FFF1F7"/><circle cx="139" cy="132" r="4" fill="#FFF1F7"/><circle cx="157" cy="132" r="4" fill="#FFF1F7"/>`
  } else if (/watch/.test(categoryName)) {
    artwork = `<rect x="139" y="30" width="42" height="38" rx="12" fill="#70265F"/><rect x="139" y="135" width="42" height="38" rx="12" fill="#70265F"/><rect x="111" y="58" width="98" height="91" rx="22" fill="${color}"/><rect x="120" y="67" width="80" height="73" rx="16" fill="${lightColor}"/><path d="M160 82v20l13 8" fill="none" stroke="#70265F" stroke-width="5" stroke-linecap="round"/>`
  } else if (/camera/.test(categoryName)) {
    artwork = `<path d="M93 70h31l12-16h49l12 16h30a10 10 0 0 1 10 10v70a10 10 0 0 1-10 10H93a10 10 0 0 1-10-10V80a10 10 0 0 1 10-10Z" fill="${color}"/><circle cx="160" cy="115" r="32" fill="${lightColor}"/><circle cx="160" cy="115" r="21" fill="#70265F"/><circle cx="160" cy="115" r="12" fill="${lightColor}"/><circle cx="206" cy="86" r="5" fill="#FFF1F7"/>`
  } else if (/gaming/.test(categoryName)) {
    artwork = `<path d="M99 77c-16 0-25 16-31 48-5 25 6 36 20 29l29-21h86l29 21c14 7 25-4 20-29-6-32-15-48-31-48H99Z" transform="translate(-10 -8) scale(1.06)" fill="${color}"/><path d="M115 96v28m-14-14h28" stroke="${lightColor}" stroke-width="7" stroke-linecap="round"/><circle cx="190" cy="108" r="6" fill="${lightColor}"/><circle cx="207" cy="122" r="6" fill="${lightColor}"/>`
  } else if (/storage/.test(categoryName)) {
    artwork = `<rect x="107" y="42" width="106" height="119" rx="13" fill="${color}"/><rect x="116" y="51" width="88" height="94" rx="8" fill="${lightColor}"/><circle cx="160" cy="130" r="6" fill="#70265F"/><path d="M136 73h48m-48 12h48m-48 12h34" stroke="${color}" stroke-width="4" stroke-linecap="round"/>`
  }
  const label = escapeXml(sample.name.replace(/^Sample\s+/i, '').slice(0, 34))
  const category = escapeXml(sample.category.slice(0, 30))
  const image = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240"><rect width="320" height="240" rx="18" fill="${lightColor}"/><rect x="17" y="17" width="286" height="206" rx="14" fill="#FFFFFF" stroke="#F0DCE7"/>${artwork}<text x="160" y="185" text-anchor="middle" font-family="Arial,sans-serif" font-size="8" font-weight="700" letter-spacing=".6" fill="#70265F">ILLUSTRATIVE SAMPLE</text><text x="160" y="203" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" font-weight="700" fill="#302638">${label}</text><text x="160" y="217" text-anchor="middle" font-family="Arial,sans-serif" font-size="9" fill="#817784">${category} · demo only</text></svg>`
  return `data:image/svg+xml;base64,${Buffer.from(image, 'utf8').toString('base64')}`
}

const sampleCatalogueDepartments = [
  {
    department: 'Food and Groceries',
    categories: [
      ['Groceries', ['Rice', 'Sugar', 'Salt', 'Cooking Ingredient', 'Canned Food', 'Tomato Sauce', 'Beans', 'Lentils']],
      ['Packaged Food', ['Food Pack', 'Snack Pack', 'Breakfast Food', 'Instant Meal', 'Soup Mix', 'Sauce Pack']],
    ],
  },
  {
    department: 'Beverages and Soft Drinks',
    categories: [
      ['Soft Drinks', ['Soft Drink', 'Cola Drink', 'Orange Drink', 'Soda Bottle', 'Mineral Drink']],
      ['Hot Drinks', ['Tea', 'Coffee', 'Chocolate Drink', 'Malt Drink']],
      ['Juices', ['Fruit Juice', 'Mango Drink', 'Mixed Fruit Juice', 'Vegetable Juice']],
    ],
  },
  { department: 'Dairy Products', categories: [['Milk', ['Fresh Milk', 'UHT Milk', 'Long Life Milk']], ['Yoghurt', ['Natural Yoghurt', 'Fruit Yoghurt', 'Drinking Yoghurt']], ['Cheese', ['Cheddar Style Cheese', 'Cooking Cheese', 'Processed Cheese']]] },
  { department: 'Bakery and Confectionery', categories: [['Bread', ['White Bread', 'Brown Bread', 'Wholemeal Bread']], ['Pastries', ['Doughnut', 'Bun', 'Croissant']], ['Confectionery', ['Chocolate', 'Candy', 'Toffee', 'Gum']]] },
  { department: 'Fruits and Vegetables', categories: [['Vegetables', ['Tomato', 'Onion', 'Potato', 'Cabbage', 'Spinach']], ['Fruit', ['Banana', 'Apple', 'Orange', 'Mango', 'Avocado']]] },
  { department: 'Meat, Fish and Poultry', categories: [['Poultry', ['Chicken Pieces', 'Chicken Fillet', 'Chicken Sausage']], ['Meat', ['Beef Cuts', 'Beef Mince', 'Goat Meat']], ['Fish', ['Fish Fillet', 'Frozen Fish', 'Tinned Fish']]] },
  { department: 'Cereals, Flour and Rice', categories: [['Cereals', ['Breakfast Cereal', 'Cornflakes', 'Oats']], ['Flour', ['Maize Flour', 'Wheat Flour', 'Cassava Flour']], ['Rice', ['Long Grain Rice', 'Short Grain Rice', 'Porridge Rice']]] },
  { department: 'Cooking Oils and Fats', categories: [['Cooking Oil', ['Vegetable Oil', 'Sunflower Oil', 'Canola Oil']], ['Fats', ['Cooking Fat', 'Butter', 'Margarine']]] },
  { department: 'Household Cleaning Products', categories: [['Laundry', ['Laundry Powder', 'Liquid Detergent', 'Fabric Softener']], ['Cleaning', ['Dishwashing Liquid', 'Floor Cleaner', 'Glass Cleaner']], ['Disinfectants', ['Multi-surface Disinfectant', 'Bleach', 'Bathroom Cleaner']]] },
  { department: 'Personal Care and Beauty', categories: [['Hair Care', ['Shampoo', 'Hair Conditioner', 'Hair Oil']], ['Skin Care', ['Body Lotion', 'Face Cream', 'Soap']], ['Beauty', ['Lip Balm', 'Deodorant', 'Shaving Cream']]] },
  { department: 'Toiletries', categories: [['Bath', ['Bath Soap', 'Body Wash', 'Bath Sponge']], ['Oral Care', ['Toothpaste', 'Toothbrush', 'Mouthwash']], ['Paper', ['Toilet Tissue', 'Facial Tissue', 'Wet Wipes']]] },
  { department: 'Baby Products', categories: [['Feeding', ['Baby Cereal', 'Baby Formula', 'Baby Food']], ['Care', ['Baby Lotion', 'Baby Shampoo', 'Baby Powder']], ['Diapers', ['Baby Diapers', 'Wet Wipes', 'Training Pants']]] },
  { department: 'Stationery and School Supplies', categories: [['Writing', ['Notebook', 'Exercise Book', 'Pen', 'Pencil']], ['School', ['Ruler', 'Eraser', 'Sharpener', 'Geometry Set']], ['Office', ['Envelope', 'Paper Ream', 'Stapler']]] },
  { department: 'Electronics and Accessories', categories: [['Accessories', ['Charger', 'USB Cable', 'Earphones', 'Power Bank']], ['Appliances', ['Extension Cable', 'Torch', 'Small Fan']], ['Storage', ['Memory Card', 'USB Storage', 'Data Cable']]] },
  { department: 'Kitchenware', categories: [['Cookware', ['Cooking Pot', 'Frying Pan', 'Saucepan']], ['Tableware', ['Plate', 'Cup', 'Bowl']], ['Utensils', ['Cooking Spoon', 'Knife', 'Grater']]] },
  { department: 'Home and Living', categories: [['Cleaning Tools', ['Broom', 'Mop', 'Dustpan']], ['Bedding', ['Bedsheet', 'Pillow', 'Blanket']], ['Decor', ['Storage Basket', 'Laundry Basket', 'Wall Clock']]] },
  { department: 'Clothing and Footwear', categories: [['Clothing', ['T-shirt', 'Casual Shirt', 'School Socks']], ['Footwear', ['Slippers', 'Casual Shoes', 'Sandals']], ['Accessories', ['Cap', 'Belt', 'Umbrella']]] },
  { department: 'Hardware and Tools', categories: [['Tools', ['Hammer', 'Pliers', 'Screwdriver']], ['Building', ['Paint Brush', 'Padlock', 'Tape Measure']], ['Electrical', ['Bulb', 'Socket', 'Extension Lead']]] },
  { department: 'Pet Products', categories: [['Pet Food', ['Dry Pet Food', 'Cat Food', 'Dog Food']], ['Pet Care', ['Pet Shampoo', 'Pet Brush', 'Pet Bowl']], ['Accessories', ['Pet Collar', 'Pet Toy', 'Leash']]] },
  { department: 'Frozen Foods', categories: [['Frozen Meals', ['Frozen Chips', 'Frozen Vegetables', 'Frozen Meal']], ['Frozen Poultry', ['Frozen Chicken', 'Frozen Sausage']], ['Desserts', ['Ice Cream', 'Frozen Popsicle']]] },
  { department: 'Snacks and Sweets', categories: [['Snacks', ['Biscuits', 'Chips', 'Popcorn']], ['Sweets', ['Hard Candy', 'Chewing Gum', 'Chocolate Bar']], ['Nuts', ['Roasted Nuts', 'Peanuts', 'Mixed Nuts']]] },
  { department: 'Tobacco and Related Products', categories: [['Tobacco', ['Cigarette Pack', 'Rolling Tobacco', 'Cigar']], ['Accessories', ['Matches', 'Lighter', 'Tobacco Pouch']]] },
  { department: 'Other Retail Products', categories: [['General', ['Reusable Bag', 'Gift Card', 'Service Voucher']], ['Seasonal', ['Holiday Item', 'School Bag', 'Travel Bottle']], ['Miscellaneous', ['Household Item', 'Personal Item', 'Retail Accessory']]] },
]

function seedSampleSupermarketCatalogue(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supermarket_catalogue_seed (
      id TEXT PRIMARY KEY,
      product_count INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `)
  const marker = db.prepare("SELECT id FROM supermarket_catalogue_seed WHERE id = 'sample-v1-3000'").get()
  if (marker) return 0

  const now = new Date().toISOString()
  const insertDepartment = db.prepare(`
    INSERT OR IGNORE INTO supermarket_departments (id,name,description,created_at)
    VALUES (?, ?, ?, ?)
  `)
  const insertCategory = db.prepare(`
    INSERT OR IGNORE INTO supermarket_categories (id,department_id,name,description,created_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  for (const group of sampleCatalogueDepartments) {
    const departmentId = `sample-department-${group.department.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
    insertDepartment.run(departmentId, group.department, 'Sample catalogue department - supplier details still required', now)
    for (const [categoryName] of group.categories) {
      const categoryId = `sample-category-${group.department}-${categoryName}`.toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      insertCategory.run(categoryId, departmentId, categoryName, 'Sample category - verify against supplier catalogue', now)
    }
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO products
      (id,name,barcode,category,purchase_price_cents,selling_price_cents,stock,minimum_stock,unit,active,created_at,
       sku,alternative_barcode,department,subcategory,product_type,brand,manufacturer,description,image_url,
       wholesale_price_cents,retail_price_cents,previous_selling_price_cents,discount_price_cents,
       minimum_selling_price_cents,tax_category,vat_rate_basis_points,tax_inclusive,maximum_stock,reorder_level,
       reorder_quantity,reserved_stock,damaged_stock,expiry_date,batch_number,storage_location,stock_unit,
       purchase_unit,selling_unit,purchase_to_selling_quantity,size,weight,volume,color,material,packaging_type,
       country_of_origin,ingredients,storage_instructions,warranty,notes,created_by,modified_by,is_sample,updated_at)
    VALUES (?, ?, NULL, ?, ?, ?, 0, 5, ?, 1, ?, ?, NULL, ?, ?, '', 'Sample Brand', 'Sample Manufacturer',
      'Generic sample catalogue entry. Verify supplier, price and barcode before commercial use.',
      NULL, ?, ?, ?, 0, 0, 'Standard', 0, 1, 100, 10, 20, 0, 0, NULL, NULL, 'Main Store', ?, ?, ?, 1,
      '', '', '', '', '', 'Sample packaging', 'Not specified', '', 'Follow packaging instructions', '',
      'Sample record - not a verified commercial product', NULL, NULL, 1, ?)
  `)

  let seeded = 0
  for (let index = 0; index < 3000; index += 1) {
    const group = sampleCatalogueDepartments[index % sampleCatalogueDepartments.length]
    const categoryIndex = Math.floor(index / sampleCatalogueDepartments.length) % group.categories.length
    const [category, names] = group.categories[categoryIndex]
    const nameIndex = Math.floor(index / (sampleCatalogueDepartments.length * group.categories.length))
    const baseName = names[(index + nameIndex) % names.length]
    const sizeIndex = index % 6
    const sizes = ['100 g', '250 g', '500 g', '1 kg', '1 litre', 'Pack']
    const variation = sizeIndex === 5 ? `Model ${String((index % 100) + 1).padStart(2, '0')}` : sizes[sizeIndex]
    const name = `Sample ${baseName} - ${variation}`
    const sku = `SMP-${String(index + 1).padStart(4, '0')}`
    const unit = ['100 g', '250 g', '500 g', '1 kg'].includes(sizes[sizeIndex])
      ? 'piece'
      : sizes[sizeIndex] === '1 litre'
        ? 'bottle'
        : 'pack'
    const purchase = 500 + ((index * 137) % 19500)
    const margin = 1200 + ((index * 83) % 1000)
    const selling = purchase + margin
    const id = crypto.randomUUID()
    const subcategory = category
    const result = insert.run(
      id, name, category, purchase, selling, unit, now,
      sku, group.department, subcategory, selling, selling, selling,
      unit, 'piece', 'piece',
      now,
    )
    if (result.changes === 1) seeded += 1
  }

  db.prepare('INSERT OR REPLACE INTO supermarket_catalogue_seed (id, product_count, created_at) VALUES (?, ?, ?)')
    .run('sample-v1-3000', seeded, now)
  return seeded
}

class Store {
  constructor(filename) {
    this.filename = filename
    this.databaseExisted = fs.existsSync(filename)
    fs.mkdirSync(path.dirname(filename), { recursive: true })
    this.open()
  }

  open() {
    this.db = new DatabaseSync(this.filename)
    this.isOpen = true
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')

    const version = this.db.prepare('PRAGMA user_version').get().user_version
    if (version > CURRENT_SCHEMA_VERSION) throw new Error(`Database version ${version} is newer than this app supports.`)
    if ((version === 8) || (version === 0 && this.databaseExisted)) {
      const backupDirectory = path.join(path.dirname(this.filename), 'backups')
      fs.mkdirSync(backupDirectory, { recursive: true })
      const backup = path.join(backupDirectory, `before-v${version === 8 ? '9' : '1'}-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
      this.db.exec('PRAGMA wal_checkpoint(FULL)')
      fs.copyFileSync(this.filename, backup)
    }
    if (version === 0) {
      this.transaction(() => this.db.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          phone TEXT NOT NULL UNIQUE,
          password_salt TEXT NOT NULL,
          password_hash BLOB NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('owner', 'cashier')),
          created_at TEXT NOT NULL
        );
        CREATE TABLE products (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          barcode TEXT UNIQUE,
          category TEXT NOT NULL DEFAULT '',
          purchase_price_cents INTEGER NOT NULL CHECK (purchase_price_cents >= 0),
          selling_price_cents INTEGER NOT NULL CHECK (selling_price_cents > 0),
          stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
          minimum_stock INTEGER NOT NULL DEFAULT 0 CHECK (minimum_stock >= 0),
          unit TEXT NOT NULL DEFAULT 'each',
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          created_at TEXT NOT NULL
        );
        CREATE TABLE sales (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          receipt_number TEXT UNIQUE,
          total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
          payment_method TEXT NOT NULL CHECK (payment_method = 'cash'),
          cashier_id TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE TABLE sale_items (
          id TEXT PRIMARY KEY,
          sale_id INTEGER NOT NULL REFERENCES sales(id),
          product_id TEXT NOT NULL REFERENCES products(id),
          product_name TEXT NOT NULL,
          quantity INTEGER NOT NULL CHECK (quantity > 0),
          unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
          unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
          line_total_cents INTEGER NOT NULL CHECK (line_total_cents > 0)
        );
        CREATE TABLE stock_movements (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(id),
          user_id TEXT NOT NULL REFERENCES users(id),
          delta INTEGER NOT NULL CHECK (delta <> 0),
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX sales_created_at_idx ON sales(created_at);
        CREATE INDEX sale_items_sale_id_idx ON sale_items(sale_id);
        PRAGMA user_version = 1;
      `))
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 1) {
      this.transaction(() => {
        const productColumns = this.db.prepare('PRAGMA table_info(products)').all().map((column) => column.name)
        const alterations = [
          ['sku', 'TEXT'], ['alternative_barcode', 'TEXT'], ['department', 'TEXT'],
          ['subcategory', 'TEXT'], ['product_type', 'TEXT'], ['brand', 'TEXT'], ['manufacturer', 'TEXT'],
          ['description', 'TEXT'],
          ['image_url', 'TEXT'], ['wholesale_price_cents', 'INTEGER NOT NULL DEFAULT 0'],
          ['retail_price_cents', 'INTEGER NOT NULL DEFAULT 0'], ['previous_selling_price_cents', 'INTEGER NOT NULL DEFAULT 0'],
          ['discount_price_cents', 'INTEGER NOT NULL DEFAULT 0'], ['minimum_selling_price_cents', 'INTEGER NOT NULL DEFAULT 0'],
          ['tax_category', 'TEXT'], ['vat_rate_basis_points', 'INTEGER NOT NULL DEFAULT 0'],
          ['tax_inclusive', 'INTEGER NOT NULL DEFAULT 1'], ['maximum_stock', 'INTEGER NOT NULL DEFAULT 0'],
          ['reorder_level', 'INTEGER NOT NULL DEFAULT 0'], ['reorder_quantity', 'INTEGER NOT NULL DEFAULT 0'],
          ['reserved_stock', 'INTEGER NOT NULL DEFAULT 0'], ['damaged_stock', 'INTEGER NOT NULL DEFAULT 0'],
          ['expiry_date', 'TEXT'], ['batch_number', 'TEXT'], ['storage_location', 'TEXT'],
          ['stock_unit', 'TEXT'], ['purchase_unit', 'TEXT'], ['selling_unit', 'TEXT'],
          ['purchase_to_selling_quantity', 'INTEGER NOT NULL DEFAULT 1'], ['size', 'TEXT'], ['weight', 'TEXT'],
          ['volume', 'TEXT'], ['color', 'TEXT'], ['material', 'TEXT'], ['packaging_type', 'TEXT'],
          ['country_of_origin', 'TEXT'], ['ingredients', 'TEXT'], ['storage_instructions', 'TEXT'],
          ['warranty', 'TEXT'], ['notes', 'TEXT'], ['created_by', 'TEXT'], ['modified_by', 'TEXT'],
          ['is_sample', 'INTEGER NOT NULL DEFAULT 0'], ['updated_at', 'TEXT'],
        ]
        for (const [name, definition] of alterations) {
          if (!productColumns.includes(name)) this.db.exec(`ALTER TABLE products ADD COLUMN ${name} ${definition}`)
        }

        const movementColumns = this.db.prepare('PRAGMA table_info(stock_movements)').all().map((column) => column.name)
        const movementAlterations = [
          ['movement_type', "TEXT NOT NULL DEFAULT 'adjustment'"], ['previous_quantity', 'INTEGER NOT NULL DEFAULT 0'],
          ['new_quantity', 'INTEGER NOT NULL DEFAULT 0'], ['reference_number', 'TEXT'], ['notes', 'TEXT'],
          ['batch_id', 'TEXT'], ['location', 'TEXT'],
        ]
        for (const [name, definition] of movementAlterations) {
          if (!movementColumns.includes(name)) this.db.exec(`ALTER TABLE stock_movements ADD COLUMN ${name} ${definition}`)
        }

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS supermarket_departments (
            id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS supermarket_categories (
            id TEXT PRIMARY KEY, department_id TEXT REFERENCES supermarket_departments(id),
            name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, UNIQUE(department_id, name)
          );
          CREATE TABLE IF NOT EXISTS supermarket_suppliers (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, business_name TEXT, phone TEXT, email TEXT,
            address TEXT, kra_pin TEXT, contact_person TEXT, payment_terms TEXT, notes TEXT,
            outstanding_balance_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS supermarket_supplier_products (
            supplier_id TEXT NOT NULL REFERENCES supermarket_suppliers(id),
            product_id TEXT NOT NULL REFERENCES products(id),
            supplier_sku TEXT, buying_price_cents INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (supplier_id, product_id)
          );
          CREATE TABLE IF NOT EXISTS supermarket_purchases (
            id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL REFERENCES supermarket_suppliers(id),
            invoice_number TEXT NOT NULL, purchase_reference TEXT UNIQUE, purchase_date TEXT NOT NULL,
            total_cents INTEGER NOT NULL DEFAULT 0, paid_cents INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'completed', recorded_by TEXT NOT NULL REFERENCES users(id),
            notes TEXT, created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS supermarket_purchase_items (
            id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES supermarket_purchases(id),
            product_id TEXT NOT NULL REFERENCES products(id), quantity INTEGER NOT NULL CHECK(quantity > 0),
            buying_price_cents INTEGER NOT NULL CHECK(buying_price_cents >= 0),
            total_cents INTEGER NOT NULL CHECK(total_cents >= 0), batch_number TEXT, expiry_date TEXT,
            purchase_unit TEXT, selling_units_received INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE IF NOT EXISTS supermarket_batches (
            id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id),
            batch_number TEXT NOT NULL, manufacturing_date TEXT, expiry_date TEXT,
            quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
            buying_price_cents INTEGER NOT NULL DEFAULT 0,
            supplier_id TEXT REFERENCES supermarket_suppliers(id), location TEXT,
            created_at TEXT NOT NULL, UNIQUE(product_id, batch_number)
          );
          CREATE TABLE IF NOT EXISTS supermarket_stock_locations (
            id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, active INTEGER NOT NULL DEFAULT 1
          );
          CREATE TABLE IF NOT EXISTS supermarket_product_images (
            id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id),
            image_path TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS supermarket_sync_queue (
            id TEXT PRIMARY KEY, operation TEXT NOT NULL, entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
            conflict TEXT, created_at TEXT NOT NULL, synced_at TEXT
          );
          CREATE UNIQUE INDEX IF NOT EXISTS products_sku_unique ON products(sku) WHERE sku IS NOT NULL AND sku <> '';
          CREATE UNIQUE INDEX IF NOT EXISTS products_alternative_barcode_unique ON products(alternative_barcode) WHERE alternative_barcode IS NOT NULL AND alternative_barcode <> '';
          CREATE INDEX IF NOT EXISTS products_department_idx ON products(department);
          CREATE INDEX IF NOT EXISTS products_category_idx ON products(category);
          CREATE INDEX IF NOT EXISTS stock_movements_product_created_idx ON stock_movements(product_id, created_at);
          CREATE INDEX IF NOT EXISTS supermarket_batches_expiry_idx ON supermarket_batches(expiry_date);
          CREATE INDEX IF NOT EXISTS supermarket_batches_product_qty_idx ON supermarket_batches(product_id, quantity);
          PRAGMA user_version = 2;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 2) {
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS branches (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          address TEXT,
          phone TEXT,
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS branch_inventory (
          branch_id TEXT NOT NULL REFERENCES branches(id),
          product_id TEXT NOT NULL REFERENCES products(id),
          stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
          reserved_stock INTEGER NOT NULL DEFAULT 0 CHECK (reserved_stock >= 0),
          minimum_stock INTEGER NOT NULL DEFAULT 0 CHECK (minimum_stock >= 0),
          PRIMARY KEY (branch_id, product_id)
        );
        CREATE TABLE IF NOT EXISTS customers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          phone TEXT UNIQUE,
          email TEXT,
          address TEXT,
          membership_number TEXT UNIQUE,
          credit_limit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_cents >= 0),
          credit_balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_balance_cents >= 0),
          loyalty_points INTEGER NOT NULL DEFAULT 0 CHECK (loyalty_points >= 0),
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS customer_payments (
          id TEXT PRIMARY KEY,
          customer_id TEXT NOT NULL REFERENCES customers(id),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          payment_method TEXT NOT NULL,
          payment_reference TEXT UNIQUE,
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cashier_shifts (
          id TEXT PRIMARY KEY,
          cashier_id TEXT NOT NULL REFERENCES users(id),
          branch_id TEXT REFERENCES branches(id),
          opening_balance_cents INTEGER NOT NULL CHECK (opening_balance_cents >= 0),
          closing_balance_cents INTEGER,
          expected_cash_cents INTEGER,
          actual_cash_cents INTEGER,
          shortage_cents INTEGER NOT NULL DEFAULT 0,
          overage_cents INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
          opened_at TEXT NOT NULL,
          closed_at TEXT,
          reconciliation_notes TEXT
        );
        CREATE TABLE IF NOT EXISTS shift_cash_movements (
          id TEXT PRIMARY KEY,
          shift_id TEXT NOT NULL REFERENCES cashier_shifts(id),
          movement_type TEXT NOT NULL CHECK (movement_type IN ('sale', 'refund', 'withdrawal', 'deposit', 'petty_cash')),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          payment_method TEXT,
          reference_number TEXT,
          reason TEXT,
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS held_transactions (
          id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL UNIQUE,
          branch_id TEXT REFERENCES branches(id),
          cashier_id TEXT NOT NULL REFERENCES users(id),
          customer_id TEXT REFERENCES customers(id),
          cart_payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'resumed', 'cancelled')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transaction_payments (
          id TEXT PRIMARY KEY,
          sale_id INTEGER REFERENCES sales(id),
          transaction_id TEXT,
          payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'mpesa', 'bank', 'card', 'credit', 'split')),
          amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
          reference TEXT UNIQUE,
          status TEXT NOT NULL DEFAULT 'pending',
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE TABLE IF NOT EXISTS sales_refunds (
          id TEXT PRIMARY KEY,
          sale_id INTEGER NOT NULL REFERENCES sales(id),
          refund_number TEXT NOT NULL UNIQUE,
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          refund_method TEXT NOT NULL,
          reason TEXT NOT NULL,
          authorized_by TEXT NOT NULL REFERENCES users(id),
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS refund_items (
          refund_id TEXT NOT NULL REFERENCES sales_refunds(id),
          sale_item_id TEXT NOT NULL REFERENCES sale_items(id),
          quantity INTEGER NOT NULL CHECK (quantity > 0),
          amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
          restock INTEGER NOT NULL DEFAULT 1 CHECK (restock IN (0, 1)),
          PRIMARY KEY (refund_id, sale_item_id)
        );
        CREATE TABLE IF NOT EXISTS promotion_rules (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          discount_type TEXT NOT NULL CHECK (discount_type IN ('percentage', 'fixed', 'bogo', 'bundle', 'buy_x_save_y')),
          discount_value INTEGER NOT NULL CHECK (discount_value >= 0),
          coupon_code TEXT UNIQUE,
          department TEXT,
          category TEXT,
          brand TEXT,
          customer_id TEXT REFERENCES customers(id),
          minimum_quantity INTEGER NOT NULL DEFAULT 1,
          start_at TEXT,
          end_at TEXT,
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS promotion_usage (
          id TEXT PRIMARY KEY,
          promotion_id TEXT NOT NULL REFERENCES promotion_rules(id),
          sale_id INTEGER REFERENCES sales(id),
          coupon_code TEXT,
          discount_cents INTEGER NOT NULL CHECK (discount_cents >= 0),
          applied_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          UNIQUE(promotion_id, sale_id)
        );
        CREATE TABLE IF NOT EXISTS audit_log (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id),
          action TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id TEXT,
          details TEXT,
          reason TEXT,
          ip_address TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pos_idempotency (
          id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL UNIQUE,
          sale_id INTEGER,
          response_payload TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS customers_phone_idx ON customers(phone);
        CREATE INDEX IF NOT EXISTS cashier_shifts_status_idx ON cashier_shifts(status, cashier_id);
        CREATE INDEX IF NOT EXISTS transaction_payments_sale_idx ON transaction_payments(sale_id);
        CREATE INDEX IF NOT EXISTS transaction_payments_status_idx ON transaction_payments(status);
        CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log(entity_type, entity_id);
        CREATE INDEX IF NOT EXISTS audit_log_created_idx ON audit_log(created_at);
        CREATE INDEX IF NOT EXISTS held_transactions_status_idx ON held_transactions(status, cashier_id);
        INSERT OR IGNORE INTO branches (id, name, address, phone, active, created_at)
        VALUES ('main', 'Main Branch', '', '', 1, CURRENT_TIMESTAMP);
        PRAGMA user_version = 3;
      `))
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 3) {
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS staff_permissions (
          role TEXT NOT NULL,
          permission TEXT NOT NULL,
          allowed INTEGER NOT NULL DEFAULT 1 CHECK (allowed IN (0, 1)),
          PRIMARY KEY (role, permission)
        );
        CREATE TABLE IF NOT EXISTS expenses (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          description TEXT NOT NULL,
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          payment_method TEXT NOT NULL,
          recorded_by TEXT NOT NULL REFERENCES users(id),
          attachment TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS purchase_returns (
          id TEXT PRIMARY KEY,
          purchase_id TEXT NOT NULL REFERENCES supermarket_purchases(id),
          supplier_id TEXT NOT NULL REFERENCES supermarket_suppliers(id),
          return_number TEXT NOT NULL UNIQUE,
          amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
          reason TEXT NOT NULL,
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS purchase_return_items (
          id TEXT PRIMARY KEY,
          return_id TEXT NOT NULL REFERENCES purchase_returns(id),
          purchase_item_id TEXT NOT NULL REFERENCES supermarket_purchase_items(id),
          quantity INTEGER NOT NULL CHECK (quantity > 0),
          amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0)
        );
        CREATE TABLE IF NOT EXISTS stock_transfers (
          id TEXT PRIMARY KEY,
          transfer_number TEXT NOT NULL UNIQUE,
          from_branch_id TEXT NOT NULL REFERENCES branches(id),
          to_branch_id TEXT NOT NULL REFERENCES branches(id),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'cancelled')),
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE TABLE IF NOT EXISTS stock_transfer_items (
          id TEXT PRIMARY KEY,
          transfer_id TEXT NOT NULL REFERENCES stock_transfers(id),
          product_id TEXT NOT NULL REFERENCES products(id),
          quantity INTEGER NOT NULL CHECK (quantity > 0)
        );
        CREATE TABLE IF NOT EXISTS hardware_devices (
          id TEXT PRIMARY KEY,
          device_type TEXT NOT NULL,
          name TEXT NOT NULL,
          connection_type TEXT,
          address TEXT,
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          configuration TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_outbox (
          id TEXT PRIMARY KEY,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          payload TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'pending',
          conflict_details TEXT,
          created_at TEXT NOT NULL,
          synced_at TEXT
        );
        INSERT OR IGNORE INTO staff_permissions(role,permission,allowed) VALUES
          ('owner','all',1),
          ('cashier','sale.create',1),
          ('cashier','sale.refund',0),
          ('cashier','price.change',0),
          ('cashier','stock.adjust',0),
          ('cashier','supplier.manage',0),
          ('cashier','expense.manage',0);
        PRAGMA user_version = 4;
      `))
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 4) {
      this.transaction(() => {
        seedSampleSupermarketCatalogue(this.db)
        this.db.exec('PRAGMA user_version = 5;')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 5) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS supermarket_sample_products (
            id TEXT PRIMARY KEY,
            source_sku TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            department TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL DEFAULT '',
            subcategory TEXT NOT NULL DEFAULT '',
            search_text TEXT NOT NULL,
            product_data TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS supermarket_sample_search_idx
            ON supermarket_sample_products(department, category, name);
        `)
        const samples = this.db.prepare(`
          SELECT p.* FROM products p
          WHERE p.is_sample=1 AND p.sku LIKE 'SMP-%' AND p.stock=0
            AND NOT EXISTS (SELECT 1 FROM sale_items x WHERE x.product_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM supermarket_purchase_items x WHERE x.product_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM stock_movements x WHERE x.product_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM supermarket_batches x WHERE x.product_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM branch_inventory x WHERE x.product_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM supermarket_supplier_products x WHERE x.product_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM supermarket_product_images x WHERE x.product_id=p.id)
        `).all()
        const addSample = this.db.prepare(`
          INSERT INTO supermarket_sample_products
            (id,source_sku,name,department,category,subcategory,search_text,product_data,created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        const removeProduct = this.db.prepare('DELETE FROM products WHERE id=? AND is_sample=1 AND stock=0')
        for (const product of samples) {
          const result = addSample.run(
            product.id, product.sku, product.name, product.department || '', product.category || '',
            product.subcategory || '',
            `${product.name} ${product.sku} ${product.department || ''} ${product.category || ''} ${product.subcategory || ''}`.toLowerCase(),
            JSON.stringify(product), new Date().toISOString(),
          )
          if (result.changes !== 1) throw new Error(`Unable to preserve sample catalogue product ${product.sku}.`)
          removeProduct.run(product.id)
        }
        this.db.prepare(`
          UPDATE products SET is_sample=0
          WHERE is_sample=1 AND sku LIKE 'SMP-%'
        `).run()
        this.db.exec('PRAGMA user_version = 6;')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 6) {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS supermarket_sample_product_images (
            sample_product_id TEXT PRIMARY KEY REFERENCES supermarket_sample_products(id) ON DELETE CASCADE,
            image_data TEXT NOT NULL,
            image_kind TEXT NOT NULL DEFAULT 'generated_illustration',
            created_at TEXT NOT NULL
          );
        `)
        const samples = this.db.prepare(`
          SELECT id,name,department,category,source_sku
          FROM supermarket_sample_products
          ORDER BY source_sku
        `).all()
        const insertImage = this.db.prepare(`
          INSERT OR IGNORE INTO supermarket_sample_product_images
            (sample_product_id,image_data,image_kind,created_at)
          VALUES (?, ?, 'generated_illustration', ?)
        `)
        for (const sample of samples) {
          insertImage.run(sample.id, createSampleProductIllustration(sample), new Date().toISOString())
        }
        this.db.exec('PRAGMA user_version = 7;')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 7) {
      this.transaction(() => {
        const productColumns = this.db.prepare('PRAGMA table_info(products)').all().map((column) => column.name)
        if (!productColumns.includes('quantity_precision')) {
          this.db.exec('ALTER TABLE products ADD COLUMN quantity_precision INTEGER NOT NULL DEFAULT 0 CHECK (quantity_precision IN (0, 3))')
        }
        const shiftColumns = this.db.prepare('PRAGMA table_info(cashier_shifts)').all().map((column) => column.name)
        if (!shiftColumns.includes('register_id')) {
          this.db.exec("ALTER TABLE cashier_shifts ADD COLUMN register_id TEXT NOT NULL DEFAULT 'main'")
        }
        const saleColumns = this.db.prepare('PRAGMA table_info(sales)').all().map((column) => column.name)
        if (!saleColumns.includes('shift_id')) this.db.exec('ALTER TABLE sales ADD COLUMN shift_id TEXT REFERENCES cashier_shifts(id)')
        if (!saleColumns.includes('register_id')) this.db.exec("ALTER TABLE sales ADD COLUMN register_id TEXT NOT NULL DEFAULT 'main'")
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS registers (
            id TEXT PRIMARY KEY,
            branch_id TEXT REFERENCES branches(id),
            name TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
            created_at TEXT NOT NULL
          );
          INSERT OR IGNORE INTO registers (id,branch_id,name,active,created_at)
          VALUES ('main','main','Main Register',1,CURRENT_TIMESTAMP);
          CREATE UNIQUE INDEX IF NOT EXISTS cashier_shifts_one_open_per_register_idx
            ON cashier_shifts(register_id) WHERE status='open';
          CREATE TABLE IF NOT EXISTS pos_price_overrides (
            id TEXT PRIMARY KEY,
            sale_id INTEGER NOT NULL REFERENCES sales(id),
            product_id TEXT NOT NULL REFERENCES products(id),
            cashier_id TEXT NOT NULL REFERENCES users(id),
            approved_by TEXT NOT NULL REFERENCES users(id),
            original_price_cents INTEGER NOT NULL CHECK (original_price_cents > 0),
            override_price_cents INTEGER NOT NULL CHECK (override_price_cents > 0),
            reason TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS pos_price_overrides_sale_idx ON pos_price_overrides(sale_id);
          PRAGMA user_version = 8;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 8) {
      this.transaction(() => {
        const salesColumns = this.db.prepare('PRAGMA table_info(sales)').all().map((column) => column.name)
        if (!salesColumns.includes('transaction_id')) this.db.exec('ALTER TABLE sales ADD COLUMN transaction_id TEXT')
        if (!salesColumns.includes('terminal_id')) this.db.exec("ALTER TABLE sales ADD COLUMN terminal_id TEXT NOT NULL DEFAULT 'ABBAH1'")
        if (!salesColumns.includes('sync_status')) this.db.exec("ALTER TABLE sales ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'local' CHECK (sync_status IN ('local','pending','synced','conflict','failed'))")
        if (!salesColumns.includes('updated_at')) this.db.exec('ALTER TABLE sales ADD COLUMN updated_at TEXT')

        const movementColumns = this.db.prepare('PRAGMA table_info(stock_movements)').all().map((column) => column.name)
        if (!movementColumns.includes('register_id')) this.db.exec("ALTER TABLE stock_movements ADD COLUMN register_id TEXT NOT NULL DEFAULT 'main'")
        if (!movementColumns.includes('terminal_id')) this.db.exec("ALTER TABLE stock_movements ADD COLUMN terminal_id TEXT NOT NULL DEFAULT 'ABBAH1'")
        if (!movementColumns.includes('transaction_id')) this.db.exec('ALTER TABLE stock_movements ADD COLUMN transaction_id TEXT')

        const outboxColumns = this.db.prepare('PRAGMA table_info(sync_outbox)').all().map((column) => column.name)
        if (!outboxColumns.includes('terminal_id')) this.db.exec("ALTER TABLE sync_outbox ADD COLUMN terminal_id TEXT NOT NULL DEFAULT 'ABBAH1'")
        if (!outboxColumns.includes('sync_attempts')) this.db.exec('ALTER TABLE sync_outbox ADD COLUMN sync_attempts INTEGER NOT NULL DEFAULT 0')
        if (!outboxColumns.includes('next_retry_at')) this.db.exec('ALTER TABLE sync_outbox ADD COLUMN next_retry_at TEXT')
        if (!outboxColumns.includes('last_error')) this.db.exec('ALTER TABLE sync_outbox ADD COLUMN last_error TEXT')

        const registerColumns = this.db.prepare('PRAGMA table_info(registers)').all().map((column) => column.name)
        if (!registerColumns.includes('configuration')) this.db.exec('ALTER TABLE registers ADD COLUMN configuration TEXT')
        if (!registerColumns.includes('updated_at')) this.db.exec('ALTER TABLE registers ADD COLUMN updated_at TEXT')

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS roles (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            description TEXT,
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS user_role_assignments (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            role_id TEXT NOT NULL REFERENCES roles(id),
            assigned_by TEXT REFERENCES users(id),
            assigned_at TEXT NOT NULL,
            PRIMARY KEY (user_id, role_id)
          );
          CREATE TABLE IF NOT EXISTS login_events (
            id TEXT PRIMARY KEY,
            user_id TEXT REFERENCES users(id),
            phone TEXT,
            outcome TEXT NOT NULL CHECK (outcome IN ('success','failed')),
            reason TEXT,
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS system_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS product_barcodes (
            id TEXT PRIMARY KEY,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            barcode TEXT NOT NULL UNIQUE,
            barcode_type TEXT NOT NULL DEFAULT 'primary',
            is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS units (
            code TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            symbol TEXT,
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
          );
          CREATE TABLE IF NOT EXISTS unit_conversions (
            id TEXT PRIMARY KEY,
            from_unit TEXT NOT NULL REFERENCES units(code),
            to_unit TEXT NOT NULL REFERENCES units(code),
            factor REAL NOT NULL CHECK (factor > 0),
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
            created_at TEXT NOT NULL,
            UNIQUE(from_unit,to_unit)
          );
          CREATE TABLE IF NOT EXISTS product_prices (
            id TEXT PRIMARY KEY,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            price_type TEXT NOT NULL CHECK (price_type IN ('purchase','retail','wholesale','minimum')),
            price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
            effective_from TEXT NOT NULL,
            effective_to TEXT,
            changed_by TEXT REFERENCES users(id),
            reason TEXT,
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS purchase_orders (
            id TEXT PRIMARY KEY,
            supplier_id TEXT NOT NULL REFERENCES supermarket_suppliers(id),
            order_number TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','partial','received','cancelled','closed')),
            order_date TEXT NOT NULL,
            expected_delivery_date TEXT,
            subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
            tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
            total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
            created_by TEXT NOT NULL REFERENCES users(id),
            notes TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS purchase_order_items (
            id TEXT PRIMARY KEY,
            purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
            product_id TEXT NOT NULL REFERENCES products(id),
            quantity REAL NOT NULL CHECK (quantity > 0),
            unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
            tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
            received_quantity REAL NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
            created_at TEXT NOT NULL,
            UNIQUE(purchase_order_id, product_id)
          );
          CREATE TABLE IF NOT EXISTS sync_conflicts (
            id TEXT PRIMARY KEY,
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            terminal_id TEXT NOT NULL,
            local_payload TEXT NOT NULL,
            server_payload TEXT,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','resolved','ignored')),
            detected_at TEXT NOT NULL,
            resolved_at TEXT,
            resolved_by TEXT REFERENCES users(id),
            resolution_note TEXT
          );
          CREATE INDEX IF NOT EXISTS product_barcodes_product_idx ON product_barcodes(product_id);
          CREATE INDEX IF NOT EXISTS product_prices_product_effective_idx ON product_prices(product_id,effective_from);
          CREATE INDEX IF NOT EXISTS purchase_orders_supplier_status_idx ON purchase_orders(supplier_id,status);
          CREATE INDEX IF NOT EXISTS sync_conflicts_status_idx ON sync_conflicts(status,terminal_id);
          CREATE INDEX IF NOT EXISTS login_events_user_created_idx ON login_events(user_id,created_at);
          CREATE UNIQUE INDEX IF NOT EXISTS sales_transaction_id_unique ON sales(transaction_id) WHERE transaction_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS sales_sync_status_idx ON sales(sync_status,terminal_id);
          CREATE INDEX IF NOT EXISTS stock_movements_transaction_idx ON stock_movements(transaction_id);
        `)

        const now = new Date().toISOString()
        const roles = [
          ['owner', 'Full application access'],
          ['cashier', 'Checkout and assigned shift functions'],
          ['administrator', 'Full administrative access'],
          ['manager', 'Inventory, purchasing, reports and approvals'],
          ['supervisor', 'Discount, refund, void and cash approvals'],
          ['stock_controller', 'Inventory, receiving and stocktaking'],
          ['accountant', 'Financial reports and reconciliation'],
          ['auditor', 'Read-only audit access'],
        ]
        const insertRole = this.db.prepare('INSERT OR IGNORE INTO roles (id,name,description,created_at) VALUES (?, ?, ?, ?)')
        for (const [id, description] of roles) insertRole.run(id, id, description, now)

        const insertAssignment = this.db.prepare(`
          INSERT OR IGNORE INTO user_role_assignments (user_id,role_id,assigned_at)
          SELECT id, role, ? FROM users
        `)
        insertAssignment.run(now)

        const units = [
          ['each', 'Each', 'ea'], ['piece', 'Piece', 'pc'], ['pack', 'Pack', 'pack'],
          ['carton', 'Carton', 'ctn'], ['box', 'Box', 'box'], ['dozen', 'Dozen', 'dz'],
          ['kg', 'Kilogram', 'kg'], ['g', 'Gram', 'g'], ['litre', 'Litre', 'L'],
          ['ml', 'Millilitre', 'ml'], ['bottle', 'Bottle', 'bt'], ['crate', 'Crate', 'cr'],
        ]
        const insertUnit = this.db.prepare('INSERT OR IGNORE INTO units (code,name,symbol) VALUES (?, ?, ?)')
        for (const unit of units) insertUnit.run(...unit)

        const insertBarcode = this.db.prepare(`
          INSERT OR IGNORE INTO product_barcodes (id,product_id,barcode,barcode_type,is_primary,created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        const products = this.db.prepare(`
          SELECT id,barcode,alternative_barcode,created_at,purchase_price_cents,selling_price_cents,
                 wholesale_price_cents,minimum_selling_price_cents
          FROM products
        `).all()
        for (const product of products) {
          if (product.barcode) insertBarcode.run(crypto.randomUUID(), product.id, product.barcode, 'primary', 1, now)
          if (product.alternative_barcode) insertBarcode.run(crypto.randomUUID(), product.id, product.alternative_barcode, 'alternate', 0, now)
        }

        const insertPrice = this.db.prepare(`
          INSERT OR IGNORE INTO product_prices
            (id,product_id,price_type,price_cents,effective_from,created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        for (const product of products) {
          insertPrice.run(crypto.randomUUID(), product.id, 'purchase', product.purchase_price_cents, product.created_at || now, now)
          insertPrice.run(crypto.randomUUID(), product.id, 'retail', product.selling_price_cents, product.created_at || now, now)
          insertPrice.run(crypto.randomUUID(), product.id, 'wholesale', product.wholesale_price_cents || product.selling_price_cents, product.created_at || now, now)
          insertPrice.run(crypto.randomUUID(), product.id, 'minimum', product.minimum_selling_price_cents || 0, product.created_at || now, now)
        }

        this.db.prepare("UPDATE sales SET transaction_id='legacy-' || id WHERE transaction_id IS NULL").run()
        this.db.prepare("UPDATE sales SET updated_at=created_at WHERE updated_at IS NULL").run()
        this.db.prepare("INSERT OR IGNORE INTO registers (id,branch_id,name,active,created_at) VALUES ('ABBAH1','main','Register 01',1,?), ('ABBAH2','main','Register 02',1,?)")
          .run(now, now)
        this.db.exec('PRAGMA user_version = 9;')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 9) {
      const backupDirectory = path.join(path.dirname(this.filename), 'backups')
      fs.mkdirSync(backupDirectory, { recursive: true })
      const backup = path.join(backupDirectory, `before-v10-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
      this.db.exec('PRAGMA wal_checkpoint(FULL)')
      fs.copyFileSync(this.filename, backup)
      this.transaction(() => {
        const salesColumns = this.db.prepare('PRAGMA table_info(sales)').all().map((column) => column.name)
        if (!salesColumns.includes('customer_id')) this.db.exec('ALTER TABLE sales ADD COLUMN customer_id TEXT REFERENCES customers(id)')
        if (!salesColumns.includes('discount_cents')) this.db.exec('ALTER TABLE sales ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0)')
        if (!salesColumns.includes('discount_reason')) this.db.exec('ALTER TABLE sales ADD COLUMN discount_reason TEXT')
        if (!salesColumns.includes('discount_authorized_by')) this.db.exec('ALTER TABLE sales ADD COLUMN discount_authorized_by TEXT REFERENCES users(id)')
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS sales_customer_idx ON sales(customer_id);
          CREATE INDEX IF NOT EXISTS sales_discount_authorizer_idx ON sales(discount_authorized_by);
          PRAGMA user_version = 10;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 10) {
      const backupDirectory = path.join(path.dirname(this.filename), 'backups')
      fs.mkdirSync(backupDirectory, { recursive: true })
      const backup = path.join(backupDirectory, `before-v11-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
      this.db.exec('PRAGMA wal_checkpoint(FULL)')
      fs.copyFileSync(this.filename, backup)
      this.transaction(() => {
        const salesColumns = this.db.prepare('PRAGMA table_info(sales)').all().map((column) => column.name)
        if (!salesColumns.includes('amount_paid_cents')) this.db.exec('ALTER TABLE sales ADD COLUMN amount_paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_paid_cents >= 0)')
        if (!salesColumns.includes('balance_cents')) this.db.exec('ALTER TABLE sales ADD COLUMN balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0)')
        if (!salesColumns.includes('payment_status')) this.db.exec("ALTER TABLE sales ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid','partially_paid','unpaid_credit','credit','fully_paid'))")
        if (!salesColumns.includes('due_date')) this.db.exec('ALTER TABLE sales ADD COLUMN due_date TEXT')
        if (!salesColumns.includes('credit_approved_by')) this.db.exec('ALTER TABLE sales ADD COLUMN credit_approved_by TEXT REFERENCES users(id)')

        const paymentColumns = this.db.prepare('PRAGMA table_info(transaction_payments)').all().map((column) => column.name)
        if (!paymentColumns.includes('customer_id')) this.db.exec('ALTER TABLE transaction_payments ADD COLUMN customer_id TEXT REFERENCES customers(id)')
        if (!paymentColumns.includes('phone_number')) this.db.exec('ALTER TABLE transaction_payments ADD COLUMN phone_number TEXT')
        if (!paymentColumns.includes('payment_receipt_number')) this.db.exec('ALTER TABLE transaction_payments ADD COLUMN payment_receipt_number TEXT')
        if (!paymentColumns.includes('idempotency_key')) this.db.exec('ALTER TABLE transaction_payments ADD COLUMN idempotency_key TEXT')

        const customerPaymentColumns = this.db.prepare('PRAGMA table_info(customer_payments)').all().map((column) => column.name)
        if (!customerPaymentColumns.includes('sale_id')) this.db.exec('ALTER TABLE customer_payments ADD COLUMN sale_id INTEGER REFERENCES sales(id)')
        if (!customerPaymentColumns.includes('payment_receipt_number')) this.db.exec('ALTER TABLE customer_payments ADD COLUMN payment_receipt_number TEXT')
        if (!customerPaymentColumns.includes('previous_balance_cents')) this.db.exec('ALTER TABLE customer_payments ADD COLUMN previous_balance_cents INTEGER')
        if (!customerPaymentColumns.includes('new_balance_cents')) this.db.exec('ALTER TABLE customer_payments ADD COLUMN new_balance_cents INTEGER')
        if (!customerPaymentColumns.includes('idempotency_key')) this.db.exec('ALTER TABLE customer_payments ADD COLUMN idempotency_key TEXT')

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS credit_adjustments (
            id TEXT PRIMARY KEY,
            customer_id TEXT NOT NULL REFERENCES customers(id),
            sale_id INTEGER REFERENCES sales(id),
            amount_cents INTEGER NOT NULL,
            adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('limit','write_off','reversal','due_date','approval')),
            reason TEXT NOT NULL,
            approved_by TEXT NOT NULL REFERENCES users(id),
            recorded_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS credit_payment_allocations (
            id TEXT PRIMARY KEY,
            customer_payment_id TEXT NOT NULL REFERENCES customer_payments(id),
            sale_id INTEGER NOT NULL REFERENCES sales(id),
            amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
            created_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS customer_payments_idempotency_unique
            ON customer_payments(idempotency_key) WHERE idempotency_key IS NOT NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS transaction_payments_idempotency_unique
            ON transaction_payments(idempotency_key) WHERE idempotency_key IS NOT NULL;
          CREATE INDEX IF NOT EXISTS sales_payment_status_idx ON sales(payment_status, customer_id);
          CREATE INDEX IF NOT EXISTS credit_payment_allocations_sale_idx ON credit_payment_allocations(sale_id);
          PRAGMA user_version = 11;
        `)

        this.db.prepare(`
          UPDATE sales SET
            amount_paid_cents = CASE
              WHEN customer_id IS NULL THEN total_cents
              ELSE COALESCE((SELECT SUM(amount_cents) FROM transaction_payments WHERE transaction_payments.sale_id=sales.id AND status='completed'),0)
            END,
            balance_cents = CASE
              WHEN customer_id IS NULL THEN 0
              ELSE MAX(total_cents - COALESCE((SELECT SUM(amount_cents) FROM transaction_payments WHERE transaction_payments.sale_id=sales.id AND status='completed'),0),0)
            END,
            payment_status = CASE
              WHEN customer_id IS NULL THEN 'paid'
              WHEN (total_cents - COALESCE((SELECT SUM(amount_cents) FROM transaction_payments WHERE transaction_payments.sale_id=sales.id AND status='completed'),0)) <= 0 THEN 'fully_paid'
              WHEN COALESCE((SELECT SUM(amount_cents) FROM transaction_payments WHERE transaction_payments.sale_id=sales.id AND status='completed'),0) > 0 THEN 'partially_paid'
              ELSE 'unpaid_credit'
            END
          WHERE 1=1
        `).run()
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 11) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v12-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS creditors (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          phone TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS creditor_transactions (
          id TEXT PRIMARY KEY,
          creditor_id TEXT NOT NULL REFERENCES creditors(id),
          transaction_type TEXT NOT NULL CHECK (transaction_type IN ('debt','payment')),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('cash','mpesa','bank','card')),
          reference TEXT,
          description TEXT NOT NULL DEFAULT '',
          recorded_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS creditor_transactions_reference_unique
          ON creditor_transactions(reference) WHERE reference IS NOT NULL AND reference <> '';
        CREATE INDEX IF NOT EXISTS creditor_transactions_creditor_date_idx
          ON creditor_transactions(creditor_id, created_at);
        PRAGMA user_version = 12;
      `))
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 12) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v13-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const imageColumns = this.db.prepare('PRAGMA table_info(supermarket_sample_product_images)').all().map((column) => column.name)
        if (!imageColumns.includes('source_url')) this.db.exec('ALTER TABLE supermarket_sample_product_images ADD COLUMN source_url TEXT')
        if (!imageColumns.includes('license_name')) this.db.exec('ALTER TABLE supermarket_sample_product_images ADD COLUMN license_name TEXT')
        if (!imageColumns.includes('license_url')) this.db.exec('ALTER TABLE supermarket_sample_product_images ADD COLUMN license_url TEXT')
        if (!imageColumns.includes('attribution')) this.db.exec('ALTER TABLE supermarket_sample_product_images ADD COLUMN attribution TEXT')
        this.db.exec('PRAGMA user_version = 13')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 13) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v14-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const salesColumns = this.db.prepare('PRAGMA table_info(sales)').all().map((column) => column.name)
        if (!salesColumns.includes('receipt_customer_name')) this.db.exec('ALTER TABLE sales ADD COLUMN receipt_customer_name TEXT')
        if (!salesColumns.includes('receipt_customer_phone')) this.db.exec('ALTER TABLE sales ADD COLUMN receipt_customer_phone TEXT')
        if (!salesColumns.includes('receipt_note')) this.db.exec("ALTER TABLE sales ADD COLUMN receipt_note TEXT NOT NULL DEFAULT ''")
        this.db.exec(`
          UPDATE sales SET
            receipt_customer_name = COALESCE(receipt_customer_name, (SELECT name FROM customers WHERE customers.id=sales.customer_id)),
            receipt_customer_phone = COALESCE(receipt_customer_phone, (SELECT phone FROM customers WHERE customers.id=sales.customer_id))
          WHERE receipt_customer_name IS NULL OR receipt_customer_phone IS NULL;
          PRAGMA user_version = 14;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 14) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v15-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const purchaseColumns = this.db.prepare('PRAGMA table_info(supermarket_purchases)').all().map((column) => column.name)
        if (!purchaseColumns.includes('tax_cents')) this.db.exec('ALTER TABLE supermarket_purchases ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0)')
        if (!purchaseColumns.includes('discount_cents')) this.db.exec('ALTER TABLE supermarket_purchases ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0)')
        if (!purchaseColumns.includes('receipt_total_cents')) this.db.exec('ALTER TABLE supermarket_purchases ADD COLUMN receipt_total_cents INTEGER CHECK (receipt_total_cents IS NULL OR receipt_total_cents >= 0)')
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS smart_purchase_receipts (
            id TEXT PRIMARY KEY,
            source_sha256 TEXT NOT NULL UNIQUE,
            file_name TEXT NOT NULL,
            mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','application/pdf')),
            image_data BLOB NOT NULL,
            created_by TEXT NOT NULL REFERENCES users(id),
            status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
            ocr_status TEXT NOT NULL DEFAULT 'pending' CHECK (ocr_status IN ('pending','ready','failed')),
            extracted_data TEXT NOT NULL DEFAULT '{}',
            purchase_id TEXT REFERENCES supermarket_purchases(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            posted_at TEXT
          );
          CREATE INDEX IF NOT EXISTS smart_purchase_receipts_status_created_idx
            ON smart_purchase_receipts(status,created_at);
          PRAGMA user_version = 15;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 15) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v16-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const userColumns = this.db.prepare('PRAGMA table_info(users)').all().map((column) => column.name)
        if (!userColumns.includes('job_role')) {
          this.db.exec(`
            ALTER TABLE users ADD COLUMN job_role TEXT
              CHECK (job_role IS NULL OR job_role IN ('cashier','inventory_requester','purchasing_manager','warehouse_officer','accounts_payable'));
          `)
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS purchase_requests (
            id TEXT PRIMARY KEY,
            request_number TEXT NOT NULL UNIQUE,
            department TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ordered','rejected','cancelled')),
            requested_by TEXT NOT NULL REFERENCES users(id),
            notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS purchase_request_items (
            id TEXT PRIMARY KEY,
            purchase_request_id TEXT NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
            product_id TEXT NOT NULL REFERENCES products(id),
            quantity REAL NOT NULL CHECK (quantity > 0),
            unit TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(purchase_request_id,product_id)
          );
          CREATE TABLE IF NOT EXISTS goods_receipts (
            id TEXT PRIMARY KEY,
            receipt_number TEXT NOT NULL UNIQUE,
            purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id),
            delivery_note TEXT NOT NULL DEFAULT '',
            received_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS goods_receipt_items (
            id TEXT PRIMARY KEY,
            goods_receipt_id TEXT NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
            purchase_order_item_id TEXT NOT NULL REFERENCES purchase_order_items(id),
            quantity REAL NOT NULL CHECK (quantity > 0),
            selling_units_received REAL NOT NULL CHECK (selling_units_received > 0),
            batch_number TEXT,
            expiry_date TEXT
          );
          CREATE TABLE IF NOT EXISTS supplier_invoices (
            id TEXT PRIMARY KEY,
            supplier_id TEXT NOT NULL REFERENCES supermarket_suppliers(id),
            purchase_order_id TEXT NOT NULL UNIQUE REFERENCES purchase_orders(id),
            invoice_number TEXT NOT NULL,
            invoice_date TEXT NOT NULL,
            due_date TEXT,
            amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
            paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0 AND paid_cents <= amount_cents),
            status TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','partially_paid','paid')),
            notes TEXT NOT NULL DEFAULT '',
            recorded_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS supplier_invoices_supplier_number_idx
            ON supplier_invoices(supplier_id,lower(trim(invoice_number)));
          CREATE TABLE IF NOT EXISTS supplier_invoice_payments (
            id TEXT PRIMARY KEY,
            invoice_id TEXT NOT NULL REFERENCES supplier_invoices(id),
            amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
            payment_method TEXT NOT NULL CHECK (payment_method IN ('cash','mpesa','bank','card')),
            reference TEXT,
            notes TEXT NOT NULL DEFAULT '',
            recorded_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS supplier_invoice_payment_reference_idx
            ON supplier_invoice_payments(reference) WHERE reference IS NOT NULL AND reference <> '';
          CREATE INDEX IF NOT EXISTS purchase_requests_status_date_idx
            ON purchase_requests(status,created_at);
          CREATE INDEX IF NOT EXISTS purchase_request_items_request_idx
            ON purchase_request_items(purchase_request_id);
          CREATE INDEX IF NOT EXISTS goods_receipts_order_idx
            ON goods_receipts(purchase_order_id,created_at);
          CREATE INDEX IF NOT EXISTS supplier_invoices_status_due_idx
            ON supplier_invoices(status,due_date);
        `)
        const orderColumns = this.db.prepare('PRAGMA table_info(purchase_orders)').all().map((column) => column.name)
        if (!orderColumns.includes('purchase_request_id')) {
          this.db.exec('ALTER TABLE purchase_orders ADD COLUMN purchase_request_id TEXT REFERENCES purchase_requests(id)')
        }
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS purchase_orders_request_idx
            ON purchase_orders(purchase_request_id) WHERE purchase_request_id IS NOT NULL;
          PRAGMA user_version = 16;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 16) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(path.dirname(this.filename), 'backups', `before-v17-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS product_families (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL COLLATE NOCASE UNIQUE,
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL
          );
        `)
        const productColumns = this.db.prepare('PRAGMA table_info(products)').all().map((column) => column.name)
        if (!productColumns.includes('product_family_id')) {
          this.db.exec('ALTER TABLE products ADD COLUMN product_family_id TEXT REFERENCES product_families(id) ON DELETE SET NULL')
        }
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS products_family_active_name_idx
            ON products(product_family_id,active,name COLLATE NOCASE);
          PRAGMA user_version = 17;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 17) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v18-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY,
            code TEXT NOT NULL COLLATE NOCASE UNIQUE,
            name TEXT NOT NULL,
            account_type TEXT NOT NULL CHECK (account_type IN (
              'asset','liability','equity','income','contra_income','cogs','expense','contra_asset','contra_equity'
            )),
            normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit','credit')),
            parent_id TEXT REFERENCES accounts(id) ON DELETE RESTRICT,
            description TEXT NOT NULL DEFAULT '',
            is_postable INTEGER NOT NULL DEFAULT 1 CHECK (is_postable IN (0,1)),
            is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
            is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
            created_by TEXT REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS accounts_parent_code_idx ON accounts(parent_id,code);
          CREATE INDEX IF NOT EXISTS accounts_active_type_idx ON accounts(is_active,account_type,code);
        `)
        const now = new Date().toISOString()
        const insertAccount = this.db.prepare(`
          INSERT OR IGNORE INTO accounts
            (id,code,name,account_type,normal_balance,parent_id,description,is_postable,is_active,is_system,created_by,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?, ?,1,1,NULL,?,?)
        `)
        for (const [code, name, accountType, parentCode, isPostable] of DEFAULT_CHART_OF_ACCOUNTS) {
          insertAccount.run(
            `account-${code}`, code, name, accountType, ACCOUNT_NORMAL_BALANCE[accountType],
            parentCode ? `account-${parentCode}` : null, '', isPostable ? 1 : 0, now, now,
          )
        }
        this.db.exec('PRAGMA user_version = 18;')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 18) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, path.join(
          backupDirectory,
          `before-v19-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`,
        ))
      }
      this.transaction(() => {
        const productColumns = this.db.prepare('PRAGMA table_info(products)').all().map((column) => column.name)
        if (!productColumns.includes('model_number')) this.db.exec('ALTER TABLE products ADD COLUMN model_number TEXT NOT NULL DEFAULT \'\'')
        if (!productColumns.includes('imei')) this.db.exec('ALTER TABLE products ADD COLUMN imei TEXT')
        if (!productColumns.includes('serial_number')) this.db.exec('ALTER TABLE products ADD COLUMN serial_number TEXT')
        if (!productColumns.includes('storage_capacity')) this.db.exec('ALTER TABLE products ADD COLUMN storage_capacity TEXT NOT NULL DEFAULT \'\'')
        if (!productColumns.includes('ram_capacity')) this.db.exec('ALTER TABLE products ADD COLUMN ram_capacity TEXT NOT NULL DEFAULT \'\'')
        if (!productColumns.includes('screen_size')) this.db.exec('ALTER TABLE products ADD COLUMN screen_size TEXT NOT NULL DEFAULT \'\'')
        if (!productColumns.includes('device_condition')) this.db.exec('ALTER TABLE products ADD COLUMN device_condition TEXT NOT NULL DEFAULT \'New\'')
        if (!productColumns.includes('network_compatibility')) this.db.exec('ALTER TABLE products ADD COLUMN network_compatibility TEXT NOT NULL DEFAULT \'\'')
        if (!productColumns.includes('product_specifications')) this.db.exec('ALTER TABLE products ADD COLUMN product_specifications TEXT NOT NULL DEFAULT \'\'')
        if (!productColumns.includes('warranty_months')) this.db.exec('ALTER TABLE products ADD COLUMN warranty_months INTEGER NOT NULL DEFAULT 0')
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS electronics_identifiers (
            id TEXT PRIMARY KEY,
            product_id TEXT NOT NULL REFERENCES products(id),
            sale_id INTEGER REFERENCES sales(id),
            identifier_type TEXT NOT NULL CHECK (identifier_type IN ('imei','serial')),
            identifier_value TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','sold','returned')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(identifier_type,identifier_value)
          );
          CREATE INDEX IF NOT EXISTS electronics_identifiers_product_idx ON electronics_identifiers(product_id,status);
          CREATE TABLE IF NOT EXISTS warranty_records (
            id TEXT PRIMARY KEY,
            sale_id INTEGER NOT NULL REFERENCES sales(id),
            customer_id TEXT REFERENCES customers(id),
            product_id TEXT NOT NULL REFERENCES products(id),
            identifier_value TEXT,
            warranty_months INTEGER NOT NULL DEFAULT 0,
            start_date TEXT NOT NULL,
            expiry_date TEXT,
            status TEXT NOT NULL CHECK (status IN ('active','expired','not_applicable')),
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS warranty_records_lookup_idx ON warranty_records(identifier_value,expiry_date,status);
          PRAGMA user_version = 19;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 19) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, path.join(
          backupDirectory,
          `before-v20-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`,
        ))
      }
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS owner_recovery_keys (
          owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          salt TEXT NOT NULL,
          recovery_key_hash BLOB NOT NULL,
          created_at TEXT NOT NULL
        );
        PRAGMA user_version = 20;
      `))
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 20) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, path.join(
          backupDirectory,
          `before-v21-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`,
        ))
      }
      this.transaction(() => {
        const now = new Date().toISOString()
        const userColumns = this.db.prepare('PRAGMA table_info(users)').all().map((column) => column.name)
        if (!userColumns.includes('primary_role')) {
          this.db.exec('ALTER TABLE users ADD COLUMN primary_role TEXT')
        }
        this.db.prepare('UPDATE users SET primary_role=COALESCE(job_role,role) WHERE primary_role IS NULL').run()

        const paymentColumns = this.db.prepare('PRAGMA table_info(transaction_payments)').all().map((column) => column.name)
        if (!paymentColumns.includes('repair_job_id')) {
          this.db.exec('ALTER TABLE transaction_payments ADD COLUMN repair_job_id TEXT REFERENCES repair_jobs(id)')
        }
        if (!paymentColumns.includes('service_job_id')) {
          this.db.exec('ALTER TABLE transaction_payments ADD COLUMN service_job_id TEXT REFERENCES service_jobs(id)')
        }

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS service_categories (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            description TEXT NOT NULL DEFAULT '',
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS services (
            id TEXT PRIMARY KEY,
            category_id TEXT REFERENCES service_categories(id),
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            default_price_cents INTEGER NOT NULL CHECK (default_price_cents >= 0),
            labour_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (labour_cost_cents >= 0),
            available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0,1)),
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(category_id,name)
          );
          CREATE TABLE IF NOT EXISTS repair_jobs (
            id TEXT PRIMARY KEY,
            job_number TEXT NOT NULL UNIQUE,
            customer_id TEXT NOT NULL REFERENCES customers(id),
            device_type TEXT NOT NULL,
            brand TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            imei TEXT,
            serial_number TEXT,
            reported_problem TEXT NOT NULL,
            diagnosis TEXT NOT NULL DEFAULT '',
            physical_condition TEXT NOT NULL DEFAULT '',
            accessories_received TEXT NOT NULL DEFAULT '',
            intake_photos_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'RECEIVED'
              CHECK (status IN ('RECEIVED','UNDER_DIAGNOSIS','AWAITING_CUSTOMER_APPROVAL','AWAITING_PARTS','IN_REPAIR','COMPLETED','READY_FOR_COLLECTION','COLLECTED','CANCELLED')),
            assigned_technician_id TEXT REFERENCES users(id),
            estimated_repair_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (estimated_repair_cost_cents >= 0),
            labour_charge_cents INTEGER NOT NULL DEFAULT 0 CHECK (labour_charge_cents >= 0),
            customer_approved INTEGER NOT NULL DEFAULT 0 CHECK (customer_approved IN (0,1)),
            approval_notes TEXT NOT NULL DEFAULT '',
            completion_notes TEXT NOT NULL DEFAULT '',
            collection_name TEXT NOT NULL DEFAULT '',
            collection_notes TEXT NOT NULL DEFAULT '',
            warranty_days INTEGER NOT NULL DEFAULT 0 CHECK (warranty_days >= 0),
            warranty_until TEXT,
            parts_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (parts_cost_cents >= 0),
            completed_at TEXT,
            collected_at TEXT,
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS repair_job_parts (
            id TEXT PRIMARY KEY,
            repair_job_id TEXT NOT NULL REFERENCES repair_jobs(id),
            product_id TEXT NOT NULL REFERENCES products(id),
            quantity REAL NOT NULL CHECK (quantity > 0),
            unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
            unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
            status TEXT NOT NULL DEFAULT 'reserved'
              CHECK (status IN ('reserved','issued','consumed','returned')),
            added_by TEXT NOT NULL REFERENCES users(id),
            issued_by TEXT REFERENCES users(id),
            consumed_by TEXT REFERENCES users(id),
            returned_by TEXT REFERENCES users(id),
            created_at TEXT NOT NULL,
            issued_at TEXT,
            consumed_at TEXT,
            returned_at TEXT
          );
          CREATE TABLE IF NOT EXISTS repair_status_history (
            id TEXT PRIMARY KEY,
            repair_job_id TEXT NOT NULL REFERENCES repair_jobs(id),
            previous_status TEXT,
            new_status TEXT NOT NULL,
            changed_by TEXT NOT NULL REFERENCES users(id),
            notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS service_jobs (
            id TEXT PRIMARY KEY,
            job_number TEXT NOT NULL UNIQUE,
            service_id TEXT REFERENCES services(id),
            customer_id TEXT REFERENCES customers(id),
            service_name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'RECEIVED'
              CHECK (status IN ('RECEIVED','UNDER_DIAGNOSIS','AWAITING_CUSTOMER_APPROVAL','IN_PROGRESS','COMPLETED','READY_FOR_COLLECTION','COLLECTED','CANCELLED')),
            assigned_technician_id TEXT REFERENCES users(id),
            amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
            labour_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (labour_cost_cents >= 0),
            customer_approved INTEGER NOT NULL DEFAULT 0 CHECK (customer_approved IN (0,1)),
            completion_notes TEXT NOT NULL DEFAULT '',
            completed_at TEXT,
            collected_at TEXT,
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS service_job_status_history (
            id TEXT PRIMARY KEY,
            service_job_id TEXT NOT NULL REFERENCES service_jobs(id),
            previous_status TEXT,
            new_status TEXT NOT NULL,
            changed_by TEXT NOT NULL REFERENCES users(id),
            notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS payment_reversals (
            id TEXT PRIMARY KEY,
            payment_id TEXT NOT NULL REFERENCES transaction_payments(id),
            amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
            refund_method TEXT NOT NULL CHECK (refund_method IN ('cash','mpesa','bank','card')),
            reason TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending','completed','failed')),
            authorized_by TEXT NOT NULL REFERENCES users(id),
            recorded_by TEXT NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            completed_at TEXT
          );
          CREATE INDEX IF NOT EXISTS services_category_available_idx ON services(category_id,available);
          CREATE INDEX IF NOT EXISTS repair_jobs_customer_created_idx ON repair_jobs(customer_id,created_at);
          CREATE INDEX IF NOT EXISTS repair_jobs_status_updated_idx ON repair_jobs(status,updated_at);
          CREATE INDEX IF NOT EXISTS repair_jobs_technician_status_idx ON repair_jobs(assigned_technician_id,status);
          CREATE INDEX IF NOT EXISTS repair_job_parts_job_idx ON repair_job_parts(repair_job_id,status);
          CREATE INDEX IF NOT EXISTS repair_status_history_job_idx ON repair_status_history(repair_job_id,created_at);
          CREATE INDEX IF NOT EXISTS service_jobs_customer_created_idx ON service_jobs(customer_id,created_at);
          CREATE INDEX IF NOT EXISTS service_jobs_status_updated_idx ON service_jobs(status,updated_at);
          CREATE INDEX IF NOT EXISTS service_jobs_technician_status_idx ON service_jobs(assigned_technician_id,status);
          CREATE INDEX IF NOT EXISTS service_job_status_history_job_idx ON service_job_status_history(service_job_id,created_at);
          CREATE INDEX IF NOT EXISTS payment_reversals_payment_idx ON payment_reversals(payment_id,created_at);
        `)
        const roles = [
          ['administrator', 'Full administrative access'],
          ['manager', 'Business oversight, reports and operational approvals'],
          ['technician', 'Assigned repair and technical service work'],
        ]
        const insertRole = this.db.prepare('INSERT OR IGNORE INTO roles (id,name,description,created_at) VALUES (?, ?, ?, ?)')
        for (const [id, description] of roles) insertRole.run(id, id, description, now)
        this.db.exec('CREATE INDEX IF NOT EXISTS transaction_payments_repair_job_idx ON transaction_payments(repair_job_id,status)')
        this.db.exec('CREATE INDEX IF NOT EXISTS transaction_payments_service_job_idx ON transaction_payments(service_job_id,status)')
        this.db.exec('PRAGMA user_version = 21')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 21) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v22-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const customerPaymentColumns = this.db.prepare('PRAGMA table_info(customer_payments)').all().map((column) => column.name)
        if (!customerPaymentColumns.includes('transaction_date')) {
          this.db.exec("ALTER TABLE customer_payments ADD COLUMN transaction_date TEXT NOT NULL DEFAULT ''")
        }
        const creditorTransactionColumns = this.db.prepare('PRAGMA table_info(creditor_transactions)').all().map((column) => column.name)
        if (!creditorTransactionColumns.includes('transaction_date')) {
          this.db.exec("ALTER TABLE creditor_transactions ADD COLUMN transaction_date TEXT NOT NULL DEFAULT ''")
        }
        const backfillDates = (table) => {
          const rows = this.db.prepare(`SELECT id,created_at FROM ${table} WHERE transaction_date=''`).all()
          const update = this.db.prepare(`UPDATE ${table} SET transaction_date=? WHERE id=?`)
          for (const row of rows) {
            const recordedAt = new Date(row.created_at)
            if (!Number.isFinite(recordedAt.getTime())) {
              throw new Error(`Cannot migrate ${table}: a transaction has an invalid recorded timestamp.`)
            }
            update.run(nairobiDate(recordedAt), row.id)
          }
        }
        backfillDates('customer_payments')
        backfillDates('creditor_transactions')
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS customer_payments_customer_date_idx
            ON customer_payments(customer_id,transaction_date,created_at);
          CREATE INDEX IF NOT EXISTS creditor_transactions_creditor_transaction_date_idx
            ON creditor_transactions(creditor_id,transaction_date,created_at);
          PRAGMA user_version = 22;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 22) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v23-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const productColumns = this.db.prepare('PRAGMA table_info(products)').all().map((column) => column.name)
        if (!productColumns.includes('is_small_item')) {
          this.db.exec('ALTER TABLE products ADD COLUMN is_small_item INTEGER NOT NULL DEFAULT 0 CHECK (is_small_item IN (0, 1))')
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS stock_counts (
            id TEXT PRIMARY KEY,
            count_number TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL CHECK (status IN ('pending_approval','approved','rejected')),
            reason TEXT NOT NULL,
            counted_by TEXT NOT NULL REFERENCES users(id),
            approved_by TEXT REFERENCES users(id),
            approval_reason TEXT,
            created_at TEXT NOT NULL,
            approved_at TEXT
          );
          CREATE TABLE IF NOT EXISTS stock_count_items (
            id TEXT PRIMARY KEY,
            stock_count_id TEXT NOT NULL REFERENCES stock_counts(id),
            product_id TEXT NOT NULL REFERENCES products(id),
            expected_quantity REAL NOT NULL,
            counted_quantity REAL NOT NULL,
            variance REAL NOT NULL,
            unit_cost_cents INTEGER NOT NULL,
            variance_value_cents INTEGER NOT NULL,
            UNIQUE(stock_count_id, product_id)
          );
          CREATE INDEX IF NOT EXISTS stock_counts_status_created_idx ON stock_counts(status,created_at);
          CREATE INDEX IF NOT EXISTS stock_count_items_product_idx ON stock_count_items(product_id,stock_count_id);
          PRAGMA user_version = 23;
        `)
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 23) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v24-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS product_units (
            id TEXT PRIMARY KEY,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            unit_code TEXT NOT NULL,
            unit_name TEXT NOT NULL,
            unit_type TEXT NOT NULL DEFAULT 'custom',
            conversion_to_base REAL NOT NULL CHECK (conversion_to_base > 0),
            is_base INTEGER NOT NULL DEFAULT 0 CHECK (is_base IN (0,1)),
            is_purchase INTEGER NOT NULL DEFAULT 1 CHECK (is_purchase IN (0,1)),
            is_selling INTEGER NOT NULL DEFAULT 1 CHECK (is_selling IN (0,1)),
            purchase_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (purchase_price_cents >= 0),
            selling_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (selling_price_cents >= 0),
            sort_order INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(product_id,unit_code)
          );
          CREATE INDEX IF NOT EXISTS product_units_product_active_idx ON product_units(product_id,active,sort_order);
        `)
        const fullUnits = [
          ['half_dozen','Half Dozen','dz'], ['pair','Pair','pair'], ['set','Set','set'],
          ['packet','Packet','pkt'], ['roll','Roll','roll'], ['tray','Tray','tray'],
          ['bale','Bale','bale'], ['sack','Sack','sack'], ['bag','Bag','bag'],
          ['bundle','Bundle','bundle'], ['case','Case','case'], ['tin','Tin','tin'],
          ['jar','Jar','jar'], ['can','Can','can'], ['tonne','Tonne','t'],
          ['mg','Milligram','mg'], ['gallon','Gallon','gal'], ['metre','Metre','m'],
          ['cm','Centimetre','cm'], ['foot','Foot','ft']
        ]
        const insertUnit = this.db.prepare('INSERT OR IGNORE INTO units (code,name,symbol) VALUES (?,?,?)')
        for (const unit of fullUnits) insertUnit.run(...unit)
        const now = new Date().toISOString()
        const insertProductUnit = this.db.prepare(`
          INSERT OR IGNORE INTO product_units
            (id,product_id,unit_code,unit_name,unit_type,conversion_to_base,is_base,is_purchase,is_selling,
             purchase_price_cents,selling_price_cents,sort_order,active,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `)
        for (const product of this.db.prepare(`
          SELECT id,unit,stock_unit,purchase_unit,selling_unit,purchase_to_selling_quantity,
                 purchase_price_cents,selling_price_cents
          FROM products
        `).all()) {
          const baseCode = (product.stock_unit || product.unit || 'piece').trim().toLowerCase().slice(0,30)
          const sellingCode = (product.selling_unit || baseCode).trim().toLowerCase().slice(0,30)
          const purchaseCode = (product.purchase_unit || sellingCode).trim().toLowerCase().slice(0,30)
          insertProductUnit.run(
            crypto.randomUUID(), product.id, baseCode, baseCode, 'count', 1, 1, 1, 1,
            0, product.selling_price_cents, 0, 1, now, now,
          )
          if (sellingCode !== baseCode) {
            insertProductUnit.run(
              crypto.randomUUID(), product.id, sellingCode, sellingCode, 'custom', 1, 0, 0, 1,
              0, product.selling_price_cents, 1, 1, now, now,
            )
          }
          if (purchaseCode !== baseCode && purchaseCode !== sellingCode) {
            const factor = Number(product.purchase_to_selling_quantity) > 0
              ? Number(product.purchase_to_selling_quantity)
              : 1
            insertProductUnit.run(
              crypto.randomUUID(), product.id, purchaseCode, purchaseCode, 'packaging', factor, 0, 1, 0,
              product.purchase_price_cents, 0, 2, 1, now, now,
            )
          }
        }

        const saleColumns = this.db.prepare('PRAGMA table_info(sale_items)').all().map((column) => column.name)
        if (!saleColumns.includes('sold_unit')) this.db.exec("ALTER TABLE sale_items ADD COLUMN sold_unit TEXT NOT NULL DEFAULT ''")
        if (!saleColumns.includes('sold_unit_quantity')) this.db.exec('ALTER TABLE sale_items ADD COLUMN sold_unit_quantity REAL NOT NULL DEFAULT 0')
        if (!saleColumns.includes('conversion_factor')) this.db.exec('ALTER TABLE sale_items ADD COLUMN conversion_factor REAL NOT NULL DEFAULT 1')
        if (!saleColumns.includes('base_quantity')) this.db.exec('ALTER TABLE sale_items ADD COLUMN base_quantity REAL NOT NULL DEFAULT 0')
        if (!saleColumns.includes('sold_unit_price_cents')) this.db.exec('ALTER TABLE sale_items ADD COLUMN sold_unit_price_cents INTEGER NOT NULL DEFAULT 0')

        const purchaseColumns = this.db.prepare('PRAGMA table_info(supermarket_purchase_items)').all().map((column) => column.name)
        if (!purchaseColumns.includes('purchase_conversion_factor')) this.db.exec('ALTER TABLE supermarket_purchase_items ADD COLUMN purchase_conversion_factor REAL NOT NULL DEFAULT 1')
        if (!purchaseColumns.includes('base_unit')) this.db.exec("ALTER TABLE supermarket_purchase_items ADD COLUMN base_unit TEXT NOT NULL DEFAULT ''")
        if (!purchaseColumns.includes('unit_quantity')) this.db.exec('ALTER TABLE supermarket_purchase_items ADD COLUMN unit_quantity REAL NOT NULL DEFAULT 0')

        const movementColumns = this.db.prepare('PRAGMA table_info(stock_movements)').all().map((column) => column.name)
        if (!movementColumns.includes('unit_name')) this.db.exec("ALTER TABLE stock_movements ADD COLUMN unit_name TEXT NOT NULL DEFAULT ''")
        if (!movementColumns.includes('unit_quantity')) this.db.exec('ALTER TABLE stock_movements ADD COLUMN unit_quantity REAL NOT NULL DEFAULT 0')
        if (!movementColumns.includes('conversion_factor')) this.db.exec('ALTER TABLE stock_movements ADD COLUMN conversion_factor REAL NOT NULL DEFAULT 1')

        this.db.exec('PRAGMA user_version = 24')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 24) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v25-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const saleColumns = this.db.prepare('PRAGMA table_info(sale_items)').all().map((column) => column.name)
        if (!saleColumns.includes('sold_unit_name')) this.db.exec("ALTER TABLE sale_items ADD COLUMN sold_unit_name TEXT NOT NULL DEFAULT ''")
        const purchaseColumns = this.db.prepare('PRAGMA table_info(supermarket_purchase_items)').all().map((column) => column.name)
        if (!purchaseColumns.includes('purchase_unit_name')) this.db.exec("ALTER TABLE supermarket_purchase_items ADD COLUMN purchase_unit_name TEXT NOT NULL DEFAULT ''")
        this.db.exec(`
          UPDATE sale_items
          SET sold_unit=COALESCE(NULLIF(sold_unit,''),(SELECT COALESCE(NULLIF(selling_unit,''),unit) FROM products WHERE products.id=sale_items.product_id)),
              sold_unit_name=COALESCE(NULLIF(sold_unit_name,''),(SELECT COALESCE(NULLIF(selling_unit,''),unit) FROM products WHERE products.id=sale_items.product_id)),
              sold_unit_quantity=CASE WHEN sold_unit_quantity>0 THEN sold_unit_quantity ELSE quantity END,
              base_quantity=CASE WHEN base_quantity>0 THEN base_quantity ELSE quantity END,
              sold_unit_price_cents=CASE WHEN sold_unit_price_cents>0 THEN sold_unit_price_cents ELSE unit_price_cents END
          WHERE sold_unit='' OR sold_unit_name='' OR sold_unit_quantity=0 OR base_quantity=0 OR sold_unit_price_cents=0;
          UPDATE supermarket_purchase_items
          SET purchase_unit_name=COALESCE(NULLIF(purchase_unit_name,''),NULLIF(purchase_unit,''),
                (SELECT COALESCE(NULLIF(purchase_unit,''),unit) FROM products WHERE products.id=supermarket_purchase_items.product_id)),
              purchase_conversion_factor=CASE
                WHEN purchase_conversion_factor<>1 THEN purchase_conversion_factor
                WHEN quantity>0 AND selling_units_received>0 THEN selling_units_received/quantity
                ELSE 1
              END,
              base_unit=COALESCE(NULLIF(base_unit,''),(SELECT COALESCE(NULLIF(stock_unit,''),unit) FROM products WHERE products.id=supermarket_purchase_items.product_id)),
              unit_quantity=CASE WHEN unit_quantity>0 THEN unit_quantity ELSE quantity END;
        `)
        this.db.exec('PRAGMA user_version = 25')
      })
    }
    if (this.db.prepare('PRAGMA user_version').get().user_version === 25) {
      if (this.databaseExisted) {
        const backupDirectory = path.join(path.dirname(this.filename), 'backups')
        fs.mkdirSync(backupDirectory, { recursive: true })
        const backup = path.join(backupDirectory, `before-v26-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`)
        this.db.exec('PRAGMA wal_checkpoint(FULL)')
        fs.copyFileSync(this.filename, backup)
      }
      this.transaction(() => {
        const requestColumns = this.db.prepare('PRAGMA table_info(purchase_request_items)').all().map((column) => column.name)
        for (const [name, definition] of [
          ['unit_code', "TEXT NOT NULL DEFAULT ''"],
          ['unit_name', "TEXT NOT NULL DEFAULT ''"],
          ['conversion_factor', 'REAL NOT NULL DEFAULT 1'],
          ['base_unit', "TEXT NOT NULL DEFAULT ''"],
        ]) {
          if (!requestColumns.includes(name)) this.db.exec(`ALTER TABLE purchase_request_items ADD COLUMN ${name} ${definition}`)
        }
        const orderColumns = this.db.prepare('PRAGMA table_info(purchase_order_items)').all().map((column) => column.name)
        for (const [name, definition] of [
          ['unit_code', "TEXT NOT NULL DEFAULT ''"],
          ['unit_name', "TEXT NOT NULL DEFAULT ''"],
          ['conversion_factor', 'REAL NOT NULL DEFAULT 1'],
          ['base_unit', "TEXT NOT NULL DEFAULT ''"],
        ]) {
          if (!orderColumns.includes(name)) this.db.exec(`ALTER TABLE purchase_order_items ADD COLUMN ${name} ${definition}`)
        }
        const receiptColumns = this.db.prepare('PRAGMA table_info(goods_receipt_items)').all().map((column) => column.name)
        for (const [name, definition] of [
          ['unit_name', "TEXT NOT NULL DEFAULT ''"],
          ['conversion_factor', 'REAL NOT NULL DEFAULT 1'],
          ['base_quantity', 'REAL NOT NULL DEFAULT 0'],
        ]) {
          if (!receiptColumns.includes(name)) this.db.exec(`ALTER TABLE goods_receipt_items ADD COLUMN ${name} ${definition}`)
        }
        this.db.exec(`
          UPDATE purchase_request_items
          SET unit_code=lower(trim(unit)),
              unit_name=COALESCE(NULLIF((SELECT unit_name FROM product_units
                WHERE product_id=purchase_request_items.product_id AND unit_code=lower(trim(purchase_request_items.unit))
                ORDER BY active DESC LIMIT 1),''),unit),
              conversion_factor=COALESCE((SELECT conversion_to_base FROM product_units
                WHERE product_id=purchase_request_items.product_id AND unit_code=lower(trim(purchase_request_items.unit))
                  AND active=1 AND is_purchase=1),
                (SELECT CASE WHEN lower(trim(purchase_unit))=lower(trim(purchase_request_items.unit))
                  THEN purchase_to_selling_quantity ELSE 1 END FROM products WHERE id=purchase_request_items.product_id)),
              base_unit=COALESCE((SELECT COALESCE(NULLIF(stock_unit,''),unit)
                FROM products WHERE id=purchase_request_items.product_id),'')
          WHERE unit_code='' OR unit_name='' OR base_unit='';
          UPDATE purchase_order_items
          SET unit_code=COALESCE(NULLIF((SELECT unit_code FROM purchase_request_items ri
                JOIN purchase_orders po ON po.purchase_request_id=ri.purchase_request_id
                WHERE po.id=purchase_order_items.purchase_order_id AND ri.product_id=purchase_order_items.product_id),''),
              lower(trim((SELECT purchase_unit FROM products WHERE id=purchase_order_items.product_id)))),
              unit_name=COALESCE(NULLIF((SELECT unit_name FROM purchase_request_items ri
                JOIN purchase_orders po ON po.purchase_request_id=ri.purchase_request_id
                WHERE po.id=purchase_order_items.purchase_order_id AND ri.product_id=purchase_order_items.product_id),''),
              (SELECT purchase_unit FROM products WHERE id=purchase_order_items.product_id)),
              conversion_factor=COALESCE((SELECT conversion_factor FROM purchase_request_items ri
                JOIN purchase_orders po ON po.purchase_request_id=ri.purchase_request_id
                WHERE po.id=purchase_order_items.purchase_order_id AND ri.product_id=purchase_order_items.product_id),
                (SELECT purchase_to_selling_quantity FROM products WHERE id=purchase_order_items.product_id)),
              base_unit=COALESCE(NULLIF((SELECT base_unit FROM purchase_request_items ri
                JOIN purchase_orders po ON po.purchase_request_id=ri.purchase_request_id
                WHERE po.id=purchase_order_items.purchase_order_id AND ri.product_id=purchase_order_items.product_id),''),
              (SELECT COALESCE(NULLIF(stock_unit,''),unit) FROM products WHERE id=purchase_order_items.product_id))
          WHERE unit_code='' OR unit_name='' OR base_unit='';
          UPDATE goods_receipt_items
          SET unit_name=COALESCE(NULLIF(unit_name,''),(SELECT unit_name FROM purchase_order_items
                WHERE id=goods_receipt_items.purchase_order_item_id)),
              conversion_factor=COALESCE((SELECT conversion_factor FROM purchase_order_items
                WHERE id=goods_receipt_items.purchase_order_item_id),1),
              base_quantity=CASE WHEN base_quantity>0 THEN base_quantity ELSE selling_units_received END
          WHERE unit_name='' OR base_quantity=0;
        `)
        this.db.exec('PRAGMA user_version = 26')
      })
    }
    this.createOwner = (input) => this.transaction(() => {
      if (!input || typeof input !== 'object') throw new Error('Owner details are required.')
      if (this.db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'owner'").get().count !== 0) {
        throw new Error('Owner setup has already been completed.')
      }

      const name = requireText(input.name, 'Owner name')
      const phone = normalizePhone(requireText(input.phone, 'Phone number', 24))
      if (!/^254\d{9}$/.test(phone)) throw new Error('Enter a Kenyan phone number in 254XXXXXXXXX format.')
      const password = input.password
      if (typeof password !== 'string' || password.length < 6 || password.length > 256) {
        throw new Error('Password must be at least 6 characters.')
      }

      const salt = crypto.randomBytes(16).toString('hex')
      const id = crypto.randomUUID()
      this.db.prepare(`
        INSERT INTO users (id, name, phone, password_salt, password_hash, role, created_at)
        VALUES (?, ?, ?, ?, ?, 'owner', ?)
      `).run(id, name, phone, salt, hashPassword(password, salt), new Date().toISOString())
      this.db.prepare(`
        INSERT OR IGNORE INTO user_role_assignments (user_id,role_id,assigned_at)
        VALUES (?, 'owner', ?)
      `).run(id, new Date().toISOString())
      if (typeof input.recoveryKey === 'string') {
        this.saveOwnerRecoveryKey(id, password, input.recoveryKey)
      }
      return { id, name, phone, role: 'owner' }
    })
    this.createProduct = (input, userId) => this.transaction(() => {
      if (!input || typeof input !== 'object') throw new Error('Product details are required.')
      const id = crypto.randomUUID()
      const name = requireText(input.name, 'Product name')
      const barcode = typeof input.barcode === 'string' && input.barcode.trim() ? input.barcode.trim() : null
      const category = typeof input.category === 'string' ? input.category.trim().slice(0, 80) : ''
      const unit = typeof input.unit === 'string' && input.unit.trim() ? input.unit.trim().slice(0, 30) : 'each'
      const stockUnit = typeof input.stockUnit === 'string' && input.stockUnit.trim()
        ? input.stockUnit.trim().toLowerCase()
        : unit.toLowerCase()
      const purchase = requirePositiveInteger(input.purchasePriceCents, 'Purchase price', true)
      const selling = requirePositiveInteger(input.sellingPriceCents, 'Selling price')
      const quantityPrecision = input.quantityPrecision === 3 ? 3 : 0
      const stock = requireQuantity(input.stock, 'Opening stock', quantityPrecision, true)
      const minimum = requireQuantity(input.minimumStock, 'Minimum stock', quantityPrecision, true)
      const sku = typeof input.sku === 'string' && input.sku.trim() ? input.sku.trim().slice(0, 80) : null
      const alternativeBarcode = typeof input.alternativeBarcode === 'string' && input.alternativeBarcode.trim() ? input.alternativeBarcode.trim().slice(0, 80) : null
      const department = typeof input.department === 'string' ? input.department.trim().slice(0, 80) : ''
      const subcategory = typeof input.subcategory === 'string' ? input.subcategory.trim().slice(0, 80) : ''
      const productType = typeof input.productType === 'string' ? input.productType.trim().slice(0, 80) : ''
      const brand = typeof input.brand === 'string' ? input.brand.trim().slice(0, 80) : ''
      const manufacturer = typeof input.manufacturer === 'string' ? input.manufacturer.trim().slice(0, 80) : ''
      const description = typeof input.description === 'string' ? input.description.trim().slice(0, 2000) : ''
      const size = typeof input.size === 'string' ? input.size.trim().slice(0, 80) : ''
      const weight = typeof input.weight === 'string' ? input.weight.trim().slice(0, 80) : ''
      const volume = typeof input.volume === 'string' ? input.volume.trim().slice(0, 80) : ''
      const color = typeof input.colour === 'string' ? input.colour.trim().slice(0, 80) : ''
      const material = typeof input.material === 'string' ? input.material.trim().slice(0, 80) : ''
      const packagingType = typeof input.packagingType === 'string' ? input.packagingType.trim().slice(0, 80) : ''
      const countryOfOrigin = typeof input.countryOfOrigin === 'string' ? input.countryOfOrigin.trim().slice(0, 80) : ''
      const storageInstructions = typeof input.storageInstructions === 'string' ? input.storageInstructions.trim().slice(0, 2000) : ''
      const ingredients = typeof input.ingredients === 'string' ? input.ingredients.trim().slice(0, 2000) : ''
      const warranty = typeof input.warranty === 'string' ? input.warranty.trim().slice(0, 200) : ''
      const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 2000) : ''
      const modelNumber = typeof input.modelNumber === 'string' ? input.modelNumber.trim().slice(0, 80) : ''
      const imei = typeof input.imei === 'string' ? input.imei.trim().slice(0, 30) : null
      const serialNumber = typeof input.serialNumber === 'string' ? input.serialNumber.trim().slice(0, 80) : null
      const storageCapacity = typeof input.storageCapacity === 'string' ? input.storageCapacity.trim().slice(0, 80) : ''
      const ramCapacity = typeof input.ramCapacity === 'string' ? input.ramCapacity.trim().slice(0, 80) : ''
      const screenSize = typeof input.screenSize === 'string' ? input.screenSize.trim().slice(0, 80) : ''
      const deviceCondition = typeof input.deviceCondition === 'string' ? input.deviceCondition.trim().slice(0, 40) : 'New'
      const networkCompatibility = typeof input.networkCompatibility === 'string' ? input.networkCompatibility.trim().slice(0, 120) : ''
      const productSpecifications = typeof input.productSpecifications === 'string' ? input.productSpecifications.trim().slice(0, 2000) : ''
      const warrantyMonths = Number.isSafeInteger(input.warrantyMonths) && input.warrantyMonths >= 0 ? input.warrantyMonths : 0
      const imageUrl = typeof input.imageUrl === 'string' ? input.imageUrl.trim().slice(0, 500) : null
      const maximumStock = Number.isSafeInteger(input.maximumStock) && input.maximumStock >= 0 ? input.maximumStock : 0
      const reorderLevel = Number.isSafeInteger(input.reorderLevel) && input.reorderLevel >= 0 ? input.reorderLevel : 0
      const reorderQuantity = Number.isSafeInteger(input.reorderQuantity) && input.reorderQuantity >= 0 ? input.reorderQuantity : 0
      const wholesale = Number.isSafeInteger(input.wholesalePriceCents) && input.wholesalePriceCents >= 0 ? input.wholesalePriceCents : selling
      const retail = Number.isSafeInteger(input.retailPriceCents) && input.retailPriceCents >= 0 ? input.retailPriceCents : selling
      const taxCategory = typeof input.taxCategory === 'string' ? input.taxCategory.trim().slice(0, 80) : ''
      const vatRateBasisPoints = requirePositiveInteger(input.vatRateBasisPoints ?? 0, 'VAT rate', true)
      if (vatRateBasisPoints > 10000) throw new Error('VAT rate must be between 0 and 100 percent.')
      if (input.taxInclusive !== undefined && typeof input.taxInclusive !== 'boolean') throw new Error('Tax inclusive must be true or false.')
      const taxInclusive = input.taxInclusive === undefined ? true : input.taxInclusive
      const smallItem = input.smallItem === true ? 1 : 0
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO products
          (id, name, barcode, sku, alternative_barcode, category, department, subcategory, brand, manufacturer,
           description, product_type, size, weight, volume, color, material, packaging_type,
           country_of_origin, storage_instructions, ingredients, warranty, notes,
           model_number, imei, serial_number, storage_capacity, ram_capacity, screen_size,
           device_condition, network_compatibility, product_specifications, warranty_months,
           purchase_price_cents, selling_price_cents, wholesale_price_cents, retail_price_cents,
           stock, minimum_stock, maximum_stock, reorder_level, reorder_quantity, unit, stock_unit,
           purchase_unit, selling_unit, purchase_to_selling_quantity, image_url, tax_category,
            vat_rate_basis_points, tax_inclusive, created_by, created_at, updated_at, quantity_precision, is_small_item)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, name, barcode, sku, alternativeBarcode, category, department, subcategory, brand, manufacturer,
        description, productType, size, weight, volume, color, material, packagingType,
        countryOfOrigin, storageInstructions, ingredients, warranty, notes,
        modelNumber, imei, serialNumber, storageCapacity, ramCapacity, screenSize,
        deviceCondition, networkCompatibility, productSpecifications, warrantyMonths,
        purchase, selling, wholesale, retail, stock, minimum, maximumStock, reorderLevel,
        reorderQuantity, unit, stockUnit, input.purchaseUnit || unit, input.sellingUnit || unit,
        Number.isFinite(input.purchaseToSellingQuantity) && input.purchaseToSellingQuantity > 0 ? input.purchaseToSellingQuantity : 1,
        imageUrl, taxCategory, vatRateBasisPoints, taxInclusive ? 1 : 0, userId || null, now, now, quantityPrecision, smallItem,
      )
      this.syncProductBarcodes(id, barcode, alternativeBarcode)
      this.syncProductUnits(id, input, stockUnit)
      if (stock > 0 && userId) this.db.prepare(`
        INSERT INTO stock_movements
          (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,notes,
           unit_name,unit_quantity,conversion_factor)
        VALUES (?, ?, ?, ?, 'Opening stock', ?, 'opening', 0, ?, 'Opening quantity entered while adding product', ?, ?, 1)
      `).run(crypto.randomUUID(), id, userId, stock, now, stock, stockUnit, stock)
      return this.getProduct(id)
    })
    this.updateProduct = (id, input) => this.transaction(() => {
      if (!input || typeof input !== 'object') throw new Error('Product details are required.')
      const current = this.getProduct(id)
      if (!current) throw new Error('Product was not found.')
      const name = requireText(input.name, 'Product name')
      const barcode = typeof input.barcode === 'string' && input.barcode.trim() ? input.barcode.trim() : null
      const category = typeof input.category === 'string' ? input.category.trim().slice(0, 80) : ''
      const unit = typeof input.unit === 'string' && input.unit.trim() ? input.unit.trim().slice(0, 30) : 'each'
      const stockUnit = typeof input.stockUnit === 'string' && input.stockUnit.trim()
        ? input.stockUnit.trim().toLowerCase()
        : unit.toLowerCase()
      if (stockUnit !== current.stockUnit.toLowerCase()) {
        throw new Error('The base stock unit cannot be changed after a product is created. Add a stock adjustment or a separate product instead.')
      }
      const purchase = requirePositiveInteger(input.purchasePriceCents, 'Purchase price', true)
      const selling = requirePositiveInteger(input.sellingPriceCents, 'Selling price')
      const quantityPrecision = input.quantityPrecision === 3 ? 3 : 0
      if (quantityPrecision === 0 && !Number.isInteger(current.stock)) {
        throw new Error('A product with fractional stock must keep measured-quantity precision.')
      }
      const minimum = requireQuantity(input.minimumStock, 'Minimum stock', quantityPrecision, true)
      const sku = typeof input.sku === 'string' && input.sku.trim() ? input.sku.trim().slice(0, 80) : null
      const alternativeBarcode = typeof input.alternativeBarcode === 'string' && input.alternativeBarcode.trim() ? input.alternativeBarcode.trim().slice(0, 80) : null
      const department = typeof input.department === 'string' ? input.department.trim().slice(0, 80) : ''
      const subcategory = typeof input.subcategory === 'string' ? input.subcategory.trim().slice(0, 80) : ''
      const productType = typeof input.productType === 'string' ? input.productType.trim().slice(0, 80) : ''
      const brand = typeof input.brand === 'string' ? input.brand.trim().slice(0, 80) : ''
      const manufacturer = typeof input.manufacturer === 'string' ? input.manufacturer.trim().slice(0, 80) : ''
      const description = typeof input.description === 'string' ? input.description.trim().slice(0, 2000) : ''
      const size = typeof input.size === 'string' ? input.size.trim().slice(0, 80) : ''
      const weight = typeof input.weight === 'string' ? input.weight.trim().slice(0, 80) : ''
      const volume = typeof input.volume === 'string' ? input.volume.trim().slice(0, 80) : ''
      const color = typeof input.colour === 'string' ? input.colour.trim().slice(0, 80) : ''
      const material = typeof input.material === 'string' ? input.material.trim().slice(0, 80) : ''
      const packagingType = typeof input.packagingType === 'string' ? input.packagingType.trim().slice(0, 80) : ''
      const countryOfOrigin = typeof input.countryOfOrigin === 'string' ? input.countryOfOrigin.trim().slice(0, 80) : ''
      const storageInstructions = typeof input.storageInstructions === 'string' ? input.storageInstructions.trim().slice(0, 2000) : ''
      const ingredients = typeof input.ingredients === 'string' ? input.ingredients.trim().slice(0, 2000) : ''
      const warranty = typeof input.warranty === 'string' ? input.warranty.trim().slice(0, 200) : ''
      const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 2000) : ''
      const modelNumber = typeof input.modelNumber === 'string' ? input.modelNumber.trim().slice(0, 80) : ''
      const imei = typeof input.imei === 'string' ? input.imei.trim().slice(0, 30) : null
      const serialNumber = typeof input.serialNumber === 'string' ? input.serialNumber.trim().slice(0, 80) : null
      const storageCapacity = typeof input.storageCapacity === 'string' ? input.storageCapacity.trim().slice(0, 80) : ''
      const ramCapacity = typeof input.ramCapacity === 'string' ? input.ramCapacity.trim().slice(0, 80) : ''
      const screenSize = typeof input.screenSize === 'string' ? input.screenSize.trim().slice(0, 80) : ''
      const deviceCondition = typeof input.deviceCondition === 'string' ? input.deviceCondition.trim().slice(0, 40) : 'New'
      const networkCompatibility = typeof input.networkCompatibility === 'string' ? input.networkCompatibility.trim().slice(0, 120) : ''
      const productSpecifications = typeof input.productSpecifications === 'string' ? input.productSpecifications.trim().slice(0, 2000) : ''
      const warrantyMonths = Number.isSafeInteger(input.warrantyMonths) && input.warrantyMonths >= 0 ? input.warrantyMonths : 0
      const maximumStock = Number.isSafeInteger(input.maximumStock) && input.maximumStock >= 0 ? input.maximumStock : 0
      const reorderLevel = Number.isSafeInteger(input.reorderLevel) && input.reorderLevel >= 0 ? input.reorderLevel : 0
      const reorderQuantity = Number.isSafeInteger(input.reorderQuantity) && input.reorderQuantity >= 0 ? input.reorderQuantity : 0
      const wholesale = Number.isSafeInteger(input.wholesalePriceCents) && input.wholesalePriceCents >= 0 ? input.wholesalePriceCents : selling
      const retail = Number.isSafeInteger(input.retailPriceCents) && input.retailPriceCents >= 0 ? input.retailPriceCents : selling
      const taxCategory = typeof input.taxCategory === 'string' ? input.taxCategory.trim().slice(0, 80) : ''
      const vatRateBasisPoints = requirePositiveInteger(input.vatRateBasisPoints ?? 0, 'VAT rate', true)
      if (vatRateBasisPoints > 10000) throw new Error('VAT rate must be between 0 and 100 percent.')
      if (input.taxInclusive !== undefined && typeof input.taxInclusive !== 'boolean') throw new Error('Tax inclusive must be true or false.')
      const taxInclusive = input.taxInclusive === undefined ? true : input.taxInclusive
      const smallItem = input.smallItem === true ? 1 : 0
      this.db.prepare(`
        UPDATE products
        SET name = ?, barcode = ?, category = ?, purchase_price_cents = ?,
            selling_price_cents = ?, minimum_stock = ?, unit = ?, sku = ?, alternative_barcode = ?,
            department = ?, subcategory = ?, brand = ?, manufacturer = ?, description = ?,
            product_type = ?, size = ?, weight = ?, volume = ?, color = ?, material = ?, packaging_type = ?,
            country_of_origin = ?, storage_instructions = ?, ingredients = ?, warranty = ?, notes = ?,
            model_number = ?, imei = ?, serial_number = ?, storage_capacity = ?, ram_capacity = ?,
            screen_size = ?, device_condition = ?, network_compatibility = ?, product_specifications = ?, warranty_months = ?,
            wholesale_price_cents = ?, retail_price_cents = ?, maximum_stock = ?,
            reorder_level = ?, reorder_quantity = ?, stock_unit = ?, purchase_unit = ?,
            selling_unit = ?, purchase_to_selling_quantity = ?, tax_category = ?,
            vat_rate_basis_points = ?, tax_inclusive = ?, updated_at = ?, quantity_precision = ?, is_small_item = ?
        WHERE id = ?
      `).run(
        name, barcode, category, purchase, selling, minimum, unit, sku, alternativeBarcode,
        department, subcategory, brand, manufacturer, description, productType, size, weight, volume,
        color, material, packagingType, countryOfOrigin, storageInstructions, ingredients, warranty, notes,
        modelNumber, imei, serialNumber, storageCapacity, ramCapacity, screenSize,
        deviceCondition, networkCompatibility, productSpecifications, warrantyMonths,
        wholesale, retail, maximumStock,
        reorderLevel, reorderQuantity, stockUnit, input.purchaseUnit || unit,
        input.sellingUnit || unit,
        Number.isFinite(input.purchaseToSellingQuantity) && input.purchaseToSellingQuantity > 0 ? input.purchaseToSellingQuantity : 1,
        taxCategory, vatRateBasisPoints, taxInclusive ? 1 : 0, new Date().toISOString(), quantityPrecision, smallItem, id,
      )
      this.syncProductBarcodes(id, barcode, alternativeBarcode)
      this.syncProductUnits(id, input, stockUnit)
      return this.getProduct(id)
    })
    this.checkout = (userId, items, paymentOptions = null) => this.transaction(() => {
      let payment = null
      let paymentList = []
      let transactionId = null
      const dueDateInput = paymentOptions?.dueDate
      const requestedDueDate = dueDateInput === undefined || dueDateInput === null || dueDateInput === ''
        ? null
        : dueDateInput
      if (requestedDueDate !== null && !isValidDateOnly(requestedDueDate)) {
        throw new Error('Credit due date must be a valid date in YYYY-MM-DD format.')
      }
      if (paymentOptions !== null) {
        transactionId = requireText(paymentOptions.transactionId, 'Transaction ID', 100)
        const existing = this.db.prepare('SELECT response_payload FROM pos_idempotency WHERE transaction_id=?').get(transactionId)
        if (existing) return JSON.parse(existing.response_payload)
        if (!this.getOpenShift(userId)) throw new Error('Open a cashier shift before completing a sale.')
        const allowedMethods = ['cash', 'mpesa', 'bank', 'card', 'credit', 'split']
        if (Array.isArray(paymentOptions.payments) && paymentOptions.payments.length > 0) {
          for (const entry of paymentOptions.payments) {
            if (!entry || !allowedMethods.includes(entry.method)) throw new Error('Invalid payment method.')
            if (entry.method === 'credit') {
              paymentList.push({ method: 'credit', amountCents: 0, reference: null })
              continue
            }
            const amountCents = requirePositiveInteger(entry.amountCents, 'Payment amount')
            const reference = entry.method === 'cash'
              ? null
              : requireText(entry.reference, `${entry.method.toUpperCase()} payment reference`, 100)
            if (reference && this.db.prepare('SELECT id FROM transaction_payments WHERE reference=?').get(reference)) {
              throw new Error('That payment reference has already been used.')
            }
            paymentList.push({ method: entry.method, amountCents, reference })
          }
        } else {
          if (!paymentOptions || !['cash', 'mpesa', 'bank', 'card', 'credit', 'split'].includes(paymentOptions.method)) {
            throw new Error('Choose cash, M-Pesa, bank transfer, card, split payment or credit.')
          }
          if (paymentOptions.method === 'credit') {
            paymentList.push({ method: 'credit', amountCents: 0, reference: null })
          } else {
            const amountCents = paymentOptions.amountPaidCents !== undefined
              ? requirePositiveInteger(paymentOptions.amountPaidCents, 'Amount paid')
              : null
            const reference = paymentOptions.method === 'cash'
              ? null
              : requireText(paymentOptions.reference, `${paymentOptions.method.toUpperCase()} payment reference`, 100)
            if (reference && this.db.prepare('SELECT id FROM transaction_payments WHERE reference=?').get(reference)) {
              throw new Error('That payment reference has already been used.')
            }
            paymentList.push({
              method: paymentOptions.method,
              amountCents,
              reference,
              cashReceivedCents: paymentOptions.cashReceivedCents,
            })
          }
        }
        payment = paymentList.length === 1 ? paymentList[0] : { method: 'split', reference: null }
      }
      if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
        throw new Error('A sale must contain between 1 and 100 products.')
      }
      const shift = this.getOpenShift(userId)
      const overrides = new Map()
      let approverId = null
      if (paymentOptions && Array.isArray(paymentOptions.priceOverrides) && paymentOptions.priceOverrides.length > 0) {
        if (typeof paymentOptions.supervisorPhone !== 'string' || typeof paymentOptions.supervisorPassword !== 'string') {
          throw new Error('A valid owner account must approve price overrides before checkout.')
        }
        const approver = this.login(paymentOptions.supervisorPhone, paymentOptions.supervisorPassword)
        if (!approver || approver.role !== 'owner') {
          throw new Error('A valid owner account must approve price overrides before checkout.')
        }
        approverId = approver.id
        for (const override of paymentOptions.priceOverrides) {
          if (!override || typeof override.productId !== 'string' || overrides.has(override.productId)) {
            throw new Error('Price override details are invalid.')
          }
          const unitPriceCents = requirePositiveInteger(override.unitPriceCents, 'Override price')
          const reason = requireText(override.reason, 'Price override reason', 300)
          overrides.set(override.productId, { unitPriceCents, reason })
        }
      }
      const quantities = new Map()
      for (const item of items) {
        if (!item || typeof item.productId !== 'string') throw new Error('Invalid product in cart.')
        const product = this.getProduct(item.productId)
        if (!product || !product.active) throw new Error('A product in the cart is no longer available.')
        const unitCode = typeof item.unit === 'string' && item.unit.trim()
          ? item.unit.trim().toLowerCase()
          : (product.sellingUnit || product.stockUnit || product.unit)
        const unitRow = this.db.prepare(`
          SELECT conversion_to_base,selling_price_cents,unit_name
          FROM product_units
          WHERE product_id=? AND unit_code=? AND active=1 AND is_selling=1
        `).get(product.id, unitCode)
        if (!unitRow) throw new Error(`The selling unit ${unitCode} is not configured for ${product.name}.`)
        const unitQuantity = requireQuantity(item.quantity, 'Quantity', product.quantityPrecision)
        const baseQuantity = requireQuantity(unitQuantity * unitRow.conversion_to_base, 'Base quantity', product.quantityPrecision)
        const key = `${product.id}:${unitCode}`
        const existing = quantities.get(key)
        const combinedUnitQuantity = (existing?.unitQuantity || 0) + unitQuantity
        const combinedBaseQuantity = (existing?.quantity || 0) + baseQuantity
        requireQuantity(combinedBaseQuantity, 'Quantity', product.quantityPrecision)
        quantities.set(key, {
          product,
          quantity: combinedBaseQuantity,
          unitQuantity: combinedUnitQuantity,
          soldUnit: unitCode,
          soldUnitName: unitRow.unit_name,
          conversionFactor: unitRow.conversion_to_base,
          unitSellingPriceCents: unitRow.selling_price_cents > 0
            ? unitRow.selling_price_cents
            : product.sellingPriceCents,
        })
      }
      for (const productId of overrides.keys()) {
        if (![...quantities.values()].some((entry) => entry.product.id === productId)) {
          throw new Error('A price override must match a product in the basket.')
        }
      }

      const subtotal = Array.from(quantities.values()).reduce((sum, entry) => {
        const override = overrides.get(entry.product.id)
        const unitPriceCents = override ? override.unitPriceCents : entry.unitSellingPriceCents
        return sum + Math.round(unitPriceCents * entry.unitQuantity)
      }, 0)
      const transactionDiscountCents = paymentOptions && paymentOptions.transactionDiscountCents
        ? requirePositiveInteger(paymentOptions.transactionDiscountCents, 'Transaction discount')
        : 0
      if (transactionDiscountCents > subtotal) throw new Error('Transaction discount cannot exceed the sale subtotal.')
      let discountApproverId = null
      if (transactionDiscountCents > 0) {
        if (typeof paymentOptions.supervisorPhone !== 'string' || typeof paymentOptions.supervisorPassword !== 'string') {
          throw new Error('A valid owner account must approve transaction discounts.')
        }
        const approver = this.login(paymentOptions.supervisorPhone, paymentOptions.supervisorPassword)
        if (!approver || approver.role !== 'owner') {
          throw new Error('A valid owner account must approve transaction discounts.')
        }
        discountApproverId = approver.id
      }
      const discountReason = transactionDiscountCents > 0
        ? requireText(paymentOptions.discountReason, 'Discount reason', 300)
        : null
      const customerId = paymentOptions && typeof paymentOptions.customerId === 'string' && paymentOptions.customerId
        ? paymentOptions.customerId
        : null
      let customer = null
      if (customerId) {
        customer = this.db.prepare('SELECT * FROM customers WHERE id=?').get(customerId)
        if (!customer) throw new Error('The selected customer was not found.')
      }

      const lines = []
      for (const entry of quantities.values()) {
        const { product, quantity, unitQuantity, soldUnit, soldUnitName, conversionFactor, unitSellingPriceCents } = entry
        if (product.stock < quantity) throw new Error(`Not enough stock for ${product.name}.`)
        const override = overrides.get(product.id)
        const unitPriceCents = override ? override.unitPriceCents : unitSellingPriceCents
        if (override && !paymentOptions) throw new Error('A payment is required to record a price override.')
        const lineTotal = Math.round(unitPriceCents * unitQuantity)
        if (lineTotal <= 0) throw new Error(`The price for ${product.name} is too low for the entered quantity.`)
        lines.push({
          product, quantity, unitQuantity, soldUnit, soldUnitName, conversionFactor, unitPriceCents, override,
          total: lineTotal, batchAllocations: [], untrackedQuantity: 0,
        })
      }
      const linesByProduct = new Map()
      for (const line of lines) {
        const group = linesByProduct.get(line.product.id) || []
        group.push(line)
        linesByProduct.set(line.product.id, group)
      }
      const today = new Date().toISOString().slice(0, 10)
      for (const productLines of linesByProduct.values()) {
        const product = productLines[0].product
        const requiredQuantity = productLines.reduce((sum, line) => sum + line.quantity, 0)
        if (requiredQuantity > product.stock + 1e-7) throw new Error(`Not enough stock for ${product.name}.`)
        const batches = this.db.prepare(`
          SELECT id, quantity, expiry_date FROM supermarket_batches
          WHERE product_id=? AND quantity>0
          ORDER BY CASE WHEN expiry_date IS NULL OR expiry_date='' THEN 1 ELSE 0 END,
                   expiry_date ASC
        `).all(product.id)
        const batchQuantity = batches.reduce((sum, batch) => sum + batch.quantity, 0)
        let untrackedRemaining = Math.max(product.stock - batchQuantity, 0)
        const sellableBatches = batches.filter((batch) => !batch.expiry_date || batch.expiry_date >= today)
        const sellableQuantity = sellableBatches.reduce((sum, batch) => sum + batch.quantity, 0)
        if (requiredQuantity > untrackedRemaining + sellableQuantity + 1e-7) {
          throw new Error(`Available stock for ${product.name} is expired or has no valid batch remaining.`)
        }
        const remainingByBatch = new Map(sellableBatches.map((batch) => [batch.id, batch.quantity]))
        for (const line of productLines) {
          let remaining = line.quantity
          for (const batch of sellableBatches) {
            if (remaining <= 1e-7) break
            const available = remainingByBatch.get(batch.id) || 0
            const used = Math.min(remaining, available)
            if (used <= 0) continue
            line.batchAllocations.push({ id: batch.id, quantity: used })
            remainingByBatch.set(batch.id, available - used)
            remaining -= used
          }
          line.untrackedQuantity = remaining
          untrackedRemaining -= remaining
          if (untrackedRemaining < -1e-7) {
            throw new Error(`Available stock for ${product.name} is expired or has no valid batch remaining.`)
          }
        }
      }
      const total = lines.reduce((sum, line) => sum + line.total, 0) - transactionDiscountCents
      if (!Number.isSafeInteger(total)) throw new Error('Sale total is outside the supported range.')
      if (total <= 0) throw new Error('Discount cannot reduce the sale total to zero.')
      let amountPaidCents = 0
      let hasCredit = false
      let cashReceivedCents = null
      for (const entry of paymentList) {
        if (entry.method === 'credit') {
          hasCredit = true
        } else {
          const amountCents = entry.amountCents === null ? total : entry.amountCents
          entry.amountCents = amountCents
          amountPaidCents += amountCents
        }
      }
      if (!paymentOptions) {
        amountPaidCents = total
      }
      if (amountPaidCents > total) throw new Error('Amount paid cannot exceed the sale total.')
      const balanceCents = total - amountPaidCents
      if (requestedDueDate && balanceCents === 0) {
        throw new Error('A due date can only be set for a sale with an outstanding credit balance.')
      }
      const dueDate = balanceCents > 0 ? requestedDueDate : null
      if (balanceCents > 0 || hasCredit) {
        if (!customer) throw new Error('Select a customer for credit or partial payment.')
        if (customer.credit_limit_cents > 0 && customer.credit_balance_cents + balanceCents > customer.credit_limit_cents) {
          throw new Error('This customer would exceed the configured credit limit.')
        }
      }
      const paymentStatus = balanceCents === 0
        ? 'paid'
        : amountPaidCents === 0
          ? 'unpaid_credit'
          : 'partially_paid'
      const paymentMethodName = balanceCents === 0
        ? (paymentList.length > 1 ? 'split' : (payment?.method || 'cash'))
        : (paymentList.some((entry) => entry.method !== 'credit') ? 'split' : 'credit')
      for (const entry of paymentList) {
        if (entry.method === 'cash') {
          cashReceivedCents = Number.isSafeInteger(entry.cashReceivedCents)
            ? entry.cashReceivedCents
            : entry.amountCents
          if (cashReceivedCents < entry.amountCents) {
            throw new Error('Cash received cannot be less than the cash payment amount.')
          }
        }
      }

      const createdAt = new Date().toISOString()
      const result = this.db.prepare(`
        INSERT INTO sales
          (total_cents,payment_method,cashier_id,created_at,updated_at,shift_id,register_id,terminal_id,transaction_id,sync_status,
           customer_id,discount_cents,discount_reason,discount_authorized_by,amount_paid_cents,balance_cents,payment_status,
           due_date,receipt_customer_name,receipt_customer_phone,receipt_note)
        VALUES (?, 'cash', ?, ?, ?, ?, ?, ?, ?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
      `).run(
        total, userId, createdAt, createdAt, shift?.id || null,
        shift?.register_id || 'main', shift?.register_id || 'ABBAH1', transactionId || crypto.randomUUID(),
        customerId, transactionDiscountCents, discountReason, discountApproverId,
        amountPaidCents, balanceCents, paymentStatus, dueDate, customer?.name || null, customer?.phone || null,
      )
      const saleId = Number(result.lastInsertRowid)
      const receiptNumber = `ABB${String(saleId).padStart(5, '0')}`
      this.db.prepare('UPDATE sales SET receipt_number = ? WHERE id = ?').run(receiptNumber, saleId)
      const decrement = this.db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?')
      const addLine = this.db.prepare(`
        INSERT INTO sale_items
          (id, sale_id, product_id, product_name, quantity, unit_price_cents, unit_cost_cents, line_total_cents,
           sold_unit,sold_unit_quantity,conversion_factor,base_quantity,sold_unit_price_cents,sold_unit_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const addMovement = this.db.prepare(`
        INSERT INTO stock_movements
          (id, product_id, user_id, delta, reason, created_at, movement_type, previous_quantity, new_quantity, reference_number, notes,
           unit_name,unit_quantity,conversion_factor)
        VALUES (?, ?, ?, ?, ?, ?, 'sale', ?, ?, ?, ?, ?, ?, ?)
      `)
      const stockAfterSale = new Map()
      for (const line of lines) {
        const previousQuantity = stockAfterSale.get(line.product.id) ?? line.product.stock
        const newQuantity = previousQuantity - line.quantity
        const changed = decrement.run(line.quantity, line.product.id, line.quantity)
        if (changed.changes !== 1) throw new Error(`Stock changed during checkout for ${line.product.name}.`)
        stockAfterSale.set(line.product.id, newQuantity)
        const baseUnitPriceCents = line.quantity > 0
          ? Math.round(line.total / line.quantity)
          : line.unitPriceCents
        addLine.run(
          crypto.randomUUID(), saleId, line.product.id, line.product.name, line.quantity,
          baseUnitPriceCents, line.product.purchasePriceCents, line.total,
          line.soldUnit, line.unitQuantity, line.conversionFactor, line.quantity, line.unitPriceCents, line.soldUnitName,
        )
        if (line.override) {
          this.db.prepare(`
            INSERT INTO pos_price_overrides
              (id,sale_id,product_id,cashier_id,approved_by,original_price_cents,override_price_cents,reason,created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            crypto.randomUUID(), saleId, line.product.id, userId, approverId,
            line.product.sellingPriceCents, line.unitPriceCents, line.override.reason, createdAt,
          )
          this.addAudit(
            userId, 'pos.price_override.approved', 'sale', String(saleId),
            `Owner ${approverId} approved ${line.product.name} at ${line.unitPriceCents} cents; regular price ${line.product.sellingPriceCents} cents`,
            line.override.reason,
          )
        }
        let batchAllocated = 0
        for (const allocation of line.batchAllocations) {
          const changedBatch = this.db.prepare(
            'UPDATE supermarket_batches SET quantity=quantity-? WHERE id=? AND quantity>=?',
          ).run(allocation.quantity, allocation.id, allocation.quantity)
          if (changedBatch.changes !== 1) throw new Error(`Batch stock changed during checkout for ${line.product.name}.`)
          batchAllocated += allocation.quantity
        }
        if (line.quantity - batchAllocated > line.untrackedQuantity + 1e-7) {
          throw new Error(`Batch stock changed during checkout for ${line.product.name}.`)
        }
        addMovement.run(
          crypto.randomUUID(), line.product.id, userId, -line.quantity, `Sale ${receiptNumber}`,
          createdAt, previousQuantity, newQuantity, receiptNumber, 'Automatic POS stock deduction',
          line.soldUnit, line.unitQuantity, line.conversionFactor,
        )
      }
      if (transactionDiscountCents > 0) {
        this.addAudit(
          userId,
          'pos.transaction_discount.approved',
          'sale',
          String(saleId),
          `Owner ${discountApproverId} approved a ${transactionDiscountCents}-cent transaction discount`,
          discountReason,
        )
      }
      if (customerId) {
        this.db.prepare('UPDATE customers SET loyalty_points=loyalty_points+?, updated_at=? WHERE id=?')
          .run(Math.floor(total / 100), createdAt, customerId)
        if (balanceCents > 0) {
          this.db.prepare('UPDATE customers SET credit_balance_cents=credit_balance_cents+?, updated_at=? WHERE id=?')
            .run(balanceCents, createdAt, customerId)
          this.addAudit(userId, 'sale.credit_issued', 'sale', String(saleId), `Credit balance ${balanceCents} cents issued`, null)
        }
      }
      if (payment) {
        for (const entry of paymentList) {
          if (entry.method === 'credit') continue
          const recordedAmount = entry.amountCents === null ? total : entry.amountCents
          this.db.prepare(`
            INSERT INTO transaction_payments
              (id,sale_id,transaction_id,payment_method,amount_cents,reference,status,recorded_by,created_at,completed_at,customer_id,phone_number,payment_receipt_number,idempotency_key)
            VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)
          `).run(
            crypto.randomUUID(), saleId, transactionId, entry.method, recordedAmount,
            entry.reference, userId, createdAt, createdAt, customerId,
            customer?.phone || null, receiptNumber, `${transactionId}:${entry.method}:${entry.reference || 'cash'}`,
          )
          if (entry.method === 'cash' && shift) {
            this.db.prepare(`
              INSERT INTO shift_cash_movements
                (id,shift_id,movement_type,amount_cents,payment_method,reference_number,reason,recorded_by,created_at)
              VALUES (?, ?, 'sale', ?, 'cash', ?, 'POS sale', ?, ?)
            `).run(crypto.randomUUID(), shift.id, recordedAmount, receiptNumber, userId, createdAt)
          }
        }
        this.db.prepare(`
          INSERT INTO pos_idempotency (id,transaction_id,sale_id,response_payload,created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), transactionId, saleId, JSON.stringify({
          id: saleId,
          receiptNumber,
          totalCents: total,
          amountPaidCents,
          balanceCents,
          paymentStatus,
          dueDate,
          paymentMethod: paymentMethodName,
          customerId,
          customerName: customer?.name || null,
          customerPhone: customer?.phone || null,
          receiptNote: '',
          discountCents: transactionDiscountCents,
          ...(cashReceivedCents !== null ? { cashReceivedCents, changeCents: cashReceivedCents - amountPaidCents } : {}),
          createdAt,
          items: lines.map(({ product, quantity, unitQuantity, soldUnit, soldUnitName, conversionFactor, total: lineTotal, unitPriceCents }) => ({
            productId: product.id,
            productName: product.name,
            quantity,
            unit: soldUnit,
            unitName: soldUnitName,
            unitQuantity,
            conversionFactor,
            unitPriceCents,
            totalCents: lineTotal,
          })),
        }), createdAt)
        this.addAudit(userId, 'sale.payment_confirmed', 'sale', String(saleId), `POS sale ${receiptNumber} paid ${amountPaidCents} cents; balance ${balanceCents} cents; status ${paymentStatus}`, null)
      }
      return {
        id: saleId,
        receiptNumber,
        totalCents: total,
        amountPaidCents,
        balanceCents,
        paymentStatus,
        paymentMethod: paymentMethodName,
        customerId,
        customerName: customer?.name || undefined,
        customerPhone: customer?.phone || undefined,
        receiptNote: '',
        discountCents: transactionDiscountCents,
        ...(cashReceivedCents !== null ? { cashReceivedCents, changeCents: cashReceivedCents - total } : {}),
        createdAt,
        items: lines.map(({ product, quantity, unitQuantity, soldUnit, soldUnitName, conversionFactor, total: lineTotal, unitPriceCents }) => ({
          productId: product.id,
          productName: product.name,
          quantity,
          unit: soldUnit,
          unitName: soldUnitName,
          unitQuantity,
          conversionFactor,
          unitPriceCents,
          totalCents: lineTotal,
        })),
      }
    })
    this.completePosSale = (userId, items, paymentOptions) => this.checkout(userId, items, paymentOptions)
  }

  transaction(callback) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Database transaction and rollback failed.')
      }
      throw error
    }
  }

  setupRequired() {
    return this.db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'owner'").get().count === 0
  }

  login(phone, password) {
    const normalized = normalizePhone(requireText(phone, 'Phone number', 24))
    if (typeof password !== 'string' || password.length > 256) throw new Error('Invalid phone number or password.')
    const user = this.db.prepare('SELECT * FROM users WHERE phone = ?').get(normalized)
    if (!user) {
      this.db.prepare(`
        INSERT INTO login_events (id,user_id,phone,outcome,reason,created_at)
        VALUES (?, NULL, ?, 'failed', 'account_not_found', ?)
      `).run(crypto.randomUUID(), normalized, new Date().toISOString())
      return null
    }
    const attempted = hashPassword(password, user.password_salt)
    if (!crypto.timingSafeEqual(attempted, user.password_hash)) {
      this.db.prepare(`
        INSERT INTO login_events (id,user_id,phone,outcome,reason,created_at)
        VALUES (?, ?, ?, 'failed', 'invalid_password', ?)
      `).run(crypto.randomUUID(), user.id, normalized, new Date().toISOString())
      return null
    }
    this.db.prepare(`
      INSERT INTO login_events (id,user_id,phone,outcome,created_at)
      VALUES (?, ?, ?, 'success', ?)
    `).run(crypto.randomUUID(), user.id, normalized, new Date().toISOString())
    return { id: user.id, name: user.name, phone: user.phone, role: user.primary_role || user.job_role || user.role }
  }

  hasOwnerRecoveryKey() {
    return Boolean(this.db.prepare('SELECT owner_id FROM owner_recovery_keys LIMIT 1').get())
  }

  saveOwnerRecoveryKey(ownerId, currentPassword, recoveryKey) {
    const owner = this.db.prepare("SELECT id,password_salt,password_hash FROM users WHERE id=? AND role='owner'").get(ownerId)
    if (!owner) throw new Error('Only the shop owner can create a recovery key.')
    if (typeof currentPassword !== 'string' || !crypto.timingSafeEqual(
      hashPassword(currentPassword, owner.password_salt),
      owner.password_hash,
    )) {
      throw new Error('Enter your current owner password to create a recovery key.')
    }
    if (typeof recoveryKey !== 'string' || recoveryKey.length < 32 || recoveryKey.length > 128) {
      throw new Error('The recovery key is invalid.')
    }
    const salt = crypto.randomBytes(16).toString('hex')
    this.db.prepare(`
      INSERT INTO owner_recovery_keys (owner_id,salt,recovery_key_hash,created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET
        salt=excluded.salt,
        recovery_key_hash=excluded.recovery_key_hash,
        created_at=excluded.created_at
    `).run(owner.id, salt, hashPassword(recoveryKey, salt), new Date().toISOString())
    this.addAudit(owner.id, 'security.owner_recovery_key_created', 'user', owner.id, 'Created or replaced the owner recovery key', null)
    return { configured: true }
  }

  resetAccountPasswordWithRecoveryKey(phone, recoveryKey, newPassword) {
    const normalized = normalizePhone(requireText(phone, 'Phone number', 24))
    if (typeof recoveryKey !== 'string' || recoveryKey.length > 128
      || typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256) {
      throw new Error('Enter the recovery key and a new password of at least 8 characters.')
    }
    const ownerKey = this.db.prepare(`
      SELECT owner_id,salt,recovery_key_hash FROM owner_recovery_keys
      ORDER BY created_at DESC LIMIT 1
    `).get()
    const attempted = ownerKey
      ? hashPassword(recoveryKey, ownerKey.salt)
      : hashPassword(recoveryKey, crypto.randomBytes(16).toString('hex'))
    const validKey = Boolean(ownerKey) && crypto.timingSafeEqual(
      attempted,
      ownerKey ? ownerKey.recovery_key_hash : Buffer.alloc(attempted.length),
    )
    const account = this.db.prepare('SELECT id,name,phone,role FROM users WHERE phone=?').get(normalized)
    if (!validKey || !account) throw new Error('The recovery key or account details are incorrect.')

    return this.transaction(() => {
      const salt = crypto.randomBytes(16).toString('hex')
      this.db.prepare('UPDATE users SET password_salt=?,password_hash=? WHERE id=?')
        .run(salt, hashPassword(newPassword, salt), account.id)
      this.db.prepare('DELETE FROM owner_recovery_keys WHERE owner_id=?').run(ownerKey.owner_id)
      this.addAudit(ownerKey.owner_id, 'security.account_password_recovered', 'user', account.id, `Used a one-time owner recovery key to reset ${account.name}'s password`, null)
      return { id: account.id, name: account.name, phone: account.phone, role: account.role }
    })
  }

  resetOwnerPasswordLocally(phone, newPassword) {
    const normalized = normalizePhone(requireText(phone, 'Owner phone number', 24))
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256) {
      throw new Error('New password must be at least 8 characters.')
    }
    const owner = this.db.prepare("SELECT id,name,phone,role FROM users WHERE phone=? AND role='owner'").get(normalized)
    if (!owner) throw new Error('No owner account was found for that phone number.')

    return this.transaction(() => {
      const salt = crypto.randomBytes(16).toString('hex')
      this.db.prepare('UPDATE users SET password_salt=?,password_hash=? WHERE id=?')
        .run(salt, hashPassword(newPassword, salt), owner.id)
      this.db.prepare('DELETE FROM owner_recovery_keys WHERE owner_id=?').run(owner.id)
      this.addAudit(owner.id, 'security.owner_password_reset_locally', 'user', owner.id, 'Owner password reset using local computer recovery', null)
      return { id: owner.id, name: owner.name, phone: owner.phone, role: owner.role }
    })
  }

  createCashier(input, ownerId) {
    if (!input || typeof input !== 'object') throw new Error('Staff account details are required.')
    const owner = this.db.prepare("SELECT id FROM users WHERE id=? AND role='owner'").get(ownerId)
    if (!owner) throw new Error('Only the owner can create a staff account.')
    const name = requireText(input.name, 'Staff member name')
    const phone = normalizePhone(requireText(input.phone, 'Phone number', 24))
    if (!/^254\d{9}$/.test(phone)) throw new Error('Enter a Kenyan phone number in 254XXXXXXXXX format.')
    const allowedJobRoles = new Set(['cashier', 'inventory_requester', 'purchasing_manager', 'warehouse_officer', 'accounts_payable', 'manager', 'technician'])
    const jobRole = input.jobRole === undefined ? 'cashier' : input.jobRole
    if (!allowedJobRoles.has(jobRole)) throw new Error('Choose a supported staff role.')
    const password = input.password
    if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
      throw new Error('Staff password must be at least 8 characters.')
    }
    if (this.db.prepare('SELECT id FROM users WHERE phone=?').get(phone)) {
      throw new Error('That phone number already belongs to an account.')
    }
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    const salt = crypto.randomBytes(16).toString('hex')
    const jobColumnRole = ['manager', 'technician'].includes(jobRole) ? null : jobRole
    this.db.prepare(`
      INSERT INTO users (id,name,phone,password_salt,password_hash,role,job_role,primary_role,created_at)
      VALUES (?, ?, ?, ?, ?, 'cashier', ?, ?, ?)
    `).run(id, name, phone, salt, hashPassword(password, salt), jobColumnRole, jobRole, now)
    const assignedRole = {
      cashier: 'cashier',
      inventory_requester: 'stock_controller',
      purchasing_manager: 'manager',
      warehouse_officer: 'stock_controller',
      accounts_payable: 'accountant',
      manager: 'manager',
      technician: 'technician',
    }[jobRole]
    this.db.prepare(`
      INSERT OR IGNORE INTO user_role_assignments (user_id,role_id,assigned_by,assigned_at)
      VALUES (?, ?, ?, ?)
    `).run(id, assignedRole, ownerId, now)
    this.addAudit(ownerId, 'staff.account_created', 'user', id, `Created ${jobRole} account for ${name}`, null)
    return { id, name, phone, role: jobRole }
  }

  resetStaffPassword(ownerId, staffId, newPassword) {
    const owner = this.db.prepare("SELECT id FROM users WHERE id=? AND role='owner'").get(ownerId)
    if (!owner) throw new Error('Only the shop owner can approve a staff password reset.')
    if (typeof staffId !== 'string' || !staffId.trim()) throw new Error('Choose a staff account.')
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256) {
      throw new Error('New password must be at least 8 characters.')
    }
    const staff = this.db.prepare("SELECT id,name FROM users WHERE id=? AND role!='owner'").get(staffId)
    if (!staff) throw new Error('Staff account was not found.')
    const salt = crypto.randomBytes(16).toString('hex')
    this.db.prepare('UPDATE users SET password_salt=?,password_hash=? WHERE id=?')
      .run(salt, hashPassword(newPassword, salt), staff.id)
    this.addAudit(ownerId, 'staff.password_reset', 'user', staff.id, `Owner approved a password reset for ${staff.name}`, null)
    return { id: staff.id, name: staff.name }
  }

  listStaff() {
    return this.db.prepare(`
      SELECT id,name,phone,COALESCE(primary_role,job_role,role) AS role,created_at AS createdAt
      FROM users ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, name COLLATE NOCASE
    `).all()
  }

  listBranches() {
    return this.db.prepare(`
      SELECT b.id,b.name,b.address,b.phone,b.active,b.created_at AS createdAt,
        (SELECT COUNT(*) FROM registers r WHERE r.branch_id=b.id AND r.active=1) AS registerCount
      FROM branches b ORDER BY b.name COLLATE NOCASE
    `).all()
  }

  createBranch(userId, input) {
    if (!input || typeof input !== 'object') throw new Error('Branch details are required.')
    const name = requireText(input.name, 'Branch name', 120)
    const address = typeof input.address === 'string' ? input.address.trim().slice(0, 300) : ''
    const phone = typeof input.phone === 'string' ? input.phone.trim().slice(0, 30) : ''
    if (this.db.prepare('SELECT id FROM branches WHERE lower(trim(name))=lower(trim(?))').get(name)) {
      throw new Error('A branch with that name already exists.')
    }
    return this.transaction(() => {
      const id = crypto.randomUUID()
      const createdAt = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO branches (id,name,address,phone,active,created_at) VALUES (?, ?, ?, ?, 1, ?)
      `).run(id, name, address, phone, createdAt)
      const registerId = `BR-${crypto.randomUUID().slice(0, 8).toUpperCase()}`
      this.db.prepare(`
        INSERT INTO registers (id,branch_id,name,active,created_at) VALUES (?, ?, ?, 1, ?)
      `).run(registerId, id, `${name} Register 01`, createdAt)
      this.addAudit(userId, 'branch.create', 'branch', id, `Created branch ${name}`, null)
      return this.db.prepare(`
        SELECT id,name,address,phone,active,created_at AS createdAt FROM branches WHERE id=?
      `).get(id)
    })
  }

  listRegisters() {
    return this.db.prepare(`
      SELECT id,name,branch_id AS branchId,active,configuration,updated_at AS updatedAt
      FROM registers WHERE active=1 ORDER BY id
    `).all()
  }

  getPosConfiguration() {
    const settings = new Map(this.db.prepare(`
      SELECT key,value FROM system_settings
      WHERE key IN ('terminal_id','scanner_suffix','duplicate_scan_window_ms')
    `).all().map((row) => [row.key, row.value]))
    const terminalId = settings.get('terminal_id') || 'ABBAH1'
    if (!this.db.prepare('SELECT id FROM registers WHERE id=? AND active=1').get(terminalId)) {
      throw new Error('The configured terminal register is not active.')
    }
    const scannerSuffix = settings.get('scanner_suffix') || 'Enter'
    const duplicateScanWindowMs = Number(settings.get('duplicate_scan_window_ms') || 800)
    if (!['Enter', 'Tab'].includes(scannerSuffix)) throw new Error('Scanner suffix must be Enter or Tab.')
    if (!Number.isSafeInteger(duplicateScanWindowMs) || duplicateScanWindowMs < 0 || duplicateScanWindowMs > 5000) {
      throw new Error('Duplicate scan window must be between 0 and 5000 milliseconds.')
    }
    return { terminalId, scannerSuffix, duplicateScanWindowMs }
  }

  savePosConfiguration(ownerId, input) {
    const owner = this.db.prepare("SELECT id FROM users WHERE id=? AND role='owner'").get(ownerId)
    if (!owner) throw new Error('Only the owner can change POS configuration.')
    if (!input || typeof input !== 'object') throw new Error('POS configuration is required.')
    const terminalId = requireText(input.terminalId, 'Terminal register', 40)
    if (!this.db.prepare('SELECT id FROM registers WHERE id=? AND active=1').get(terminalId)) {
      throw new Error('The selected terminal register is not active.')
    }
    if (!['Enter', 'Tab'].includes(input.scannerSuffix)) throw new Error('Scanner suffix must be Enter or Tab.')
    if (!Number.isSafeInteger(input.duplicateScanWindowMs)
      || input.duplicateScanWindowMs < 0
      || input.duplicateScanWindowMs > 5000) {
      throw new Error('Duplicate scan window must be between 0 and 5000 milliseconds.')
    }
    const now = new Date().toISOString()
    const upsert = this.db.prepare(`
      INSERT INTO system_settings (key,value,updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    `)
    this.transaction(() => {
      upsert.run('terminal_id', terminalId, now)
      upsert.run('scanner_suffix', input.scannerSuffix, now)
      upsert.run('duplicate_scan_window_ms', String(input.duplicateScanWindowMs), now)
      this.db.prepare('UPDATE registers SET configuration=?,updated_at=? WHERE id=?')
        .run(JSON.stringify({ scannerSuffix: input.scannerSuffix, duplicateScanWindowMs: input.duplicateScanWindowMs }), now, terminalId)
      this.addAudit(ownerId, 'pos.configuration_updated', 'register', terminalId, `Configured terminal ${terminalId}`, null)
    })
    return this.getPosConfiguration()
  }

  cancelCurrentTransaction(userId, reason, approverPhone, approverPassword) {
    const approver = this.login(approverPhone, approverPassword)
    if (!approver || approver.role !== 'owner') {
      throw new Error('A valid owner account must authorize transaction cancellation.')
    }
    const note = requireText(reason, 'Cancellation reason', 300)
    this.addAudit(userId, 'transaction.cancel_current', 'pos_transaction', null, `Current transaction canceled by ${userId}; approved by ${approver.id}`, note)
    return { canceled: true }
  }

  listProducts(includeInactive = false) {
    const rows = this.db.prepare(`
      SELECT p.*, f.name AS product_family_name
      FROM products p
      LEFT JOIN product_families f ON f.id=p.product_family_id
      ${includeInactive ? '' : 'WHERE p.active = 1'}
      ORDER BY p.name COLLATE NOCASE
    `).all()
    const barcodeRows = this.db.prepare(`
      SELECT product_id,barcode FROM product_barcodes ORDER BY is_primary DESC,created_at
    `).all()
    const barcodesByProduct = new Map()
    for (const barcode of barcodeRows) {
      const current = barcodesByProduct.get(barcode.product_id) || []
      current.push(barcode.barcode)
      barcodesByProduct.set(barcode.product_id, current)
    }
    return rows.map((row) => this.mapProduct({ ...row, barcodes: barcodesByProduct.get(row.id) || [] }))
  }

  listProductFamilies() {
    return this.db.prepare(`
      SELECT f.id,f.name,f.created_at AS createdAt,COUNT(p.id) AS productCount,
        COALESCE(SUM(CASE WHEN p.active=1 THEN 1 ELSE 0 END),0) AS activeProductCount
      FROM product_families f
      LEFT JOIN products p ON p.product_family_id=f.id
      GROUP BY f.id
      ORDER BY f.name COLLATE NOCASE
    `).all()
  }

  createProductFamily(name, userId) {
    return this.transaction(() => {
      const familyName = requireText(name, 'Product family name', 120)
      if (this.db.prepare('SELECT id FROM product_families WHERE name=? COLLATE NOCASE').get(familyName)) {
        throw new Error(`A product family named "${familyName}" already exists.`)
      }
      const id = crypto.randomUUID()
      const createdAt = new Date().toISOString()
      this.db.prepare('INSERT INTO product_families (id,name,created_by,created_at) VALUES (?,?,?,?)')
        .run(id, familyName, userId, createdAt)
      this.addAudit(userId, 'product_family.created', 'product_family', id, `Created product family ${familyName}`, null)
      return this.listProductFamilies().find((family) => family.id === id)
    })
  }

  assignProductFamily(productId, familyId, userId) {
    return this.transaction(() => {
      const id = requireText(productId, 'Product')
      const product = this.db.prepare('SELECT id,name,is_sample FROM products WHERE id=?').get(id)
      if (!product || product.is_sample) throw new Error('Choose a live product to assign to a family.')
      const targetFamilyId = familyId ? requireText(familyId, 'Product family') : null
      if (targetFamilyId && !this.db.prepare('SELECT id FROM product_families WHERE id=?').get(targetFamilyId)) {
        throw new Error('Choose an existing product family.')
      }
      this.db.prepare('UPDATE products SET product_family_id=?,updated_at=? WHERE id=?')
        .run(targetFamilyId, new Date().toISOString(), id)
      this.addAudit(userId, 'product.family_assigned', 'product', id,
        targetFamilyId ? `Assigned ${product.name} to a product family` : `Removed ${product.name} from its product family`, null)
      return this.getProduct(id)
    })
  }

  listSeedCatalogue(search = '', limit = 100, offset = 0) {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 500 ? limit : 100
    const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const query = typeof search === 'string' ? search.trim().toLowerCase() : ''
    const filter = query ? 'WHERE search_text LIKE ?' : ''
    const args = query ? [`%${query}%`] : []
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM supermarket_sample_products ${filter}`).get(...args).count
    const rows = this.db.prepare(`
      SELECT s.id,s.source_sku,s.name,s.department,s.category,s.subcategory,
             i.image_data AS imageData, i.image_kind AS imageKind,
             i.source_url AS sourceUrl, i.license_name AS licenseName,
             i.license_url AS licenseUrl, i.attribution
      FROM supermarket_sample_products s
      LEFT JOIN supermarket_sample_product_images i ON i.sample_product_id=s.id
      ${query ? 'WHERE s.search_text LIKE ?' : ''}
      ORDER BY s.department COLLATE NOCASE, s.category COLLATE NOCASE, s.name COLLATE NOCASE
      LIMIT ? OFFSET ?
    `).all(...args, safeLimit, safeOffset)
    return { items: rows, total, limit: safeLimit, offset: safeOffset }
  }

  addSeedProduct(seedId, input, userId) {
    const id = requireText(seedId, 'Seed product ID', 100)
    if (!input || typeof input !== 'object') throw new Error('Product details are required.')
    const name = requireText(input.name, 'Product name')
    const purchasePriceCents = requirePositiveInteger(input.purchasePriceCents, 'Buying price', true)
    const sellingPriceCents = requirePositiveInteger(input.sellingPriceCents, 'Selling price')
    const stock = requirePositiveInteger(input.stock ?? 0, 'Opening stock', true)
    const row = this.db.prepare(`
      SELECT s.*, i.image_data AS image_data
      FROM supermarket_sample_products s
      LEFT JOIN supermarket_sample_product_images i ON i.sample_product_id=s.id
      WHERE s.id=?
    `).get(id)
    if (!row) throw new Error('Seed catalogue product was not found or was already added.')

    return this.transaction(() => {
      const source = JSON.parse(row.product_data)
      const now = new Date().toISOString()
      source.id = crypto.randomUUID()
      source.name = name
      source.sku = typeof input.sku === 'string' && input.sku.trim()
        ? requireText(input.sku, 'SKU', 80)
        : row.source_sku
      source.barcode = typeof input.barcode === 'string' && input.barcode.trim()
        ? requireText(input.barcode, 'Barcode', 80)
        : null
      source.image_url = row.image_data || null
      source.alternative_barcode = null
      source.department = row.department
      source.category = row.category
      source.subcategory = row.subcategory
      source.brand = ''
      source.manufacturer = ''
      source.description = ''
      source.purchase_price_cents = purchasePriceCents
      source.selling_price_cents = sellingPriceCents
      source.wholesale_price_cents = sellingPriceCents
      source.retail_price_cents = sellingPriceCents
      source.stock = stock
      source.active = 1
      source.is_sample = 0
      source.created_by = userId
      source.modified_by = userId
      source.notes = 'Added from generic sample catalogue. Verify supplier, prices, product details and barcode before retail use.'
      source.created_at = now
      source.updated_at = now

      const columns = Object.keys(source)
      const insert = this.db.prepare(`
        INSERT INTO products (${columns.map((column) => `"${column}"`).join(',')})
        VALUES (${columns.map(() => '?').join(',')})
      `)
      insert.run(...columns.map((column) => source[column]))
      this.syncProductBarcodes(source.id, source.barcode, source.alternative_barcode)
      const sampleName = name.toLowerCase()
      let sampleUnits = null
      if (sampleName.includes('coca-cola') || sampleName.includes('bottled water') || sampleName.includes('cooking oil')) {
        sampleUnits = {
          units: [
            { unitCode: 'bottle', unitName: 'Bottle', unitType: 'liquid', conversionToBase: 1, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents },
            { unitCode: 'carton', unitName: 'Carton', unitType: 'packaging', conversionToBase: sampleName.includes('cooking oil') ? 12 : 24, isPurchase: true, isSelling: true, purchasePriceCents, sellingPriceCents: 0 },
          ],
          sellingPriceCents,
        }
      } else if (sampleName.includes('egg')) {
        sampleUnits = {
          units: [
            { unitCode: 'piece', unitName: 'Piece', unitType: 'count', conversionToBase: 1, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents },
            { unitCode: 'half_dozen', unitName: 'Half Dozen', unitType: 'count', conversionToBase: 6, isPurchase: false, isSelling: true, purchasePriceCents: 0, sellingPriceCents: 0 },
            { unitCode: 'dozen', unitName: 'Dozen', unitType: 'count', conversionToBase: 12, isPurchase: false, isSelling: true, purchasePriceCents: 0, sellingPriceCents: 0 },
            { unitCode: 'tray', unitName: 'Tray', unitType: 'packaging', conversionToBase: 30, isPurchase: true, isSelling: true, purchasePriceCents, sellingPriceCents: 0 },
          ],
          sellingPriceCents,
        }
      } else if (sampleName.includes('exercise book') || sampleName.includes('biscuits') || sampleName.includes('soap')) {
        const isBiscuits = sampleName.includes('biscuits')
        const isSoap = sampleName.includes('soap')
        sampleUnits = {
          units: [
            { unitCode: isBiscuits ? 'packet' : 'piece', unitName: isBiscuits ? 'Packet' : 'Piece', unitType: isBiscuits ? 'packaging' : 'count', conversionToBase: 1, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents },
            { unitCode: isSoap ? 'box' : 'bundle', unitName: isSoap ? 'Box' : 'Bundle', unitType: 'packaging', conversionToBase: isBiscuits ? 48 : 12, isPurchase: true, isSelling: true, purchasePriceCents, sellingPriceCents: 0 },
          ],
          sellingPriceCents,
        }
      } else if (sampleName.includes('sugar') || sampleName.includes('rice')) {
        sampleUnits = {
          units: [
            { unitCode: 'kg', unitName: 'Kilogram', unitType: 'weight', conversionToBase: 1, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents },
            { unitCode: '2_kg_bag', unitName: '2 KG Bag', unitType: 'packaging', conversionToBase: 2, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents: 0 },
            { unitCode: '5_kg_bag', unitName: '5 KG Bag', unitType: 'packaging', conversionToBase: 5, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents: 0 },
            { unitCode: 'sack', unitName: 'Sack', unitType: 'packaging', conversionToBase: 50, isPurchase: true, isSelling: true, purchasePriceCents, sellingPriceCents: 0 },
          ],
          sellingPriceCents,
        }
      } else if (sampleName.includes('milk')) {
        sampleUnits = {
          units: [
            { unitCode: 'packet', unitName: 'Packet', unitType: 'packaging', conversionToBase: 1, isPurchase: true, isSelling: true, purchasePriceCents: 0, sellingPriceCents },
            { unitCode: 'crate', unitName: 'Crate', unitType: 'packaging', conversionToBase: 12, isPurchase: true, isSelling: true, purchasePriceCents, sellingPriceCents: 0 },
          ],
          sellingPriceCents,
        }
      }
      if (sampleUnits) this.syncProductUnits(source.id, sampleUnits, source.stock_unit || source.selling_unit || source.unit)
      if (stock > 0) {
        this.db.prepare(`
          INSERT INTO stock_movements
            (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,notes,
             unit_name,unit_quantity,conversion_factor)
          VALUES (?, ?, ?, ?, 'Opening stock', ?, 'opening', 0, ?, 'Opening quantity entered while adding catalogue item', ?, ?, 1)
        `).run(crypto.randomUUID(), source.id, userId, stock, now, stock, source.stock_unit || source.unit, stock)
      }
      this.db.prepare('DELETE FROM supermarket_sample_products WHERE id=?').run(id)
      this.addAudit(userId, 'catalogue.add_sample', 'product', source.id, `Added ${name} from the sample catalogue`, null)
      return this.getProduct(source.id)
    })
  }

  getProduct(id) {
    const row = this.db.prepare(`
      SELECT p.*,f.name AS product_family_name
      FROM products p LEFT JOIN product_families f ON f.id=p.product_family_id
      WHERE p.id=?
    `).get(id)
    return row ? this.mapProduct({ ...row, barcodes: this.listProductBarcodes(id).map((barcode) => barcode.barcode) }) : null
  }

  syncProductBarcodes(productId, primaryBarcode, alternativeBarcode) {
    const now = new Date().toISOString()
    this.db.prepare('DELETE FROM product_barcodes WHERE product_id=?').run(productId)
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO product_barcodes
        (id,product_id,barcode,barcode_type,is_primary,created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    if (primaryBarcode) insert.run(crypto.randomUUID(), productId, primaryBarcode, 'primary', 1, now)
    if (alternativeBarcode) insert.run(crypto.randomUUID(), productId, alternativeBarcode, 'alternate', 0, now)
  }

  addProductBarcode(productId, barcode, barcodeType = 'alternate', userId) {
    const product = this.getProduct(productId)
    if (!product) throw new Error('Product was not found.')
    const normalizedBarcode = requireText(barcode, 'Barcode', 80)
    if (!['primary', 'alternate', 'supplier', 'internal'].includes(barcodeType)) {
      throw new Error('Barcode type is invalid.')
    }
    if (this.db.prepare('SELECT id FROM product_barcodes WHERE barcode=?').get(normalizedBarcode)) {
      throw new Error('That barcode is already assigned to a product.')
    }
    const isPrimary = barcodeType === 'primary'
    if (isPrimary) {
      const existingPrimary = this.db.prepare(`
        SELECT id FROM product_barcodes WHERE product_id=? AND is_primary=1
      `).get(productId)
      if (existingPrimary) throw new Error('The product already has a primary barcode.')
    }
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO product_barcodes
        (id,product_id,barcode,barcode_type,is_primary,created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, productId, normalizedBarcode, barcodeType, isPrimary ? 1 : 0, now)
    if (isPrimary) this.db.prepare('UPDATE products SET barcode=?,updated_at=? WHERE id=?').run(normalizedBarcode, now, productId)
    this.addAudit(userId, 'product.barcode_added', 'product', productId, `Added ${barcodeType} barcode ${normalizedBarcode}`, null)
    return { productId, barcode: normalizedBarcode, barcodeType, isPrimary }
  }

  listProductBarcodes(productId) {
    return this.db.prepare(`
      SELECT id,barcode,barcode_type AS barcodeType,is_primary AS isPrimary,created_at AS createdAt
      FROM product_barcodes WHERE product_id=? ORDER BY is_primary DESC, created_at
    `).all(productId)
  }

  saveUnitConversion(userId, fromUnit, toUnit, factor) {
    const from = requireText(fromUnit, 'Source unit', 30).toLowerCase()
    const to = requireText(toUnit, 'Target unit', 30).toLowerCase()
    if (from === to) throw new Error('Source and target units must be different.')
    if (!Number.isFinite(factor) || factor <= 0) throw new Error('Conversion factor must be greater than zero.')
    if (!this.db.prepare('SELECT code FROM units WHERE code=?').get(from)
      || !this.db.prepare('SELECT code FROM units WHERE code=?').get(to)) {
      throw new Error('Both units must exist in the unit catalogue.')
    }
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO unit_conversions (id,from_unit,to_unit,factor,active,created_at)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(from_unit,to_unit) DO UPDATE SET factor=excluded.factor, active=1
    `).run(id, from, to, factor, now)
    this.addAudit(userId, 'unit_conversion.save', 'unit_conversion', `${from}:${to}`, `Conversion ${from} -> ${to}: ${factor}`, null)
    return { fromUnit: from, toUnit: to, factor }
  }

  convertQuantity(fromUnit, toUnit, quantity) {
    if (!Number.isFinite(quantity) || quantity < 0) throw new Error('Quantity must be non-negative.')
    const from = String(fromUnit).trim().toLowerCase()
    const to = String(toUnit).trim().toLowerCase()
    const conversion = this.db.prepare(`
      SELECT factor FROM unit_conversions WHERE from_unit=? AND to_unit=? AND active=1
    `).get(from, to)
    if (!conversion) throw new Error(`No active conversion exists from ${from} to ${to}.`)
    const converted = quantity * conversion.factor
    if (!Number.isFinite(converted) || converted > 1000000000) throw new Error('Converted quantity is outside the supported range.')
    return converted
  }

  syncProductUnits(productId, input, baseUnit) {
    const units = normalizeProductUnits(input, baseUnit)
    const now = new Date().toISOString()
    const deactivate = this.db.prepare('UPDATE product_units SET active=0, updated_at=? WHERE product_id=?')
    deactivate.run(now, productId)
    const upsert = this.db.prepare(`
      INSERT INTO product_units
        (id,product_id,unit_code,unit_name,unit_type,conversion_to_base,is_base,is_purchase,is_selling,
         purchase_price_cents,selling_price_cents,sort_order,active,created_at,updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(product_id,unit_code) DO UPDATE SET
        unit_name=excluded.unit_name,
        unit_type=excluded.unit_type,
        conversion_to_base=excluded.conversion_to_base,
        is_base=excluded.is_base,
        is_purchase=excluded.is_purchase,
        is_selling=excluded.is_selling,
        purchase_price_cents=excluded.purchase_price_cents,
        selling_price_cents=excluded.selling_price_cents,
        sort_order=excluded.sort_order,
        active=1,
        updated_at=excluded.updated_at
    `)
    units.forEach((unit, index) => {
      upsert.run(
        crypto.randomUUID(), productId, unit.unitCode, unit.unitName, unit.unitType,
        unit.conversionToBase, unit.isBase ? 1 : 0, unit.isPurchase ? 1 : 0,
        unit.isSelling ? 1 : 0, unit.purchasePriceCents, unit.sellingPriceCents,
        unit.sortOrder ?? index, now, now,
      )
    })
    return this.listProductUnits(productId)
  }

  listProductUnits(productId) {
    return this.db.prepare(`
      SELECT unit_code AS unitCode,unit_name AS unitName,unit_type AS unitType,
             conversion_to_base AS conversionToBase,is_base AS isBase,is_purchase AS isPurchase,
             is_selling AS isSelling,purchase_price_cents AS purchasePriceCents,
             selling_price_cents AS sellingPriceCents,sort_order AS sortOrder
      FROM product_units
      WHERE product_id=? AND active=1
      ORDER BY is_base DESC,sort_order,unit_name
    `).all(productId).map((unit) => ({
      ...unit,
      isBase: Boolean(unit.isBase),
      isPurchase: Boolean(unit.isPurchase),
      isSelling: Boolean(unit.isSelling),
    }))
  }

  convertProductQuantity(productId, unitCode, quantity) {
    if (!Number.isFinite(quantity) || quantity < 0) throw new Error('Quantity must be non-negative.')
    const product = this.getProduct(productId)
    if (!product) throw new Error('Product was not found.')
    const code = typeof unitCode === 'string' && unitCode.trim()
      ? unitCode.trim().toLowerCase()
      : (product.stockUnit || product.sellingUnit || product.unit)
    const unit = this.db.prepare(`
      SELECT conversion_to_base,unit_name FROM product_units
      WHERE product_id=? AND unit_code=? AND active=1
    `).get(productId, code)
    if (!unit) throw new Error(`No active conversion exists for ${code}.`)
    const baseQuantity = requireQuantity(quantity * unit.conversion_to_base, 'Converted base quantity', product.quantityPrecision, true)
    return {
      unitCode: code,
      unitName: unit.unit_name,
      conversionFactor: unit.conversion_to_base,
      baseQuantity,
    }
  }

  mapProduct(row) {
    return {
      id: row.id,
      name: row.name,
      barcode: row.barcode || '',
      category: row.category,
      smallItem: Boolean(row.is_small_item),
      sku: row.sku || '',
      alternativeBarcode: row.alternative_barcode || '',
      barcodes: row.barcodes || [],
      familyId: row.product_family_id || '',
      familyName: row.product_family_name || '',
      department: row.department || '',
      subcategory: row.subcategory || '',
      productType: row.product_type || '',
      brand: row.brand || '',
      manufacturer: row.manufacturer || '',
      description: row.description || '',
      imageUrl: row.image_url || '',
      purchasePriceCents: row.purchase_price_cents,
      sellingPriceCents: row.selling_price_cents,
      wholesalePriceCents: row.wholesale_price_cents || 0,
      retailPriceCents: row.retail_price_cents || row.selling_price_cents,
      previousSellingPriceCents: row.previous_selling_price_cents || 0,
      discountPriceCents: row.discount_price_cents || 0,
      minimumSellingPriceCents: row.minimum_selling_price_cents || 0,
      taxCategory: row.tax_category || '',
      vatRateBasisPoints: row.vat_rate_basis_points || 0,
      taxInclusive: Boolean(row.tax_inclusive),
      stock: row.stock,
      minimumStock: row.minimum_stock,
      maximumStock: row.maximum_stock || 0,
      reorderLevel: row.reorder_level || 0,
      reorderQuantity: row.reorder_quantity || 0,
      reservedStock: row.reserved_stock || 0,
      damagedStock: row.damaged_stock || 0,
      expiryDate: row.expiry_date || '',
      batchNumber: row.batch_number || '',
      storageLocation: row.storage_location || '',
      stockUnit: row.stock_unit || row.unit,
      purchaseUnit: row.purchase_unit || row.unit,
      sellingUnit: row.selling_unit || row.unit,
      purchaseToSellingQuantity: row.purchase_to_selling_quantity || 1,
      units: this.listProductUnits(row.id),
      quantityPrecision: row.quantity_precision || 0,
      size: row.size || '',
      weight: row.weight || '',
      volume: row.volume || '',
      colour: row.color || '',
      material: row.material || '',
      packagingType: row.packaging_type || '',
      countryOfOrigin: row.country_of_origin || '',
      ingredients: row.ingredients || '',
      storageInstructions: row.storage_instructions || '',
      warranty: row.warranty || '',
      modelNumber: row.model_number || '',
      imei: row.imei || '',
      serialNumber: row.serial_number || '',
      storageCapacity: row.storage_capacity || '',
      ramCapacity: row.ram_capacity || '',
      screenSize: row.screen_size || '',
      deviceCondition: row.device_condition || 'New',
      networkCompatibility: row.network_compatibility || '',
      productSpecifications: row.product_specifications || '',
      warrantyMonths: row.warranty_months || 0,
      notes: row.notes || '',
      isSample: Boolean(row.is_sample),
      unit: row.unit,
      active: Boolean(row.active),
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    }
  }

  setProductActive(id, active) {
    if (typeof active !== 'boolean') throw new Error('Product status is invalid.')
    const result = this.db.prepare('UPDATE products SET active = ? WHERE id = ?').run(active ? 1 : 0, id)
    if (result.changes !== 1) throw new Error('Product was not found.')
    return this.getProduct(id)
  }

  deleteProduct(id, userId) {
    return this.transaction(() => {
      const productId = requireText(id, 'Product')
      const product = this.db.prepare('SELECT id,name,stock,is_sample FROM products WHERE id=?').get(productId)
      if (!product) throw new Error('Product was not found.')
      if (product.is_sample) throw new Error('Sample catalogue products cannot be deleted.')
      if (product.stock !== 0) throw new Error('A product can be deleted only when its stock is zero. Adjust or write off stock first.')

      const tables = this.db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type='table' AND name NOT LIKE 'sqlite_%'
      `).all()
      const blockers = []
      for (const table of tables) {
        for (const foreignKey of this.db.prepare(`PRAGMA foreign_key_list(${quoteSqlIdentifier(table.name)})`).all()) {
          if (foreignKey.table !== 'products' || foreignKey.to !== 'id' || foreignKey.on_delete === 'CASCADE') continue
          const reference = this.db.prepare(
            `SELECT 1 AS found FROM ${quoteSqlIdentifier(table.name)} WHERE ${quoteSqlIdentifier(foreignKey.from)}=? LIMIT 1`,
          ).get(productId)
          if (reference) blockers.push(table.name)
        }
      }
      if (blockers.length > 0) {
        throw new Error(`This product has recorded history and cannot be deleted (${[...new Set(blockers)].join(', ')}). Deactivate it instead.`)
      }

      this.addAudit(userId, 'product.deleted', 'product', productId, `Deleted unused product ${product.name}`, null)
      this.db.prepare('DELETE FROM products WHERE id=?').run(productId)
      return { id: productId, deleted: true }
    })
  }

  listDepartments() {
    return this.db.prepare(`
      SELECT d.*, COUNT(c.id) AS categoryCount
      FROM supermarket_departments d
      LEFT JOIN supermarket_categories c ON c.department_id = d.id
      GROUP BY d.id ORDER BY d.name COLLATE NOCASE
    `).all()
  }

  saveDepartment(input) {
    if (!input || typeof input !== 'object') throw new Error('Department details are required.')
    const name = requireText(input.name, 'Department name', 80)
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : ''
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const existing = this.db.prepare('SELECT id FROM supermarket_departments WHERE id = ?').get(id)
    if (existing) {
      this.db.prepare('UPDATE supermarket_departments SET name = ?, description = ? WHERE id = ?').run(name, description, id)
    } else {
      this.db.prepare('INSERT INTO supermarket_departments (id, name, description, created_at) VALUES (?, ?, ?, ?)')
        .run(id, name, description, new Date().toISOString())
    }
    return this.db.prepare('SELECT * FROM supermarket_departments WHERE id = ?').get(id)
  }

  listCategories(departmentId = null) {
    if (departmentId) {
      return this.db.prepare(`
        SELECT c.*, d.name AS departmentName FROM supermarket_categories c
        LEFT JOIN supermarket_departments d ON d.id = c.department_id
        WHERE c.department_id = ? ORDER BY c.name COLLATE NOCASE
      `).all(departmentId)
    }
    return this.db.prepare(`
      SELECT c.*, d.name AS departmentName FROM supermarket_categories c
      LEFT JOIN supermarket_departments d ON d.id = c.department_id
      ORDER BY c.name COLLATE NOCASE
    `).all()
  }

  saveCategory(input) {
    if (!input || typeof input !== 'object') throw new Error('Category details are required.')
    const name = requireText(input.name, 'Category name', 80)
    const departmentId = typeof input.departmentId === 'string' && input.departmentId ? input.departmentId : null
    if (departmentId) {
      const department = this.db.prepare('SELECT id FROM supermarket_departments WHERE id = ?').get(departmentId)
      if (!department) throw new Error('Department was not found.')
    }
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const existing = this.db.prepare('SELECT id FROM supermarket_categories WHERE id = ?').get(id)
    if (existing) {
      this.db.prepare('UPDATE supermarket_categories SET department_id = ?, name = ?, description = ? WHERE id = ?')
        .run(departmentId, name, typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '', id)
    } else {
      this.db.prepare('INSERT INTO supermarket_categories (id, department_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, departmentId, name, typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '', new Date().toISOString())
    }
    return this.db.prepare('SELECT * FROM supermarket_categories WHERE id = ?').get(id)
  }

  listSuppliers() {
    return this.db.prepare('SELECT * FROM supermarket_suppliers ORDER BY name COLLATE NOCASE').all()
  }

  listCreditors() {
    return this.db.prepare('SELECT * FROM creditors WHERE active=1 ORDER BY name COLLATE NOCASE').all()
  }

  saveCreditor(input, userId) {
    if (!input || typeof input !== 'object') throw new Error('Creditor details are required.')
    const name = requireText(input.name, 'Creditor name', 120)
    const openingBalanceCents = input.openingBalanceCents === undefined ? 0 : input.openingBalanceCents
    if (!Number.isSafeInteger(openingBalanceCents) || openingBalanceCents < 0) {
      throw new Error('Opening creditor balance must be a non-negative amount in cents.')
    }
    const openingBalanceDate = openingBalanceCents > 0
      ? requireTransactionDate(input.transactionDate, 'Opening balance date')
      : null
    return this.transaction(() => {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO creditors (id,name,phone,email,notes,balance_cents,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        name,
        typeof input.phone === 'string' ? input.phone.trim().slice(0, 30) : '',
        typeof input.email === 'string' ? input.email.trim().slice(0, 120) : '',
        typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : '',
        openingBalanceCents,
        now,
        now,
      )
      if (openingBalanceCents > 0) {
        this.db.prepare(`
          INSERT INTO creditor_transactions
            (id,creditor_id,transaction_type,amount_cents,description,recorded_by,created_at,transaction_date)
          VALUES (?, ?, 'debt', ?, 'Opening balance', ?, ?, ?)
        `).run(crypto.randomUUID(), id, openingBalanceCents, userId, now, openingBalanceDate)
      }
      this.addAudit(userId, 'creditor.create', 'creditor', id, `Created creditor ${name}`, null)
      return this.db.prepare('SELECT * FROM creditors WHERE id=?').get(id)
    })
  }

  recordCreditorTransaction(userId, input) {
    if (!input || typeof input !== 'object') throw new Error('Creditor transaction details are required.')
    const creditorId = requireText(input.creditorId, 'Creditor')
    const transactionType = input.transactionType
    if (!['debt', 'payment'].includes(transactionType)) throw new Error('Choose a debt entry or payment.')
    const amountCents = input.amountCents
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error('Creditor amount must be positive.')
    const transactionDate = requireTransactionDate(input.transactionDate, 'Creditor transaction date')
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 300) : ''
    const reference = typeof input.reference === 'string' ? input.reference.trim().slice(0, 100) : ''
    const paymentMethod = input.paymentMethod || 'cash'
    if (transactionType === 'payment' && !['cash', 'mpesa', 'bank', 'card'].includes(paymentMethod)) {
      throw new Error('Choose a valid creditor payment method.')
    }
    return this.transaction(() => {
      const creditor = this.db.prepare('SELECT * FROM creditors WHERE id=? AND active=1').get(creditorId)
      if (!creditor) throw new Error('Creditor was not found.')
      if (transactionType === 'payment' && amountCents > creditor.balance_cents) {
        throw new Error('Payment cannot exceed the outstanding creditor balance.')
      }
      const now = new Date().toISOString()
      const balanceCents = transactionType === 'debt'
        ? creditor.balance_cents + amountCents
        : creditor.balance_cents - amountCents
      const transactionId = crypto.randomUUID()
      this.db.prepare(`
        INSERT INTO creditor_transactions
          (id,creditor_id,transaction_type,amount_cents,payment_method,reference,description,recorded_by,created_at,transaction_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        transactionId,
        creditorId,
        transactionType,
        amountCents,
        transactionType === 'payment' ? paymentMethod : null,
        reference || null,
        description,
        userId,
        now,
        transactionDate,
      )
      this.db.prepare('UPDATE creditors SET balance_cents=?,updated_at=? WHERE id=?')
        .run(balanceCents, now, creditorId)
      this.addAudit(userId, `creditor.${transactionType}`, 'creditor', creditorId, `${transactionType} ${amountCents} cents ${description}`.trim(), null)
      return this.db.prepare('SELECT * FROM creditors WHERE id=?').get(creditorId)
    })
  }

  listCreditorTransactions(creditorId) {
    if (typeof creditorId !== 'string' || !creditorId) throw new Error('Creditor is required.')
    return this.db.prepare(`
      SELECT t.*, u.name AS recorded_by_name
      FROM creditor_transactions t
      LEFT JOIN users u ON u.id=t.recorded_by
      WHERE t.creditor_id=?
      ORDER BY t.transaction_date DESC,t.created_at DESC
    `).all(creditorId)
  }

  saveSupplier(input) {
    if (!input || typeof input !== 'object') throw new Error('Supplier details are required.')
    const name = requireText(input.name, 'Supplier name', 120)
    const now = new Date().toISOString()
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const fields = [
      name,
      typeof input.businessName === 'string' ? input.businessName.trim().slice(0, 120) : '',
      typeof input.phone === 'string' ? input.phone.trim().slice(0, 30) : '',
      typeof input.email === 'string' ? input.email.trim().slice(0, 120) : '',
      typeof input.address === 'string' ? input.address.trim().slice(0, 500) : '',
      typeof input.kraPin === 'string' ? input.kraPin.trim().slice(0, 30) : '',
      typeof input.contactPerson === 'string' ? input.contactPerson.trim().slice(0, 120) : '',
      typeof input.paymentTerms === 'string' ? input.paymentTerms.trim().slice(0, 120) : '',
      typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : '',
      now,
    ]
    const existing = this.db.prepare('SELECT id FROM supermarket_suppliers WHERE id = ?').get(id)
    if (existing) {
      this.db.prepare(`
        UPDATE supermarket_suppliers SET name=?, business_name=?, phone=?, email=?, address=?,
          kra_pin=?, contact_person=?, payment_terms=?, notes=?, updated_at=? WHERE id=?
      `).run(...fields, id)
    } else {
      this.db.prepare(`
        INSERT INTO supermarket_suppliers
          (id,name,business_name,phone,email,address,kra_pin,contact_person,payment_terms,notes,outstanding_balance_cents,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(
        id,
        name,
        typeof input.businessName === 'string' ? input.businessName.trim().slice(0, 120) : '',
        typeof input.phone === 'string' ? input.phone.trim().slice(0, 30) : '',
        typeof input.email === 'string' ? input.email.trim().slice(0, 120) : '',
        typeof input.address === 'string' ? input.address.trim().slice(0, 500) : '',
        typeof input.kraPin === 'string' ? input.kraPin.trim().slice(0, 30) : '',
        typeof input.contactPerson === 'string' ? input.contactPerson.trim().slice(0, 120) : '',
        typeof input.paymentTerms === 'string' ? input.paymentTerms.trim().slice(0, 120) : '',
        typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : '',
        now,
        now,
      )
    }
    return this.db.prepare('SELECT * FROM supermarket_suppliers WHERE id = ?').get(id)
  }

  listPurchases(supplierId = null) {
    if (supplierId) {
      return this.db.prepare(`
        SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
        JOIN supermarket_suppliers s ON s.id = p.supplier_id
        WHERE p.supplier_id = ? ORDER BY p.purchase_date DESC
      `).all(supplierId)
    }
    return this.db.prepare(`
      SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
      JOIN supermarket_suppliers s ON s.id = p.supplier_id
      ORDER BY p.purchase_date DESC
    `).all()
  }

  requireProcurementRole(userId, allowedRoles) {
    const user = this.db.prepare('SELECT role,job_role AS jobRole FROM users WHERE id=?').get(userId)
    if (!user || (user.role !== 'owner' && !allowedRoles.includes(user.jobRole || user.role))) {
      throw new Error('You are not authorized to perform this procurement action.')
    }
    return user
  }

  getPurchaseWorkflow(userId) {
    const user = this.db.prepare('SELECT id,role,job_role AS jobRole FROM users WHERE id=?').get(userId)
    if (!user) throw new Error('Please sign in with an authorized account.')
    const role = user.role === 'owner' ? 'owner' : (user.jobRole || user.role)
    const supportedRoles = new Set(['owner', 'inventory_requester', 'purchasing_manager', 'warehouse_officer', 'accounts_payable'])
    if (!supportedRoles.has(role)) throw new Error('This account does not have procurement workspace access.')

    const products = ['owner', 'inventory_requester'].includes(role)
      ? this.db.prepare(`
        SELECT id,name,sku,stock,unit,stock_unit AS stockUnit,purchase_unit AS purchaseUnit,quantity_precision AS quantityPrecision,
          purchase_to_selling_quantity AS purchaseToSellingQuantity
        FROM products WHERE active=1 AND is_sample=0 ORDER BY name COLLATE NOCASE
      `).all().map((product) => ({ ...product, units: this.listProductUnits(product.id) }))
      : []
    const suppliers = ['owner', 'purchasing_manager'].includes(role) ? this.listSuppliers() : []

    let requestRows = []
    if (['owner', 'purchasing_manager'].includes(role)) {
      requestRows = this.db.prepare(`
        SELECT r.*,u.name AS requester_name
        FROM purchase_requests r JOIN users u ON u.id=r.requested_by
        ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.created_at DESC
      `).all()
    } else if (role === 'inventory_requester') {
      requestRows = this.db.prepare(`
        SELECT r.*,u.name AS requester_name
        FROM purchase_requests r JOIN users u ON u.id=r.requested_by
        WHERE r.requested_by=? ORDER BY r.created_at DESC
      `).all(userId)
    }
    const requestItems = this.db.prepare(`
      SELECT i.*,i.unit_code AS unitCode,i.unit_name AS unitName,
        i.conversion_factor AS conversionFactor,i.base_unit AS baseUnit,
        p.name AS product_name,p.sku,p.stock,p.unit AS stock_unit
      FROM purchase_request_items i JOIN products p ON p.id=i.product_id
      WHERE i.purchase_request_id=? ORDER BY p.name COLLATE NOCASE
    `)
    const requests = requestRows.map((request) => ({
      ...request,
      requesterName: request.requester_name,
      items: requestItems.all(request.id),
    }))

    let orderRows = []
    if (['owner', 'purchasing_manager', 'warehouse_officer', 'accounts_payable'].includes(role)) {
      const filter = role === 'warehouse_officer' ? "WHERE po.status IN ('submitted','partial')" : ''
      orderRows = this.db.prepare(`
        SELECT po.*,s.name AS supplier_name,r.request_number
        FROM purchase_orders po JOIN supermarket_suppliers s ON s.id=po.supplier_id
        LEFT JOIN purchase_requests r ON r.id=po.purchase_request_id
        ${filter}
        ORDER BY CASE po.status WHEN 'submitted' THEN 0 WHEN 'partial' THEN 1 ELSE 2 END,po.created_at DESC
      `).all()
    }
    const orderItems = this.db.prepare(`
      SELECT i.id,i.product_id AS productId,i.quantity,i.unit_cost_cents AS unitCostCents,
        i.received_quantity AS receivedQuantity,p.name AS productName,
        i.unit_code AS unitCode,i.unit_name AS unit,i.conversion_factor AS conversion,
        i.base_unit AS baseUnit
      FROM purchase_order_items i JOIN products p ON p.id=i.product_id
      WHERE i.purchase_order_id=? ORDER BY p.name COLLATE NOCASE
    `)
    const orders = orderRows.map((order) => ({
      ...order,
      supplierName: order.supplier_name,
      requestNumber: order.request_number || '',
      items: orderItems.all(order.id),
    }))

    const invoiceRows = ['owner', 'accounts_payable'].includes(role)
      ? this.db.prepare(`
        SELECT i.*,s.name AS supplier_name,po.order_number
        FROM supplier_invoices i
        JOIN supermarket_suppliers s ON s.id=i.supplier_id
        JOIN purchase_orders po ON po.id=i.purchase_order_id
        ORDER BY CASE i.status WHEN 'unpaid' THEN 0 WHEN 'partially_paid' THEN 1 ELSE 2 END,
          COALESCE(i.due_date,'9999-12-31'),i.created_at DESC
      `).all()
      : []

    const readyToInvoiceOrderIds = ['owner', 'accounts_payable'].includes(role)
      ? new Set(this.db.prepare(`
        SELECT po.id FROM purchase_orders po
        WHERE po.status='received' AND NOT EXISTS (
          SELECT 1 FROM supplier_invoices i WHERE i.purchase_order_id=po.id
        )
      `).all().map((row) => row.id))
      : new Set()
    const invoiceOrders = orders.filter((order) => readyToInvoiceOrderIds.has(order.id))
    const receipts = ['owner', 'warehouse_officer'].includes(role)
      ? this.db.prepare(`
        SELECT gr.id,gr.receipt_number AS receiptNumber,gr.purchase_order_id AS purchaseOrderId,
          gr.delivery_note AS deliveryNote,gr.created_at AS createdAt,u.name AS receivedBy
        FROM goods_receipts gr JOIN users u ON u.id=gr.received_by
        ORDER BY gr.created_at DESC LIMIT 100
      `).all()
      : []

    return {
      role,
      products,
      suppliers,
      requests,
      orders,
      invoiceOrders,
      invoices: invoiceRows.map((invoice) => ({
        ...invoice,
        supplierName: invoice.supplier_name,
        orderNumber: invoice.order_number,
        balanceCents: invoice.amount_cents - invoice.paid_cents,
      })),
      receipts,
    }
  }

  createPurchaseRequest(userId, input) {
    this.requireProcurementRole(userId, ['inventory_requester'])
    if (!input || typeof input !== 'object') throw new Error('Purchase request details are required.')
    const department = requireText(input.department, 'Requesting department', 80)
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Add at least one product to the request.')
    const items = input.items.map((item) => {
      if (!item || typeof item !== 'object') throw new Error('Purchase request item is invalid.')
      const product = this.db.prepare(`
        SELECT id,name,purchase_unit,stock_unit,unit,purchase_to_selling_quantity,quantity_precision
        FROM products WHERE id=? AND active=1 AND is_sample=0
      `).get(item.productId)
      if (!product) throw new Error('Choose an active product from the live catalogue.')
      const quantity = requireQuantity(item.quantity, 'Requested quantity', product.quantity_precision)
      const unitCode = typeof item.unit === 'string' && item.unit.trim()
        ? item.unit.trim().toLowerCase()
        : product.purchase_unit.toLowerCase()
      const configuredUnit = this.db.prepare(`
        SELECT unit_code,unit_name,conversion_to_base
        FROM product_units WHERE product_id=? AND unit_code=? AND active=1 AND is_purchase=1
      `).get(product.id, unitCode)
      if (!configuredUnit
        && unitCode !== product.purchase_unit.toLowerCase()
        && unitCode !== (product.stock_unit || product.unit).toLowerCase()) {
        throw new Error(`${unitCode} is not a configured purchase unit for ${product.name}.`)
      }
      return {
        product,
        quantity,
        unitCode,
        unitName: configuredUnit?.unit_name || unitCode,
        conversionFactor: configuredUnit?.conversion_to_base
          || (unitCode === product.purchase_unit.toLowerCase() ? product.purchase_to_selling_quantity : 1),
        baseUnit: product.stock_unit || product.unit,
      }
    })
    if (new Set(items.map((item) => item.product.id)).size !== items.length) {
      throw new Error('Each product can appear only once in a purchase request.')
    }
    const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : ''
    return this.transaction(() => {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const requestNumber = `PR-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
      this.db.prepare(`
        INSERT INTO purchase_requests (id,request_number,department,status,requested_by,notes,created_at,updated_at)
        VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
      `).run(id, requestNumber, department, userId, notes, now, now)
      const addItem = this.db.prepare(`
        INSERT INTO purchase_request_items
          (id,purchase_request_id,product_id,quantity,unit,created_at,unit_code,unit_name,conversion_factor,base_unit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const item of items) {
        addItem.run(
          crypto.randomUUID(), id, item.product.id, item.quantity, item.unitName, now,
          item.unitCode, item.unitName, item.conversionFactor, item.baseUnit,
        )
      }
      this.addAudit(userId, 'purchase_request.created', 'purchase_request', id, `Raised ${requestNumber} for ${items.length} product(s)`, null)
      return this.getPurchaseWorkflow(userId).requests.find((request) => request.id === id)
    })
  }

  createPurchaseOrder(userId, input) {
    this.requireProcurementRole(userId, ['purchasing_manager'])
    if (!input || typeof input !== 'object') throw new Error('Purchase order details are required.')
    const requestId = requireText(input.purchaseRequestId, 'Purchase request')
    const supplierId = requireText(input.supplierId, 'Supplier')
    if (!this.db.prepare('SELECT id FROM supermarket_suppliers WHERE id=?').get(supplierId)) {
      throw new Error('Supplier was not found.')
    }
    const request = this.db.prepare('SELECT * FROM purchase_requests WHERE id=?').get(requestId)
    if (!request || request.status !== 'pending') throw new Error('Only a pending purchase request can be ordered.')
    if (this.db.prepare('SELECT id FROM purchase_orders WHERE purchase_request_id=?').get(requestId)) {
      throw new Error('This request already has a purchase order.')
    }
    const requestedItems = this.db.prepare(`
      SELECT ri.product_id AS productId,ri.quantity,p.name AS productName,p.quantity_precision AS quantityPrecision,
        ri.unit_code AS unitCode,ri.unit_name AS unitName,ri.conversion_factor AS conversionFactor,ri.base_unit AS baseUnit
      FROM purchase_request_items ri JOIN products p ON p.id=ri.product_id
      WHERE ri.purchase_request_id=?
    `).all(requestId)
    if (!Array.isArray(input.items) || input.items.length !== requestedItems.length) {
      throw new Error('Enter a unit cost for every requested product.')
    }
    const costs = new Map()
    for (const item of input.items) {
      if (!item || typeof item.productId !== 'string' || costs.has(item.productId)) {
        throw new Error('Purchase order line details are invalid.')
      }
      costs.set(item.productId, requirePositiveInteger(item.unitCostCents, 'Unit cost'))
    }
    if (requestedItems.some((item) => !costs.has(item.productId)) || costs.size !== requestedItems.length) {
      throw new Error('Purchase order lines must exactly match the request.')
    }
    const expectedDate = typeof input.expectedDeliveryDate === 'string' && input.expectedDeliveryDate
      ? input.expectedDeliveryDate
      : null
    if (expectedDate && !/^\d{4}-\d{2}-\d{2}$/.test(expectedDate)) throw new Error('Expected delivery date must use YYYY-MM-DD format.')
    const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : ''
    const total = requestedItems.reduce((sum, item) => {
      const lineTotal = Math.round(costs.get(item.productId) * item.quantity)
      if (!Number.isSafeInteger(lineTotal) || sum + lineTotal > Number.MAX_SAFE_INTEGER) {
        throw new Error('Purchase order total is outside the supported range.')
      }
      return sum + lineTotal
    }, 0)
    return this.transaction(() => {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const orderNumber = `PO-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
      this.db.prepare(`
        INSERT INTO purchase_orders
          (id,supplier_id,order_number,status,order_date,expected_delivery_date,subtotal_cents,tax_cents,total_cents,
           created_by,notes,created_at,updated_at,purchase_request_id)
        VALUES (?, ?, ?, 'submitted', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      `).run(id, supplierId, orderNumber, now.slice(0, 10), expectedDate, total, total, userId, notes, now, now, requestId)
      const addItem = this.db.prepare(`
        INSERT INTO purchase_order_items
          (id,purchase_order_id,product_id,quantity,unit_cost_cents,tax_cents,received_quantity,created_at,
           unit_code,unit_name,conversion_factor,base_unit)
        VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)
      `)
      for (const item of requestedItems) {
        addItem.run(
          crypto.randomUUID(), id, item.productId, item.quantity, costs.get(item.productId), now,
          item.unitCode, item.unitName, item.conversionFactor, item.baseUnit,
        )
      }
      this.db.prepare("UPDATE purchase_requests SET status='ordered',updated_at=? WHERE id=? AND status='pending'")
        .run(now, requestId)
      if (this.db.prepare('SELECT changes() AS count').get().count !== 1) {
        throw new Error('Purchase request changed before the order was saved.')
      }
      this.addAudit(userId, 'purchase_order.created', 'purchase_order', id, `Created ${orderNumber} from ${request.request_number}`, null)
      return this.getPurchaseWorkflow(userId).orders.find((order) => order.id === id)
    })
  }

  receivePurchaseOrder(userId, input) {
    this.requireProcurementRole(userId, ['warehouse_officer'])
    if (!input || typeof input !== 'object') throw new Error('Goods receipt details are required.')
    const orderId = requireText(input.purchaseOrderId, 'Purchase order')
    const order = this.db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(orderId)
    if (!order || !['submitted', 'partial'].includes(order.status)) {
      throw new Error('Only an open purchase order can receive goods.')
    }
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Enter the quantities physically received.')
    const lines = input.items.map((inputLine) => {
      if (!inputLine || typeof inputLine !== 'object') throw new Error('Goods receipt line is invalid.')
      const purchaseOrderItemId = requireText(inputLine.purchaseOrderItemId, 'Purchase order line')
      const line = this.db.prepare(`
        SELECT oi.*,p.name AS productName,p.stock,p.quantity_precision AS quantityPrecision,
          oi.conversion_factor AS conversion,oi.unit_name AS purchaseUnit,oi.unit_name AS unitName,
          oi.base_unit AS baseUnit
        FROM purchase_order_items oi JOIN products p ON p.id=oi.product_id
        WHERE oi.id=? AND oi.purchase_order_id=?
      `).get(purchaseOrderItemId, orderId)
      if (!line) throw new Error('A received line does not belong to this purchase order.')
      const quantity = requireQuantity(inputLine.quantity, 'Received quantity', line.quantityPrecision)
      if (quantity > line.quantity - line.received_quantity) {
        throw new Error(`Received quantity for ${line.productName} exceeds the outstanding order quantity.`)
      }
      const conversion = Number(line.conversion)
      if (!Number.isFinite(conversion) || conversion <= 0) {
        throw new Error(`The saved stock-unit conversion for ${line.productName} is invalid.`)
      }
      const sellingUnitsReceived = quantity * conversion
      requireQuantity(sellingUnitsReceived, 'Received base quantity', line.quantityPrecision)
      return {
        ...line,
        quantity,
        sellingUnitsReceived,
        batchNumber: typeof inputLine.batchNumber === 'string' ? inputLine.batchNumber.trim().slice(0, 80) : '',
        expiryDate: typeof inputLine.expiryDate === 'string' ? inputLine.expiryDate.trim().slice(0, 20) : '',
      }
    })
    if (new Set(lines.map((line) => line.id)).size !== lines.length) throw new Error('Each purchase-order line can only appear once per receipt.')
    const deliveryNote = typeof input.deliveryNote === 'string' ? input.deliveryNote.trim().slice(0, 100) : ''
    return this.transaction(() => {
      const currentOrder = this.db.prepare('SELECT status FROM purchase_orders WHERE id=?').get(orderId)
      if (!currentOrder || !['submitted', 'partial'].includes(currentOrder.status)) {
        throw new Error('Purchase order was changed before receiving; no stock was updated.')
      }
      const now = new Date().toISOString()
      const receiptId = crypto.randomUUID()
      const receiptNumber = `GRN-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
      this.db.prepare(`
        INSERT INTO goods_receipts (id,receipt_number,purchase_order_id,delivery_note,received_by,created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(receiptId, receiptNumber, orderId, deliveryNote, userId, now)
      const addReceiptItem = this.db.prepare(`
        INSERT INTO goods_receipt_items
          (id,goods_receipt_id,purchase_order_item_id,quantity,selling_units_received,batch_number,expiry_date,
           unit_name,conversion_factor,base_quantity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const addMovement = this.db.prepare(`
        INSERT INTO stock_movements
          (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,reference_number,notes,
           unit_name,unit_quantity,conversion_factor)
        VALUES (?, ?, ?, ?, ?, ?, 'purchase', ?, ?, ?, ?, ?, ?, ?)
      `)
      const updateOrderLine = this.db.prepare(`
        UPDATE purchase_order_items SET received_quantity=received_quantity+?
        WHERE id=? AND received_quantity+?<=quantity
      `)
      for (const line of lines) {
        const updatedLine = updateOrderLine.run(line.quantity, line.id, line.quantity)
        if (updatedLine.changes !== 1) throw new Error(`The outstanding quantity for ${line.productName} changed; receipt was rolled back.`)
        const previousQuantity = line.stock
        const newQuantity = previousQuantity + line.sellingUnitsReceived
        const updatedProduct = this.db.prepare('UPDATE products SET stock=stock+?,purchase_price_cents=?,updated_at=? WHERE id=? AND stock=?')
          .run(line.sellingUnitsReceived, Math.round(line.unit_cost_cents / line.conversion), now, line.product_id, previousQuantity)
        if (updatedProduct.changes !== 1) throw new Error(`Stock changed for ${line.productName}; receipt was rolled back.`)
        addMovement.run(
          crypto.randomUUID(), line.product_id, userId, line.sellingUnitsReceived,
          `Goods receipt ${receiptNumber}`, now, previousQuantity, newQuantity,
          receiptNumber, deliveryNote || `Purchase order ${order.order_number}`,
          line.unitName, line.quantity, line.conversion,
        )
        addReceiptItem.run(
          crypto.randomUUID(), receiptId, line.id, line.quantity, line.sellingUnitsReceived,
          line.batchNumber || null, line.expiryDate || null, line.unitName, line.conversion,
          line.sellingUnitsReceived,
        )
        if (line.batchNumber) {
          this.db.prepare(`
            INSERT INTO supermarket_batches
              (id,product_id,batch_number,expiry_date,quantity,buying_price_cents,supplier_id,created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(product_id,batch_number) DO UPDATE SET
              quantity=quantity+excluded.quantity,
              expiry_date=COALESCE(excluded.expiry_date,supermarket_batches.expiry_date),
              buying_price_cents=excluded.buying_price_cents,
              supplier_id=excluded.supplier_id
          `).run(
            crypto.randomUUID(), line.product_id, line.batchNumber, line.expiryDate || null,
            line.sellingUnitsReceived, Math.round(line.unit_cost_cents / Number(line.conversion || 1)),
            order.supplier_id, now,
          )
        }
      }
      const stillOutstanding = this.db.prepare(`
        SELECT COUNT(*) AS count FROM purchase_order_items
        WHERE purchase_order_id=? AND received_quantity<quantity
      `).get(orderId).count
      const status = stillOutstanding === 0 ? 'received' : 'partial'
      this.db.prepare('UPDATE purchase_orders SET status=?,updated_at=? WHERE id=?').run(status, now, orderId)
      this.addAudit(userId, 'goods_receipt.recorded', 'goods_receipt', receiptId, `Received ${receiptNumber} against ${order.order_number}; ${lines.length} line(s)`, null)
      return {
        id: receiptId,
        receiptNumber,
        purchaseOrderId: orderId,
        status,
        items: lines.map((line) => ({ productId: line.product_id, productName: line.productName, quantity: line.quantity })),
      }
    })
  }

  recordSupplierInvoice(userId, input) {
    this.requireProcurementRole(userId, ['accounts_payable'])
    if (!input || typeof input !== 'object') throw new Error('Supplier invoice details are required.')
    const orderId = requireText(input.purchaseOrderId, 'Purchase order')
    const invoiceNumber = requireText(input.invoiceNumber, 'Supplier invoice number', 100)
    const amountCents = requirePositiveInteger(input.amountCents, 'Invoice amount')
    const invoiceDate = typeof input.invoiceDate === 'string' && input.invoiceDate ? input.invoiceDate : new Date().toISOString().slice(0, 10)
    const dueDate = typeof input.dueDate === 'string' && input.dueDate ? input.dueDate : null
    for (const [label, date] of [['Invoice date', invoiceDate], ['Due date', dueDate]]) {
      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) {
        throw new Error(`${label} must be a valid YYYY-MM-DD date.`)
      }
    }
    const order = this.db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(orderId)
    if (!order || order.status !== 'received') throw new Error('Record a supplier invoice only after the full purchase order has been received.')
    if (this.db.prepare(`
      SELECT id FROM supermarket_purchases WHERE supplier_id=? AND lower(trim(invoice_number))=lower(trim(?))
    `).get(order.supplier_id, invoiceNumber)) {
      throw new Error('This supplier invoice number has already been recorded.')
    }
    const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : ''
    return this.transaction(() => {
      const existing = this.db.prepare(`
        SELECT id FROM supplier_invoices WHERE supplier_id=? AND lower(trim(invoice_number))=lower(trim(?))
      `).get(order.supplier_id, invoiceNumber)
      if (existing) throw new Error('This supplier invoice number has already been recorded.')
      if (this.db.prepare('SELECT id FROM supplier_invoices WHERE purchase_order_id=?').get(orderId)) {
        throw new Error('An invoice has already been recorded for this purchase order.')
      }
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO supplier_invoices
          (id,supplier_id,purchase_order_id,invoice_number,invoice_date,due_date,amount_cents,paid_cents,status,notes,recorded_by,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'unpaid', ?, ?, ?, ?)
      `).run(id, order.supplier_id, orderId, invoiceNumber, invoiceDate, dueDate, amountCents, notes, userId, now, now)
      this.db.prepare('UPDATE supermarket_suppliers SET outstanding_balance_cents=outstanding_balance_cents+?,updated_at=? WHERE id=?')
        .run(amountCents, now, order.supplier_id)
      this.addAudit(userId, 'supplier_invoice.recorded', 'supplier_invoice', id, `Recorded invoice ${invoiceNumber} for ${amountCents} cents`, null)
      return this.db.prepare(`
        SELECT i.*,s.name AS supplierName,po.order_number AS orderNumber
        FROM supplier_invoices i JOIN supermarket_suppliers s ON s.id=i.supplier_id
        JOIN purchase_orders po ON po.id=i.purchase_order_id WHERE i.id=?
      `).get(id)
    })
  }

  recordSupplierInvoicePayment(userId, input) {
    this.requireProcurementRole(userId, ['accounts_payable'])
    if (!input || typeof input !== 'object') throw new Error('Supplier payment details are required.')
    const invoiceId = requireText(input.invoiceId, 'Supplier invoice')
    const amountCents = requirePositiveInteger(input.amountCents, 'Payment amount')
    const paymentMethod = input.paymentMethod || 'bank'
    if (!['cash', 'mpesa', 'bank', 'card'].includes(paymentMethod)) throw new Error('Choose a valid supplier payment method.')
    const reference = typeof input.reference === 'string' ? input.reference.trim().slice(0, 100) : ''
    const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 500) : ''
    return this.transaction(() => {
      const invoice = this.db.prepare('SELECT * FROM supplier_invoices WHERE id=?').get(invoiceId)
      if (!invoice) throw new Error('Supplier invoice was not found.')
      const outstanding = invoice.amount_cents - invoice.paid_cents
      if (amountCents > outstanding) throw new Error('Payment cannot exceed the outstanding invoice balance.')
      const now = new Date().toISOString()
      const paymentId = crypto.randomUUID()
      this.db.prepare(`
        INSERT INTO supplier_invoice_payments
          (id,invoice_id,amount_cents,payment_method,reference,notes,recorded_by,created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(paymentId, invoiceId, amountCents, paymentMethod, reference || null, notes, userId, now)
      const paidCents = invoice.paid_cents + amountCents
      const status = paidCents === invoice.amount_cents ? 'paid' : 'partially_paid'
      this.db.prepare('UPDATE supplier_invoices SET paid_cents=?,status=?,updated_at=? WHERE id=?')
        .run(paidCents, status, now, invoiceId)
      const supplierBalance = this.db.prepare('SELECT outstanding_balance_cents FROM supermarket_suppliers WHERE id=?').get(invoice.supplier_id)
      if (!supplierBalance || supplierBalance.outstanding_balance_cents < amountCents) {
        throw new Error('Supplier balance is inconsistent with this invoice; payment was not recorded.')
      }
      this.db.prepare('UPDATE supermarket_suppliers SET outstanding_balance_cents=outstanding_balance_cents-?,updated_at=? WHERE id=?')
        .run(amountCents, now, invoice.supplier_id)
      this.addAudit(userId, 'supplier_invoice.payment_recorded', 'supplier_invoice', invoiceId, `Paid ${amountCents} cents by ${paymentMethod}${reference ? ` (${reference})` : ''}`, null)
      return {
        id: paymentId,
        invoiceId,
        amountCents,
        paidCents,
        balanceCents: invoice.amount_cents - paidCents,
        status,
      }
    })
  }

  createSmartPurchaseDraft(userId, input) {
    if (!input || typeof input !== 'object') throw new Error('Receipt image data is required.')
    const { fileName, mimeType, imageData } = input
    const allowedTypes = new Set(['image/jpeg', 'image/png', 'application/pdf'])
    if (!allowedTypes.has(mimeType)) throw new Error('Choose a JPG, PNG or PDF receipt.')
    if (!(Buffer.isBuffer(imageData) || imageData instanceof Uint8Array)) throw new Error('Receipt image data is invalid.')
    const image = Buffer.from(imageData)
    if (image.length === 0 || image.length > 20 * 1024 * 1024) throw new Error('Receipt files must be smaller than 20 MB.')
    const validSignature = mimeType === 'image/jpeg'
      ? image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff
      : mimeType === 'image/png'
        ? image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : image.subarray(0, 5).toString('ascii') === '%PDF-'
    if (!validSignature) throw new Error('The receipt file contents do not match its file type.')
    const sourceSha256 = crypto.createHash('sha256').update(image).digest('hex')
    const existing = this.db.prepare('SELECT id FROM smart_purchase_receipts WHERE source_sha256=?').get(sourceSha256)
    if (existing) return this.getSmartPurchaseDraft(userId, existing.id)
    const safeFileName = path.basename(String(fileName || 'receipt')).replace(/[\u0000-\u001f]/g, '').slice(0, 180) || 'receipt'
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO smart_purchase_receipts
          (id,source_sha256,file_name,mime_type,image_data,created_by,status,ocr_status,extracted_data,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', 'pending', '{}', ?, ?)
      `).run(id, sourceSha256, safeFileName, mimeType, image, userId, now, now)
      this.addAudit(userId, 'purchase_receipt.capture', 'smart_purchase_receipt', id, `Captured ${safeFileName} (${image.length} bytes)`, null)
    })
    return this.getSmartPurchaseDraft(userId, id)
  }

  listSmartPurchaseDrafts(userId) {
    return this.db.prepare(`
      SELECT id,file_name AS fileName,mime_type AS mimeType,status,ocr_status AS ocrStatus,
        purchase_id AS purchaseId,created_at AS createdAt,updated_at AS updatedAt,posted_at AS postedAt,
        json_extract(extracted_data,'$.supplierName') AS supplierName,
        json_extract(extracted_data,'$.invoiceNumber') AS invoiceNumber,
        json_extract(extracted_data,'$.receiptTotalCents') AS receiptTotalCents
      FROM smart_purchase_receipts WHERE created_by=?
      ORDER BY created_at DESC LIMIT 200
    `).all(userId)
  }

  getSmartPurchaseDraft(userId, receiptId, includeImage = false) {
    if (typeof receiptId !== 'string' || !receiptId) throw new Error('Receipt draft was not found.')
    const row = this.db.prepare(`
      SELECT id,file_name AS fileName,mime_type AS mimeType,status,ocr_status AS ocrStatus,
        purchase_id AS purchaseId,created_at AS createdAt,updated_at AS updatedAt,posted_at AS postedAt,
        extracted_data AS extractedData${includeImage ? ',image_data AS imageData' : ''}
      FROM smart_purchase_receipts WHERE id=? AND created_by=?
    `).get(receiptId, userId)
    if (!row) throw new Error('Receipt draft was not found.')
    let extractedData
    try {
      extractedData = JSON.parse(row.extractedData)
    } catch (error) {
      throw new Error(`Receipt draft data is invalid: ${error instanceof Error ? error.message : String(error)}`)
    }
    delete row.extractedData
    return { ...row, extractedData }
  }

  saveSmartPurchaseExtraction(userId, receiptId, extractedData, ocrStatus = 'ready') {
    if (!['ready', 'failed'].includes(ocrStatus)) throw new Error('OCR result status is invalid.')
    if (!extractedData || typeof extractedData !== 'object' || Array.isArray(extractedData)) {
      throw new Error('Receipt extraction data is invalid.')
    }
    const serialized = JSON.stringify(extractedData)
    if (Buffer.byteLength(serialized, 'utf8') > 2 * 1024 * 1024) throw new Error('Receipt extraction data is too large.')
    return this.transaction(() => {
      const current = this.db.prepare('SELECT status FROM smart_purchase_receipts WHERE id=? AND created_by=?').get(receiptId, userId)
      if (!current) throw new Error('Receipt draft was not found.')
      if (current.status !== 'draft') throw new Error('A posted receipt cannot be changed.')
      this.db.prepare(`
        UPDATE smart_purchase_receipts SET extracted_data=?,ocr_status=?,updated_at=? WHERE id=? AND created_by=?
      `).run(serialized, ocrStatus, new Date().toISOString(), receiptId, userId)
      this.addAudit(userId, 'purchase_receipt.ocr_saved', 'smart_purchase_receipt', receiptId, `OCR result saved with status ${ocrStatus}`, null)
      return this.getSmartPurchaseDraft(userId, receiptId)
    })
  }

  receivePurchase(input, userId) {
    if (!input || typeof input !== 'object') throw new Error('Purchase details are required.')
    const supplierId = requireText(input.supplierId, 'Supplier')
    const supplier = this.db.prepare('SELECT id FROM supermarket_suppliers WHERE id = ?').get(supplierId)
    if (!supplier) throw new Error('Supplier was not found.')
    const invoiceNumber = requireText(input.invoiceNumber, 'Invoice number', 100)
    const smartReceiptId = typeof input.smartPurchaseDraftId === 'string' && input.smartPurchaseDraftId
      ? requireText(input.smartPurchaseDraftId, 'Receipt draft', 80)
      : null
    const reference = typeof input.reference === 'string' && input.reference.trim()
      ? input.reference.trim().slice(0, 100)
      : `GRN-${crypto.randomUUID()}`
    const existing = this.db.prepare('SELECT id FROM supermarket_purchases WHERE purchase_reference = ?').get(reference)
    if (existing) {
      if (smartReceiptId) {
        const draft = this.db.prepare('SELECT status,purchase_id FROM smart_purchase_receipts WHERE id=? AND created_by=?').get(smartReceiptId, userId)
        if (draft && draft.status === 'posted' && draft.purchase_id === existing.id) {
          return {
            ...this.db.prepare(`
              SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
              JOIN supermarket_suppliers s ON s.id=p.supplier_id WHERE p.id=?
            `).get(existing.id),
            alreadyRecorded: true,
          }
        }
        throw new Error('This purchase reference has already been used by another purchase.')
      } else {
        return {
          ...this.db.prepare(`
        SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
        JOIN supermarket_suppliers s ON s.id = p.supplier_id WHERE p.id = ?
        `).get(existing.id),
          alreadyRecorded: true,
        }
      }
    }
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Add at least one product to the purchase.')

    return this.transaction(() => {
      const currentReference = this.db.prepare('SELECT id FROM supermarket_purchases WHERE purchase_reference=?').get(reference)
      if (currentReference) {
        if (smartReceiptId) {
          const draft = this.db.prepare('SELECT status,purchase_id FROM smart_purchase_receipts WHERE id=? AND created_by=?').get(smartReceiptId, userId)
          if (draft && draft.status === 'posted' && draft.purchase_id === currentReference.id) {
            return {
              ...this.db.prepare(`
                SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
                JOIN supermarket_suppliers s ON s.id=p.supplier_id WHERE p.id=?
              `).get(currentReference.id),
              alreadyRecorded: true,
            }
          }
          throw new Error('This purchase reference has already been used by another purchase.')
        } else {
          return {
            ...this.db.prepare(`
              SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
              JOIN supermarket_suppliers s ON s.id=p.supplier_id WHERE p.id=?
            `).get(currentReference.id),
            alreadyRecorded: true,
          }
        }
      }
      const smartDraft = smartReceiptId
        ? this.db.prepare('SELECT * FROM smart_purchase_receipts WHERE id=? AND created_by=?').get(smartReceiptId, userId)
        : null
      if (smartReceiptId && (!smartDraft || smartDraft.status !== 'draft' || smartDraft.ocr_status !== 'ready')) {
        throw new Error('Only a saved, reviewed receipt draft can be posted.')
      }
      if (smartReceiptId) {
        const duplicateInvoice = this.db.prepare(`
          SELECT id FROM supermarket_purchases
          WHERE supplier_id=? AND lower(trim(invoice_number))=lower(trim(?))
          LIMIT 1
        `).get(supplierId, invoiceNumber)
        if (duplicateInvoice) throw new Error('This supplier invoice number has already been recorded.')
      }
      const purchaseId = crypto.randomUUID()
      let total = 0
      const preparedItems = []
      const quantitiesByProduct = new Map()
      for (const item of input.items) {
        if (!item || typeof item !== 'object') throw new Error('Invalid product in purchase.')
        const buyingPrice = requirePositiveInteger(item.buyingPriceCents, 'Buying price', true)
        let product = typeof item.productId === 'string' ? this.getProduct(item.productId) : null
        if (!product && item.newProduct && typeof item.newProduct === 'object') {
          const details = item.newProduct
          const name = requireText(details.name, 'New product name')
          if (this.db.prepare('SELECT id FROM products WHERE lower(trim(name))=lower(trim(?)) LIMIT 1').get(name)) {
            throw new Error(`A product named "${name}" already exists. Match the existing product instead of creating a duplicate.`)
          }
          const barcode = typeof details.barcode === 'string' && details.barcode.trim() ? requireText(details.barcode, 'Barcode', 80) : null
          const sku = typeof details.sku === 'string' && details.sku.trim() ? requireText(details.sku, 'SKU', 80) : null
          const category = typeof details.category === 'string' ? details.category.trim().slice(0, 80) : ''
          const department = typeof details.department === 'string' ? details.department.trim().slice(0, 80) : ''
          const selling = requirePositiveInteger(details.sellingPriceCents, 'New product selling price')
          const purchaseUnit = requireText(details.purchaseUnit || 'each', 'Purchase unit', 30)
          const sellingUnit = requireText(details.sellingUnit || 'each', 'Selling unit', 30)
          const purchaseToSellingQuantity = requireQuantity(details.purchaseToSellingQuantity ?? 1, 'Purchase conversion')
          const taxRate = requirePositiveInteger(details.vatRateBasisPoints ?? 0, 'VAT rate', true)
          if (taxRate > 10000) throw new Error('VAT rate must be between 0 and 100 percent.')
          if (details.taxInclusive !== undefined && typeof details.taxInclusive !== 'boolean') throw new Error('Tax inclusive must be true or false.')
          if (!category && !department) throw new Error(`Assign a category or department to ${name} before receiving it.`)
          if (barcode && this.db.prepare('SELECT id FROM products WHERE barcode=? OR alternative_barcode=?').get(barcode, barcode)) {
            throw new Error(`Barcode ${barcode} is already assigned to a product.`)
          }
          if (sku && this.db.prepare('SELECT id FROM products WHERE sku=?').get(sku)) {
            throw new Error(`SKU ${sku} is already assigned to a product.`)
          }
          const productId = crypto.randomUUID()
          const createdAt = new Date().toISOString()
          this.db.prepare(`
            INSERT INTO products
              (id,name,barcode,sku,category,department,purchase_price_cents,selling_price_cents,
               wholesale_price_cents,retail_price_cents,stock,minimum_stock,unit,stock_unit,purchase_unit,
               selling_unit,purchase_to_selling_quantity,tax_category,vat_rate_basis_points,tax_inclusive,
               created_by,is_sample,created_at,updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
          `).run(
            productId, name, barcode, sku, category, department, buyingPrice, selling,
            selling, selling, sellingUnit, sellingUnit, purchaseUnit, sellingUnit, purchaseToSellingQuantity,
            typeof details.taxCategory === 'string' ? details.taxCategory.trim().slice(0, 80) : '',
            taxRate, details.taxInclusive === false ? 0 : 1, userId, createdAt, createdAt,
          )
          const purchaseUnitCode = purchaseUnit.trim().toLowerCase()
          const sellingUnitCode = sellingUnit.trim().toLowerCase()
          const productUnits = Array.isArray(details.units) ? [...details.units] : []
          if (purchaseUnitCode !== sellingUnitCode
            && !productUnits.some((unit) => unit?.unitCode?.trim().toLowerCase() === purchaseUnitCode)) {
            productUnits.push({
              unitCode: purchaseUnitCode,
              unitName: purchaseUnit,
              unitType: 'packaging',
              conversionToBase: purchaseToSellingQuantity,
              isPurchase: true,
              isSelling: false,
              purchasePriceCents: buyingPrice,
              sellingPriceCents: 0,
            })
          }
          this.syncProductUnits(productId, {
            ...details,
            baseUnitType: details.baseUnitType || 'custom',
            sellingPriceCents: selling,
            units: productUnits,
          }, sellingUnitCode)
          this.addAudit(userId, 'purchase.create_product', 'product', productId, `Created ${name} from supplier invoice`, null)
          product = this.getProduct(productId)
        }
        if (!product) throw new Error('A product in the purchase was not found or new-product details are incomplete.')
        const quantity = requireQuantity(item.quantity, 'Received quantity', product.quantityPrecision)
        let conversion
        let conversionFactor
        let purchaseUnitName = ''
        const purchaseUnit = typeof item.purchaseUnit === 'string' ? item.purchaseUnit.trim().toLowerCase() : ''
        if (purchaseUnit) {
          const unitRow = this.db.prepare(`
            SELECT conversion_to_base,unit_name FROM product_units
            WHERE product_id=? AND unit_code=? AND active=1 AND is_purchase=1
          `).get(product.id, purchaseUnit)
          if (unitRow) {
            conversionFactor = unitRow.conversion_to_base
            purchaseUnitName = unitRow.unit_name
          }
          if (!conversionFactor
            && purchaseUnit !== product.purchaseUnit.toLowerCase()
            && purchaseUnit !== product.stockUnit.toLowerCase()) {
            throw new Error(`${purchaseUnit} is not a configured purchase unit for ${product.name}.`)
          }
        }
        if (!conversionFactor) {
          conversionFactor = item.sellingUnitsReceived !== undefined
            ? requireQuantity(item.sellingUnitsReceived, 'Received conversion', product.quantityPrecision) / quantity
            : product.purchaseToSellingQuantity
        }
        if (!Number.isFinite(conversionFactor) || conversionFactor <= 0) {
          throw new Error(`A valid conversion is required for ${product.name}.`)
        }
        conversion = item.sellingUnitsReceived !== undefined
          ? requireQuantity(item.sellingUnitsReceived, 'Received base quantity', product.quantityPrecision)
          : requireQuantity(quantity * conversionFactor, 'Received base quantity', product.quantityPrecision)
        const costPerSellingUnit = Math.round(buyingPrice / conversionFactor)
        const previousQuantity = quantitiesByProduct.has(product.id)
          ? quantitiesByProduct.get(product.id)
          : product.stock
        const newQuantity = previousQuantity + conversion
        requireQuantity(newQuantity, 'Received stock', product.quantityPrecision, true)
        quantitiesByProduct.set(product.id, newQuantity)
        const lineTotal = Math.round(buyingPrice * quantity)
        if (!Number.isSafeInteger(lineTotal) || total + lineTotal > Number.MAX_SAFE_INTEGER) {
          throw new Error('Purchase total is outside the supported range.')
        }
        total += lineTotal
        preparedItems.push({ product, quantity, buyingPrice, costPerSellingUnit, lineTotal, conversion, conversionFactor, previousQuantity, newQuantity,
          batchNumber: typeof item.batchNumber === 'string' ? item.batchNumber.trim().slice(0, 80) : '',
          expiryDate: typeof item.expiryDate === 'string' ? item.expiryDate.trim().slice(0, 20) : '',
          purchaseUnit: typeof item.purchaseUnit === 'string' ? item.purchaseUnit.trim().slice(0, 30) : product.purchaseUnit,
          purchaseUnitName: purchaseUnitName || product.units.find((unit) => unit.unitCode === (item.purchaseUnit || product.purchaseUnit))?.unitName || product.purchaseUnit,
        })
      }
      const itemSubtotal = total
      const taxCents = requirePositiveInteger(input.taxCents ?? 0, 'Purchase tax', true)
      const discountCents = requirePositiveInteger(input.discountCents ?? 0, 'Purchase discount', true)
      total = itemSubtotal + taxCents - discountCents
      if (!Number.isSafeInteger(total) || total < 0) throw new Error('Purchase tax and discount produce an invalid total.')
      const receiptTotalCents = input.receiptTotalCents === undefined || input.receiptTotalCents === null
        ? null
        : requirePositiveInteger(input.receiptTotalCents, 'Receipt total', true)
      if (smartReceiptId && (receiptTotalCents === null || Math.abs(receiptTotalCents - total) > 1)) {
        throw new Error('Receipt total must match line totals plus tax less discounts before posting.')
      }
      const paid = requirePositiveInteger(input.paidCents, 'Paid amount', true)
      if (paid > total) throw new Error('Amount paid cannot exceed the purchase total.')
      const purchaseDate = typeof input.purchaseDate === 'string' && input.purchaseDate ? input.purchaseDate : new Date().toISOString()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO supermarket_purchases
          (id,supplier_id,invoice_number,purchase_reference,purchase_date,total_cents,paid_cents,status,recorded_by,notes,created_at,
           tax_cents,discount_cents,receipt_total_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        purchaseId, supplierId, invoiceNumber, reference, purchaseDate, total, paid,
        paid === total ? 'paid' : 'partially_paid', userId,
        typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : '', now,
        taxCents, discountCents, receiptTotalCents,
      )
      const addItem = this.db.prepare(`
        INSERT INTO supermarket_purchase_items
          (id,purchase_id,product_id,quantity,buying_price_cents,total_cents,batch_number,expiry_date,purchase_unit,selling_units_received,
           purchase_conversion_factor,base_unit,unit_quantity,purchase_unit_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const addMovement = this.db.prepare(`
        INSERT INTO stock_movements
          (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,reference_number,notes,
           unit_name,unit_quantity,conversion_factor)
        VALUES (?, ?, ?, ?, ?, ?, 'purchase', ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const item of preparedItems) {
        addItem.run(
          crypto.randomUUID(), purchaseId, item.product.id, item.quantity, item.buyingPrice,
          item.lineTotal, item.batchNumber, item.expiryDate, item.purchaseUnit, item.conversion,
          item.conversionFactor, item.product.stockUnit || item.product.unit, item.quantity, item.purchaseUnitName,
        )
        const receivedQuantity = item.conversion
        this.db.prepare('UPDATE products SET stock = stock + ?, purchase_price_cents = ?, updated_at = ? WHERE id = ?')
          .run(receivedQuantity, item.costPerSellingUnit, now, item.product.id)
        addMovement.run(
          crypto.randomUUID(), item.product.id, userId, receivedQuantity,
          `Purchase ${invoiceNumber}`, now, item.previousQuantity, item.newQuantity,
          reference, item.batchNumber ? `Batch ${item.batchNumber}` : 'Goods received',
          item.purchaseUnit, item.quantity, item.conversionFactor,
        )
        if (item.batchNumber) {
          const batchId = crypto.randomUUID()
          this.db.prepare(`
            INSERT INTO supermarket_batches
              (id,product_id,batch_number,expiry_date,quantity,buying_price_cents,supplier_id,created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(product_id,batch_number) DO UPDATE SET
              quantity=quantity+excluded.quantity,
              expiry_date=COALESCE(excluded.expiry_date, supermarket_batches.expiry_date),
              buying_price_cents=excluded.buying_price_cents,
              supplier_id=excluded.supplier_id
          `).run(batchId, item.product.id, item.batchNumber, item.expiryDate || null, receivedQuantity, item.costPerSellingUnit, supplierId, now)
        }
      }
      this.db.prepare(`
        UPDATE supermarket_suppliers SET outstanding_balance_cents = outstanding_balance_cents + ?, updated_at = ? WHERE id = ?
      `).run(total - paid, now, supplierId)
      const purchase = this.db.prepare(`
        SELECT p.*, s.name AS supplierName FROM supermarket_purchases p
        JOIN supermarket_suppliers s ON s.id = p.supplier_id WHERE p.id = ?
      `).get(purchaseId)
      if (smartReceiptId) {
        this.db.prepare(`
          UPDATE smart_purchase_receipts
          SET status='posted',purchase_id=?,updated_at=?,posted_at=?
          WHERE id=? AND created_by=? AND status='draft'
        `).run(purchaseId, now, now, smartReceiptId, userId)
        if (this.db.prepare('SELECT changes() AS count').get().count !== 1) {
          throw new Error('Receipt draft changed before posting; stock updates were rolled back.')
        }
        this.addAudit(userId, 'purchase_receipt.posted', 'smart_purchase_receipt', smartReceiptId, `Posted purchase ${invoiceNumber} as ${purchaseId}`, null)
        this.queueSync('purchase', purchaseId, 'create', {
          purchaseId,
          supplierId,
          invoiceNumber,
          purchaseReference: reference,
          totalCents: total,
          paidCents: paid,
          purchaseDate,
        }, `smart-purchase:${purchaseId}`)
      }
      return purchase
    })
  }

  listStockMovements(limit = 500) {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 5000 ? limit : 500
    return this.db.prepare(`
      SELECT m.id, m.product_id AS productId, p.name AS productName,
             u.name AS userName, m.delta, m.reason,
             m.created_at AS createdAt, m.movement_type AS movementType,
             m.previous_quantity AS previousQuantity, m.new_quantity AS newQuantity,
             m.reference_number AS referenceNumber, m.notes,
             m.unit_name AS unitName,m.unit_quantity AS unitQuantity,m.conversion_factor AS conversionFactor
      FROM stock_movements m
      JOIN products p ON p.id = m.product_id
      JOIN users u ON u.id = m.user_id
      ORDER BY m.created_at DESC LIMIT ?
    `).all(safeLimit)
  }

  listBatches() {
    const today = new Date().toISOString().slice(0, 10)
    return this.db.prepare(`
      SELECT b.id, b.product_id AS productId, p.name AS productName, p.stock AS productStock,
             b.batch_number AS batchNumber, b.manufacturing_date AS manufacturingDate,
             b.expiry_date AS expiryDate, b.quantity, b.buying_price_cents AS buyingPriceCents,
             s.name AS supplierName,
             CASE
               WHEN b.expiry_date IS NULL OR b.expiry_date = '' THEN 'not_applicable'
               WHEN date(b.expiry_date) < date(?) THEN 'expired'
               WHEN date(b.expiry_date) <= date(?, '+7 days') THEN '7_days'
               WHEN date(b.expiry_date) <= date(?, '+30 days') THEN '30_days'
               WHEN date(b.expiry_date) <= date(?, '+60 days') THEN '60_days'
               ELSE 'valid'
             END AS expiryStatus
      FROM supermarket_batches b
      JOIN products p ON p.id = b.product_id
      LEFT JOIN supermarket_suppliers s ON s.id = b.supplier_id
      ORDER BY CASE WHEN b.expiry_date IS NULL OR b.expiry_date = '' THEN 1 ELSE 0 END,
               b.expiry_date ASC
    `).all(today, today, today, today)
  }

  writeOffExpiredBatch(userId, batchId, reason) {
    const note = requireText(reason, 'Write-off reason', 300)
    if (typeof batchId !== 'string' || !batchId.trim()) throw new Error('Choose an expired batch.')
    return this.transaction(() => {
      const batch = this.db.prepare(`
        SELECT b.id,b.product_id AS productId,b.batch_number AS batchNumber,b.expiry_date AS expiryDate,
          b.quantity,p.name AS productName,p.stock,p.quantity_precision AS quantityPrecision,
          p.selling_unit AS sellingUnit,p.stock_unit AS stockUnit,p.unit
        FROM supermarket_batches b JOIN products p ON p.id=b.product_id WHERE b.id=?
      `).get(batchId)
      if (!batch) throw new Error('Batch was not found.')
      const today = new Date().toISOString().slice(0, 10)
      if (!batch.expiryDate || batch.expiryDate >= today) throw new Error('Only batches that have passed their expiry date can be written off.')
      if (!Number.isSafeInteger(batch.quantity) || batch.quantity <= 0) throw new Error('This batch has no remaining stock to write off.')
      if (batch.quantity > batch.stock) throw new Error('Batch quantity exceeds product stock. Reconcile inventory before writing off this batch.')
      const nextStock = batch.stock - batch.quantity
      requireQuantity(nextStock, 'Updated stock', batch.quantityPrecision, true)
      const now = new Date().toISOString()
      this.db.prepare('UPDATE supermarket_batches SET quantity=0 WHERE id=?').run(batch.id)
      this.db.prepare('UPDATE products SET stock=?,updated_at=? WHERE id=?').run(nextStock, now, batch.productId)
      this.db.prepare(`
        INSERT INTO stock_movements
          (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,reference_number,notes,
           unit_name,unit_quantity,conversion_factor)
        VALUES (?, ?, ?, ?, ?, ?, 'adjustment', ?, ?, ?, ?, ?, ?, 1)
      `).run(
        crypto.randomUUID(), batch.productId, userId, -batch.quantity,
        `Expired batch write-off · ${batch.batchNumber}`, now,
        batch.stock, nextStock, batch.batchNumber, note,
        batch.stockUnit || batch.unit, -batch.quantity,
      )
      this.addAudit(userId, 'inventory.expired_batch_written_off', 'batch', batch.id, `Wrote off ${batch.quantity} ${batch.sellingUnit || batch.unit} from ${batch.productName}`, note)
      return {
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        productId: batch.productId,
        productName: batch.productName,
        quantity: batch.quantity,
        unit: batch.sellingUnit || batch.unit,
        newProductStock: nextStock,
      }
    })
  }

  getSmallItemDashboard(startDate = null, endDate = null) {
    const start = typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? startDate : new Date().toISOString().slice(0, 10)
    const end = typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? endDate : start
    if (end < start) throw new Error('End date cannot be before start date.')
    const summary = this.db.prepare(`
      SELECT
        COUNT(*) AS productCount,
        COALESCE(SUM(stock),0) AS unitsInStock,
        COALESCE(SUM(CASE WHEN stock > 0 AND stock <= minimum_stock THEN 1 ELSE 0 END),0) AS lowStockProducts,
        COALESCE(SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END),0) AS outOfStockProducts,
        COALESCE(SUM(damaged_stock),0) AS damagedUnits,
        COALESCE(SUM(CASE WHEN expiry_date IS NOT NULL AND date(expiry_date) < date('now') THEN 1 ELSE 0 END),0) AS expiredProducts
      FROM products
      WHERE active=1 AND is_small_item=1
    `).get()
    const sales = this.db.prepare(`
      SELECT
        COALESCE(SUM(si.quantity),0) AS unitsSold,
        COALESCE(SUM(si.line_total_cents),0) AS revenueCents,
        COALESCE(SUM(si.quantity * si.unit_cost_cents),0) AS costCents,
        COALESCE(SUM(si.quantity * si.unit_cost_cents),0) AS returnsCostCents
      FROM sale_items si
      JOIN sales s ON s.id=si.sale_id
      JOIN products p ON p.id=si.product_id
      WHERE p.is_small_item=1
        AND date(s.created_at) BETWEEN date(?) AND date(?)
    `).get(start, end)
    const refunded = this.db.prepare(`
      SELECT
        COALESCE(SUM(ri.quantity),0) AS refundedUnits,
        COALESCE(SUM(ri.amount_cents),0) AS refundedCents,
        COALESCE(SUM(ri.quantity * si.unit_cost_cents),0) AS refundedCostCents
      FROM refund_items ri
      JOIN sale_items si ON si.id=ri.sale_item_id
      JOIN sales s ON s.id=si.sale_id
      JOIN products p ON p.id=si.product_id
      WHERE p.is_small_item=1 AND date(s.created_at) BETWEEN date(?) AND date(?)
    `).get(start, end)
    const fastest = this.db.prepare(`
      SELECT p.id,p.name,p.category,COALESCE(SUM(si.quantity),0) AS unitsSold,
             COALESCE(SUM(si.line_total_cents),0) AS revenueCents
      FROM sale_items si JOIN sales s ON s.id=si.sale_id JOIN products p ON p.id=si.product_id
      WHERE p.is_small_item=1
        AND date(s.created_at) BETWEEN date(?) AND date(?)
      GROUP BY p.id,p.name,p.category
      ORDER BY unitsSold DESC,p.name COLLATE NOCASE LIMIT 10
    `).all(start, end)
    const slowest = this.db.prepare(`
      SELECT p.id,p.name,p.category,p.stock,
             COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s ON s.id=si.sale_id
              WHERE si.product_id=p.id
              AND date(s.created_at) BETWEEN date(?) AND date(?)),0) AS unitsSold
      FROM products p
      WHERE p.active=1 AND p.is_small_item=1
      ORDER BY unitsSold ASC,p.stock DESC,p.name COLLATE NOCASE LIMIT 10
    `).all(start, end)
    const unitsSold = Number(sales.unitsSold || 0) - Number(refunded.refundedUnits || 0)
    const revenueCents = Number(sales.revenueCents || 0) - Number(refunded.refundedCents || 0)
    const costCents = Number(sales.costCents || 0) - Number(refunded.refundedCostCents || 0)
    return {
      startDate: start,
      endDate: end,
      productCount: Number(summary.productCount || 0),
      unitsInStock: Number(summary.unitsInStock || 0),
      unitsSold,
      revenueCents,
      grossProfitCents: revenueCents - costCents,
      lowStockProducts: Number(summary.lowStockProducts || 0),
      outOfStockProducts: Number(summary.outOfStockProducts || 0),
      damagedUnits: Number(summary.damagedUnits || 0),
      expiredProducts: Number(summary.expiredProducts || 0),
      fastestSelling: fastest,
      slowestMoving: slowest,
    }
  }

  createStockCount(userId, input) {
    const reason = typeof input?.reason === 'string' ? input.reason.trim().slice(0, 500) : ''
    if (!reason) throw new Error('A stock-count reason is required.')
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Enter at least one physical count.')
    return this.transaction(() => {
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const countNumber = `SC-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
      this.db.prepare(`
        INSERT INTO stock_counts (id,count_number,status,reason,counted_by,created_at)
        VALUES (?, ?, 'pending_approval', ?, ?, ?)
      `).run(id, countNumber, reason, userId, now)
      const addItem = this.db.prepare(`
        INSERT INTO stock_count_items
          (id,stock_count_id,product_id,expected_quantity,counted_quantity,variance,unit_cost_cents,variance_value_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const seen = new Set()
      for (const line of input.items) {
        const productId = requireText(line?.productId, 'Product')
        if (seen.has(productId)) throw new Error('Each product can appear only once in a stock count.')
        seen.add(productId)
        const product = this.getProduct(productId)
        if (!product) throw new Error('One of the counted products was not found.')
        const counted = requireQuantity(line.countedQuantity, 'Physical count', product.quantityPrecision, true)
        const variance = Number((counted - product.stock).toFixed(product.quantityPrecision === 3 ? 3 : 0))
        const unitCostCents = product.purchasePriceCents
        const varianceValueCents = Math.round(variance * unitCostCents)
        addItem.run(crypto.randomUUID(), id, productId, product.stock, counted, variance, unitCostCents, varianceValueCents)
      }
      this.addAudit(userId, 'stock_count.created', 'stock_count', id, `Created ${countNumber} for ${seen.size} product(s)`, reason)
      return this.getStockCount(id)
    })
  }

  getStockCount(id) {
    const count = this.db.prepare(`SELECT sc.*,u.name AS countedByName,a.name AS approvedByName FROM stock_counts sc JOIN users u ON u.id=sc.counted_by LEFT JOIN users a ON a.id=sc.approved_by WHERE sc.id=?`).get(id)
    if (!count) return null
    const items = this.db.prepare(`SELECT sci.*,p.name AS productName,p.category,p.selling_unit AS sellingUnit FROM stock_count_items sci JOIN products p ON p.id=sci.product_id WHERE sci.stock_count_id=? ORDER BY p.name`).all(id)
      .map((item) => ({
        id: item.id,
        productId: item.product_id,
        productName: item.productName,
        category: item.category,
        sellingUnit: item.sellingUnit,
        expectedQuantity: item.expected_quantity,
        countedQuantity: item.counted_quantity,
        variance: item.variance,
        unitCostCents: item.unit_cost_cents,
        varianceValueCents: item.variance_value_cents,
      }))
    return { id: count.id, countNumber: count.count_number, status: count.status, reason: count.reason, countedBy: count.countedByName, approvedBy: count.approvedByName || '', approvalReason: count.approval_reason || '', createdAt: count.created_at, approvedAt: count.approved_at, items }
  }

  listStockCounts(limit = 100) {
    const rows = this.db.prepare(`SELECT sc.*,u.name AS countedByName,a.name AS approvedByName FROM stock_counts sc JOIN users u ON u.id=sc.counted_by LEFT JOIN users a ON a.id=sc.approved_by ORDER BY sc.created_at DESC LIMIT ?`).all(Math.min(Math.max(Number(limit) || 100, 1), 500))
    return rows.map((count) => ({ id: count.id, countNumber: count.count_number, status: count.status, reason: count.reason, countedBy: count.countedByName, approvedBy: count.approvedByName || '', createdAt: count.created_at, approvedAt: count.approved_at }))
  }

  rejectStockCount(userId, id, rejectionReason = '') {
    const user = this.db.prepare('SELECT role FROM users WHERE id=?').get(userId)
    if (!user || user.role !== 'owner') throw new Error('Only the owner can reject stock counts.')
    const count = this.db.prepare('SELECT * FROM stock_counts WHERE id=?').get(id)
    if (!count) throw new Error('Stock count was not found.')
    if (count.status !== 'pending_approval') throw new Error('Only pending stock counts can be rejected.')
    const note = typeof rejectionReason === 'string' ? rejectionReason.trim().slice(0, 500) : ''
    if (!note) throw new Error('A rejection reason is required.')
    return this.transaction(() => {
      const now = new Date().toISOString()
      this.db.prepare(`UPDATE stock_counts SET status='rejected',approved_by=?,approval_reason=?,approved_at=? WHERE id=? AND status='pending_approval'`).run(userId, note, now, id)
      this.addAudit(userId, 'stock_count.rejected', 'stock_count', id, `Rejected ${count.count_number} · ${note}`, note)
      return this.getStockCount(id)
    })
  }

  approveStockCount(userId, id, approvalReason = '') {
    const user = this.db.prepare('SELECT role FROM users WHERE id=?').get(userId)
    if (!user || user.role !== 'owner') throw new Error('Only the owner can approve sensitive stock adjustments.')
    const count = this.db.prepare('SELECT * FROM stock_counts WHERE id=?').get(id)
    if (!count) throw new Error('Stock count was not found.')
    if (count.status !== 'pending_approval') throw new Error('Only pending stock counts can be approved.')
    const note = typeof approvalReason === 'string' ? approvalReason.trim().slice(0, 500) : ''
    return this.transaction(() => {
      const now = new Date().toISOString()
      const items = this.db.prepare('SELECT * FROM stock_count_items WHERE stock_count_id=?').all(id)
      for (const item of items) {
        const product = this.getProduct(item.product_id)
        if (!product) throw new Error('A counted product no longer exists.')
        if (Math.abs(product.stock - item.expected_quantity) > 0.000001) throw new Error(`Stock changed for ${product.name} after this count was created. Recount required.`)
        if (item.variance === 0) continue
        const delta = item.counted_quantity - product.stock
        const movementNote = `Approved stock count ${count.count_number}${note ? ` · ${note}` : ''}`
        this.db.prepare('UPDATE products SET stock=?,updated_at=? WHERE id=?').run(item.counted_quantity, now, item.product_id)
        this.db.prepare(`
          INSERT INTO stock_movements
            (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,notes,
             unit_name,unit_quantity,conversion_factor)
          VALUES (?, ?, ?, ?, ?, ?, 'stock_count', ?, ?, ?, ?, ?, 1)
        `).run(
          crypto.randomUUID(), item.product_id, userId, delta, movementNote, now,
          product.stock, item.counted_quantity, movementNote, product.stockUnit || product.unit, delta,
        )
      }
      this.db.prepare(`UPDATE stock_counts SET status='approved',approved_by=?,approval_reason=?,approved_at=? WHERE id=? AND status='pending_approval'`).run(userId, note || null, now, id)
      this.addAudit(userId, 'stock_count.approved', 'stock_count', id, `Approved ${count.count_number}${note ? ` · ${note}` : ''}`, note || null)
      return this.getStockCount(id)
    })
  }

  adjustStock(id, delta, reason, userId) {
    const note = requireText(reason, 'Adjustment reason', 200)
    return this.transaction(() => {
      const product = this.getProduct(id)
      if (!product) throw new Error('Product was not found.')
      requireQuantity(Math.abs(delta), 'Stock adjustment', product.quantityPrecision)
      const nextStock = product.stock + delta
      if (nextStock < 0) throw new Error('Stock cannot be adjusted below zero.')
      requireQuantity(nextStock, 'Updated stock', product.quantityPrecision, true)
      this.db.prepare('UPDATE products SET stock = ? WHERE id = ?').run(nextStock, id)
      this.db.prepare(`
        INSERT INTO stock_movements
          (id, product_id, user_id, delta, reason, created_at, movement_type, previous_quantity, new_quantity, notes,
           unit_name,unit_quantity,conversion_factor)
        VALUES (?, ?, ?, ?, ?, ?, 'adjustment', ?, ?, ?, ?, ?, 1)
      `).run(crypto.randomUUID(), id, userId, delta, note, new Date().toISOString(), product.stock, nextStock, note,
        product.stockUnit || product.unit, delta)
      return this.getProduct(id)
    })
  }

  getOpenShift(userId) {
    const row = this.db.prepare("SELECT * FROM cashier_shifts WHERE cashier_id=? AND status='open'").get(userId)
    if (!row) return null
    return {
      id: row.id,
      cashierId: row.cashier_id,
      branchId: row.branch_id,
      registerId: row.register_id || 'main',
      openingBalanceCents: row.opening_balance_cents,
      openedAt: row.opened_at,
      status: row.status,
    }
  }

  openShift(userId, openingBalanceCents, branchId = 'main', registerId = 'main') {
    if (!Number.isSafeInteger(openingBalanceCents) || openingBalanceCents < 0) throw new Error('Opening balance must be non-negative.')
    const register = this.db.prepare('SELECT id FROM registers WHERE id=? AND active=1').get(registerId)
    if (!register) throw new Error('The selected register is not active.')
    return this.transaction(() => {
      const open = this.db.prepare("SELECT id FROM cashier_shifts WHERE cashier_id=? AND status='open'").get(userId)
      if (open) throw new Error('A cashier shift is already open.')
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO cashier_shifts (id,cashier_id,branch_id,register_id,opening_balance_cents,status,opened_at)
        VALUES (?, ?, ?, ?, ?, 'open', ?)
      `).run(id, userId, branchId, registerId, openingBalanceCents, now)
      this.addAudit(userId, 'shift.open', 'cashier_shift', id, `Cashier opened a shift on register ${registerId}`, null)
      return this.db.prepare('SELECT * FROM cashier_shifts WHERE id=?').get(id)
    })
  }

  closeShift(userId, actualCashCents, notes = '') {
    if (!Number.isSafeInteger(actualCashCents) || actualCashCents < 0) throw new Error('Actual cash must be non-negative.')
    return this.transaction(() => {
      const shift = this.db.prepare("SELECT * FROM cashier_shifts WHERE cashier_id=? AND status='open'").get(userId)
      if (!shift) throw new Error('No open cashier shift was found.')
      const cashSales = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS amount
        FROM shift_cash_movements
        WHERE shift_id=? AND movement_type='sale' AND payment_method='cash'
      `).get(shift.id).amount
      const withdrawals = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS amount
        FROM shift_cash_movements
        WHERE shift_id=? AND movement_type='withdrawal'
      `).get(shift.id).amount
      const deposits = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS amount
        FROM shift_cash_movements
        WHERE shift_id=? AND movement_type='deposit'
      `).get(shift.id).amount
      const refunds = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS amount
        FROM shift_cash_movements
        WHERE shift_id=? AND movement_type='refund'
      `).get(shift.id).amount
      const expected = shift.opening_balance_cents + cashSales + deposits - withdrawals - refunds
      const shortage = Math.max(expected - actualCashCents, 0)
      const overage = Math.max(actualCashCents - expected, 0)
      const now = new Date().toISOString()
      this.db.prepare(`
        UPDATE cashier_shifts SET closing_balance_cents=?, expected_cash_cents=?, actual_cash_cents=?,
          shortage_cents=?, overage_cents=?, status='closed', closed_at=?, reconciliation_notes=?
        WHERE id=?
      `).run(actualCashCents, expected, actualCashCents, shortage, overage, now, notes.trim().slice(0, 1000), shift.id)
      this.addAudit(userId, 'shift.close', 'cashier_shift', shift.id, `Expected ${expected} cents; actual ${actualCashCents} cents`, notes)
      return this.db.prepare('SELECT * FROM cashier_shifts WHERE id=?').get(shift.id)
    })
  }

  recordShiftMovement(userId, movementType, amountCents, reason, paymentMethod = 'cash', referenceNumber = '') {
    if (!['withdrawal','deposit','petty_cash','refund'].includes(movementType)) throw new Error('Invalid shift movement.')
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error('Movement amount must be positive.')
    const shift = this.db.prepare("SELECT id FROM cashier_shifts WHERE cashier_id=? AND status='open'").get(userId)
    if (!shift) throw new Error('No open cashier shift was found.')
    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    this.db.prepare(`
      INSERT INTO shift_cash_movements
        (id,shift_id,movement_type,amount_cents,payment_method,reference_number,reason,recorded_by,created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, shift.id, movementType, amountCents, paymentMethod, referenceNumber || null, requireText(reason, 'Movement reason', 300), userId, now)
    this.addAudit(userId, `shift.${movementType}`, 'shift_cash_movement', id, reason, reason)
    return this.db.prepare('SELECT * FROM shift_cash_movements WHERE id=?').get(id)
  }

  holdTransaction(userId, transactionId, cartPayload, customerId = null) {
    if (!this.getOpenShift(userId)) throw new Error('Open a cashier shift before parking a transaction.')
    const idValue = requireText(transactionId, 'Transaction ID', 100)
    const payload = typeof cartPayload === 'string' ? cartPayload : JSON.stringify(cartPayload)
    if (payload.length > 100000) throw new Error('Held transaction is too large.')
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      throw new Error('Held transaction details are invalid.')
    }
    const items = Array.isArray(parsed) ? parsed : parsed?.items
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) throw new Error('A parked transaction must contain products.')
    for (const item of items) {
      if (!item || typeof item.productId !== 'string') throw new Error('Held transaction contains an invalid product.')
      const product = this.getProduct(item.productId)
      if (!product || !product.active) throw new Error('A product in this transaction is no longer available.')
      const quantity = requireQuantity(item.quantity, 'Held quantity', product.quantityPrecision)
      if (quantity > product.stock) throw new Error(`Not enough stock to park ${product.name}.`)
    }
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO held_transactions (id,transaction_id,branch_id,cashier_id,customer_id,cart_payload,status,created_at,updated_at)
      VALUES (?, ?, 'main', ?, ?, ?, 'held', ?, ?)
    `).run(id, idValue, userId, customerId, payload, now, now)
    this.addAudit(userId, 'transaction.hold', 'held_transaction', id, 'Transaction parked', null)
    return this.db.prepare('SELECT * FROM held_transactions WHERE id=?').get(id)
  }

  listHeldTransactions(userId) {
    return this.db.prepare(`
      SELECT * FROM held_transactions
      WHERE cashier_id=? AND status='held' ORDER BY created_at DESC
    `).all(userId)
  }

  advancedCheckout(userId, transactionId, items, payments, customerId = null, options = {}) {
    const key = requireText(transactionId, 'Transaction ID', 100)
    const existing = this.db.prepare('SELECT response_payload FROM pos_idempotency WHERE transaction_id=?').get(key)
    if (existing) return JSON.parse(existing.response_payload)
    if (!Array.isArray(payments) || payments.length === 0) throw new Error('Add at least one payment.')
    let hasCredit = false
    let amountPaid = 0
    for (const payment of payments) {
      if (!payment || !['cash','mpesa','bank','card','credit','split'].includes(payment.method)) throw new Error('Invalid payment method.')
      if (payment.method === 'credit') {
          hasCredit = true
      } else {
          amountPaid += requirePositiveInteger(payment.amountCents, 'Payment amount')
      }
    }
    if (hasCredit && !customerId) throw new Error('Select a customer for a credit sale.')
    return this.checkout(userId, items, {
      transactionId: key,
      method: hasCredit ? 'credit' : (payments.length > 1 ? 'split' : payments[0].method),
      payments,
      customerId,
      transactionDiscountCents: options?.transactionDiscountCents,
      discountReason: options?.discountReason,
      dueDate: options?.dueDate,
      supervisorPhone: options?.supervisorPhone,
      supervisorPassword: options?.supervisorPassword,
      priceOverrides: options?.priceOverrides,
    })
  }

  resumeHeldTransaction(userId, transactionId) {
    return this.transaction(() => {
      if (!this.getOpenShift(userId)) throw new Error('Open a cashier shift before resuming a transaction.')
      const row = this.db.prepare("SELECT * FROM held_transactions WHERE transaction_id=? AND status='held'").get(transactionId)
      if (!row) throw new Error('Held transaction was not found.')
      if (row.cashier_id !== userId) throw new Error('Only the cashier who held this transaction can resume it.')
      let items
      try {
        items = JSON.parse(row.cart_payload)
      } catch {
        throw new Error('Held transaction data is invalid and cannot be resumed.')
      }
      const payload = Array.isArray(items) ? { items } : items
      if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) throw new Error('Held transaction has no products to resume.')
      for (const item of payload.items) {
        if (!item || typeof item.productId !== 'string') throw new Error('Held transaction contains an invalid product.')
        const product = this.getProduct(item.productId)
        if (!product || !product.active) throw new Error('A product in this held transaction is no longer available.')
        const quantity = requireQuantity(item.quantity, 'Held quantity', product.quantityPrecision)
        if (quantity > product.stock) throw new Error(`Not enough stock to resume ${product.name}.`)
      }
      const now = new Date().toISOString()
      this.db.prepare("UPDATE held_transactions SET status='resumed', updated_at=? WHERE id=?").run(now, row.id)
      this.addAudit(userId, 'transaction.resume', 'held_transaction', row.id, 'Held transaction resumed', null)
      return { ...row, status: 'resumed', updated_at: now }
    })
  }

  cancelHeldTransaction(userId, transactionId, reason) {
    const row = this.db.prepare("SELECT * FROM held_transactions WHERE transaction_id=? AND status='held'").get(transactionId)
    if (!row) throw new Error('Held transaction was not found.')
    if (row.cashier_id !== userId) throw new Error('Only the cashier who held this transaction can cancel it.')
    this.db.prepare("UPDATE held_transactions SET status='cancelled', updated_at=? WHERE id=?").run(new Date().toISOString(), row.id)
    this.addAudit(userId, 'transaction.cancel', 'held_transaction', row.id, requireText(reason, 'Cancellation reason', 300), reason)
    return { success: true }
  }

  createRefund(userId, saleId, items, amountCents, method, reason, authorizedBy, auditAction = 'sale.refund') {
    if (!Number.isSafeInteger(saleId) || saleId <= 0) throw new Error('Sale ID is invalid.')
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error('Refund amount must be positive.')
    if (!Array.isArray(items) || items.length === 0) throw new Error('Add at least one refundable item.')
    if (!['cash','mpesa','bank','card','credit'].includes(method)) throw new Error('Refund payment method is invalid.')
    if (!['sale.refund', 'sale.void'].includes(auditAction)) throw new Error('Refund action is invalid.')
    const note = requireText(reason, 'Refund reason', 300)
    return this.transaction(() => {
      const sale = this.db.prepare('SELECT * FROM sales WHERE id=?').get(saleId)
      if (!sale) throw new Error('Sale was not found.')
      if (sale.balance_cents > 0) throw new Error('Credit or partially paid sales cannot be refunded here. Resolve the customer balance first.')
      const existing = this.db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS amount FROM sales_refunds WHERE sale_id=?').get(saleId).amount
      if (auditAction === 'sale.void') {
        if (sale.balance_cents > 0) throw new Error('Credit or partially paid sales cannot be voided here. Resolve the customer balance first.')
        if (existing > 0) throw new Error('A sale with an existing refund cannot be voided.')
        if (amountCents !== sale.total_cents) throw new Error('A void must refund the complete sale total.')
        const soldItems = this.db.prepare('SELECT id, quantity FROM sale_items WHERE sale_id=?').all(saleId)
        if (soldItems.length !== items.length || soldItems.some((sold) => !items.some((item) => item.saleItemId === sold.id && item.quantity === sold.quantity))) {
          throw new Error('A void must return every item in the sale.')
        }
      }
      if (existing + amountCents > sale.total_cents) throw new Error('Refund would exceed the sale total.')
      if (existing + amountCents > sale.amount_paid_cents) throw new Error('Refund cannot exceed the amount paid for the sale.')
      const refundNumber = `REF${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO sales_refunds
          (id,sale_id,refund_number,amount_cents,refund_method,reason,authorized_by,recorded_by,created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, saleId, refundNumber, amountCents, method, note, authorizedBy || userId, userId, now)
      const addRefundItem = this.db.prepare(`
        INSERT INTO refund_items (refund_id,sale_item_id,quantity,amount_cents,restock)
        VALUES (?, ?, ?, ?, ?)
      `)
      const refundedQuantityForItem = this.db.prepare(`
        SELECT COALESCE(SUM(quantity),0) AS quantity FROM refund_items WHERE sale_item_id=?
      `)
      const seenSaleItemIds = new Set()
      for (const item of items) {
        if (!item || typeof item.saleItemId !== 'string') throw new Error('Invalid refund item.')
        if (seenSaleItemIds.has(item.saleItemId)) throw new Error('A sale item can only appear once in a refund.')
        seenSaleItemIds.add(item.saleItemId)
        const quantity = requirePositiveInteger(item.quantity, 'Refund quantity')
        const saleItem = this.db.prepare('SELECT * FROM sale_items WHERE id=? AND sale_id=?').get(item.saleItemId, saleId)
        if (!saleItem) throw new Error('A refund item does not belong to this sale.')
        const alreadyRefunded = refundedQuantityForItem.get(item.saleItemId).quantity
        if (quantity > saleItem.quantity - alreadyRefunded) throw new Error('Refund quantity exceeds the remaining refundable quantity for this item.')
        const refundAmount = saleItem.unit_price_cents * quantity
        addRefundItem.run(id, item.saleItemId, quantity, refundAmount, item.restock === false ? 0 : 1)
        if (item.restock !== false) {
          const previousStock = this.getProduct(saleItem.product_id).stock
          this.db.prepare('UPDATE products SET stock=stock+?, updated_at=? WHERE id=?')
            .run(quantity, now, saleItem.product_id)
          this.db.prepare(`
            INSERT INTO stock_movements
              (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,reference_number,notes,
               unit_name,unit_quantity,conversion_factor)
            VALUES (?, ?, ?, ?, ?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?)
          `).run(
            crypto.randomUUID(), saleItem.product_id, userId, quantity,
            `Refund ${refundNumber}`, now,
            previousStock,
            previousStock + quantity,
            refundNumber, note,
            saleItem.sold_unit_name || saleItem.sold_unit || saleItem.unit,
            quantity / (saleItem.conversion_factor || 1),
            saleItem.conversion_factor || 1,
          )
        }
      }
      this.addAudit(userId, auditAction, 'sale', String(saleId), `${auditAction === 'sale.void' ? 'Void' : 'Refund'} ${refundNumber} for ${amountCents} cents`, note)
      return this.db.prepare('SELECT * FROM sales_refunds WHERE id=?').get(id)
    })
  }

  voidSale(userId, saleId, method, reason) {
    if (!Number.isSafeInteger(saleId) || saleId <= 0) throw new Error('Sale ID is invalid.')
    const sale = this.db.prepare('SELECT total_cents FROM sales WHERE id=?').get(saleId)
    if (!sale) throw new Error('Sale was not found.')
    const items = this.db.prepare('SELECT id AS saleItemId, quantity FROM sale_items WHERE sale_id=?').all(saleId)
      .map((item) => ({ ...item, restock: true }))
    if (items.some((item) => !Number.isSafeInteger(item.quantity))) {
      throw new Error('Weighted-item sales cannot be voided yet. Use a supported refund process instead.')
    }
    return this.createRefund(userId, saleId, items, sale.total_cents, method, reason, userId, 'sale.void')
  }

  listSalesHistory(search = '') {
    if (typeof search !== 'string') throw new Error('Receipt search must be text.')
    const query = search.trim().slice(0, 120)
    const rows = this.db.prepare(`
      SELECT s.id, s.receipt_number AS receiptNumber, s.total_cents AS totalCents,
        s.amount_paid_cents AS amountPaidCents, s.balance_cents AS balanceCents,
        s.payment_status AS paymentStatus, s.discount_cents AS discountCents,
        s.due_date AS dueDate,
        s.created_at AS createdAt, s.customer_id AS customerId,
        COALESCE(s.receipt_customer_name, c.name) AS customerName,
        COALESCE(s.receipt_customer_phone, c.phone) AS customerPhone,
        s.receipt_note AS receiptNote, u.name AS cashierName,
        COALESCE((SELECT payment_method FROM transaction_payments tp
          WHERE tp.sale_id=s.id AND tp.status='completed'
          ORDER BY tp.created_at DESC LIMIT 1), s.payment_method) AS paymentMethod,
        COALESCE((SELECT SUM(amount_cents) FROM sales_refunds sr WHERE sr.sale_id=s.id),0) AS refundedCents
      FROM sales s
      LEFT JOIN customers c ON c.id=s.customer_id
      LEFT JOIN users u ON u.id=s.cashier_id
      WHERE ?='' OR s.receipt_number LIKE '%' || ? || '%'
        OR COALESCE(s.receipt_customer_name,c.name,'') LIKE '%' || ? || '%'
        OR COALESCE(s.receipt_customer_phone,c.phone,'') LIKE '%' || ? || '%'
      ORDER BY s.id DESC LIMIT 500
    `).all(query, query, query, query)
    const getItems = this.db.prepare(`
      SELECT si.id AS saleItemId, si.product_id AS productId, si.product_name AS productName,
      si.quantity, si.quantity AS baseQuantity,
      si.sold_unit AS unit,si.sold_unit_name AS unitName,
      si.sold_unit_quantity AS unitQuantity,si.conversion_factor AS conversionFactor,
      si.sold_unit_price_cents AS unitPriceCents,si.line_total_cents AS totalCents,
        COALESCE((SELECT SUM(ri.quantity) FROM refund_items ri WHERE ri.sale_item_id=si.id),0) AS refundedQuantity
      FROM sale_items si WHERE si.sale_id=? ORDER BY si.rowid
    `)
    return rows.map((row) => ({
      ...row,
      voided: row.totalCents > 0 && row.refundedCents >= row.totalCents,
      items: getItems.all(row.id),
    }))
  }

  listRefunds() {
    const refunds = this.db.prepare(`
      SELECT sr.id,sr.sale_id AS saleId,sr.refund_number AS refundNumber,sr.amount_cents AS amountCents,
        sr.refund_method AS refundMethod,sr.reason,sr.created_at AS createdAt,
        s.receipt_number AS receiptNumber,
        COALESCE(s.receipt_customer_name,c.name,'Walk-in customer') AS customerName,
        recorded.name AS recordedBy,authorized.name AS authorizedBy
      FROM sales_refunds sr
      JOIN sales s ON s.id=sr.sale_id
      LEFT JOIN customers c ON c.id=s.customer_id
      LEFT JOIN users recorded ON recorded.id=sr.recorded_by
      LEFT JOIN users authorized ON authorized.id=sr.authorized_by
      ORDER BY sr.created_at DESC
    `).all()
    const getItems = this.db.prepare(`
      SELECT ri.sale_item_id AS saleItemId,si.product_name AS productName,
        ri.quantity/COALESCE(NULLIF(si.conversion_factor,0),1) AS unitQuantity,
        si.sold_unit AS unit,si.sold_unit_name AS unitName,si.conversion_factor AS conversionFactor,
        ri.amount_cents AS amountCents,ri.restock
      FROM refund_items ri JOIN sale_items si ON si.id=ri.sale_item_id
      WHERE ri.refund_id=? ORDER BY si.rowid
    `)
    return refunds.map((refund) => ({ ...refund, items: getItems.all(refund.id) }))
  }

  listPaymentRecords() {
    const salePayments = this.db.prepare(`
      SELECT tp.id,
        CASE WHEN tp.repair_job_id IS NOT NULL THEN 'Repair payment'
          WHEN tp.service_job_id IS NOT NULL THEN 'Service payment' ELSE 'Sale payment' END AS paymentType,
        COALESCE(r.job_number,sj.job_number,s.receipt_number,tp.transaction_id,'—') AS documentReference,
        COALESCE(rc.name,sc.name,s.receipt_customer_name,c.name,'Walk-in customer') AS party,
        tp.payment_method AS paymentMethod,tp.amount_cents AS amountCents,tp.status,
        tp.reference,recorded.name AS recordedBy,tp.created_at AS createdAt
      FROM transaction_payments tp
      LEFT JOIN sales s ON s.id=tp.sale_id
      LEFT JOIN customers c ON c.id=s.customer_id
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN customers rc ON rc.id=r.customer_id
      LEFT JOIN service_jobs sj ON sj.id=tp.service_job_id
      LEFT JOIN customers sc ON sc.id=sj.customer_id
      LEFT JOIN users recorded ON recorded.id=tp.recorded_by
    `).all()
    const customerPayments = this.db.prepare(`
      SELECT cp.id,'Customer credit collection' AS paymentType,
        COALESCE(c.membership_number,'Customer account') AS documentReference,
        c.name AS party,cp.payment_method AS paymentMethod,cp.amount_cents AS amountCents,
        'completed' AS status,cp.payment_reference AS reference,recorded.name AS recordedBy,
        cp.created_at AS createdAt,cp.transaction_date AS transactionDate
      FROM customer_payments cp
      JOIN customers c ON c.id=cp.customer_id
      LEFT JOIN users recorded ON recorded.id=cp.recorded_by
    `).all()
    const supplierPayments = this.db.prepare(`
      SELECT sip.id,'Supplier payment' AS paymentType,si.invoice_number AS documentReference,
        supplier.name AS party,sip.payment_method AS paymentMethod,sip.amount_cents AS amountCents,
        'completed' AS status,sip.reference,recorded.name AS recordedBy,sip.created_at AS createdAt
      FROM supplier_invoice_payments sip
      JOIN supplier_invoices si ON si.id=sip.invoice_id
      JOIN supermarket_suppliers supplier ON supplier.id=si.supplier_id
      LEFT JOIN users recorded ON recorded.id=sip.recorded_by
    `).all()
    const creditorPayments = this.db.prepare(`
      SELECT ct.id,'Creditor payment' AS paymentType,COALESCE(ct.reference,'Creditor account') AS documentReference,
        creditor.name AS party,ct.payment_method AS paymentMethod,ct.amount_cents AS amountCents,
        'completed' AS status,ct.reference,recorded.name AS recordedBy,ct.created_at AS createdAt,
        ct.transaction_date AS transactionDate
      FROM creditor_transactions ct
      JOIN creditors creditor ON creditor.id=ct.creditor_id
      LEFT JOIN users recorded ON recorded.id=ct.recorded_by
      WHERE ct.transaction_type='payment'
    `).all()
    const jobReversals = this.db.prepare(`
      SELECT pr.id,'Job payment reversal' AS paymentType,
        COALESCE(r.job_number,sj.job_number,'Job payment') AS documentReference,
        COALESCE(rc.name,sc.name,'Job customer') AS party,pr.refund_method AS paymentMethod,
        pr.amount_cents AS amountCents,pr.status,pr.reason AS reference,recorded.name AS recordedBy,
        pr.created_at AS createdAt
      FROM payment_reversals pr
      JOIN transaction_payments tp ON tp.id=pr.payment_id
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN customers rc ON rc.id=r.customer_id
      LEFT JOIN service_jobs sj ON sj.id=tp.service_job_id
      LEFT JOIN customers sc ON sc.id=sj.customer_id
      LEFT JOIN users recorded ON recorded.id=pr.recorded_by
      WHERE tp.repair_job_id IS NOT NULL OR tp.service_job_id IS NOT NULL
    `).all()
    return [...salePayments, ...customerPayments, ...supplierPayments, ...creditorPayments, ...jobReversals]
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  }

  updateReceiptDetails(userId, saleId, input) {
    if (!Number.isSafeInteger(saleId) || saleId <= 0) throw new Error('Sale ID is invalid.')
    if (!input || typeof input !== 'object') throw new Error('Receipt details are required.')
    const customerName = input.customerName === '' ? null : requireText(input.customerName, 'Receipt customer name', 120)
    const customerPhone = input.customerPhone === '' ? null : requireText(input.customerPhone, 'Receipt customer phone', 24)
    const receiptNote = typeof input.receiptNote === 'string' ? input.receiptNote.trim() : ''
    if (receiptNote.length > 300) throw new Error('Receipt note must be 300 characters or fewer.')
    return this.transaction(() => {
      const current = this.db.prepare(`
        SELECT receipt_customer_name AS customerName, receipt_customer_phone AS customerPhone,
          receipt_note AS receiptNote FROM sales WHERE id=?
      `).get(saleId)
      if (!current) throw new Error('Receipt was not found.')
      this.db.prepare(`
        UPDATE sales SET receipt_customer_name=?, receipt_customer_phone=?, receipt_note=?, updated_at=? WHERE id=?
      `).run(customerName, customerPhone, receiptNote, new Date().toISOString(), saleId)
      this.addAudit(
        userId, 'sale.receipt_details_updated', 'sale', String(saleId),
        `Updated receipt-only customer details or note for ${saleId}`,
        `Previous: ${JSON.stringify(current)}; updated: ${JSON.stringify({ customerName, customerPhone, receiptNote })}`,
      )
      return this.listSalesHistory(String(saleId)).find((sale) => sale.id === saleId)
    })
  }

  addAudit(userId, action, entityType, entityId, details = '', reason = null) {
    this.db.prepare(`
      INSERT INTO audit_log (id,user_id,action,entity_type,entity_id,details,reason,created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), userId || null, action, entityType, entityId || null, details || null, reason || null, new Date().toISOString())
  }

  listAccounts(includeInactive = true) {
    return this.db.prepare(`
      SELECT a.id,a.code,a.name,a.account_type AS accountType,a.normal_balance AS normalBalance,
        a.parent_id AS parentId,p.code AS parentCode,a.description,a.is_postable AS isPostable,
        a.is_active AS isActive,a.is_system AS isSystem,
        (SELECT COUNT(*) FROM accounts child WHERE child.parent_id=a.id AND child.is_active=1) AS activeChildren
      FROM accounts a LEFT JOIN accounts p ON p.id=a.parent_id
      WHERE ?=1 OR a.is_active=1
      ORDER BY a.code COLLATE NOCASE
    `).all(includeInactive ? 1 : 0).map((account) => ({
      ...account,
      isPostable: Boolean(account.isPostable),
      isActive: Boolean(account.isActive),
      isSystem: Boolean(account.isSystem),
    }))
  }

  saveAccount(input, userId) {
    if (!input || typeof input !== 'object') throw new Error('Account details are required.')
    const id = typeof input.id === 'string' && input.id ? input.id : null
    const code = requireText(input.code, 'Account code', 20).toUpperCase()
    if (!/^[A-Z0-9][A-Z0-9.-]{1,19}$/.test(code)) throw new Error('Account code must be 2-20 letters, numbers, dots or hyphens.')
    const name = requireText(input.name, 'Account name', 120)
    const description = typeof input.description === 'string' ? input.description.trim() : ''
    if (description.length > 300) throw new Error('Account description must be 300 characters or fewer.')
    const parentId = input.parentId === '' || input.parentId === undefined ? null : input.parentId
    if (parentId !== null && typeof parentId !== 'string') throw new Error('Parent account is invalid.')
    const isPostable = input.isPostable === undefined ? true : input.isPostable
    if (typeof isPostable !== 'boolean') throw new Error('Postable status must be true or false.')

    return this.transaction(() => {
      const current = id ? this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) : null
      if (id && !current) throw new Error('Account was not found.')
      if (current && current.is_system) throw new Error('System accounts are protected from editing.')
      const accountType = current ? current.account_type : input.accountType
      if (!current && !Object.prototype.hasOwnProperty.call(ACCOUNT_NORMAL_BALANCE, accountType)) {
        throw new Error('Choose a valid account type.')
      }
      if (current && input.accountType !== undefined && input.accountType !== current.account_type) {
        throw new Error('An account type cannot be changed after creation.')
      }
      if (parentId) {
        const parent = this.db.prepare('SELECT id,account_type,is_postable,is_active FROM accounts WHERE id=?').get(parentId)
        if (!parent || !parent.is_active) throw new Error('Parent account must exist and be active.')
        if (parent.is_postable) throw new Error('A postable account cannot contain child accounts.')
        if (parent.account_type !== accountType) throw new Error('Parent and child accounts must have the same account type.')
        if (id === parentId) throw new Error('An account cannot be its own parent.')
        if (id && this.db.prepare(`
          WITH RECURSIVE descendants(id) AS (
            SELECT id FROM accounts WHERE parent_id=?
            UNION ALL
            SELECT a.id FROM accounts a JOIN descendants d ON a.parent_id=d.id
          )
          SELECT 1 AS found FROM descendants WHERE id=? LIMIT 1
        `).get(id, parentId)) throw new Error('Moving this account would create a hierarchy cycle.')
      }
      if (isPostable && this.db.prepare('SELECT 1 FROM accounts WHERE parent_id=? LIMIT 1').get(id || '')) {
        throw new Error('An account with child accounts cannot be made postable.')
      }
      const now = new Date().toISOString()
      if (current) {
        this.db.prepare(`
          UPDATE accounts SET name=?,parent_id=?,description=?,is_postable=?,updated_at=? WHERE id=?
        `).run(name, parentId, description, isPostable ? 1 : 0, now, id)
        this.addAudit(userId, 'account.updated', 'account', id, `Updated account ${current.code} ${name}`)
      } else {
        const newId = crypto.randomUUID()
        try {
          this.db.prepare(`
            INSERT INTO accounts (id,code,name,account_type,normal_balance,parent_id,description,is_postable,is_active,is_system,created_by,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,1,0,?,?,?)
          `).run(newId, code, name, accountType, ACCOUNT_NORMAL_BALANCE[accountType], parentId, description, isPostable ? 1 : 0, userId || null, now, now)
        } catch (error) {
          if (String(error.message).includes('UNIQUE constraint failed: accounts.code')) throw new Error('An account with this code already exists.')
          throw error
        }
        this.addAudit(userId, 'account.created', 'account', newId, `Created account ${code} ${name}`)
        return this.db.prepare('SELECT id,code,name,account_type AS accountType,normal_balance AS normalBalance,parent_id AS parentId,description,is_postable AS isPostable,is_active AS isActive,is_system AS isSystem FROM accounts WHERE id=?').get(newId)
      }
      return this.db.prepare('SELECT id,code,name,account_type AS accountType,normal_balance AS normalBalance,parent_id AS parentId,description,is_postable AS isPostable,is_active AS isActive,is_system AS isSystem FROM accounts WHERE id=?').get(id)
    })
  }

  setAccountActive(id, active, userId) {
    if (typeof id !== 'string' || !id) throw new Error('Account is invalid.')
    if (typeof active !== 'boolean') throw new Error('Account status must be true or false.')
    return this.transaction(() => {
      const account = this.db.prepare('SELECT id,code,name,is_system,is_active FROM accounts WHERE id=?').get(id)
      if (!account) throw new Error('Account was not found.')
      if (account.is_system) throw new Error('System account status cannot be changed.')
      if (active) {
        const parent = this.db.prepare('SELECT is_active,is_postable FROM accounts WHERE id=(SELECT parent_id FROM accounts WHERE id=?)').get(id)
        if (parent && (!parent.is_active || parent.is_postable)) throw new Error('Activate a non-postable parent account before this account.')
      }
      if (!active && this.db.prepare('SELECT 1 FROM accounts WHERE parent_id=? AND is_active=1 LIMIT 1').get(id)) {
        throw new Error('Deactivate active child accounts before deactivating this account.')
      }
      this.db.prepare('UPDATE accounts SET is_active=?,updated_at=? WHERE id=?').run(active ? 1 : 0, new Date().toISOString(), id)
      this.addAudit(userId, active ? 'account.activated' : 'account.deactivated', 'account', id, `${active ? 'Activated' : 'Deactivated'} account ${account.code} ${account.name}`)
      return { id, isActive: active }
    })
  }

  effectiveRepairRole(userId) {
    const user = this.db.prepare('SELECT role,job_role,primary_role FROM users WHERE id=?').get(userId)
    if (!user) throw new Error('Your account could not be verified.')
    return user.role === 'owner' ? 'owner' : (user.primary_role || user.job_role || user.role)
  }

  requireRepairRole(userId, allowedRoles, assignedJob = null) {
    const role = this.effectiveRepairRole(userId)
    if (role === 'owner' || allowedRoles.includes(role)) return role
    if (role === 'technician' && assignedJob && assignedJob.assigned_technician_id === userId) return role
    throw new Error('Your account is not authorized to perform this repair or service action.')
  }

  listServiceCategories(includeInactive = false) {
    return this.db.prepare(`
      SELECT id,name,description,active,created_by AS createdBy,created_at AS createdAt,updated_at AS updatedAt
      FROM service_categories WHERE ?=1 OR active=1 ORDER BY name COLLATE NOCASE
    `).all(includeInactive ? 1 : 0).map((category) => ({ ...category, active: Boolean(category.active) }))
  }

  saveServiceCategory(input, userId) {
    this.requireRepairRole(userId, ['administrator'])
    if (!input || typeof input !== 'object') throw new Error('Service category details are required.')
    const name = requireText(input.name, 'Category name', 100)
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : ''
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT id FROM service_categories WHERE id=?').get(id)
    if (existing) {
      this.db.prepare('UPDATE service_categories SET name=?,description=?,updated_at=? WHERE id=?')
        .run(name, description, now, id)
    } else {
      this.db.prepare(`
        INSERT INTO service_categories (id,name,description,active,created_by,created_at,updated_at)
        VALUES (?, ?, ?, 1, ?, ?, ?)
      `).run(id, name, description, userId, now, now)
    }
    this.addAudit(userId, existing ? 'service_category.updated' : 'service_category.created', 'service_category', id, name)
    return this.db.prepare('SELECT id,name,description,active,created_by AS createdBy,created_at AS createdAt,updated_at AS updatedAt FROM service_categories WHERE id=?').get(id)
  }

  setServiceCategoryActive(id, active, userId) {
    this.requireRepairRole(userId, ['administrator'])
    if (typeof active !== 'boolean') throw new Error('Category availability must be true or false.')
    const category = this.db.prepare('SELECT id,name FROM service_categories WHERE id=?').get(id)
    if (!category) throw new Error('Service category was not found.')
    if (!active && this.db.prepare('SELECT 1 FROM services WHERE category_id=? AND available=1 LIMIT 1').get(id)) {
      throw new Error('Deactivate the category services before deactivating this category.')
    }
    this.db.prepare('UPDATE service_categories SET active=?,updated_at=? WHERE id=?').run(active ? 1 : 0, new Date().toISOString(), id)
    this.addAudit(userId, active ? 'service_category.activated' : 'service_category.deactivated', 'service_category', id, category.name)
    return { id, active }
  }

  listServices(includeUnavailable = false) {
    return this.db.prepare(`
      SELECT s.id,s.category_id AS categoryId,c.name AS categoryName,s.name,s.description,
        s.default_price_cents AS defaultPriceCents,s.labour_cost_cents AS labourCostCents,
        s.available,s.created_by AS createdBy,s.created_at AS createdAt,s.updated_at AS updatedAt
      FROM services s LEFT JOIN service_categories c ON c.id=s.category_id
      WHERE (?=1 OR (s.available=1 AND (c.id IS NULL OR c.active=1)))
      ORDER BY c.name COLLATE NOCASE,s.name COLLATE NOCASE
    `).all(includeUnavailable ? 1 : 0).map((service) => ({ ...service, available: Boolean(service.available) }))
  }

  saveService(input, userId) {
    this.requireRepairRole(userId, ['administrator'])
    if (!input || typeof input !== 'object') throw new Error('Service details are required.')
    const name = requireText(input.name, 'Service name', 120)
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 1000) : ''
    const categoryId = typeof input.categoryId === 'string' && input.categoryId ? input.categoryId : null
    const price = requirePositiveInteger(input.defaultPriceCents, 'Service price', true)
    const labour = requirePositiveInteger(input.labourCostCents ?? 0, 'Labour cost', true)
    if (categoryId && !this.db.prepare('SELECT id FROM service_categories WHERE id=? AND active=1').get(categoryId)) {
      throw new Error('Choose an active service category.')
    }
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT id FROM services WHERE id=?').get(id)
    if (existing) {
      this.db.prepare(`
        UPDATE services SET category_id=?,name=?,description=?,default_price_cents=?,labour_cost_cents=?,updated_at=?
        WHERE id=?
      `).run(categoryId, name, description, price, labour, now, id)
    } else {
      this.db.prepare(`
        INSERT INTO services
          (id,category_id,name,description,default_price_cents,labour_cost_cents,available,created_by,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(id, categoryId, name, description, price, labour, userId, now, now)
    }
    this.addAudit(userId, existing ? 'service.updated' : 'service.created', 'service', id, name)
    return this.listServices(true).find((service) => service.id === id)
  }

  setServiceAvailable(id, available, userId) {
    this.requireRepairRole(userId, ['administrator'])
    if (typeof available !== 'boolean') throw new Error('Service availability must be true or false.')
    const service = this.db.prepare('SELECT id,name FROM services WHERE id=?').get(id)
    if (!service) throw new Error('Service was not found.')
    this.db.prepare('UPDATE services SET available=?,updated_at=? WHERE id=?').run(available ? 1 : 0, new Date().toISOString(), id)
    this.addAudit(userId, available ? 'service.activated' : 'service.deactivated', 'service', id, service.name)
    return { id, available }
  }

  createRepairJob(userId, input) {
    const role = this.requireRepairRole(userId, ['manager', 'cashier', 'technician'])
    if (!input || typeof input !== 'object') throw new Error('Repair intake details are required.')
    const customer = this.db.prepare('SELECT id FROM customers WHERE id=? AND active=1').get(input.customerId)
    if (!customer) throw new Error('Select an active customer before creating a repair job.')
    const deviceType = requireText(input.deviceType, 'Device type', 80)
    const reportedProblem = requireText(input.reportedProblem, 'Reported problem', 1000)
    const brand = typeof input.brand === 'string' ? input.brand.trim().slice(0, 100) : ''
    const model = typeof input.model === 'string' ? input.model.trim().slice(0, 100) : ''
    const imei = typeof input.imei === 'string' && input.imei.trim() ? input.imei.trim().slice(0, 40) : null
    const serialNumber = typeof input.serialNumber === 'string' && input.serialNumber.trim() ? input.serialNumber.trim().slice(0, 100) : null
    const estimated = requirePositiveInteger(input.estimatedRepairCostCents ?? 0, 'Estimated repair cost', true)
    const labour = requirePositiveInteger(input.labourChargeCents ?? 0, 'Labour charge', true)
    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    const jobNumber = `RPR-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO repair_jobs
          (id,job_number,customer_id,device_type,brand,model,imei,serial_number,reported_problem,
           physical_condition,accessories_received,assigned_technician_id,estimated_repair_cost_cents,labour_charge_cents,
           created_by,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, jobNumber, input.customerId, deviceType, brand, model, imei, serialNumber, reportedProblem,
        typeof input.physicalCondition === 'string' ? input.physicalCondition.trim().slice(0, 1000) : '',
        typeof input.accessoriesReceived === 'string' ? input.accessoriesReceived.trim().slice(0, 500) : '',
        role === 'technician' ? userId : null, estimated, labour, userId, now, now,
      )
      this.db.prepare(`
        INSERT INTO repair_status_history (id,repair_job_id,previous_status,new_status,changed_by,notes,created_at)
        VALUES (?, ?, NULL, 'RECEIVED', ?, 'Repair received', ?)
      `).run(crypto.randomUUID(), id, userId, now)
      this.addAudit(userId, 'repair.created', 'repair_job', id, `Created ${jobNumber}`)
    })
    return this.getRepairJob(id, userId)
  }

  listRepairJobs(search = '', userId) {
    const role = this.requireRepairRole(userId, ['manager', 'cashier', 'technician'])
    const query = `%${typeof search === 'string' ? search.trim().toLowerCase() : ''}%`
    return this.db.prepare(`
      SELECT r.id,r.job_number AS jobNumber,r.customer_id AS customerId,c.name AS customerName,c.phone AS customerPhone,
        r.device_type AS deviceType,r.brand,r.model,r.imei,r.serial_number AS serialNumber,r.reported_problem AS reportedProblem,
        r.diagnosis,r.physical_condition AS physicalCondition,r.accessories_received AS accessoriesReceived,
        r.status,r.assigned_technician_id AS assignedTechnicianId,u.name AS technicianName,
        r.estimated_repair_cost_cents AS estimatedRepairCostCents,r.labour_charge_cents AS labourChargeCents,
        r.customer_approved AS customerApproved,r.approval_notes AS approvalNotes,r.completion_notes AS completionNotes,
        r.warranty_days AS warrantyDays,r.warranty_until AS warrantyUntil,r.completed_at AS completedAt,
        r.collected_at AS collectedAt,r.created_at AS createdAt,r.updated_at AS updatedAt,
        COALESCE((SELECT SUM(quantity*unit_price_cents) FROM repair_job_parts p
          WHERE p.repair_job_id=r.id AND p.status IN ('issued','consumed')),0) AS partsChargeCents,
        COALESCE((SELECT SUM(tp.amount_cents - COALESCE((SELECT SUM(pr.amount_cents) FROM payment_reversals pr
          WHERE pr.payment_id=tp.id AND pr.status='completed'),0)) FROM transaction_payments tp
          WHERE tp.repair_job_id=r.id AND tp.status='completed'),0) AS paidCents,
        COALESCE((SELECT SUM(amount_cents) FROM transaction_payments tp
          WHERE tp.repair_job_id=r.id AND tp.status='pending'),0) AS pendingCents
      FROM repair_jobs r JOIN customers c ON c.id=r.customer_id
      LEFT JOIN users u ON u.id=r.assigned_technician_id
      WHERE (?!='technician' OR r.assigned_technician_id=?)
        AND (?='' OR lower(r.job_number) LIKE ? OR lower(c.name) LIKE ? OR lower(COALESCE(c.phone,'')) LIKE ?
          OR lower(r.device_type) LIKE ? OR lower(r.model) LIKE ?)
      ORDER BY r.created_at DESC
    `).all(role, userId, query.slice(1, -1), query, query, query, query, query).map((job) => ({
      ...job,
      customerApproved: Boolean(job.customerApproved),
      totalCents: Math.max(job.estimatedRepairCostCents, job.labourChargeCents + Math.round(job.partsChargeCents)),
      balanceCents: Math.max(0, Math.max(job.estimatedRepairCostCents, job.labourChargeCents + Math.round(job.partsChargeCents)) - job.paidCents),
    }))
  }

  getRepairJob(id, userId) {
    if (!userId) throw new Error('A signed-in account is required to view repair details.')
    const job = this.listRepairJobs('', userId)
      .find((record) => record.id === id)
    if (!job) return null
    return {
      ...job,
      parts: this.db.prepare(`
        SELECT p.id,p.product_id AS productId,pr.name AS productName,p.quantity,
          p.unit_cost_cents AS unitCostCents,p.unit_price_cents AS unitPriceCents,
          p.status,p.created_at AS createdAt,p.issued_at AS issuedAt,p.consumed_at AS consumedAt,p.returned_at AS returnedAt
        FROM repair_job_parts p JOIN products pr ON pr.id=p.product_id
        WHERE p.repair_job_id=? ORDER BY p.created_at
      `).all(id),
      statusHistory: this.db.prepare(`
        SELECT h.previous_status AS previousStatus,h.new_status AS newStatus,h.notes,h.created_at AS createdAt,u.name AS changedBy
        FROM repair_status_history h JOIN users u ON u.id=h.changed_by
        WHERE h.repair_job_id=? ORDER BY h.created_at,h.rowid
      `).all(id),
      payments: this.listJobPayments(id, 'repair'),
    }
  }

  assignRepairTechnician(userId, repairJobId, technicianId) {
    this.requireRepairRole(userId, ['manager'])
    const job = this.db.prepare('SELECT id,status FROM repair_jobs WHERE id=?').get(repairJobId)
    if (!job || ['COLLECTED', 'CANCELLED'].includes(job.status)) throw new Error('An active repair job is required.')
    const technician = this.db.prepare('SELECT role,job_role,primary_role FROM users WHERE id=?').get(technicianId)
    if (!technician || (technician.primary_role || technician.job_role || technician.role) !== 'technician') {
      throw new Error('Choose an active Technician account.')
    }
    this.db.prepare('UPDATE repair_jobs SET assigned_technician_id=?,updated_at=? WHERE id=?')
      .run(technicianId, new Date().toISOString(), repairJobId)
    this.addAudit(userId, 'repair.technician_assigned', 'repair_job', repairJobId, `Assigned technician ${technicianId}`)
    return this.getRepairJob(repairJobId, userId)
  }

  listRepairTechnicians(userId) {
    this.requireRepairRole(userId, ['manager'])
    return this.db.prepare(`
      SELECT id,name,phone FROM users
      WHERE COALESCE(primary_role,job_role,role)='technician'
      ORDER BY name COLLATE NOCASE
    `).all()
  }

  updateRepairDiagnosis(userId, repairJobId, input) {
    const job = this.db.prepare('SELECT * FROM repair_jobs WHERE id=?').get(repairJobId)
    if (!job) throw new Error('Repair job was not found.')
    this.requireRepairRole(userId, ['manager'], job)
    if (!input || typeof input !== 'object') throw new Error('Diagnosis details are required.')
    const diagnosis = typeof input.diagnosis === 'string' ? input.diagnosis.trim().slice(0, 2000) : ''
    const estimate = requirePositiveInteger(input.estimatedRepairCostCents ?? job.estimated_repair_cost_cents, 'Estimated repair cost', true)
    const labour = requirePositiveInteger(input.labourChargeCents ?? job.labour_charge_cents, 'Labour charge', true)
    this.db.prepare(`
      UPDATE repair_jobs SET diagnosis=?,estimated_repair_cost_cents=?,labour_charge_cents=?,updated_at=? WHERE id=?
    `).run(diagnosis, estimate, labour, new Date().toISOString(), repairJobId)
    this.addAudit(userId, 'repair.diagnosis_updated', 'repair_job', repairJobId, diagnosis)
    return this.getRepairJob(repairJobId, userId)
  }

  transitionRepairJob(userId, repairJobId, nextStatus, input = {}) {
    const job = this.db.prepare('SELECT * FROM repair_jobs WHERE id=?').get(repairJobId)
    if (!job) throw new Error('Repair job was not found.')
    const role = this.requireRepairRole(userId, ['manager'], job)
    const transitions = {
      RECEIVED: ['UNDER_DIAGNOSIS', 'CANCELLED'],
      UNDER_DIAGNOSIS: ['AWAITING_CUSTOMER_APPROVAL', 'AWAITING_PARTS', 'IN_REPAIR', 'CANCELLED'],
      AWAITING_CUSTOMER_APPROVAL: ['IN_REPAIR', 'CANCELLED'],
      AWAITING_PARTS: ['IN_REPAIR', 'CANCELLED'],
      IN_REPAIR: ['COMPLETED', 'CANCELLED'],
      COMPLETED: ['READY_FOR_COLLECTION'],
      READY_FOR_COLLECTION: ['COLLECTED'],
      COLLECTED: [],
      CANCELLED: [],
    }
    if (!transitions[job.status]?.includes(nextStatus)) throw new Error(`Repair cannot move from ${job.status} to ${nextStatus}.`)
    if (role === 'technician' && !['UNDER_DIAGNOSIS', 'AWAITING_CUSTOMER_APPROVAL', 'IN_REPAIR', 'COMPLETED'].includes(nextStatus)) {
      throw new Error('Technicians cannot perform this repair status change.')
    }
    if (nextStatus === 'IN_REPAIR' && input.customerApproved !== true && !job.customer_approved) {
      throw new Error('Customer approval is required before repair work starts.')
    }
    if (nextStatus === 'COLLECTED') {
      const current = this.getRepairJob(repairJobId, userId)
      if (current.balanceCents > 0) throw new Error('The outstanding balance must be paid before collection.')
    }
    const now = new Date().toISOString()
    const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 500) : ''
    const warrantyDays = input.warrantyDays === undefined
      ? job.warranty_days
      : requirePositiveInteger(input.warrantyDays, 'Warranty days', true)
    const collectionName = nextStatus === 'COLLECTED'
      ? requireText(input.collectionName, 'Collected by', 120)
      : (typeof input.collectionName === 'string' ? input.collectionName.trim().slice(0, 120) : '')
    const collectionNotes = typeof input.collectionNotes === 'string' ? input.collectionNotes.trim().slice(0, 500) : ''
    if (nextStatus === 'COMPLETED') {
      const pending = this.db.prepare("SELECT COUNT(*) AS count FROM transaction_payments WHERE repair_job_id=? AND status='pending'").get(repairJobId).count
      if (pending) throw new Error('Verify or cancel pending M-Pesa payments before completing this repair.')
      const unfinishedParts = this.db.prepare(`
        SELECT COUNT(*) AS count FROM repair_job_parts WHERE repair_job_id=? AND status IN ('reserved','issued')
      `).get(repairJobId).count
      if (unfinishedParts) throw new Error('Issue and consume or return every reserved repair part before completing the job.')
    }
    this.transaction(() => {
      this.db.prepare(`
        UPDATE repair_jobs SET status=?,customer_approved=CASE WHEN ?=1 THEN 1 ELSE customer_approved END,
          approval_notes=CASE WHEN ?!='' THEN ? ELSE approval_notes END,
          completion_notes=CASE WHEN ?!='' THEN ? ELSE completion_notes END,
          collection_name=CASE WHEN ?!='' THEN ? ELSE collection_name END,
          collection_notes=CASE WHEN ?!='' THEN ? ELSE collection_notes END,
          warranty_days=CASE WHEN ? IS NOT NULL THEN ? ELSE warranty_days END,
          completed_at=CASE WHEN ?='COMPLETED' THEN ? ELSE completed_at END,
          warranty_until=CASE WHEN ?='COMPLETED' AND ?>0 THEN date(?, '+'||?||' days') ELSE warranty_until END,
          collected_at=CASE WHEN ?='COLLECTED' THEN ? ELSE collected_at END,updated_at=?
        WHERE id=?
      `).run(
        nextStatus, input.customerApproved === true ? 1 : 0,
        input.approvalNotes || '', input.approvalNotes || '',
        input.completionNotes || '', input.completionNotes || '',
        collectionName, collectionName,
        collectionNotes, collectionNotes,
        input.warrantyDays === undefined ? null : warrantyDays,
        input.warrantyDays === undefined ? null : warrantyDays,
        nextStatus, now, nextStatus, warrantyDays,
        now, warrantyDays,
        nextStatus, now, now, repairJobId,
      )
      this.db.prepare(`
        INSERT INTO repair_status_history (id,repair_job_id,previous_status,new_status,changed_by,notes,created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), repairJobId, job.status, nextStatus, userId, notes, now)
      this.addAudit(userId, `repair.status.${nextStatus.toLowerCase()}`, 'repair_job', repairJobId, notes || `${job.status} -> ${nextStatus}`)
    })
    return this.getRepairJob(repairJobId, userId)
  }

  addRepairPart(userId, repairJobId, input) {
    const job = this.db.prepare('SELECT * FROM repair_jobs WHERE id=?').get(repairJobId)
    if (!job || ['COMPLETED', 'READY_FOR_COLLECTION', 'COLLECTED', 'CANCELLED'].includes(job.status)) {
      throw new Error('An active repair job is required to add parts.')
    }
    this.requireRepairRole(userId, ['manager'], job)
    const product = this.getProduct(input?.productId)
    if (!product || !product.active) throw new Error('Choose an active inventory product.')
    const quantity = requireQuantity(input.quantity, 'Part quantity', product.quantityPrecision || 0)
    const unitCostCents = requirePositiveInteger(input.unitCostCents ?? product.purchasePriceCents, 'Part cost', true)
    const unitPriceCents = requirePositiveInteger(input.unitPriceCents ?? product.sellingPriceCents, 'Part price', true)
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO repair_job_parts
        (id,repair_job_id,product_id,quantity,unit_cost_cents,unit_price_cents,status,added_by,created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
    `).run(id, repairJobId, product.id, quantity, unitCostCents, unitPriceCents, userId, now)
    this.addAudit(userId, 'repair.part_reserved', 'repair_job_part', id, `${quantity} ${product.name}`)
    return this.db.prepare(`
      SELECT id,repair_job_id AS repairJobId,product_id AS productId,quantity,unit_cost_cents AS unitCostCents,
        unit_price_cents AS unitPriceCents,status FROM repair_job_parts WHERE id=?
    `).get(id)
  }

  updateRepairPartStatus(userId, partId, nextStatus) {
    const part = this.db.prepare('SELECT * FROM repair_job_parts WHERE id=?').get(partId)
    if (!part) throw new Error('Repair part was not found.')
    const job = this.db.prepare('SELECT * FROM repair_jobs WHERE id=?').get(part.repair_job_id)
    this.requireRepairRole(userId, ['manager'], job)
    const allowed = { reserved: ['issued', 'returned'], issued: ['consumed', 'returned'], consumed: [], returned: [] }
    if (!allowed[part.status]?.includes(nextStatus)) throw new Error(`Part cannot move from ${part.status} to ${nextStatus}.`)
    const product = this.getProduct(part.product_id)
    const now = new Date().toISOString()
    this.transaction(() => {
      if (nextStatus === 'issued') {
        if (product.stock < part.quantity) throw new Error(`Not enough stock for ${product.name}.`)
        this.db.prepare('UPDATE products SET stock=stock-?,updated_at=? WHERE id=? AND stock>=?')
          .run(part.quantity, now, product.id, part.quantity)
        this.db.prepare(`
          INSERT INTO stock_movements
            (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,reference_number,notes)
          VALUES (?, ?, ?, ?, ?, ?, 'repair_issue', ?, ?, ?, ?)
        `).run(crypto.randomUUID(), product.id, userId, -part.quantity, `Repair ${job.job_number}`, now,
          product.stock, product.stock - part.quantity, job.job_number, `Part ${part.id}`)
      } else if (nextStatus === 'returned' && part.status === 'issued') {
        this.db.prepare('UPDATE products SET stock=stock+?,updated_at=? WHERE id=?')
          .run(part.quantity, now, product.id)
        this.db.prepare(`
          INSERT INTO stock_movements
            (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,reference_number,notes)
          VALUES (?, ?, ?, ?, ?, ?, 'repair_return', ?, ?, ?, ?)
        `).run(crypto.randomUUID(), product.id, userId, part.quantity, `Repair ${job.job_number} return`, now,
          product.stock, product.stock + part.quantity, job.job_number, `Part ${part.id}`)
      }
      this.db.prepare(`
        UPDATE repair_job_parts SET status=?,issued_by=CASE WHEN ?='issued' THEN ? ELSE issued_by END,
          consumed_by=CASE WHEN ?='consumed' THEN ? ELSE consumed_by END,
          returned_by=CASE WHEN ?='returned' THEN ? ELSE returned_by END,
          issued_at=CASE WHEN ?='issued' THEN ? ELSE issued_at END,
          consumed_at=CASE WHEN ?='consumed' THEN ? ELSE consumed_at END,
          returned_at=CASE WHEN ?='returned' THEN ? ELSE returned_at END
        WHERE id=?
      `).run(nextStatus, nextStatus, userId, nextStatus, userId, nextStatus, userId,
        nextStatus, now, nextStatus, now, nextStatus, now, partId)
      const consumed = this.db.prepare(`
        SELECT COALESCE(SUM(quantity*unit_cost_cents),0) AS cost
        FROM repair_job_parts WHERE repair_job_id=? AND status='consumed'
      `).get(part.repair_job_id).cost
      this.db.prepare('UPDATE repair_jobs SET parts_cost_cents=?,updated_at=? WHERE id=?').run(Math.round(consumed), now, part.repair_job_id)
      this.addAudit(userId, `repair.part.${nextStatus}`, 'repair_job_part', partId, `${part.quantity} ${product.name}`)
    })
    return this.db.prepare('SELECT id,status,issued_at AS issuedAt,consumed_at AS consumedAt,returned_at AS returnedAt FROM repair_job_parts WHERE id=?').get(partId)
  }

  createServiceJob(userId, input) {
    const role = this.requireRepairRole(userId, ['manager', 'cashier', 'technician'])
    if (!input || typeof input !== 'object') throw new Error('Service job details are required.')
    const service = this.db.prepare('SELECT * FROM services WHERE id=? AND available=1').get(input.serviceId)
    if (!service) throw new Error('Choose an available service.')
    if (input.customerId && !this.db.prepare('SELECT id FROM customers WHERE id=? AND active=1').get(input.customerId)) {
      throw new Error('The selected customer was not found.')
    }
    const amount = requirePositiveInteger(input.amountCents ?? service.default_price_cents, 'Service price', true)
    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    const jobNumber = `SVC-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO service_jobs
          (id,job_number,service_id,customer_id,service_name,description,status,assigned_technician_id,amount_cents,labour_cost_cents,created_by,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?, ?, ?, ?, ?)
      `).run(id, jobNumber, service.id, input.customerId || null, service.name,
        typeof input.description === 'string' ? input.description.trim().slice(0, 1000) : service.description,
        role === 'technician' ? userId : null, amount, service.labour_cost_cents, userId, now, now)
      this.db.prepare(`
        INSERT INTO service_job_status_history (id,service_job_id,previous_status,new_status,changed_by,created_at)
        VALUES (?, ?, NULL, 'RECEIVED', ?, ?)
      `).run(crypto.randomUUID(), id, userId, now)
      this.addAudit(userId, 'service_job.created', 'service_job', id, `Created ${jobNumber}`)
    })
    return this.getServiceJob(id, userId)
  }

  createQuickService(userId, input) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    if (!input || typeof input !== 'object') throw new Error('Quick service details are required.')
    const service = this.db.prepare('SELECT * FROM services WHERE id=? AND available=1').get(input.serviceId)
    if (!service) throw new Error('Choose an available service.')
    if (input.customerId && !this.db.prepare('SELECT id FROM customers WHERE id=? AND active=1').get(input.customerId)) {
      throw new Error('The selected customer was not found.')
    }
    const amount = requirePositiveInteger(input.amountCents ?? service.default_price_cents, 'Service price', true)
    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    const jobNumber = `SVC-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO service_jobs
          (id,job_number,service_id,customer_id,service_name,description,status,amount_cents,labour_cost_cents,completed_at,created_by,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?)
      `).run(id, jobNumber, service.id, input.customerId || null, service.name, service.description,
        amount, service.labour_cost_cents, now, userId, now, now)
      this.db.prepare(`
        INSERT INTO service_job_status_history (id,service_job_id,previous_status,new_status,changed_by,notes,created_at)
        VALUES (?, ?, NULL, 'COMPLETED', ?, 'Quick service completed at checkout', ?)
      `).run(crypto.randomUUID(), id, userId, now)
      this.addAudit(userId, 'service_job.quick_completed', 'service_job', id, `Created ${jobNumber}`)
    })
    return this.getServiceJob(id, userId)
  }

  listServiceJobs(search = '', userId) {
    const role = this.requireRepairRole(userId, ['manager', 'cashier', 'technician'])
    const query = `%${typeof search === 'string' ? search.trim().toLowerCase() : ''}%`
    return this.db.prepare(`
      SELECT s.id,s.job_number AS jobNumber,s.service_id AS serviceId,s.customer_id AS customerId,
        c.name AS customerName,c.phone AS customerPhone,s.service_name AS serviceName,s.description,s.status,
        s.assigned_technician_id AS assignedTechnicianId,u.name AS technicianName,s.amount_cents AS amountCents,
        s.labour_cost_cents AS labourCostCents,s.customer_approved AS customerApproved,
        s.completion_notes AS completionNotes,s.completed_at AS completedAt,s.collected_at AS collectedAt,
        s.created_at AS createdAt,s.updated_at AS updatedAt,
        COALESCE((SELECT SUM(tp.amount_cents - COALESCE((SELECT SUM(pr.amount_cents) FROM payment_reversals pr
          WHERE pr.payment_id=tp.id AND pr.status='completed'),0)) FROM transaction_payments tp
          WHERE tp.service_job_id=s.id AND tp.status='completed'),0) AS paidCents,
        COALESCE((SELECT SUM(amount_cents) FROM transaction_payments tp WHERE tp.service_job_id=s.id AND tp.status='pending'),0) AS pendingCents
      FROM service_jobs s LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN users u ON u.id=s.assigned_technician_id
      WHERE (?!='technician' OR s.assigned_technician_id=?)
        AND (?='' OR lower(s.job_number) LIKE ? OR lower(s.service_name) LIKE ? OR lower(COALESCE(c.name,'')) LIKE ?)
      ORDER BY s.created_at DESC
    `).all(role, userId, query.slice(1, -1), query, query, query).map((job) => ({
      ...job,
      customerApproved: Boolean(job.customerApproved),
      balanceCents: Math.max(0, job.amountCents - job.paidCents),
    }))
  }

  getServiceJob(id, userId) {
    if (!userId) throw new Error('A signed-in account is required to view service details.')
    const job = this.listServiceJobs('', userId).find((record) => record.id === id)
    if (!job) return null
    return {
      ...job,
      statusHistory: this.db.prepare(`
        SELECT h.previous_status AS previousStatus,h.new_status AS newStatus,h.notes,h.created_at AS createdAt,u.name AS changedBy
        FROM service_job_status_history h JOIN users u ON u.id=h.changed_by
        WHERE h.service_job_id=? ORDER BY h.created_at,h.rowid
      `).all(id),
      payments: this.listJobPayments(id, 'service'),
    }
  }

  assignServiceTechnician(userId, serviceJobId, technicianId) {
    this.requireRepairRole(userId, ['manager'])
    const job = this.db.prepare('SELECT id,status FROM service_jobs WHERE id=?').get(serviceJobId)
    if (!job || ['COLLECTED', 'CANCELLED'].includes(job.status)) throw new Error('An active service job is required.')
    const technician = this.db.prepare('SELECT role,job_role,primary_role FROM users WHERE id=?').get(technicianId)
    if (!technician || (technician.primary_role || technician.job_role || technician.role) !== 'technician') {
      throw new Error('Choose an active Technician account.')
    }
    this.db.prepare('UPDATE service_jobs SET assigned_technician_id=?,updated_at=? WHERE id=?')
      .run(technicianId, new Date().toISOString(), serviceJobId)
    this.addAudit(userId, 'service_job.technician_assigned', 'service_job', serviceJobId, `Assigned technician ${technicianId}`)
    return this.getServiceJob(serviceJobId, userId)
  }

  getJobPaymentContext(userId, paymentId) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    const payment = this.db.prepare(`
      SELECT tp.id,tp.payment_method AS method,tp.amount_cents AS amountCents,tp.status,tp.reference,
        tp.repair_job_id AS repairJobId,tp.service_job_id AS serviceJobId,
        COALESCE(r.job_number,s.job_number) AS jobNumber,COALESCE(rc.phone,sc.phone) AS customerPhone,
        COALESCE(rc.name,sc.name) AS customerName
      FROM transaction_payments tp
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN customers rc ON rc.id=r.customer_id
      LEFT JOIN service_jobs s ON s.id=tp.service_job_id
      LEFT JOIN customers sc ON sc.id=s.customer_id
      WHERE tp.id=? AND (tp.repair_job_id IS NOT NULL OR tp.service_job_id IS NOT NULL)
    `).get(paymentId)
    if (!payment) throw new Error('Job payment was not found.')
    return payment
  }

  transitionServiceJob(userId, serviceJobId, nextStatus, input = {}) {
    const job = this.db.prepare('SELECT * FROM service_jobs WHERE id=?').get(serviceJobId)
    if (!job) throw new Error('Service job was not found.')
    const role = this.requireRepairRole(userId, ['manager', 'cashier'], job)
    const transitions = {
      RECEIVED: ['UNDER_DIAGNOSIS', 'AWAITING_CUSTOMER_APPROVAL', 'CANCELLED'],
      UNDER_DIAGNOSIS: ['AWAITING_CUSTOMER_APPROVAL', 'CANCELLED'],
      AWAITING_CUSTOMER_APPROVAL: ['IN_PROGRESS', 'CANCELLED'],
      IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
      COMPLETED: ['READY_FOR_COLLECTION'],
      READY_FOR_COLLECTION: ['COLLECTED'],
      COLLECTED: [],
      CANCELLED: [],
    }
    if (!transitions[job.status]?.includes(nextStatus)) throw new Error(`Service job cannot move from ${job.status} to ${nextStatus}.`)
    if (role === 'technician' && !['UNDER_DIAGNOSIS', 'AWAITING_CUSTOMER_APPROVAL', 'IN_PROGRESS', 'COMPLETED'].includes(nextStatus)) {
      throw new Error('Technicians cannot perform this service status change.')
    }
    if (nextStatus === 'IN_PROGRESS' && input.customerApproved !== true && !job.customer_approved) {
      throw new Error('Customer approval is required before service work starts.')
    }
    if (nextStatus === 'COMPLETED' && job.customer_id) {
      const pending = this.db.prepare("SELECT COUNT(*) AS count FROM transaction_payments WHERE service_job_id=? AND status='pending'").get(serviceJobId).count
      if (pending) throw new Error('Verify or cancel pending M-Pesa payments before completing this service.')
    }
    if (nextStatus === 'COLLECTED') {
      const current = this.getServiceJob(serviceJobId, userId)
      if (current.balanceCents > 0) throw new Error('The outstanding balance must be paid before collection.')
    }
    const now = new Date().toISOString()
    const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 500) : ''
    this.transaction(() => {
      this.db.prepare(`
        UPDATE service_jobs SET status=?,customer_approved=CASE WHEN ?=1 THEN 1 ELSE customer_approved END,
          completion_notes=CASE WHEN ?!='' THEN ? ELSE completion_notes END,
          completed_at=CASE WHEN ?='COMPLETED' THEN ? ELSE completed_at END,
          collected_at=CASE WHEN ?='COLLECTED' THEN ? ELSE collected_at END,updated_at=?
        WHERE id=?
      `).run(nextStatus, input.customerApproved === true ? 1 : 0,
        input.completionNotes || '', input.completionNotes || '', nextStatus, now, nextStatus, now, now, serviceJobId)
      this.db.prepare(`
        INSERT INTO service_job_status_history (id,service_job_id,previous_status,new_status,changed_by,notes,created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), serviceJobId, job.status, nextStatus, userId, notes, now)
      this.addAudit(userId, `service_job.status.${nextStatus.toLowerCase()}`, 'service_job', serviceJobId, notes || `${job.status} -> ${nextStatus}`)
    })
    return this.getServiceJob(serviceJobId, userId)
  }

  serviceJobTotal(job) {
    if (job.repair_job_id) {
      const labour = this.db.prepare('SELECT labour_charge_cents FROM repair_jobs WHERE id=?').get(job.repair_job_id)?.labour_charge_cents || 0
      const parts = this.db.prepare(`
        SELECT COALESCE(SUM(quantity*unit_price_cents),0) AS amount FROM repair_job_parts
        WHERE repair_job_id=? AND status IN ('issued','consumed')
      `).get(job.repair_job_id).amount
      return labour + Math.round(parts)
    }
    return this.db.prepare('SELECT amount_cents FROM service_jobs WHERE id=?').get(job.service_job_id)?.amount_cents || 0
  }

  listJobPayments(jobId, type) {
    const column = type === 'repair' ? 'repair_job_id' : 'service_job_id'
    const payments = this.db.prepare(`
      SELECT id,${column} AS jobId,payment_method AS method,amount_cents AS amountCents,
        reference,status,recorded_by AS recordedBy,created_at AS createdAt,completed_at AS completedAt
      FROM transaction_payments WHERE ${column}=? ORDER BY created_at,id
    `).all(jobId)
    const reversals = this.db.prepare(`
      SELECT id,amount_cents AS amountCents,refund_method AS refundMethod,reason,status,
        authorized_by AS authorizedBy,recorded_by AS recordedBy,created_at AS createdAt,completed_at AS completedAt
      FROM payment_reversals WHERE payment_id=? ORDER BY created_at,id
    `)
    return payments.map((payment) => ({ ...payment, reversals: reversals.all(payment.id) }))
  }

  recordJobPayment(userId, input) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    if (!input || typeof input !== 'object' || Boolean(input.repairJobId) === Boolean(input.serviceJobId)) {
      throw new Error('Choose exactly one repair or service job for this payment.')
    }
    const isRepair = Boolean(input.repairJobId)
    const jobId = isRepair ? input.repairJobId : input.serviceJobId
    const table = isRepair ? 'repair_jobs' : 'service_jobs'
    const job = this.db.prepare(`SELECT id,job_number,status FROM ${table} WHERE id=?`).get(jobId)
    if (!job || job.status === 'CANCELLED') throw new Error('An active job is required to collect payment.')
    const payments = Array.isArray(input.payments) ? input.payments : [input]
    if (!payments.length) throw new Error('Add at least one payment.')
    let rows = []
    this.transaction(() => {
      const current = isRepair ? this.getRepairJob(jobId, userId) : this.getServiceJob(jobId, userId)
      let remaining = current.balanceCents - current.pendingCents
      if (remaining < 0) throw new Error('Pending payments already exceed the job balance.')
      const now = new Date().toISOString()
      for (const payment of payments) {
        const method = payment.method
        if (!['cash', 'mpesa', 'bank', 'card'].includes(method)) throw new Error('Choose a valid job payment method.')
        const amountCents = requirePositiveInteger(payment.amountCents, 'Payment amount')
        if (amountCents > remaining) throw new Error('Payment cannot exceed the remaining job balance.')
        const reference = typeof payment.reference === 'string' && payment.reference.trim()
          ? requireText(payment.reference, 'Payment reference', 100)
          : null
        if (['bank', 'card'].includes(method) && !reference) {
          throw new Error(`${method.toUpperCase()} payments require a transaction reference.`)
        }
        if (reference) {
          const existing = this.db.prepare('SELECT * FROM transaction_payments WHERE reference=?').get(reference)
          if (existing) {
            const linkedId = isRepair ? existing.repair_job_id : existing.service_job_id
            if (linkedId === jobId && existing.amount_cents === amountCents && existing.payment_method === method && existing.status === 'completed') {
              rows.push(existing)
              continue
            }
            throw new Error('That payment reference has already been used.')
          }
        }
        const id = crypto.randomUUID()
        const status = method === 'mpesa' ? 'pending' : 'completed'
        const column = isRepair ? 'repair_job_id' : 'service_job_id'
        this.db.prepare(`
          INSERT INTO transaction_payments
            (id,${column},transaction_id,payment_method,amount_cents,reference,status,recorded_by,created_at,completed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, jobId, job.job_number, method, amountCents, reference, status, userId, now, status === 'completed' ? now : null)
        rows.push(this.db.prepare('SELECT * FROM transaction_payments WHERE id=?').get(id))
        remaining -= amountCents
        this.addAudit(userId, 'job.payment_recorded', isRepair ? 'repair_job' : 'service_job', jobId,
          `${amountCents} cents ${method} ${status}`)
      }
    })
    return rows.map((row) => ({
      id: row.id, jobId, method: row.payment_method, amountCents: row.amount_cents,
      reference: row.reference, status: row.status, createdAt: row.created_at,
    }))
  }

  attachJobPaymentCheckoutRequest(userId, paymentId, checkoutRequestId) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    const id = requireText(checkoutRequestId, 'Daraja checkout request ID', 120)
    const payment = this.db.prepare(`
      SELECT id,status,payment_method,reference FROM transaction_payments
      WHERE id=? AND (repair_job_id IS NOT NULL OR service_job_id IS NOT NULL)
    `).get(paymentId)
    if (!payment || payment.payment_method !== 'mpesa' || payment.status !== 'pending') {
      throw new Error('A pending job M-Pesa payment is required.')
    }
    if (payment.reference && payment.reference !== id) throw new Error('This payment is already linked to a different Daraja request.')
    this.db.prepare('UPDATE transaction_payments SET reference=? WHERE id=?').run(id, paymentId)
    return { paymentId, checkoutRequestId: id }
  }

  reconcileJobMpesaPayment(userId, paymentId, resultStatus, checkoutRequestId) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    if (!['successful', 'failed', 'pending'].includes(resultStatus)) throw new Error('Daraja returned an invalid payment status.')
    const payment = this.db.prepare(`
      SELECT id,status,payment_method,reference FROM transaction_payments
      WHERE id=? AND (repair_job_id IS NOT NULL OR service_job_id IS NOT NULL)
    `).get(paymentId)
    if (!payment || payment.payment_method !== 'mpesa' || payment.status !== 'pending') throw new Error('Pending job M-Pesa payment was not found.')
    if (!payment.reference || payment.reference !== checkoutRequestId) throw new Error('Daraja request does not match this job payment.')
    if (resultStatus === 'pending') return { id: paymentId, status: 'pending' }
    const now = new Date().toISOString()
    const status = resultStatus === 'successful' ? 'completed' : 'failed'
    this.db.prepare('UPDATE transaction_payments SET status=?,completed_at=? WHERE id=?').run(status, status === 'completed' ? now : null, paymentId)
    this.addAudit(userId, `job.payment.${status}`, 'transaction_payment', paymentId, `Verified Daraja status ${status}`)
    return { id: paymentId, status }
  }

  failPendingJobMpesaPayment(userId, paymentId, reason) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    const payment = this.db.prepare(`
      SELECT id FROM transaction_payments
      WHERE id=? AND payment_method='mpesa' AND status='pending'
        AND (repair_job_id IS NOT NULL OR service_job_id IS NOT NULL)
    `).get(paymentId)
    if (!payment) throw new Error('Pending job M-Pesa payment was not found.')
    this.db.prepare("UPDATE transaction_payments SET status='failed' WHERE id=?").run(paymentId)
    this.addAudit(userId, 'job.payment.failed', 'transaction_payment', paymentId, requireText(reason, 'Failure reason', 300))
    return { id: paymentId, status: 'failed' }
  }

  reverseJobPayment(userId, input) {
    this.requireRepairRole(userId, ['administrator'])
    if (!input || typeof input !== 'object') throw new Error('Payment reversal details are required.')
    const amount = requirePositiveInteger(input.amountCents, 'Reversal amount')
    if (!['cash', 'mpesa', 'bank', 'card'].includes(input.refundMethod)) throw new Error('Choose a valid refund method.')
    const reason = requireText(input.reason, 'Reversal reason', 300)
    const payment = this.db.prepare(`
      SELECT * FROM transaction_payments WHERE id=? AND (repair_job_id IS NOT NULL OR service_job_id IS NOT NULL)
    `).get(input.paymentId)
    if (!payment || payment.status !== 'completed') throw new Error('Only completed job payments can be reversed.')
    const reversed = this.db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS amount FROM payment_reversals WHERE payment_id=? AND status IN ('pending','completed')").get(payment.id).amount
    if (reversed + amount > payment.amount_cents) throw new Error('Reversal would exceed the unrefunded payment amount.')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    const status = input.refundMethod === 'mpesa' ? 'pending' : 'completed'
    this.db.prepare(`
      INSERT INTO payment_reversals
        (id,payment_id,amount_cents,refund_method,reason,status,authorized_by,recorded_by,created_at,completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, payment.id, amount, input.refundMethod, reason, status, userId, userId, now, status === 'completed' ? now : null)
    this.addAudit(userId, status === 'completed' ? 'job.payment_reversed' : 'job.payment_reversal_pending',
      'transaction_payment', payment.id, `${amount} cents via ${input.refundMethod}`, reason)
    return this.db.prepare('SELECT * FROM payment_reversals WHERE id=?').get(id)
  }

  completeJobPaymentReversal(userId, reversalId) {
    this.requireRepairRole(userId, ['administrator'])
    const reversal = this.db.prepare('SELECT * FROM payment_reversals WHERE id=?').get(reversalId)
    if (!reversal) throw new Error('Payment reversal was not found.')
    if (reversal.status !== 'pending') throw new Error('Only a pending refund can be confirmed.')
    const now = new Date().toISOString()
    this.db.prepare("UPDATE payment_reversals SET status='completed',completed_at=? WHERE id=? AND status='pending'")
      .run(now, reversalId)
    this.addAudit(userId, 'job.payment_reversal_completed', 'payment_reversal', reversalId, `${reversal.amount_cents} cents`)
    return this.db.prepare('SELECT * FROM payment_reversals WHERE id=?').get(reversalId)
  }

  getCustomerHistory(customerId, userId) {
    this.requireRepairRole(userId, ['manager', 'cashier'])
    const customer = this.db.prepare(`
      SELECT id,name,phone,email,address,credit_balance_cents AS retailCreditBalanceCents
      FROM customers WHERE id=?
    `).get(customerId)
    if (!customer) throw new Error('Customer was not found.')
    const repairs = this.db.prepare(`
      SELECT r.id,r.job_number AS jobNumber,r.device_type AS deviceType,r.brand,r.model,r.status,
        r.created_at AS createdAt,r.completed_at AS completedAt,r.warranty_until AS warrantyUntil,
        MAX(r.estimated_repair_cost_cents,r.labour_charge_cents + COALESCE((SELECT SUM(quantity*unit_price_cents) FROM repair_job_parts p
          WHERE p.repair_job_id=r.id AND p.status IN ('issued','consumed')),0)) AS totalCents,
        COALESCE((SELECT SUM(tp.amount_cents - COALESCE((SELECT SUM(pr.amount_cents) FROM payment_reversals pr
          WHERE pr.payment_id=tp.id AND pr.status='completed'),0)) FROM transaction_payments tp
          WHERE tp.repair_job_id=r.id AND tp.status='completed'),0) AS paidCents
      FROM repair_jobs r WHERE r.customer_id=? ORDER BY r.created_at DESC
    `).all(customerId).map((job) => ({ ...job, totalCents: Math.round(job.totalCents), balanceCents: Math.max(0, Math.round(job.totalCents) - job.paidCents) }))
    const services = this.db.prepare(`
      SELECT s.id,s.job_number AS jobNumber,s.service_name AS serviceName,s.status,s.created_at AS createdAt,
        s.completed_at AS completedAt,s.amount_cents AS totalCents,
        COALESCE((SELECT SUM(tp.amount_cents - COALESCE((SELECT SUM(pr.amount_cents) FROM payment_reversals pr
          WHERE pr.payment_id=tp.id AND pr.status='completed'),0)) FROM transaction_payments tp
          WHERE tp.service_job_id=s.id AND tp.status='completed'),0) AS paidCents
      FROM service_jobs s WHERE s.customer_id=? ORDER BY s.created_at DESC
    `).all(customerId).map((job) => ({ ...job, balanceCents: Math.max(0, job.totalCents - job.paidCents) }))
    const sales = this.db.prepare(`
      SELECT id,receipt_number AS receiptNumber,total_cents AS totalCents,created_at AS createdAt
      FROM sales WHERE customer_id=? ORDER BY created_at DESC LIMIT 100
    `).all(customerId)
    const payments = this.db.prepare(`
      SELECT tp.id,tp.payment_method AS method,tp.amount_cents AS amountCents,tp.status,tp.reference,
        tp.created_at AS createdAt,COALESCE(r.job_number,s.job_number,sa.receipt_number) AS documentReference
      FROM transaction_payments tp
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN service_jobs s ON s.id=tp.service_job_id
      LEFT JOIN sales sa ON sa.id=tp.sale_id
      WHERE r.customer_id=? OR s.customer_id=? OR sa.customer_id=?
      ORDER BY tp.created_at DESC LIMIT 200
    `).all(customerId, customerId, customerId)
    const creditPayments = this.db.prepare(`
      SELECT cp.id,cp.payment_method AS method,cp.amount_cents AS amountCents,
        'completed' AS status,cp.payment_reference AS reference,cp.created_at AS createdAt,
        COALESCE(c.membership_number,'Customer credit') AS documentReference
      FROM customer_payments cp JOIN customers c ON c.id=cp.customer_id
      WHERE cp.customer_id=? ORDER BY cp.created_at DESC LIMIT 200
    `).all(customerId)
    const reversalPayments = this.db.prepare(`
      SELECT pr.id,pr.refund_method AS method,pr.amount_cents AS amountCents,
        pr.status,pr.reason AS reference,pr.created_at AS createdAt,
        COALESCE(r.job_number,s.job_number) AS documentReference
      FROM payment_reversals pr JOIN transaction_payments tp ON tp.id=pr.payment_id
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN service_jobs s ON s.id=tp.service_job_id
      WHERE r.customer_id=? OR s.customer_id=?
      ORDER BY pr.created_at DESC LIMIT 200
    `).all(customerId, customerId)
    return {
      customer,
      sales,
      repairJobs: repairs,
      serviceJobs: services,
      payments: [...payments, ...creditPayments, ...reversalPayments].sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))).slice(0, 200),
      outstandingBalanceCents: customer.retailCreditBalanceCents + repairs.reduce((sum, job) => sum + job.balanceCents, 0)
        + services.reduce((sum, job) => sum + job.balanceCents, 0),
      activeWarranties: repairs.filter((job) => job.warrantyUntil && job.warrantyUntil >= new Date().toISOString().slice(0, 10)),
    }
  }

  getRepairServiceReport(startDate, endDate, userId) {
    this.requireRepairRole(userId, ['manager'])
    const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
      throw new Error('Report dates must be valid YYYY-MM-DD values in chronological order.')
    }
    const repairs = this.db.prepare(`
      SELECT COUNT(*) AS completedJobs,
        COALESCE(SUM(MAX(r.estimated_repair_cost_cents,r.labour_charge_cents + COALESCE((SELECT SUM(p.quantity*p.unit_price_cents)
          FROM repair_job_parts p WHERE p.repair_job_id=r.id AND p.status IN ('issued','consumed')),0))),0) AS revenueCents,
        COALESCE(SUM(r.parts_cost_cents),0) AS partsCostCents
      FROM repair_jobs r WHERE r.completed_at IS NOT NULL AND date(r.completed_at) BETWEEN ? AND ?
    `).get(startDate, endDate)
    const services = this.db.prepare(`
      SELECT COUNT(*) AS completedJobs,COALESCE(SUM(amount_cents),0) AS revenueCents,
        COALESCE(SUM(labour_cost_cents),0) AS labourCostCents
      FROM service_jobs WHERE completed_at IS NOT NULL AND date(completed_at) BETWEEN ? AND ?
    `).get(startDate, endDate)
    const collections = this.db.prepare(`
      SELECT COALESCE(SUM(tp.amount_cents),0) AS collectedCents
      FROM transaction_payments tp
      WHERE tp.status='completed' AND date(tp.created_at) BETWEEN ? AND ?
        AND (tp.repair_job_id IS NOT NULL OR tp.service_job_id IS NOT NULL)
    `).get(startDate, endDate).collectedCents
    const reversals = this.db.prepare(`
      SELECT COALESCE(SUM(pr.amount_cents),0) AS reversedCents
      FROM payment_reversals pr JOIN transaction_payments tp ON tp.id=pr.payment_id
      WHERE pr.status='completed' AND date(pr.created_at) BETWEEN ? AND ?
        AND (tp.repair_job_id IS NOT NULL OR tp.service_job_id IS NOT NULL)
    `).get(startDate, endDate).reversedCents
    const outstanding = this.db.prepare(`
      SELECT COALESCE(SUM(totalCents-paidCents),0) AS amountCents FROM (
        SELECT MAX(r.estimated_repair_cost_cents,r.labour_charge_cents + COALESCE((SELECT SUM(p.quantity*p.unit_price_cents)
            FROM repair_job_parts p WHERE p.repair_job_id=r.id AND p.status IN ('issued','consumed')),0)) AS totalCents,
          COALESCE((SELECT SUM(tp.amount_cents - COALESCE((SELECT SUM(pr.amount_cents) FROM payment_reversals pr
            WHERE pr.payment_id=tp.id AND pr.status='completed'),0)) FROM transaction_payments tp
            WHERE tp.repair_job_id=r.id AND tp.status='completed'),0) AS paidCents
        FROM repair_jobs r WHERE r.status NOT IN ('COLLECTED','CANCELLED')
        UNION ALL
        SELECT s.amount_cents AS totalCents,
          COALESCE((SELECT SUM(tp.amount_cents - COALESCE((SELECT SUM(pr.amount_cents) FROM payment_reversals pr
            WHERE pr.payment_id=tp.id AND pr.status='completed'),0)) FROM transaction_payments tp
            WHERE tp.service_job_id=s.id AND tp.status='completed'),0) AS paidCents
        FROM service_jobs s WHERE s.status NOT IN ('COLLECTED','CANCELLED')
      )
    `).get().amountCents
    const completedRepairs = this.db.prepare(`
      SELECT r.job_number AS jobNumber,c.name AS customerName,r.device_type AS deviceType,
        r.brand,r.model,r.completed_at AS completedAt,
        MAX(r.estimated_repair_cost_cents,r.labour_charge_cents + COALESCE((SELECT SUM(p.quantity*p.unit_price_cents)
          FROM repair_job_parts p WHERE p.repair_job_id=r.id AND p.status IN ('issued','consumed')),0)) AS totalCents,
        r.parts_cost_cents AS partsCostCents
      FROM repair_jobs r JOIN customers c ON c.id=r.customer_id
      WHERE r.completed_at IS NOT NULL AND date(r.completed_at) BETWEEN ? AND ?
      ORDER BY r.completed_at DESC
    `).all(startDate, endDate).map((job) => ({ ...job, totalCents: Math.round(job.totalCents) }))
    const completedServices = this.db.prepare(`
      SELECT s.job_number AS jobNumber,c.name AS customerName,s.service_name AS serviceName,
        s.completed_at AS completedAt,s.amount_cents AS totalCents,s.labour_cost_cents AS labourCostCents
      FROM service_jobs s LEFT JOIN customers c ON c.id=s.customer_id
      WHERE s.completed_at IS NOT NULL AND date(s.completed_at) BETWEEN ? AND ?
      ORDER BY s.completed_at DESC
    `).all(startDate, endDate)
    const paymentEntries = this.db.prepare(`
      SELECT tp.id,COALESCE(r.job_number,s.job_number,'—') AS jobNumber,
        COALESCE(rc.name,sc.name,'Walk-in customer') AS customerName,
        tp.payment_method AS method,tp.amount_cents AS amountCents,tp.status,
        tp.reference,tp.created_at AS createdAt,'collection' AS entryType
      FROM transaction_payments tp
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN customers rc ON rc.id=r.customer_id
      LEFT JOIN service_jobs s ON s.id=tp.service_job_id
      LEFT JOIN customers sc ON sc.id=s.customer_id
      WHERE tp.status='completed' AND date(tp.created_at) BETWEEN ? AND ?
        AND (tp.repair_job_id IS NOT NULL OR tp.service_job_id IS NOT NULL)
      UNION ALL
      SELECT pr.id,COALESCE(r.job_number,s.job_number,'—') AS jobNumber,
        COALESCE(rc.name,sc.name,'Walk-in customer') AS customerName,
        pr.refund_method AS method,-pr.amount_cents AS amountCents,pr.status,
        pr.reason AS reference,pr.completed_at AS createdAt,'reversal' AS entryType
      FROM payment_reversals pr
      JOIN transaction_payments tp ON tp.id=pr.payment_id
      LEFT JOIN repair_jobs r ON r.id=tp.repair_job_id
      LEFT JOIN customers rc ON rc.id=r.customer_id
      LEFT JOIN service_jobs s ON s.id=tp.service_job_id
      LEFT JOIN customers sc ON sc.id=s.customer_id
      WHERE pr.status='completed' AND date(pr.completed_at) BETWEEN ? AND ?
        AND (tp.repair_job_id IS NOT NULL OR tp.service_job_id IS NOT NULL)
      ORDER BY createdAt DESC
    `).all(startDate, endDate, startDate, endDate)
    const stockMovements = this.db.prepare(`
      SELECT sm.created_at AS createdAt,sm.reason,sm.movement_type AS movementType,
        sm.delta,sm.reference_number AS referenceNumber,p.name AS productName
      FROM stock_movements sm JOIN products p ON p.id=sm.product_id
      WHERE date(sm.created_at) BETWEEN ? AND ?
        AND sm.reference_number IN (SELECT job_number FROM repair_jobs)
        AND sm.movement_type IN ('repair_issue','repair_return')
      ORDER BY sm.created_at DESC
    `).all(startDate, endDate)
    return {
      startDate,
      endDate,
      repair: { completedJobs: repairs.completedJobs, completedRevenueCents: Math.round(repairs.revenueCents), partsCostCents: Math.round(repairs.partsCostCents), jobs: completedRepairs },
      service: { completedJobs: services.completedJobs, completedRevenueCents: services.revenueCents, labourCostCents: services.labourCostCents, jobs: completedServices },
      grossProfitCents: Math.round(repairs.revenueCents) + services.revenueCents - Math.round(repairs.partsCostCents) - services.labourCostCents,
      collectedCents: collections - reversals,
      outstandingBalanceCents: outstanding,
      paymentEntries,
      stockMovements,
    }
  }
  listCustomers(search = '') {
    if (typeof search !== 'string') search = ''
    const query = `%${search.trim().toLowerCase()}%`
    return this.db.prepare(`
      SELECT * FROM customers
      WHERE lower(name) LIKE ? OR lower(COALESCE(phone,'')) LIKE ? OR lower(COALESCE(membership_number,'')) LIKE ?
      ORDER BY name COLLATE NOCASE
    `).all(query, query, query)
  }

  saveCustomer(input, userId) {
    if (!input || typeof input !== 'object') throw new Error('Customer details are required.')
    const name = requireText(input.name, 'Customer name', 120)
    const phone = typeof input.phone === 'string' && input.phone.trim() ? normalizePhone(input.phone) : null
    if (phone && !/^254\d{9}$/.test(phone)) throw new Error('Customer phone must use 254XXXXXXXXX format.')
    let id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    if (!input.id && phone) {
      const existingByPhone = this.db.prepare('SELECT id FROM customers WHERE phone=?').get(phone)
      if (existingByPhone) id = existingByPhone.id
    }
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT id FROM customers WHERE id=?').get(id)
    const creditLimit = Number.isSafeInteger(input.creditLimitCents) && input.creditLimitCents >= 0 ? input.creditLimitCents : 0
    if (existing) {
      this.db.prepare(`
        UPDATE customers SET name=?,phone=?,email=?,address=?,membership_number=?,credit_limit_cents=?,updated_at=? WHERE id=?
      `).run(name, phone, input.email || null, input.address || null, input.membershipNumber || null, creditLimit, now, id)
    } else {
      this.db.prepare(`
        INSERT INTO customers
          (id,name,phone,email,address,membership_number,credit_limit_cents,credit_balance_cents,loyalty_points,active,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?)
      `).run(id, name, phone, input.email || null, input.address || null, input.membershipNumber || null, creditLimit, now, now)
    }
    this.addAudit(userId, existing ? 'customer.update' : 'customer.create', 'customer', id, `Customer ${name}`, null)
    return this.db.prepare('SELECT * FROM customers WHERE id=?').get(id)
  }

  createRepairCustomer(input, userId) {
    this.requireRepairRole(userId, ['manager', 'cashier', 'technician'])
    if (input && typeof input === 'object' && input.id) {
      throw new Error('Service staff can create customers but cannot edit existing customer records here.')
    }
    if (input && typeof input.phone === 'string' && input.phone.trim()) {
      const phone = normalizePhone(input.phone)
      if (this.db.prepare('SELECT id FROM customers WHERE phone=?').get(phone)) {
        throw new Error('A customer with this phone number already exists. Select that customer instead.')
      }
    }
    return this.saveCustomer(input, userId)
  }

  recordCustomerPayment(userId, customerId, amountCents, paymentMethod, reference = '', transactionDate = null) {
    return this.recordCustomerPayments(userId, customerId, [{
      method: paymentMethod,
      amountCents,
      reference,
    }], null, null, transactionDate)
  }

  recordCustomerPayments(userId, customerId, payments, saleIds = null, idempotencyKey = null, transactionDate = null) {
    if (!Array.isArray(payments) || payments.length === 0) throw new Error('Add at least one payment.')
    const paymentDate = requireTransactionDate(transactionDate, 'Payment date')
    const key = idempotencyKey || crypto.randomUUID()
    const existing = this.db.prepare('SELECT * FROM customer_payments WHERE idempotency_key=?').get(key)
    if (existing) return this.db.prepare('SELECT * FROM customer_payments WHERE idempotency_key=?').all(key)
    return this.transaction(() => {
      const customer = this.db.prepare('SELECT * FROM customers WHERE id=?').get(customerId)
      if (!customer) throw new Error('Customer was not found.')
      let totalPaymentCents = 0
      const normalized = []
      const references = new Set()
      for (const payment of payments) {
        if (!payment || !['cash','mpesa','bank','card'].includes(payment.method)) throw new Error('Invalid customer payment method.')
        const amountCents = requirePositiveInteger(payment.amountCents, 'Payment amount')
        const reference = payment.method === 'cash'
          ? null
          : requireText(payment.reference, `${payment.method.toUpperCase()} payment reference`, 100)
        if (reference) {
          if (references.has(reference) || this.db.prepare('SELECT id FROM customer_payments WHERE payment_reference=?').get(reference)) {
            throw new Error('That customer payment reference has already been used.')
          }
          references.add(reference)
        }
        totalPaymentCents += amountCents
        normalized.push({ method: payment.method, amountCents, reference })
      }
      if (totalPaymentCents <= 0) throw new Error('Payment amount must be positive.')
      if (customer.credit_balance_cents < totalPaymentCents) throw new Error('Payment amount exceeds the customer outstanding balance.')

      const previousBalance = customer.credit_balance_cents
      const now = new Date().toISOString()
      let remaining = totalPaymentCents
      const allocations = []
      const selectedIds = Array.isArray(saleIds) && saleIds.length > 0
        ? new Set(saleIds.map((saleId) => Number(saleId)).filter((saleId) => Number.isSafeInteger(saleId) && saleId > 0))
        : null
      const sales = this.db.prepare(`
        SELECT id, balance_cents, receipt_number, created_at
        FROM sales
        WHERE customer_id=? AND balance_cents>0
        ORDER BY created_at ASC, id ASC
      `).all(customerId)
      for (const sale of sales) {
        if (remaining <= 0) break
        if (selectedIds && !selectedIds.has(Number(sale.id))) continue
        const allocated = Math.min(remaining, sale.balance_cents)
        allocations.push({ saleId: Number(sale.id), amountCents: allocated })
        remaining -= allocated
      }
      if (remaining > 0) throw new Error('The selected receipts do not cover the payment amount.')

      const paymentReceiptNumber = `PAY${String(Date.now()).slice(-10)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`
      const customerPaymentIds = []
      for (const payment of normalized) {
        const id = crypto.randomUUID()
        customerPaymentIds.push(id)
        this.db.prepare(`
          INSERT INTO customer_payments
            (id,customer_id,amount_cents,payment_method,payment_reference,recorded_by,created_at,sale_id,payment_receipt_number,previous_balance_cents,new_balance_cents,idempotency_key,transaction_date)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
        `).run(
          id, customerId, payment.amountCents, payment.method, payment.reference,
          userId, now, paymentReceiptNumber,
          previousBalance,
          previousBalance - totalPaymentCents,
          `${key}:${payment.method}:${payment.reference || 'cash'}`,
          paymentDate,
        )
      }
      for (const allocation of allocations) {
        const sale = this.db.prepare('SELECT balance_cents, total_cents, amount_paid_cents FROM sales WHERE id=?').get(allocation.saleId)
        const newBalance = sale.balance_cents - allocation.amountCents
        const newPaid = sale.amount_paid_cents + allocation.amountCents
        this.db.prepare(`
          UPDATE sales SET balance_cents=?, amount_paid_cents=?, payment_status=?,
                           updated_at=COALESCE(updated_at,?)
          WHERE id=?
        `).run(
          newBalance,
          newPaid,
          newBalance === 0 ? 'fully_paid' : 'partially_paid',
          now,
          allocation.saleId,
        )
        this.db.prepare(`
          INSERT INTO credit_payment_allocations
            (id,customer_payment_id,sale_id,amount_cents,created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), customerPaymentIds[0], allocation.saleId, allocation.amountCents, now)
      }
      this.db.prepare('UPDATE customers SET credit_balance_cents=credit_balance_cents-?, updated_at=? WHERE id=?')
        .run(totalPaymentCents, now, customerId)
      this.addAudit(userId, 'customer.payment', 'customer', customerId, `Received ${totalPaymentCents} cents; payment receipt ${paymentReceiptNumber}`, null)
      return {
        paymentReceiptNumber,
        customerId,
        amountCents: totalPaymentCents,
        previousBalanceCents: previousBalance,
        newBalanceCents: previousBalance - totalPaymentCents,
        payments: normalized,
        allocations,
        createdAt: now,
      }
    })
  }

  getCreditDashboard() {
    const outstanding = this.db.prepare(`
      SELECT
        c.id,c.name,c.phone,c.credit_limit_cents,c.credit_balance_cents,
        COUNT(DISTINCT CASE WHEN s.balance_cents>0 THEN s.id END) AS outstanding_transactions,
        MAX(CASE WHEN cp.transaction_date IS NOT NULL THEN cp.transaction_date END) AS last_payment_date
      FROM customers c
      LEFT JOIN sales s ON s.customer_id=c.id
      LEFT JOIN customer_payments cp ON cp.customer_id=c.id
      WHERE c.credit_balance_cents>0
      GROUP BY c.id
      ORDER BY c.credit_balance_cents DESC
    `).all()
    const collectedToday = this.db.prepare(`
      SELECT COALESCE(SUM(amount_cents),0) AS amount
      FROM customer_payments
      WHERE transaction_date=?
    `).get(nairobiDate()).amount
    const overdueBalance = this.db.prepare(`
      SELECT COALESCE(SUM(balance_cents),0) AS amount
      FROM sales
      WHERE customer_id IS NOT NULL AND balance_cents>0
        AND due_date IS NOT NULL AND due_date<?
    `).get(nairobiDate()).amount
    return {
      totalOutstandingCents: outstanding.reduce((sum, row) => sum + row.credit_balance_cents, 0),
      customersOwing: outstanding.length,
      collectedTodayCents: collectedToday,
      overdueBalanceCents: overdueBalance,
      customers: outstanding,
    }
  }

  getCustomerCreditProfile(customerId) {
    const customer = this.db.prepare('SELECT * FROM customers WHERE id=?').get(customerId)
    if (!customer) throw new Error('Customer was not found.')
    const purchases = this.db.prepare(`
      SELECT s.id,s.receipt_number,s.created_at,s.total_cents,s.amount_paid_cents,
             s.balance_cents,s.payment_status,s.due_date,
             (SELECT COUNT(*) FROM sale_items WHERE sale_id=s.id) AS item_count
      FROM sales s
      WHERE s.customer_id=?
      ORDER BY s.created_at DESC,s.id DESC
    `).all(customerId)
    const payments = this.db.prepare(`
      SELECT cp.*,u.name AS recorded_by_name
      FROM customer_payments cp
      LEFT JOIN users u ON u.id=cp.recorded_by
      WHERE cp.customer_id=?
      ORDER BY cp.transaction_date DESC,cp.created_at DESC
    `).all(customerId)
    return {
      customer,
      purchases,
      payments,
      totalPurchasesCents: purchases.reduce((sum, sale) => sum + sale.total_cents, 0),
      totalPaymentsCents: payments.reduce((sum, payment) => sum + payment.amount_cents, 0),
    }
  }

  listPromotions() {
    return this.db.prepare('SELECT * FROM promotion_rules ORDER BY active DESC, name COLLATE NOCASE').all()
  }

  savePromotion(input, userId) {
    if (!input || typeof input !== 'object') throw new Error('Promotion details are required.')
    const name = requireText(input.name, 'Promotion name', 120)
    if (!['percentage','fixed','bogo','bundle','buy_x_save_y'].includes(input.discountType)) throw new Error('Invalid promotion discount type.')
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT id FROM promotion_rules WHERE id=?').get(id)
    if (existing) {
      this.db.prepare(`
        UPDATE promotion_rules SET name=?,discount_type=?,discount_value=?,coupon_code=?,department=?,category=?,
          brand=?,customer_id=?,minimum_quantity=?,start_at=?,end_at=?,active=? WHERE id=?
      `).run(name, input.discountType, input.discountValue || 0, input.couponCode || null, input.department || null,
        input.category || null, input.brand || null, input.customerId || null, input.minimumQuantity || 1,
        input.startAt || null, input.endAt || null, input.active === false ? 0 : 1, id)
    } else {
      this.db.prepare(`
        INSERT INTO promotion_rules
          (id,name,discount_type,discount_value,coupon_code,department,category,brand,customer_id,minimum_quantity,start_at,end_at,active,created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, name, input.discountType, input.discountValue || 0, input.couponCode || null,
        input.department || null, input.category || null, input.brand || null, input.customerId || null,
        input.minimumQuantity || 1, input.startAt || null, input.endAt || null, input.active === false ? 0 : 1, now)
    }
    this.addAudit(userId, existing ? 'promotion.update' : 'promotion.create', 'promotion', id, `Promotion ${name}`, null)
    return this.db.prepare('SELECT * FROM promotion_rules WHERE id=?').get(id)
  }

  listExpenses() {
    return this.db.prepare(`
      SELECT e.*,u.name AS recorded_by_name
      FROM expenses e LEFT JOIN users u ON u.id=e.recorded_by
      ORDER BY e.created_at DESC
    `).all()
  }

  recordExpense(userId, input) {
    if (!input || typeof input !== 'object') throw new Error('Expense details are required.')
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new Error('Expense amount must be positive.')
    const paymentMethod = input.paymentMethod || 'cash'
    if (!['cash', 'mpesa', 'bank', 'card'].includes(paymentMethod)) throw new Error('Choose a valid expense payment method.')
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO expenses (id,category,description,amount_cents,payment_method,recorded_by,attachment,created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, requireText(input.category, 'Expense category', 80), requireText(input.description, 'Expense description', 300),
      input.amountCents, paymentMethod, userId, input.attachment || null, now)
    this.addAudit(userId, 'expense.create', 'expense', id, input.description, null)
    return this.db.prepare('SELECT * FROM expenses WHERE id=?').get(id)
  }

  getFinancialSummary() {
    const sales = this.db.prepare('SELECT COALESCE(SUM(total_cents),0) AS revenue FROM sales').get().revenue
    const costs = this.db.prepare(`
      SELECT COALESCE(SUM(si.unit_cost_cents*si.quantity),0) AS cost
      FROM sale_items si
    `).get().cost
    const refunds = this.db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS amount FROM sales_refunds').get().amount
    const expenses = this.db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS amount FROM expenses').get().amount
    const gross = sales - refunds - costs
    return {
      salesRevenueCents: sales,
      costOfGoodsSoldCents: costs,
      refundCents: refunds,
      grossProfitCents: gross,
      operatingExpensesCents: expenses,
      netProfitEstimateCents: gross - expenses,
    }
  }

  getFinancialReport(startDate, endDate) {
    const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
      throw new Error('Report dates must be valid YYYY-MM-DD values in chronological order.')
    }
    const betweenDates = (column) => `date(${column}) BETWEEN ? AND ?`
    const range = [startDate, endDate]
    const sales = this.db.prepare(`
      SELECT COUNT(*) AS count,
        COALESCE(SUM(total_cents),0) AS totalCents,
        COALESCE(SUM(amount_paid_cents),0) AS paidCents,
        COALESCE(SUM(balance_cents),0) AS balanceCents,
        COALESCE(SUM(discount_cents),0) AS discountCents
      FROM sales WHERE ${betweenDates('created_at')}
    `).get(...range)
    const spanDays = Math.floor((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000)
    const salesBucket = spanDays <= 31 ? "date(created_at)" : "strftime('%Y-%m', created_at)"
    const salesTrend = this.db.prepare(`
      SELECT ${salesBucket} AS period, COUNT(*) AS count,
        COALESCE(SUM(total_cents),0) AS totalCents,
        COALESCE(SUM(amount_paid_cents),0) AS paidCents
      FROM sales
      WHERE ${betweenDates('created_at')}
      GROUP BY period ORDER BY period
    `).all(...range)
    const paymentsByMethod = this.db.prepare(`
      SELECT payment_method AS method, COALESCE(SUM(amount_cents),0) AS amountCents, COUNT(*) AS count
      FROM transaction_payments
      WHERE status='completed' AND ${betweenDates('created_at')}
      GROUP BY payment_method ORDER BY payment_method
    `).all(...range)
    const creditCollections = this.db.prepare(`
      SELECT COALESCE(SUM(amount_cents),0) AS amountCents, COUNT(*) AS count
      FROM customer_payments WHERE ${betweenDates('transaction_date')}
    `).get(...range)
    const currentCustomerCreditCents = this.db.prepare(`
      SELECT COALESCE(SUM(balance_cents),0) AS amountCents
      FROM sales WHERE balance_cents > 0
    `).get().amountCents
    const expenses = this.db.prepare(`
      SELECT category, COALESCE(SUM(amount_cents),0) AS amountCents, COUNT(*) AS count
      FROM expenses WHERE ${betweenDates('created_at')}
      GROUP BY category ORDER BY category
    `).all(...range)
    const refunds = this.db.prepare(`
      SELECT COALESCE(SUM(amount_cents),0) AS amountCents, COUNT(*) AS count
      FROM sales_refunds WHERE ${betweenDates('created_at')}
    `).get(...range)
    const purchases = this.db.prepare(`
      SELECT p.purchase_reference AS reference, p.invoice_number AS invoice,
        p.purchase_date AS date, s.name AS supplier,
        p.total_cents AS totalCents, p.paid_cents AS paidCents,
        MAX(p.total_cents-p.paid_cents,0) AS balanceCents
      FROM supermarket_purchases p
      JOIN supermarket_suppliers s ON s.id=p.supplier_id
      WHERE ${betweenDates('p.purchase_date')}
      ORDER BY p.purchase_date DESC
    `).all(...range)
    const supplierBalances = this.db.prepare(`
      SELECT name, outstanding_balance_cents AS balanceCents
      FROM supermarket_suppliers WHERE outstanding_balance_cents > 0
      ORDER BY name COLLATE NOCASE
    `).all()
    const creditorBalances = this.db.prepare(`
      SELECT name, balance_cents AS balanceCents
      FROM creditors WHERE active=1 AND balance_cents > 0
      ORDER BY name COLLATE NOCASE
    `).all()
    const stockMovements = this.db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(delta),0) AS netQuantity
      FROM stock_movements WHERE ${betweenDates('created_at')}
    `).get(...range)
    return {
      startDate,
      endDate,
      sales,
      salesTrend,
      paymentsByMethod,
      creditCollections: { ...creditCollections, currentOutstandingCents: currentCustomerCreditCents },
      expenses,
      refunds,
      purchases,
      supplierBalances,
      creditorBalances,
      stockMovements,
    }
  }

  getOverviewAnalytics(startDate, endDate) {
    const isValidDate = (value) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
      const parsed = new Date(`${value}T00:00:00.000Z`)
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    }
    if (!isValidDate(startDate) || !isValidDate(endDate) || startDate > endDate) {
      throw new Error('Overview dates must be valid YYYY-MM-DD values in chronological order.')
    }

    const start = new Date(`${startDate}T00:00:00.000Z`)
    const end = new Date(`${endDate}T00:00:00.000Z`)
    const spanDays = Math.floor((end.getTime() - start.getTime()) / 86400000) + 1
    const previousEnd = new Date(start.getTime() - 86400000)
    const previousStart = new Date(previousEnd.getTime() - (spanDays - 1) * 86400000)
    const toDateString = (date) => date.toISOString().slice(0, 10)
    const comparisonStartDate = toDateString(previousStart)
    const comparisonEndDate = toDateString(previousEnd)
    const localDate = (column) => `date(${column}, '+3 hours')`

    const readPeriod = (periodStart, periodEnd) => {
      const range = [periodStart, periodEnd]
      const sales = this.db.prepare(`
        SELECT COUNT(*) AS transactionCount,
          COALESCE(SUM(total_cents),0) AS salesBeforeRefundsCents,
          COALESCE(SUM(discount_cents),0) AS discountsCents,
          COALESCE(AVG(total_cents),0) AS averageOrderCents
        FROM sales
        WHERE ${localDate('created_at')} BETWEEN ? AND ?
      `).get(...range)
      const refunds = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS refundCents
        FROM sales_refunds
        WHERE ${localDate('created_at')} BETWEEN ? AND ?
      `).get(...range)
      const costs = this.db.prepare(`
        SELECT COALESCE(SUM(si.unit_cost_cents * si.quantity),0) AS costOfGoodsSoldCents,
          SUM(CASE WHEN si.unit_cost_cents > 0 THEN 1 ELSE 0 END) AS costedSaleLines,
          COUNT(*) AS totalSaleLines
        FROM sale_items si
        JOIN sales s ON s.id=si.sale_id
        WHERE ${localDate('s.created_at')} BETWEEN ? AND ?
      `).get(...range)
      const returnedCosts = this.db.prepare(`
        SELECT COALESCE(SUM(si.unit_cost_cents * ri.quantity),0) AS returnedCostCents
        FROM refund_items ri
        JOIN sales_refunds sr ON sr.id=ri.refund_id
        JOIN sale_items si ON si.id=ri.sale_item_id
        WHERE ri.restock=1 AND ${localDate('sr.created_at')} BETWEEN ? AND ?
      `).get(...range)
      const expenses = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS operatingExpensesCents
        FROM expenses
        WHERE ${localDate('created_at')} BETWEEN ? AND ?
      `).get(...range)
      const customerCollections = this.db.prepare(`
        SELECT COALESCE(SUM(amount_cents),0) AS customerCollectionsCents
        FROM customer_payments
        WHERE ${localDate('transaction_date')} BETWEEN ? AND ?
      `).get(...range)
      const netSalesCents = sales.salesBeforeRefundsCents - refunds.refundCents
      const costOfGoodsSoldCents = costs.costOfGoodsSoldCents - returnedCosts.returnedCostCents
      const grossProfitCents = netSalesCents - costOfGoodsSoldCents
      return {
        transactionCount: sales.transactionCount,
        salesBeforeRefundsCents: sales.salesBeforeRefundsCents,
        refundCents: refunds.refundCents,
        netSalesCents,
        discountsCents: sales.discountsCents,
        customerCollectionsCents: customerCollections.customerCollectionsCents,
        averageOrderCents: Math.round(sales.averageOrderCents),
        costOfGoodsSoldCents,
        returnedCostCents: returnedCosts.returnedCostCents,
        grossProfitCents,
        operatingExpensesCents: expenses.operatingExpensesCents,
        estimatedNetProfitCents: grossProfitCents - expenses.operatingExpensesCents,
        costedSaleLines: costs.costedSaleLines || 0,
        totalSaleLines: costs.totalSaleLines || 0,
      }
    }

    const current = readPeriod(startDate, endDate)
    const previous = readPeriod(comparisonStartDate, comparisonEndDate)
    const granularity = spanDays <= 31 ? 'day' : spanDays <= 180 ? 'week' : 'month'
    const bucket = granularity === 'day'
      ? "date(s.created_at, '+3 hours')"
      : granularity === 'week'
        ? "date(datetime(s.created_at, '+3 hours'), 'weekday 0', '-6 days')"
        : "strftime('%Y-%m', datetime(s.created_at, '+3 hours'))"
    const refundBucket = granularity === 'day'
      ? "date(sr.created_at, '+3 hours')"
      : granularity === 'week'
        ? "date(datetime(sr.created_at, '+3 hours'), 'weekday 0', '-6 days')"
        : "strftime('%Y-%m', datetime(sr.created_at, '+3 hours'))"
    const salesTrend = this.db.prepare(`
      SELECT ${bucket} AS period, COUNT(*) AS count,
        COALESCE(SUM(s.total_cents),0) AS totalCents
      FROM sales s
      WHERE ${localDate('s.created_at')} BETWEEN ? AND ?
      GROUP BY period ORDER BY period
    `).all(startDate, endDate)
    const refundTrend = this.db.prepare(`
      SELECT ${refundBucket} AS period, COALESCE(SUM(sr.amount_cents),0) AS refundCents
      FROM sales_refunds sr
      WHERE ${localDate('sr.created_at')} BETWEEN ? AND ?
      GROUP BY period ORDER BY period
    `).all(startDate, endDate)
    const salesByPeriod = new Map(salesTrend.map((row) => [row.period, row]))
    const refundsByPeriod = new Map(refundTrend.map((row) => [row.period, row.refundCents]))
    const toBucketStart = (value) => {
      const date = new Date(`${value}T00:00:00.000Z`)
      if (granularity === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
      if (granularity === 'month') date.setUTCDate(1)
      return date
    }
    const cursor = toBucketStart(startDate)
    const lastBucket = toBucketStart(endDate)
    const salesSeries = []
    while (cursor <= lastBucket) {
      const period = granularity === 'month' ? toDateString(cursor).slice(0, 7) : toDateString(cursor)
      const sale = salesByPeriod.get(period)
      const refundCents = refundsByPeriod.get(period) || 0
      const totalCents = sale ? sale.totalCents : 0
      salesSeries.push({
        period,
        count: sale ? sale.count : 0,
        totalCents,
        refundCents,
        netSalesCents: totalCents - refundCents,
      })
      if (granularity === 'day') cursor.setUTCDate(cursor.getUTCDate() + 1)
      else if (granularity === 'week') cursor.setUTCDate(cursor.getUTCDate() + 7)
      else cursor.setUTCMonth(cursor.getUTCMonth() + 1)
    }

    const paymentMix = this.db.prepare(`
      SELECT method, SUM(amountCents) AS amountCents, SUM(paymentCount) AS count
      FROM (
        SELECT payment_method AS method, amount_cents AS amountCents, 1 AS paymentCount, created_at
        FROM transaction_payments WHERE status='completed'
        UNION ALL
        SELECT payment_method AS method, amount_cents AS amountCents, 1 AS paymentCount, transaction_date AS created_at
        FROM customer_payments
      )
      WHERE ${localDate('created_at')} BETWEEN ? AND ?
      GROUP BY method ORDER BY amountCents DESC
    `).all(startDate, endDate)
    const refundedLineItems = `
      SELECT ri.sale_item_id, SUM(ri.quantity) AS quantity, SUM(ri.amount_cents) AS amountCents
      FROM refund_items ri
      JOIN sales_refunds sr ON sr.id=ri.refund_id
      WHERE ${localDate('sr.created_at')} BETWEEN ? AND ?
      GROUP BY ri.sale_item_id
    `
    const categoryPerformance = this.db.prepare(`
      SELECT COALESCE(NULLIF(p.category,''),'Uncategorised') AS category,
        SUM(MAX(si.line_total_cents-COALESCE(ri.amountCents,0),0)) AS salesCents,
        SUM(MAX(si.quantity-COALESCE(ri.quantity,0),0)) AS quantity
      FROM sale_items si
      JOIN sales s ON s.id=si.sale_id
      JOIN products p ON p.id=si.product_id
      LEFT JOIN (${refundedLineItems}) ri ON ri.sale_item_id=si.id
      WHERE ${localDate('s.created_at')} BETWEEN ? AND ?
      GROUP BY category ORDER BY salesCents DESC LIMIT 8
    `).all(startDate, endDate, startDate, endDate)
    const topProducts = this.db.prepare(`
      SELECT p.id AS productId, p.name,
        SUM(MAX(si.line_total_cents-COALESCE(ri.amountCents,0),0)) AS salesCents,
        SUM(MAX(si.quantity-COALESCE(ri.quantity,0),0)) AS quantity
      FROM sale_items si
      JOIN sales s ON s.id=si.sale_id
      JOIN products p ON p.id=si.product_id
      LEFT JOIN (${refundedLineItems}) ri ON ri.sale_item_id=si.id
      WHERE ${localDate('s.created_at')} BETWEEN ? AND ?
      GROUP BY p.id ORDER BY salesCents DESC LIMIT 8
    `).all(startDate, endDate, startDate, endDate)
    const expenses = this.db.prepare(`
      SELECT category, SUM(amount_cents) AS amountCents, COUNT(*) AS count
      FROM expenses
      WHERE ${localDate('created_at')} BETWEEN ? AND ?
      GROUP BY category ORDER BY amountCents DESC
    `).all(startDate, endDate)
    const inventory = this.db.prepare(`
      SELECT COUNT(*) AS productCount,
        COALESCE(SUM(CASE WHEN active=1 THEN 1 ELSE 0 END),0) AS activeProducts,
        SUM(CASE WHEN active=1 AND stock=0 THEN 1 ELSE 0 END) AS outOfStockProducts,
        SUM(CASE WHEN active=1 AND stock<=minimum_stock THEN 1 ELSE 0 END) AS lowStockProducts,
        COALESCE(SUM(CASE WHEN active=1 THEN purchase_price_cents*stock ELSE 0 END),0) AS costValueCents,
        COALESCE(SUM(CASE WHEN active=1 THEN selling_price_cents*stock ELSE 0 END),0) AS retailValueCents
      FROM products
    `).get()
    const expiry = this.db.prepare(`
      SELECT SUM(CASE WHEN date(expiry_date) < date('now','+3 hours') THEN 1 ELSE 0 END) AS expiredBatches,
        SUM(CASE WHEN date(expiry_date) >= date('now','+3 hours')
          AND date(expiry_date) <= date('now','+10 days','+3 hours') THEN 1 ELSE 0 END) AS expiringSoonBatches
      FROM supermarket_batches WHERE quantity>0 AND expiry_date IS NOT NULL
    `).get()
    const credit = this.db.prepare(`
      SELECT COALESCE(SUM(credit_balance_cents),0) AS outstandingCents,
        SUM(CASE WHEN credit_balance_cents>0 THEN 1 ELSE 0 END) AS customersOwing
      FROM customers WHERE active=1
    `).get()
    const overdueCredit = this.db.prepare(`
      SELECT COALESCE(SUM(balance_cents),0) AS overdueCents
      FROM sales
      WHERE customer_id IS NOT NULL AND balance_cents>0 AND due_date IS NOT NULL
        AND date(due_date) < date('now','+3 hours')
    `).get()
    const purchases = this.db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(total_cents),0) AS totalCents,
        COALESCE(SUM(paid_cents),0) AS paidCents
      FROM supermarket_purchases
      WHERE date(purchase_date) BETWEEN ? AND ?
    `).get(startDate, endDate)
    const supplierBalances = this.db.prepare(`
      SELECT COALESCE(SUM(outstanding_balance_cents),0) AS outstandingCents
      FROM supermarket_suppliers
    `).get()
    const recentSales = this.db.prepare(`
      SELECT s.id, s.receipt_number AS receiptNumber, s.total_cents AS totalCents,
        s.payment_method AS paymentMethod, s.created_at AS createdAt,
        COALESCE(c.name,'Walk-in') AS customerName,
        COALESCE(r.refundedCents,0) AS refundedCents
      FROM sales s
      LEFT JOIN customers c ON c.id=s.customer_id
      LEFT JOIN (
        SELECT sale_id, SUM(amount_cents) AS refundedCents FROM sales_refunds GROUP BY sale_id
      ) r ON r.sale_id=s.id
      WHERE ${localDate('s.created_at')} BETWEEN ? AND ?
      ORDER BY s.created_at DESC,s.id DESC LIMIT 10
    `).all(startDate, endDate)

    return {
      startDate,
      endDate,
      comparisonStartDate,
      comparisonEndDate,
      granularity,
      current,
      previous,
      salesSeries,
      paymentMix,
      categoryPerformance,
      topProducts,
      expenses,
      inventory: {
        ...inventory,
        activeProducts: inventory.activeProducts || 0,
        lowStockProducts: inventory.lowStockProducts || 0,
        outOfStockProducts: inventory.outOfStockProducts || 0,
        expiredBatches: expiry.expiredBatches || 0,
        expiringSoonBatches: expiry.expiringSoonBatches || 0,
      },
      credit: {
        outstandingCents: credit.outstandingCents,
        customersOwing: credit.customersOwing || 0,
        overdueCents: overdueCredit.overdueCents,
      },
      purchases: {
        ...purchases,
        supplierOutstandingCents: supplierBalances.outstandingCents,
      },
      recentSales,
    }
  }

  listPermissions(role) {
    return this.db.prepare('SELECT * FROM staff_permissions WHERE role=? ORDER BY permission').all(role)
  }

  setPermission(role, permission, allowed) {
    const safeRoles = ['owner','administrator','manager','cashier','stock_controller','accountant','supervisor']
    if (!safeRoles.includes(role)) throw new Error('Role is invalid.')
    if (typeof permission !== 'string' || !permission.trim()) throw new Error('Permission is required.')
    if (typeof allowed !== 'boolean') throw new Error('Permission access must be true or false.')
    this.db.prepare(`
      INSERT INTO staff_permissions(role,permission,allowed) VALUES (?, ?, ?)
      ON CONFLICT(role,permission) DO UPDATE SET allowed=excluded.allowed
    `).run(role, permission.trim().slice(0, 100), allowed ? 1 : 0)
    return this.listPermissions(role)
  }

  listAuditLog(limit = 500) {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 5000 ? limit : 500
    return this.db.prepare(`
      SELECT a.*, u.name AS userName FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
      ORDER BY a.created_at DESC LIMIT ?
    `).all(safeLimit)
  }

  listHardwareDevices() {
    return this.db.prepare('SELECT * FROM hardware_devices ORDER BY device_type, name').all()
  }

  saveHardwareDevice(input) {
    if (!input || typeof input !== 'object') throw new Error('Hardware details are required.')
    const id = typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID()
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT id FROM hardware_devices WHERE id=?').get(id)
    if (existing) {
      this.db.prepare(`
        UPDATE hardware_devices SET device_type=?,name=?,connection_type=?,address=?,active=?,configuration=?,updated_at=? WHERE id=?
      `).run(input.deviceType, requireText(input.name, 'Device name', 120), input.connectionType || null,
        input.address || null, input.active === false ? 0 : 1, input.configuration || null, now, id)
    } else {
      this.db.prepare(`
        INSERT INTO hardware_devices
          (id,device_type,name,connection_type,address,active,configuration,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, requireText(input.deviceType, 'Device type', 80), requireText(input.name, 'Device name', 120),
        input.connectionType || null, input.address || null, input.active === false ? 0 : 1,
        input.configuration || null, now, now)
    }
    return this.db.prepare('SELECT * FROM hardware_devices WHERE id=?').get(id)
  }

  queueSync(entityType, entityId, operation, payload, idempotencyKey) {
    const key = requireText(idempotencyKey, 'Idempotency key', 150)
    const existing = this.db.prepare('SELECT * FROM sync_outbox WHERE idempotency_key=?').get(key)
    if (existing) return existing
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO sync_outbox
        (id,entity_type,entity_id,operation,payload,idempotency_key,status,created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, requireText(entityType, 'Entity type', 80), requireText(entityId, 'Entity ID', 150),
      requireText(operation, 'Operation', 30), JSON.stringify(payload), key, now)
    return this.db.prepare('SELECT * FROM sync_outbox WHERE id=?').get(id)
  }

  listSyncOutbox() {
    return this.db.prepare('SELECT * FROM sync_outbox ORDER BY created_at DESC').all()
  }

  cloudSyncTables() {
    return this.db.prepare(`
      SELECT name, sql FROM sqlite_master
      WHERE type='table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all()
      .filter((table) => !CLOUD_EXCLUDED_TABLES.has(table.name)
        && !/(?:secret|credential|license|licence|recovery)/i.test(table.name)
        && !table.name.startsWith('abbah_cloud_')
        && !table.name.startsWith('sync_')
        && !table.name.endsWith('_sync_queue'))
      .filter((table) => !/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql || ''))
      .map((table) => {
        const columns = this.db.prepare(`PRAGMA table_info(${quoteSqlIdentifier(table.name)})`).all()
        const primaryKey = columns.filter((column) => column.pk > 0).sort((left, right) => left.pk - right.pk)
        if (primaryKey.length === 0 && /\bWITHOUT\s+ROWID\b/i.test(table.sql || '')) return null
        const exportColumns = columns.filter((column) => (
          !CLOUD_EXCLUDED_COLUMN.test(column.name) && !/\bBLOB\b/i.test(column.type || '')
        ))
        return { name: table.name, primaryKey, exportColumns, usesRowId: primaryKey.length === 0 }
      })
      .filter(Boolean)
  }

  installCloudSyncTriggers() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_sync_trigger_state (
        id INTEGER PRIMARY KEY CHECK (id=1),
        schema_hash TEXT NOT NULL
      )
    `)
    const tables = this.cloudSyncTables()
    const schemaHash = crypto.createHash('sha256').update(JSON.stringify([
      'abbah-cloud-sync-v2',
      tables.map((table) => ({
        name: table.name,
        columns: table.exportColumns.map((column) => [column.name, column.type, column.pk]),
        primaryKey: table.primaryKey.map((column) => column.name),
      })),
    ])).digest('hex')
    const oldTriggers = this.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type='trigger' AND name LIKE 'abbah_cloud_sync_%'
    `).all()
    const expectedTriggerCount = tables.filter((table) => table.exportColumns.length > 0).length * 3
    const installedState = this.db.prepare('SELECT schema_hash FROM cloud_sync_trigger_state WHERE id=1').get()
    if (installedState?.schema_hash === schemaHash && oldTriggers.length === expectedTriggerCount) return
    for (const trigger of oldTriggers) this.db.exec(`DROP TRIGGER IF EXISTS ${quoteSqlIdentifier(trigger.name)}`)

    for (const table of tables) {
      if (table.exportColumns.length === 0) continue
      const tableIdentifier = quoteSqlIdentifier(table.name)
      const triggerPrefix = quoteSqlIdentifier(`abbah_cloud_sync_${table.name}`)
      const recordKey = (row) => table.usesRowId
        ? `CAST(${row}.rowid AS TEXT)`
        : `printf('%s',json_array(${table.primaryKey.map((column) => `${row}.${quoteSqlIdentifier(column.name)}`).join(',')}))`
      const recordJson = (row) => {
        const fragments = []
        for (let index = 0; index < table.exportColumns.length; index += 50) {
          const columns = table.exportColumns.slice(index, index + 50)
          fragments.push(`json_object(${columns.flatMap((column) => [
            quoteSqlText(column.name),
            `${row}.${quoteSqlIdentifier(column.name)}`,
          ]).join(',')})`)
        }
        return fragments.slice(1).reduce((json, fragment) => `json_patch(${json},${fragment})`, fragments[0])
      }
      const addChangeTrigger = (suffix, action, row) => {
        const recordId = recordKey(row)
        const payload = action === 'delete'
          ? `json_object('tableName',${quoteSqlText(table.name)},'recordId',${recordId})`
          : `json_object('tableName',${quoteSqlText(table.name)},'recordId',${recordId},'record',${recordJson(row)})`
        this.db.exec(`
          CREATE TRIGGER ${quoteSqlIdentifier(`${triggerPrefix.slice(1, -1)}_${suffix}`)}
          AFTER ${suffix.toUpperCase()} ON ${tableIdentifier}
          BEGIN
            INSERT INTO sync_outbox
              (id,entity_type,entity_id,operation,payload,idempotency_key,status,created_at)
            VALUES
              (lower(hex(randomblob(16))),'cloud_record',
               ${quoteSqlText(`${table.name}:`)} || ${recordId},
               ${quoteSqlText(action)},${payload},
               lower(hex(randomblob(16))),'pending',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
          END;
        `)
      }
      addChangeTrigger('insert', 'upsert', 'NEW')
      addChangeTrigger('update', 'upsert', 'NEW')
      addChangeTrigger('delete', 'delete', 'OLD')
    }
    this.db.prepare(`
      INSERT INTO cloud_sync_trigger_state (id,schema_hash) VALUES (1,?)
      ON CONFLICT(id) DO UPDATE SET schema_hash=excluded.schema_hash
    `).run(schemaHash)
  }

  exportCloudSnapshot() {
    const records = []
    for (const table of this.cloudSyncTables()) {
      const hasRowId = !/\bWITHOUT\s+ROWID\b/i.test(
        this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table.name)?.sql || '',
      )
      const select = hasRowId
        ? `SELECT rowid AS ${quoteSqlIdentifier('__cloud_rowid__')}, * FROM ${quoteSqlIdentifier(table.name)}`
        : `SELECT * FROM ${quoteSqlIdentifier(table.name)}`
      for (const row of this.db.prepare(select).all()) {
        const record = {}
        for (const column of table.exportColumns) {
          const value = row[column.name]
          if (!Buffer.isBuffer(value)) record[column.name] = value
        }
        const recordKey = table.usesRowId
          ? String(row.__cloud_rowid__)
          : JSON.stringify(table.primaryKey.map((column) => row[column.name]))
        records.push({ tableName: table.name, recordId: recordKey, record })
      }
    }
    return records
  }

  getPendingCloudChanges(limit = 100) {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 500 ? limit : 100
    return this.db.prepare(`
      SELECT id,entity_id,operation,payload,created_at
      FROM sync_outbox
      WHERE status='pending' AND (next_retry_at IS NULL OR next_retry_at<=?)
      ORDER BY rowid LIMIT ?
    `).all(new Date().toISOString(), safeLimit)
  }

  markCloudChangesSynced(ids) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) return 0
    const safeIds = ids.filter((id) => typeof id === 'string' && id.length <= 100)
    if (safeIds.length !== ids.length) throw new Error('Cloud sync change identifiers are invalid.')
    const placeholders = safeIds.map(() => '?').join(',')
    return this.db.prepare(`
      UPDATE sync_outbox SET status='synced',synced_at=?,last_error=NULL,next_retry_at=NULL
      WHERE id IN (${placeholders}) AND status='pending'
    `).run(new Date().toISOString(), ...safeIds).changes
  }

  resetCloudSyncRecords() {
    return this.db.prepare(`
      UPDATE sync_outbox
      SET status='pending',synced_at=NULL,next_retry_at=NULL,last_error=NULL
      WHERE entity_type='cloud_record' AND status='synced'
    `).run().changes
  }

  resetBusinessData() {
    const preservedTables = new Set([
      'permissions',
      'role_permissions',
      'roles',
      'supermarket_sample_product_images',
      'supermarket_sample_products',
      'system_settings',
    ])
    return this.transaction(() => {
      this.db.exec('PRAGMA defer_foreign_keys=ON')
      const cloudTriggers = this.db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type='trigger' AND name LIKE 'abbah_cloud_sync_%'
      `).all()
      for (const trigger of cloudTriggers) {
        this.db.exec(`DROP TRIGGER IF EXISTS ${quoteSqlIdentifier(trigger.name)}`)
      }

      const tables = this.db.prepare('PRAGMA table_list').all()
        .filter((table) => table.schema === 'main' && table.type === 'table' && !table.name.startsWith('sqlite_'))
      for (const table of tables) {
        if (preservedTables.has(table.name)) continue
        if (table.name === 'accounts') {
          this.db.prepare('DELETE FROM accounts WHERE is_system=0').run()
          this.db.prepare('UPDATE accounts SET created_by=NULL WHERE is_system=1').run()
          continue
        }
        this.db.exec(`DELETE FROM ${quoteSqlIdentifier(table.name)}`)
      }
      this.db.exec('PRAGMA defer_foreign_keys=OFF')
      const violations = this.db.prepare('PRAGMA foreign_key_check').all()
      if (violations.length > 0) throw new Error('The fresh-start reset could not safely clear all linked shop records.')
      return { clearedTables: tables.filter((table) => !preservedTables.has(table.name)).length }
    })
  }

  deferCloudChanges(ids, error) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) return 0
    const safeIds = ids.filter((id) => typeof id === 'string' && id.length <= 100)
    if (safeIds.length !== ids.length) throw new Error('Cloud sync change identifiers are invalid.')
    const placeholders = safeIds.map(() => '?').join(',')
    return this.db.prepare(`
      UPDATE sync_outbox
      SET sync_attempts=sync_attempts+1,last_error=?,next_retry_at=?
      WHERE id IN (${placeholders}) AND status='pending'
    `).run(String(error || 'Cloud sync failed.').slice(0, 500),
      new Date(Date.now() + 60_000).toISOString(), ...safeIds).changes
  }

  getCloudSyncCounts() {
    return this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END),0) AS pending,
        COALESCE(SUM(CASE WHEN status='synced' THEN 1 ELSE 0 END),0) AS synced
      FROM sync_outbox WHERE entity_type='cloud_record'
    `).get()
  }

  getDashboard() {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString()
    const totals = this.db.prepare(`
      SELECT
        COALESCE(SUM(total_cents), 0) AS sales,
        COUNT(*) AS count
      FROM sales WHERE created_at >= ? AND created_at < ?
    `).get(start, end)
    const profit = this.db.prepare(`
      SELECT COALESCE(SUM(si.line_total_cents - si.unit_cost_cents * si.quantity), 0) AS amount
      FROM sale_items si JOIN sales s ON s.id = si.sale_id
      WHERE s.created_at >= ? AND s.created_at < ?
    `).get(start, end).amount
    const inventory = this.db.prepare(`
      SELECT COALESCE(SUM(purchase_price_cents * stock), 0) AS value,
             SUM(CASE WHEN stock <= minimum_stock AND active = 1 THEN 1 ELSE 0 END) AS low_stock
      FROM products
    `).get()
    const recent = this.db.prepare(`
      SELECT id, receipt_number AS receiptNumber, total_cents AS totalCents,
             COALESCE((
               SELECT payment_method FROM transaction_payments
               WHERE sale_id=sales.id AND status='completed'
               ORDER BY created_at DESC LIMIT 1
             ), payment_method) AS paymentMethod,
             created_at AS createdAt
      FROM sales ORDER BY id DESC LIMIT 10
    `).all()
    return {
      todaySalesCents: totals.sales,
      todayProfitCents: profit,
      transactionCount: totals.count,
      totalInventoryValueCents: inventory.value,
      lowStockProducts: inventory.low_stock || 0,
      recentTransactions: recent,
    }
  }

  getCashierOverview(userId) {
    const user = this.db.prepare('SELECT id,name FROM users WHERE id=?').get(userId)
    if (!user) throw new Error('Cashier account was not found.')
    const today = this.db.prepare("SELECT date('now','+3 hours') AS date").get().date
    const yesterday = new Date(`${today}T00:00:00.000Z`)
    yesterday.setUTCDate(yesterday.getUTCDate() - 1)
    const previousDate = yesterday.toISOString().slice(0, 10)

    const readSalesSummary = (date, shiftId = null) => {
      const shiftClause = shiftId ? 'AND s.shift_id=?' : `AND date(s.created_at,'+3 hours')=?`
      const refundDateClause = shiftId ? '' : `AND date(sr.created_at,'+3 hours')=?`
      const parameters = shiftId ? [userId, shiftId] : [date, userId, date]
      return this.db.prepare(`
        SELECT COUNT(*) AS transactionCount,
          COALESCE(SUM(s.total_cents),0) AS salesCents,
          COALESCE(SUM(s.discount_cents),0) AS discountsCents,
          COALESCE(SUM(s.balance_cents),0) AS creditBalanceCents,
          COALESCE(SUM((
            SELECT SUM(si.quantity) FROM sale_items si WHERE si.sale_id=s.id
          )),0) AS itemsSold,
          COALESCE((
            SELECT SUM(sr.amount_cents)
            FROM sales_refunds sr
            WHERE sr.sale_id=s.id ${refundDateClause}
          ),0) AS refundsCents
        FROM sales s
        WHERE s.cashier_id=? ${shiftClause}
          AND NOT EXISTS (
            SELECT 1 FROM audit_log al
            WHERE al.action='sale.void' AND al.entity_type='sale' AND al.entity_id=CAST(s.id AS TEXT)
          )
      `).get(...parameters)
    }

    const todaySummary = readSalesSummary(today)
    const previousSummary = readSalesSummary(previousDate)
    const currentShift = this.db.prepare("SELECT * FROM cashier_shifts WHERE cashier_id=? AND status='open'").get(userId)
    let shift = null
    if (currentShift) {
      const movementTotals = this.db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN movement_type='sale' AND payment_method='cash' THEN amount_cents ELSE 0 END),0) AS cashSalesCents,
          COALESCE(SUM(CASE WHEN movement_type='deposit' THEN amount_cents ELSE 0 END),0) AS depositsCents,
          COALESCE(SUM(CASE WHEN movement_type='withdrawal' THEN amount_cents ELSE 0 END),0) AS withdrawalsCents,
          COALESCE(SUM(CASE WHEN movement_type='refund' THEN amount_cents ELSE 0 END),0) AS refundsCents
        FROM shift_cash_movements WHERE shift_id=?
      `).get(currentShift.id)
      const shiftSales = readSalesSummary(today, currentShift.id)
      const shiftPayments = this.db.prepare(`
        SELECT tp.payment_method AS method, COALESCE(SUM(tp.amount_cents),0) AS amountCents, COUNT(*) AS count
        FROM transaction_payments tp
        JOIN sales s ON s.id=tp.sale_id
        WHERE s.shift_id=? AND s.cashier_id=? AND tp.status='completed'
        GROUP BY tp.payment_method ORDER BY amountCents DESC
      `).all(currentShift.id, userId)
      const expectedCashCents = currentShift.opening_balance_cents
        + movementTotals.cashSalesCents + movementTotals.depositsCents
        - movementTotals.withdrawalsCents - movementTotals.refundsCents
      shift = {
        id: currentShift.id,
        registerId: currentShift.register_id || 'main',
        openedAt: currentShift.opened_at,
        openingBalanceCents: currentShift.opening_balance_cents,
        salesCents: shiftSales.salesCents,
        transactionCount: shiftSales.transactionCount,
        itemsSold: shiftSales.itemsSold,
        cashSalesCents: movementTotals.cashSalesCents,
        depositsCents: movementTotals.depositsCents,
        withdrawalsCents: movementTotals.withdrawalsCents,
        refundsCents: movementTotals.refundsCents,
        expectedCashCents,
        payments: shiftPayments,
      }
    }

    const paymentMix = this.db.prepare(`
      SELECT tp.payment_method AS method, COALESCE(SUM(tp.amount_cents),0) AS amountCents, COUNT(*) AS count
      FROM transaction_payments tp
      JOIN sales s ON s.id=tp.sale_id
      WHERE s.cashier_id=? AND date(s.created_at,'+3 hours')=? AND tp.status='completed'
        AND NOT EXISTS (
          SELECT 1 FROM audit_log al
          WHERE al.action='sale.void' AND al.entity_type='sale' AND al.entity_id=CAST(s.id AS TEXT)
        )
      GROUP BY tp.payment_method ORDER BY amountCents DESC
    `).all(userId, today)
    const customerCollections = this.db.prepare(`
      SELECT COALESCE(SUM(amount_cents),0) AS amountCents, COUNT(*) AS count
      FROM customer_payments
      WHERE recorded_by=? AND transaction_date=?
    `).get(userId, today)
    const heldTransactions = this.db.prepare(`
      SELECT COUNT(*) AS count FROM held_transactions WHERE cashier_id=? AND status='held'
    `).get(userId).count
    const lowStock = this.db.prepare(`
      SELECT COUNT(*) AS count FROM products
      WHERE active=1 AND stock<=minimum_stock
    `).get().count
    const recentSales = this.db.prepare(`
      SELECT s.id,s.receipt_number AS receiptNumber,s.total_cents AS totalCents,
        s.balance_cents AS balanceCents,s.payment_method AS paymentMethod,
        s.created_at AS createdAt,COALESCE(c.name,'Walk-in') AS customerName,
        COALESCE(r.refundedCents,0) AS refundedCents
      FROM sales s
      LEFT JOIN customers c ON c.id=s.customer_id
      LEFT JOIN (
        SELECT sale_id,SUM(amount_cents) AS refundedCents FROM sales_refunds GROUP BY sale_id
      ) r ON r.sale_id=s.id
      WHERE s.cashier_id=? AND date(s.created_at,'+3 hours')=?
        AND NOT EXISTS (
          SELECT 1 FROM audit_log al
          WHERE al.action='sale.void' AND al.entity_type='sale' AND al.entity_id=CAST(s.id AS TEXT)
        )
      ORDER BY s.created_at DESC,s.id DESC LIMIT 10
    `).all(userId, today)

    return {
      cashierName: user.name,
      date: today,
      today: {
        ...todaySummary,
        netSalesCents: todaySummary.salesCents - todaySummary.refundsCents,
        averageSaleCents: todaySummary.transactionCount
          ? Math.round(todaySummary.salesCents / todaySummary.transactionCount)
          : 0,
      },
      yesterday: {
        ...previousSummary,
        netSalesCents: previousSummary.salesCents - previousSummary.refundsCents,
        averageSaleCents: previousSummary.transactionCount
          ? Math.round(previousSummary.salesCents / previousSummary.transactionCount)
          : 0,
      },
      shift,
      paymentMix,
      customerCollections,
      heldTransactions,
      lowStockProducts: lowStock,
      recentSales,
    }
  }

  getSupermarketDashboard() {
    const productTotals = this.db.prepare(`
      SELECT
        COUNT(*) AS totalProducts,
        SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS activeProducts,
        SUM(CASE WHEN active=1 AND stock=0 THEN 1 ELSE 0 END) AS outOfStockProducts,
        SUM(CASE WHEN active=1 AND stock<=minimum_stock THEN 1 ELSE 0 END) AS lowStockProducts,
        COALESCE(SUM(purchase_price_cents*stock),0) AS inventoryCostCents,
        COALESCE(SUM(selling_price_cents*stock),0) AS inventorySellingCents
      FROM products
    `).get()
    const batches = this.db.prepare(`
      SELECT
        SUM(CASE WHEN expiry_date IS NOT NULL AND date(expiry_date) < date('now') THEN 1 ELSE 0 END) AS expiredBatches,
        SUM(CASE WHEN expiry_date IS NOT NULL AND date(expiry_date) >= date('now') AND date(expiry_date)<=date('now','+7 days') THEN 1 ELSE 0 END) AS expiring7,
        SUM(CASE WHEN expiry_date IS NOT NULL AND date(expiry_date)>date('now','+7 days') AND date(expiry_date)<=date('now','+30 days') THEN 1 ELSE 0 END) AS expiring30,
        SUM(CASE WHEN expiry_date IS NOT NULL AND date(expiry_date)>date('now','+30 days') AND date(expiry_date)<=date('now','+60 days') THEN 1 ELSE 0 END) AS expiring60
      FROM supermarket_batches WHERE quantity>0
    `).get()
    const suppliers = this.db.prepare(`
      SELECT COUNT(*) AS supplierCount, COALESCE(SUM(outstanding_balance_cents),0) AS supplierBalancesCents
      FROM supermarket_suppliers
    `).get()
    const profit = productTotals.inventorySellingCents - productTotals.inventoryCostCents
    return {
      ...productTotals,
      ...batches,
      ...suppliers,
      estimatedGrossProfitCents: profit,
    }
  }

  previewProductImport(records) {
    if (!Array.isArray(records) || records.length === 0) throw new Error('No import records were provided.')
    if (records.length > 10000) throw new Error('Preview up to 10,000 records at a time.')
    const seenSku = new Set()
    const seenCodes = new Set()
    return records.map((rawRecord, index) => {
      const record = normalizeProductImportRecord(rawRecord)
      const row = { row: index + 2, record, errors: [], warnings: [] }
      if (!record.name || !String(record.name).trim()) row.errors.push('Product name is required.')
      else if (String(record.name).trim().length > 120) row.errors.push('Product name must be at most 120 characters.')
      if (!record.category && !record.department) row.warnings.push('No department or category was provided.')
      const sku = record.sku ? String(record.sku).trim() : ''
      const barcode = record.barcode ? String(record.barcode).trim() : ''
      const alternativeBarcode = record.alternativeBarcode ? String(record.alternativeBarcode).trim() : ''
      if (sku) {
        if (seenSku.has(sku) || this.db.prepare('SELECT id FROM products WHERE sku = ?').get(sku)) row.errors.push(`Duplicate SKU: ${sku}`)
        seenSku.add(sku)
      }
      for (const code of [barcode, alternativeBarcode].filter(Boolean)) {
        if (seenCodes.has(code) || this.db.prepare('SELECT id FROM products WHERE barcode = ? OR alternative_barcode = ?').get(code, code)) {
          row.errors.push(`Duplicate barcode: ${code}`)
        }
        seenCodes.add(code)
      }
      const purchase = Number(record.purchasePriceCents)
      const selling = Number(record.sellingPriceCents)
      if (!Number.isSafeInteger(purchase) || purchase < 0) row.errors.push('Purchase price must be a non-negative integer number of cents.')
      if (!Number.isSafeInteger(selling) || selling <= 0) row.errors.push('Selling price must be a positive integer number of cents.')
      const stock = record.stock === undefined || record.stock === '' ? 0 : Number(record.stock)
      if (!Number.isSafeInteger(stock) || stock < 0) row.errors.push('Stock count must be a non-negative whole number.')
      const minimumStock = record.minimumStock === undefined || record.minimumStock === '' ? 0 : Number(record.minimumStock)
      if (!Number.isSafeInteger(minimumStock) || minimumStock < 0) row.errors.push('Minimum stock must be a non-negative whole number.')
      for (const [field, label] of [['maximumStock', 'Maximum stock'], ['reorderLevel', 'Reorder level'], ['reorderQuantity', 'Reorder quantity']]) {
        const value = record[field] === undefined || record[field] === '' ? 0 : Number(record[field])
        if (!Number.isSafeInteger(value) || value < 0) row.errors.push(`${label} must be a non-negative whole number.`)
      }
      const taxRate = record.vatRateBasisPoints === undefined || record.vatRateBasisPoints === '' ? 0 : Number(record.vatRateBasisPoints)
      if (!Number.isSafeInteger(taxRate) || taxRate < 0 || taxRate > 10000) row.errors.push('VAT rate must be a whole basis-point value between 0 and 10000.')
      if (record.taxInclusive === null) row.errors.push('Tax inclusive must be true/false, yes/no, or inclusive/exclusive.')
      if (record.purchaseToSellingQuantity !== undefined && (!Number.isSafeInteger(record.purchaseToSellingQuantity) || record.purchaseToSellingQuantity <= 0)) {
        row.errors.push('Purchase-to-selling unit conversion must be a positive whole number.')
      }
      return row
    })
  }

  importProducts(records, userId) {
    if (!Array.isArray(records) || records.length === 0) throw new Error('No import records were provided.')
    const preview = this.previewProductImport(records)
    const invalid = preview.filter((row) => row.errors.length > 0)
    if (invalid.length > 0) throw new Error(`${invalid.length} import record(s) contain errors. Correct the preview and retry.`)

    const successful = []
    const failed = []
    this.transaction(() => {
      for (const row of preview) {
        try {
          const record = row.record
          const id = crypto.randomUUID()
          const now = new Date().toISOString()
          const unit = record.unit ? String(record.unit).trim().slice(0,30) : 'each'
          const stockUnit = record.stockUnit ? String(record.stockUnit).trim() : unit
          const selling = Number(record.sellingPriceCents)
          const stock = record.stock === undefined || record.stock === '' ? 0 : Number(record.stock)
          const minimumStock = record.minimumStock === undefined || record.minimumStock === '' ? 0 : Number(record.minimumStock)
          const vatRateBasisPoints = record.vatRateBasisPoints === undefined || record.vatRateBasisPoints === '' ? 0 : Number(record.vatRateBasisPoints)
          this.db.prepare(`
            INSERT INTO products
              (id,name,barcode,sku,alternative_barcode,category,department,subcategory,brand,manufacturer,description,
               purchase_price_cents,selling_price_cents,wholesale_price_cents,retail_price_cents,stock,minimum_stock,
               maximum_stock,reorder_level,reorder_quantity,unit,stock_unit,purchase_unit,selling_unit,
               purchase_to_selling_quantity,image_url,tax_category,vat_rate_basis_points,tax_inclusive,
               created_by,is_sample,created_at,updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, String(record.name).trim(), record.barcode ? String(record.barcode).trim() : null,
            record.sku ? String(record.sku).trim() : null,
            record.alternativeBarcode ? String(record.alternativeBarcode).trim() : null,
            record.category ? String(record.category).trim() : '',
            record.department ? String(record.department).trim() : '',
            record.subcategory ? String(record.subcategory).trim() : '',
            record.brand ? String(record.brand).trim() : '',
            record.manufacturer ? String(record.manufacturer).trim() : '',
            record.description ? String(record.description).trim() : '',
            Number(record.purchasePriceCents), selling,
            Number.isSafeInteger(record.wholesalePriceCents) && record.wholesalePriceCents >= 0 ? record.wholesalePriceCents : selling,
            Number.isSafeInteger(record.retailPriceCents) && record.retailPriceCents >= 0 ? record.retailPriceCents : selling,
            stock,
            minimumStock,
            record.maximumStock ? Number(record.maximumStock) : 0,
            record.reorderLevel ? Number(record.reorderLevel) : 0,
            record.reorderQuantity ? Number(record.reorderQuantity) : 0,
            unit,
            stockUnit,
            record.purchaseUnit ? String(record.purchaseUnit).trim() : unit,
            record.sellingUnit ? String(record.sellingUnit).trim() : unit,
            record.purchaseToSellingQuantity ? Number(record.purchaseToSellingQuantity) : 1,
            record.imageUrl ? String(record.imageUrl).trim() : null,
            record.taxCategory ? String(record.taxCategory).trim().slice(0, 80) : '',
            vatRateBasisPoints,
            record.taxInclusive === false ? 0 : 1,
            userId,
            0,
            now, now,
          )
          this.syncProductBarcodes(
            id,
            record.barcode ? String(record.barcode).trim() : null,
            record.alternativeBarcode ? String(record.alternativeBarcode).trim() : null,
          )
          if (stock > 0) this.db.prepare(`
            INSERT INTO stock_movements
              (id,product_id,user_id,delta,reason,created_at,movement_type,previous_quantity,new_quantity,notes,
               unit_name,unit_quantity,conversion_factor)
            VALUES (?, ?, ?, ?, 'Opening stock', ?, 'opening', 0, ?, 'Opening quantity from bulk product import', ?, ?, 1)
          `).run(crypto.randomUUID(), id, userId, stock, now, stock, stockUnit, stock)
          this.addAudit(userId, 'product.bulk_import', 'product', id, `Imported ${String(record.name).trim()} with opening stock ${stock}`, null)
          successful.push(id)
        } catch (error) {
          failed.push({ row: row.row, error: error instanceof Error ? error.message : String(error) })
        }
      }
    })
    return { successful, failed }
  }

  backupTo(destination) {
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    this.db.exec('PRAGMA wal_checkpoint(FULL)')
    fs.copyFileSync(this.filename, destination)
    return Promise.resolve()
  }

  async restoreFrom(source) {
    if (path.resolve(source) === path.resolve(this.filename)) throw new Error('Choose a backup file, not the active database.')
    const candidate = new DatabaseSync(source, { readOnly: true })
    let staging
    try {
      const integrity = candidate.prepare('PRAGMA integrity_check').get().integrity_check
      const tables = candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
      if (integrity !== 'ok' || !['users', 'products', 'sales', 'sale_items', 'stock_movements'].every((name) => tables.includes(name))) {
        throw new Error('Selected file is not a valid ABBAH SHOP database backup.')
      }
      const version = candidate.prepare('PRAGMA user_version').get().user_version
      if (version > CURRENT_SCHEMA_VERSION) throw new Error('This backup was created by a newer version of ABBAH SHOP.')
      staging = `${this.filename}.restore-${crypto.randomUUID()}`
      candidate.exec('PRAGMA wal_checkpoint(FULL)')
      fs.copyFileSync(source, staging)
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      this.db.close()
      this.isOpen = false
      for (const suffix of ['-wal', '-shm']) fs.rmSync(`${this.filename}${suffix}`, { force: true })
      const replaced = `${this.filename}.replaced-${crypto.randomUUID()}`
      try {
        fs.renameSync(this.filename, replaced)
        fs.renameSync(staging, this.filename)
        fs.rmSync(replaced, { force: true })
      } catch (error) {
        if (!fs.existsSync(this.filename) && fs.existsSync(replaced)) fs.renameSync(replaced, this.filename)
        throw error
      } finally {
        this.open()
      }
    } finally {
      candidate.close()
      if (staging && fs.existsSync(staging)) fs.rmSync(staging, { force: true })
    }
  }

  close() {
    if (this.db && this.isOpen) {
      this.db.close()
      this.isOpen = false
    }
  }
}

module.exports = { Store }

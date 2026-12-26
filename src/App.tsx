import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import JsBarcode from 'jsbarcode'
import { api, isBrowser, type AccountRecord, type AccountType, type Batch, type CashierOverview, type CashierShift, type Category, type DashboardData, type Department, type OfflineLicenseStatus, type OverviewAnalytics, type PosConfiguration, type Product, type ProductFamily, type ProductImportPreview, type ProductInput, type ProcurementRole, type PurchaseWorkflow, type ReceiptHistoryItem, type ReceiptPrinterInfo, type ReceiptPrinterSettings, type Register, type SampleProduct, type Sale, type SmallItemDashboard, type SmartPurchaseDraft, type SmartPurchaseExtraction, type SmartPurchaseLine, type StockCountDetail, type StockCountSummary, type StockMovement, type SupermarketDashboard, type Supplier, type User } from './api'
import RepairServices from './RepairServices'
import CloudSyncPanel from './CloudSyncPanel'

type Screen = 'dashboard' | 'products' | 'pos' | 'receipts' | 'smartPurchases' | 'catalogue' | 'seedCatalogue' | 'departments' | 'inventory' | 'movements' | 'suppliers' | 'creditors' | 'purchases' | 'procurement' | 'receiving' | 'expiry' | 'import' | 'reports' | 'customers' | 'credit' | 'loyalty' | 'promotions' | 'expenses' | 'payments' | 'shifts' | 'refunds' | 'staff' | 'branches' | 'settings' | 'backup' | 'accounts' | 'repairs' | 'serviceJobs' | 'quickServices' | 'serviceCatalog' | 'jobReports' | 'customerHistory'
type PaymentMethod = 'cash' | 'mpesa' | 'bank' | 'card'
type StaffRole = Exclude<User['role'], 'owner'>

function isPaymentMethod(value: string): value is PaymentMethod {
  return value === 'cash' || value === 'mpesa' || value === 'bank' || value === 'card'
}

function isProcurementRole(role: User['role']): role is ProcurementRole {
  return ['inventory_requester', 'purchasing_manager', 'warehouse_officer', 'accounts_payable'].includes(role)
}

function isStaffRole(role: string): role is StaffRole {
  return ['cashier', 'manager', 'technician', 'inventory_requester', 'purchasing_manager', 'warehouse_officer', 'accounts_payable'].includes(role)
}

function moneyToCents(value: string): number | null {
  const match = /^(?:KES\s*)?([\d,]+)(?:\.(\d{1,2}))?$/i.exec(value.trim())
  if (!match) return null
  const cents = Number(match[1].replace(/,/g, '')) * 100 + Number((match[2] || '').padEnd(2, '0'))
  return Number.isSafeInteger(cents) ? cents : null
}

type ReceivingLine = {
  productId?: string
  productName: string
  barcode: string
  sku: string
  category: string
  department: string
  quantity: number
  buyingPriceCents: number
  sellingPriceCents: number | null
  taxCategory: string
  vatRateBasisPoints: number
  batchNumber: string
  expiryDate: string
  errors: string[]
}

function normalizedColumn(value: string): string {
  return value.toLocaleLowerCase().replace(/[^a-z0-9]/g, '')
}

function firstColumn(record: Record<string, string>, names: string[]): string {
  const entries = new Map(Object.entries(record).map(([key, value]) => [normalizedColumn(key), value.trim()]))
  for (const name of names) {
    const value = entries.get(normalizedColumn(name))
    if (value) return value
  }
  return ''
}

const BarcodeSymbol: React.FC<{ value: string }> = ({ value }) => {
  const svgRef = React.useRef<SVGSVGElement>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!svgRef.current) return
    try {
      JsBarcode(svgRef.current, value, { format: 'CODE128', displayValue: true, height: 42, margin: 3, fontSize: 10 })
      setError('')
    } catch (barcodeError) {
      setError(barcodeError instanceof Error ? barcodeError.message : 'Barcode could not be generated.')
    }
  }, [value])
  return error ? <span className="stock-warning">{value} · {error}</span> : <svg ref={svgRef} aria-label={`Barcode ${value}`} />
}

const CART_LINE_SEPARATOR = '::'

function cartLineKey(productId: string, unitCode: string): string {
  return `${productId}${CART_LINE_SEPARATOR}${unitCode}`
}

function splitCartLineKey(key: string): [string, string | null] {
  const separator = key.indexOf(CART_LINE_SEPARATOR)
  return separator < 0
    ? [key, null]
    : [key.slice(0, separator), key.slice(separator + CART_LINE_SEPARATOR.length)]
}

const CartQuantityInput: React.FC<{
  product: Product
  quantity: number
  unitCode: string
  maxQuantity: number
  onCommit: (product: Product, value: string, unitCode: string) => void
}> = ({ product, quantity, unitCode, maxQuantity, onCommit }) => {
  const [draft, setDraft] = useState(String(quantity))
  useEffect(() => setDraft(String(quantity)), [quantity])
  return <input
    className="cart-quantity-input"
    aria-label={`Quantity of ${product.name}`}
    type="number"
    min={product.quantityPrecision === 3 ? '0.001' : '1'}
    max={maxQuantity}
    step={product.quantityPrecision === 3 ? '0.001' : '1'}
    value={draft}
    onChange={(event) => {
      const value = event.target.value
      setDraft(value)
      if (product.quantityPrecision === 3 ? /^\d+(?:\.\d{1,3})?$/.test(value) && Number(value) > 0 : /^[1-9]\d*$/.test(value)) {
        onCommit(product, value, unitCode)
      }
    }}
    onBlur={() => setDraft(String(quantity))}
  />
}

function formatMoney(cents: number): string {
  return `KES ${(cents / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatPaymentMethod(method: string): string {
  const labels: Record<string, string> = { cash: 'Cash', mpesa: 'M-Pesa', card: 'Card', bank: 'Bank transfer' }
  return labels[method] || method.toUpperCase()
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })
}

function productSearchText(product: Product): string {
  return [
    product.name, product.description, product.department, product.category, product.subcategory,
    product.brand, product.manufacturer, product.sku, product.barcode, product.alternativeBarcode,
    product.familyName, product.size, product.weight, product.volume, product.packagingType,
    product.colour, product.material, product.countryOfOrigin, product.storageInstructions,
    product.ingredients, product.warranty, product.modelNumber, product.imei, product.serialNumber,
    product.storageCapacity, product.ramCapacity, product.screenSize, product.deviceCondition,
    product.networkCompatibility, product.productSpecifications, product.notes, product.taxCategory,
    ...(product.barcodes || []),
  ].filter(Boolean).join(' ').toLocaleLowerCase()
}

async function canvasToJpegBytes(
  source: HTMLCanvasElement,
  rotation: 0 | 90 | 180 | 270,
  crop: { left: number; top: number; width: number; height: number },
): Promise<Uint8Array> {
  const left = Math.max(0, Math.min(99, crop.left))
  const top = Math.max(0, Math.min(99, crop.top))
  const width = Math.max(1, Math.min(100 - left, crop.width))
  const height = Math.max(1, Math.min(100 - top, crop.height))
  const sx = Math.floor(source.width * left / 100)
  const sy = Math.floor(source.height * top / 100)
  const sw = Math.max(1, Math.floor(source.width * width / 100))
  const sh = Math.max(1, Math.floor(source.height * height / 100))
  const target = document.createElement('canvas')
  target.width = rotation === 90 || rotation === 270 ? sh : sw
  target.height = rotation === 90 || rotation === 270 ? sw : sh
  const context = target.getContext('2d')
  if (!context) throw new Error('Could not prepare the receipt page for OCR.')
  context.translate(target.width / 2, target.height / 2)
  context.rotate(rotation * Math.PI / 180)
  context.drawImage(source, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh)
  const blob = await new Promise<Blob>((resolve, reject) => {
    target.toBlob((result) => result ? resolve(result) : reject(new Error('Could not encode the receipt page for OCR.')), 'image/jpeg', 0.88)
  })
  return new Uint8Array(await blob.arrayBuffer())
}

function bytesAsBlob(bytes: Uint8Array, mimeType: string): Blob {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Blob([copy.buffer], { type: mimeType })
}

type ReportPeriod = 'daily' | 'weekly' | 'monthly' | 'yearly'
type OverviewPeriod = ReportPeriod | 'custom'

function localDateValue(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function reportPeriodBounds(period: ReportPeriod, now = new Date()): { startDate: string; endDate: string } {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const start = new Date(end)
  if (period === 'weekly') start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
  if (period === 'monthly') start.setDate(1)
  if (period === 'yearly') {
    start.setMonth(0)
    start.setDate(1)
  }
  return { startDate: localDateValue(start), endDate: localDateValue(end) }
}

function overviewPeriodBounds(period: ReportPeriod, now = new Date()): { startDate: string; endDate: string } {
  const nairobiNow = new Date(now.getTime() + 3 * 60 * 60 * 1000)
  const end = new Date(Date.UTC(nairobiNow.getUTCFullYear(), nairobiNow.getUTCMonth(), nairobiNow.getUTCDate()))
  const start = new Date(end)
  if (period === 'weekly') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7))
  if (period === 'monthly') start.setUTCDate(1)
  if (period === 'yearly') {
    start.setUTCMonth(0)
    start.setUTCDate(1)
  }
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) }
}

function todayBusinessDate(): string {
  return overviewPeriodBounds('daily').endDate
}

function formatQuantity(value: number): string {
  return value.toLocaleString('en-KE', { maximumFractionDigits: 3 })
}

function formatStockEquivalent(product: Product): string {
  let remaining = product.stock
  const equivalents: string[] = []
  const largerUnits = product.units
    .filter((unit) => unit.conversionToBase > 1 && (unit.isPurchase || unit.isSelling))
    .sort((left, right) => right.conversionToBase - left.conversionToBase)
  for (const unit of largerUnits) {
    const count = Math.floor((remaining + 1e-7) / unit.conversionToBase)
    if (count <= 0) continue
    equivalents.push(`${count} ${unit.unitName}`)
    remaining -= count * unit.conversionToBase
  }
  if (remaining > 1e-7 || equivalents.length === 0) {
    equivalents.push(`${formatQuantity(remaining)} ${product.stockUnit || product.unit}`)
  }
  return equivalents.join(' + ')
}

function productVariantLabel(product: Product, familyName: string): string {
  const attributes = [product.size, product.weight, product.volume, product.packagingType].filter(Boolean)
  if (attributes.length > 0) return attributes.join(' · ')
  const prefix = familyName.trim()
  if (prefix && product.name.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())) {
    const remaining = product.name.slice(prefix.length).replace(/^[\s\-–—:]+/, '').trim()
    if (remaining) return remaining
  }
  return product.description || product.sellingUnit || product.unit
}

const initialProduct: ProductInput = {
  name: '',
  barcode: '',
  category: '',
  smallItem: false,
  purchasePriceCents: 0,
  sellingPriceCents: 0,
  stock: 0,
  minimumStock: 0,
  unit: 'each',
  stockUnit: 'each',
  sellingUnit: 'each',
  purchaseUnit: 'each',
  purchaseToSellingQuantity: 1,
  baseUnitType: 'count',
  units: [] as Array<{
    unitCode: string
    unitName: string
    unitType: 'count' | 'packaging' | 'weight' | 'liquid' | 'length' | 'custom'
    conversionToBase: number
    isPurchase: boolean
    isSelling: boolean
    purchasePriceCents: number
    sellingPriceCents: number
  }>,
  quantityPrecision: 0,
  taxCategory: '',
  vatRateBasisPoints: 0,
  taxInclusive: true,
}

const App: React.FC = () => {
  const [overviewPeriod, setOverviewPeriod] = useState<OverviewPeriod>('monthly')
  const [overviewDates, setOverviewDates] = useState(() => overviewPeriodBounds('monthly'))
  const [overviewAnalytics, setOverviewAnalytics] = useState<OverviewAnalytics | null>(null)
  const [overviewLoading, setOverviewLoading] = useState(false)
  const [overviewError, setOverviewError] = useState('')
  const [reportPeriod, setReportPeriod] = useState<ReportPeriod>('daily')
  const [reportDates, setReportDates] = useState(() => reportPeriodBounds('daily'))
  const [financialReport, setFinancialReport] = useState<Record<string, any> | null>(null)
  const [receiptHistory, setReceiptHistory] = useState<ReceiptHistoryItem[]>([])
  const [receiptSearch, setReceiptSearch] = useState('')
  const [selectedHistoryReceipt, setSelectedHistoryReceipt] = useState<ReceiptHistoryItem | null>(null)
  const [editingReceipt, setEditingReceipt] = useState(false)
  const [receiptEditForm, setReceiptEditForm] = useState({ customerName: '', customerPhone: '', receiptNote: '' })
  const [receiptVoidDialog, setReceiptVoidDialog] = useState(false)
  const [voidingReceipt, setVoidingReceipt] = useState(false)
  const [voidReason, setVoidReason] = useState('')
  const [voidMethod, setVoidMethod] = useState<'cash' | 'mpesa' | 'bank' | 'card'>('cash')
  const [smartPurchaseDrafts, setSmartPurchaseDrafts] = useState<SmartPurchaseDraft[]>([])
  const [selectedSmartPurchaseDraftId, setSelectedSmartPurchaseDraftId] = useState('')
  const [smartPurchaseData, setSmartPurchaseData] = useState<SmartPurchaseExtraction | null>(null)
  const [smartPurchaseSource, setSmartPurchaseSource] = useState<Uint8Array | null>(null)
  const [smartPurchaseMimeType, setSmartPurchaseMimeType] = useState('')
  const [smartPurchasePreviewUrl, setSmartPurchasePreviewUrl] = useState('')
  const [smartPurchaseBusy, setSmartPurchaseBusy] = useState(false)
  const [smartPurchaseProgress, setSmartPurchaseProgress] = useState<{ page: number; pages: number; status: string; progress: number } | null>(null)
  const [smartPurchaseRotation, setSmartPurchaseRotation] = useState<0 | 90 | 180 | 270>(0)
  const [smartPurchaseCrop, setSmartPurchaseCrop] = useState({ left: 0, top: 0, width: 100, height: 100 })
  const [smartSupplierId, setSmartSupplierId] = useState('')
  const [smartSupplierForm, setSmartSupplierForm] = useState({ name: '', phone: '', email: '' })
  const [smartSupplierFormOpen, setSmartSupplierFormOpen] = useState(false)
  const [smartPaidAmount, setSmartPaidAmount] = useState('')
  const [smartPosting, setSmartPosting] = useState(false)
  const receiptDetailRef = useRef<HTMLElement>(null)
  const smartCameraInput = useRef<HTMLInputElement>(null)
  const smartFileInput = useRef<HTMLInputElement>(null)
  const [user, setUser] = useState<User | null>(null)
  const [setupRequired, setSetupRequired] = useState(false)
  const [licenseStatus, setLicenseStatus] = useState<OfflineLicenseStatus | null>(null)
  const [onlineLicenseActivationCode, setOnlineLicenseActivationCode] = useState('')
  const [demoMode, setDemoMode] = useState(false)
  const [startingDemo, setStartingDemo] = useState<'owner' | 'cashier' | null>(null)
  const [importingLicense, setImportingLicense] = useState(false)
  const [loading, setLoading] = useState(true)
  const [screen, setScreen] = useState<Screen>('dashboard')
  const [accounts, setAccounts] = useState<AccountRecord[]>([])
  const [accountForm, setAccountForm] = useState<{ id: string; code: string; name: string; accountType: AccountType; parentId: string; description: string; isPostable: boolean }>({
    id: '', code: '', name: '', accountType: 'asset', parentId: '', description: '', isPostable: true,
  })
  const [savingAccount, setSavingAccount] = useState(false)
  const [posNavigationOpen, setPosNavigationOpen] = useState(false)
  const [posMobilePanel, setPosMobilePanel] = useState<'products' | 'cart'>('products')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [products, setProducts] = useState<Product[]>([])
  const [seedProducts, setSeedProducts] = useState<SampleProduct[]>([])
  const [seedProductCount, setSeedProductCount] = useState(0)
  const [seedSearch, setSeedSearch] = useState('')
  const [seedOffset, setSeedOffset] = useState(0)
  const [seedProductToAdd, setSeedProductToAdd] = useState<SampleProduct | null>(null)
  const [seedProductForm, setSeedProductForm] = useState({ name: '', purchasePrice: '', sellingPrice: '', stock: '0', barcode: '' })
  const [seedFormError, setSeedFormError] = useState('')
  const [addingSeedProduct, setAddingSeedProduct] = useState(false)
  const [seedAddStatus, setSeedAddStatus] = useState<{ name: string; stock: number } | null>(null)
  const [refreshingSeedImages, setRefreshingSeedImages] = useState(false)
  const [dashboard, setDashboard] = useState<DashboardData | null>(null)
  const [cashierOverview, setCashierOverview] = useState<CashierOverview | null>(null)
  const [supermarketDashboard, setSupermarketDashboard] = useState<SupermarketDashboard | null>(null)
  const [smallItemDashboard, setSmallItemDashboard] = useState<SmallItemDashboard | null>(null)
  const [smallItemStartDate, setSmallItemStartDate] = useState(todayBusinessDate())
  const [smallItemEndDate, setSmallItemEndDate] = useState(todayBusinessDate())
  const [stockCounts, setStockCounts] = useState<StockCountSummary[]>([])
  const [selectedStockCount, setSelectedStockCount] = useState<StockCountDetail | null>(null)
  const [stockCountReason, setStockCountReason] = useState('')
  const [stockCountQuantities, setStockCountQuantities] = useState<Record<string, string>>({})
  const [stockApprovalReason, setStockApprovalReason] = useState('')
  const [stockCountBusy, setStockCountBusy] = useState(false)
  const [departments, setDepartments] = useState<Department[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [productFamilies, setProductFamilies] = useState<ProductFamily[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [purchaseWorkflow, setPurchaseWorkflow] = useState<PurchaseWorkflow | null>(null)
  const [purchaseRequestForm, setPurchaseRequestForm] = useState({ department: 'Inventory', productId: '', unit: '', quantity: '500', notes: '' })
  const [purchaseOrderDraftId, setPurchaseOrderDraftId] = useState('')
  const [purchaseOrderSupplierId, setPurchaseOrderSupplierId] = useState('')
  const [purchaseOrderUnitCosts, setPurchaseOrderUnitCosts] = useState<Record<string, string>>({})
  const [purchaseOrderExpectedDate, setPurchaseOrderExpectedDate] = useState('')
  const [receivingOrderId, setReceivingOrderId] = useState('')
  const [receiptDeliveryNote, setReceiptDeliveryNote] = useState('')
  const [receiptQuantity, setReceiptQuantity] = useState<Record<string, string>>({})
  const [invoiceOrderId, setInvoiceOrderId] = useState('')
  const [supplierInvoiceForm, setSupplierInvoiceForm] = useState({ invoiceNumber: '', invoiceDate: new Date().toISOString().slice(0, 10), dueDate: '', amount: '', notes: '' })
  const [supplierPaymentInvoiceId, setSupplierPaymentInvoiceId] = useState('')
  const [supplierPaymentForm, setSupplierPaymentForm] = useState({ amount: '', paymentMethod: 'bank' as PaymentMethod, reference: '', notes: '' })
  const [creditors, setCreditors] = useState<Array<{ id: string; name: string; phone: string; email: string; notes: string; balance_cents: number }>>([])
  const [selectedCreditorId, setSelectedCreditorId] = useState('')
  const [creditorTransactions, setCreditorTransactions] = useState<Array<Record<string, unknown>>>([])
  const [creditorDialogOpen, setCreditorDialogOpen] = useState(false)
  const [creditorForm, setCreditorForm] = useState({ name: '', phone: '', email: '', openingBalance: '0', transactionDate: todayBusinessDate(), notes: '' })
  const [savingCreditor, setSavingCreditor] = useState(false)
  const [creditorActivity, setCreditorActivity] = useState<{ creditor: { id: string; name: string }; transactionType: 'debt' | 'payment' } | null>(null)
  const [creditorActivityForm, setCreditorActivityForm] = useState({ amount: '', description: '', paymentMethod: 'cash' as 'cash' | 'mpesa' | 'bank' | 'card', reference: '', transactionDate: todayBusinessDate() })
  const [savingCreditorActivity, setSavingCreditorActivity] = useState(false)
  const [customers, setCustomers] = useState<Array<Record<string, unknown>>>([])
  const [purchases, setPurchases] = useState<Array<Record<string, string | number>>>([])
  const [movements, setMovements] = useState<StockMovement[]>([])
  const [batches, setBatches] = useState<Batch[]>([])
  const [expirySearch, setExpirySearch] = useState('')
  const [expiryFilter, setExpiryFilter] = useState<'All' | Batch['expiryStatus']>('All')
  const [writeOffBatchId, setWriteOffBatchId] = useState('')
  const [writeOffReason, setWriteOffReason] = useState('')
  const [savingBatchWriteOff, setSavingBatchWriteOff] = useState(false)
  const [expenses, setExpenses] = useState<Array<Record<string, unknown>>>([])
  const [expenseForm, setExpenseForm] = useState({ category: '', description: '', amount: '', paymentMethod: 'cash' as PaymentMethod })
  const [savingExpense, setSavingExpense] = useState(false)
  const [paymentRecords, setPaymentRecords] = useState<Array<Record<string, unknown>>>([])
  const [refundRecords, setRefundRecords] = useState<Array<Record<string, unknown>>>([])
  const [refundSales, setRefundSales] = useState<ReceiptHistoryItem[]>([])
  const [refundSaleId, setRefundSaleId] = useState('')
  const [refundQuantities, setRefundQuantities] = useState<Record<string, string>>({})
  const [refundRestock, setRefundRestock] = useState<Record<string, boolean>>({})
  const [refundAmount, setRefundAmount] = useState('')
  const [refundMethod, setRefundMethod] = useState<'cash' | 'mpesa' | 'bank' | 'card' | 'credit'>('cash')
  const [refundReason, setRefundReason] = useState('')
  const [savingRefund, setSavingRefund] = useState(false)
  const [branches, setBranches] = useState<Array<{ id: string; name: string; address: string; phone: string; active: number | boolean; createdAt: string; registerCount: number }>>([])
  const [branchDialogOpen, setBranchDialogOpen] = useState(false)
  const [branchForm, setBranchForm] = useState({ name: '', address: '', phone: '' })
  const [savingBranch, setSavingBranch] = useState(false)
  const [importPreview, setImportPreview] = useState<ProductImportPreview[]>([])
  const [importRecords, setImportRecords] = useState<Array<Record<string, string>>>([])
  const [importFailures, setImportFailures] = useState<Array<{ row: number; error: string }>>([])
  const [receivingSupplier, setReceivingSupplier] = useState('')
  const [receivingInvoice, setReceivingInvoice] = useState('')
  const [receivingReference, setReceivingReference] = useState('')
  const [receivingPaid, setReceivingPaid] = useState('')
  const [receivingItems, setReceivingItems] = useState('')
  const [receivingLines, setReceivingLines] = useState<ReceivingLine[]>([])
  const [printingShelfLabels, setPrintingShelfLabels] = useState(false)
  const [search, setSearch] = useState('')
  const [catalogueSearch, setCatalogueSearch] = useState('')
  const [catalogueCategory, setCatalogueCategory] = useState('All')
  const [catalogueBrand, setCatalogueBrand] = useState('All')
  const [catalogueStockFilter, setCatalogueStockFilter] = useState('All')
  const [catalogueStatusFilter, setCatalogueStatusFilter] = useState('Active')
  const [catalogueSort, setCatalogueSort] = useState('name')
  const [cataloguePage, setCataloguePage] = useState(0)
  const [expandedFamilyIds, setExpandedFamilyIds] = useState<string[]>([])
  const [selectedPosVariants, setSelectedPosVariants] = useState<Record<string, string>>({})
  const [selectedPosCategory, setSelectedPosCategory] = useState('All')
  const [selectedPosDepartment, setSelectedPosDepartment] = useState('All')
  const [posProductLimit, setPosProductLimit] = useState(120)
  const [scanFeedback, setScanFeedback] = useState('')
  const [paymentModal, setPaymentModal] = useState(false)
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [paymentMode, setPaymentMode] = useState<'single' | 'mixed' | 'credit'>('single')
  const [mixedCash, setMixedCash] = useState('')
  const [mixedMpesa, setMixedMpesa] = useState('')
  const [cashTendered, setCashTendered] = useState('')
  const [paymentReference, setPaymentReference] = useState('')
  const [paymentError, setPaymentError] = useState('')
  const [mpesaPhone, setMpesaPhone] = useState('')
  const [mpesaUseStk, setMpesaUseStk] = useState(true)
  const [stkRequest, setStkRequest] = useState<{ checkoutRequestId: string; amountCents: number; phone: string } | null>(null)
  const [stkRequestStatus, setStkRequestStatus] = useState<'idle' | 'pending' | 'successful' | 'failed'>('idle')
  const [mpesaConfiguration, setMpesaConfiguration] = useState<{ configured: boolean; environment?: 'sandbox' | 'production'; shortCode?: string; callbackUrl?: string; accountReference?: string; transactionType?: string }>({ configured: false })
  const [mpesaTestState, setMpesaTestState] = useState<{ status: 'idle' | 'testing' | 'success' | 'error'; message: string }>({ status: 'idle', message: '' })
  const [mpesaSettingsForm, setMpesaSettingsForm] = useState({ environment: 'sandbox' as 'sandbox' | 'production', consumerKey: '', consumerSecret: '', shortCode: '', passkey: '', callbackUrl: '', accountReference: 'ABBAH SHOP', transactionType: 'CustomerPayBillOnline' as 'CustomerPayBillOnline' | 'CustomerBuyGoodsOnline' })
  const [receiptPrinterSettings, setReceiptPrinterSettings] = useState<ReceiptPrinterSettings>({ printerName: '', rollWidthMm: 80, cutGapMm: 2 })
  const [receiptPrinters, setReceiptPrinters] = useState<ReceiptPrinterInfo[]>([])
  const [savingReceiptPrinterSettings, setSavingReceiptPrinterSettings] = useState(false)
  const [autoPrintError, setAutoPrintError] = useState('')
  const scannerInputRef = useRef<HTMLInputElement>(null)
  const posMenuButtonRef = useRef<HTMLButtonElement>(null)
  const lastScanRef = useRef<{ code: string; timestamp: number } | null>(null)
  const [cart, setCart] = useState<Record<string, number>>({})
  const [cartUnits, setCartUnits] = useState<Record<string, string>>({})
  const [cartOverrides, setCartOverrides] = useState<Record<string, { unitPriceCents: number; reason: string }>>({})
  const [editingOverrideProduct, setEditingOverrideProduct] = useState<Product | null>(null)
  const [overridePrice, setOverridePrice] = useState('')
  const [overrideReason, setOverrideReason] = useState('')
  const [cashierShift, setCashierShift] = useState<CashierShift | null>(null)
  const [registers, setRegisters] = useState<Register[]>([])
  const [posConfiguration, setPosConfiguration] = useState<PosConfiguration>({
    terminalId: 'ABBAH1',
    scannerSuffix: 'Enter',
    duplicateScanWindowMs: 800,
  })
  const [networkOnline, setNetworkOnline] = useState(navigator.onLine)
  const [cancelTransactionModal, setCancelTransactionModal] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelApproverPhone, setCancelApproverPhone] = useState('')
  const [cancelApproverPassword, setCancelApproverPassword] = useState('')
  const [heldTransactions, setHeldTransactions] = useState<Array<Record<string, unknown>>>([])
  const [openingFloat, setOpeningFloat] = useState('0.00')
  const [closingCash, setClosingCash] = useState('')
  const [shiftBusy, setShiftBusy] = useState(false)
  const [shiftError, setShiftError] = useState('')
  const [ownerApprovalPhone, setOwnerApprovalPhone] = useState('')
  const [ownerApprovalPassword, setOwnerApprovalPassword] = useState('')
  const [selectedCustomerId, setSelectedCustomerId] = useState('')
  const [newCreditCustomerName, setNewCreditCustomerName] = useState('')
  const [newCreditCustomerPhone, setNewCreditCustomerPhone] = useState('')
  const [supplierModalOpen, setSupplierModalOpen] = useState(false)
  const [supplierForm, setSupplierForm] = useState({
    name: '',
    phone: '',
    email: '',
    address: '',
    kraPin: '',
    contactPerson: '',
    paymentTerms: '',
  })
  const [creditDashboard, setCreditDashboard] = useState<Record<string, any> | null>(null)
  const [creditSearch, setCreditSearch] = useState('')
  const [selectedCreditCustomerId, setSelectedCreditCustomerId] = useState('')
  const [creditProfile, setCreditProfile] = useState<Record<string, any> | null>(null)
  const [creditPaymentAmount, setCreditPaymentAmount] = useState('')
  const [creditPaymentMethod, setCreditPaymentMethod] = useState<'cash' | 'mpesa' | 'bank' | 'card'>('cash')
  const [creditPaymentDate, setCreditPaymentDate] = useState(todayBusinessDate())
  const [creditPaymentReference, setCreditPaymentReference] = useState('')
  const [creditPaymentPhone, setCreditPaymentPhone] = useState('')
  const [creditPaymentUseStk, setCreditPaymentUseStk] = useState(false)
  const [creditCustomerDialog, setCreditCustomerDialog] = useState(false)
  const [creditCustomerForm, setCreditCustomerForm] = useState({ name: '', phone: '', address: '' })
  const [savingCreditCustomer, setSavingCreditCustomer] = useState(false)
  const [transactionDiscount, setTransactionDiscount] = useState('')
  const [transactionDiscountReason, setTransactionDiscountReason] = useState('')
  const [creditDueDate, setCreditDueDate] = useState('')
  const [receipt, setReceipt] = useState<Sale | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [editingProduct, setEditingProduct] = useState<Product | null>(null)
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null)
  const [productImagePreview, setProductImagePreview] = useState<Product | null>(null)
  const [familyProduct, setFamilyProduct] = useState<Product | null>(null)
  const [familyAssignmentId, setFamilyAssignmentId] = useState('')
  const [newFamilyName, setNewFamilyName] = useState('')
  const [barcodeProduct, setBarcodeProduct] = useState<Product | null>(null)
  const [productBarcodes, setProductBarcodes] = useState<Array<{ id: string; barcode: string; barcodeType: string; isPrimary: number; createdAt: string }>>([])
  const [newBarcode, setNewBarcode] = useState('')
  const [newBarcodeType, setNewBarcodeType] = useState<'primary' | 'alternate' | 'supplier' | 'internal'>('alternate')
  const [unitConversion, setUnitConversion] = useState({ fromUnit: 'carton', toUnit: 'bottle', factor: '24' })
  const [stockProduct, setStockProduct] = useState<Product | null>(null)
  const [stockDelta, setStockDelta] = useState('')
  const [stockReason, setStockReason] = useState('')
  const [productForm, setProductForm] = useState(initialProduct)
  const [purchasePrice, setPurchasePrice] = useState('')
  const [sellingPrice, setSellingPrice] = useState('')
  const [setupForm, setSetupForm] = useState({ name: '', phone: '', password: '', confirmPassword: '' })
  const [loginForm, setLoginForm] = useState({ phone: '', password: '' })
  const [cloudActivationForm, setCloudActivationForm] = useState({ phone: '', activationCode: '', password: '', confirmPassword: '' })
  const [showCloudActivation, setShowCloudActivation] = useState(false)
  const [recoveryForm, setRecoveryForm] = useState({ phone: '', recoveryKey: '', password: '', confirmPassword: '' })
  const [showAuthPassword, setShowAuthPassword] = useState(false)
  const [showRecoveryReset, setShowRecoveryReset] = useState(false)
  const [showLocalRecovery, setShowLocalRecovery] = useState(false)
  const [freshStartConfirmation, setFreshStartConfirmation] = useState('')
  const [resettingBusinessData, setResettingBusinessData] = useState(false)
  const [recoveryKeyToShow, setRecoveryKeyToShow] = useState('')
  const [ownerRecoveryKeyConfigured, setOwnerRecoveryKeyConfigured] = useState(false)
  const [recoveryKeyCurrentPassword, setRecoveryKeyCurrentPassword] = useState('')
  const [rememberPassword, setRememberPassword] = useState(false)
  const [passwordResetRequestMessage, setPasswordResetRequestMessage] = useState('')
  const [version, setVersion] = useState('')
  const [staff, setStaff] = useState<Array<User & { createdAt: string }>>([])
  const [cashierForm, setCashierForm] = useState({ name: '', phone: '', password: '', jobRole: 'cashier' as StaffRole })
  const [savingCashier, setSavingCashier] = useState(false)
  const [resettingCashierId, setResettingCashierId] = useState('')
  const [cashierResetPassword, setCashierResetPassword] = useState('')
  const [savingCashierReset, setSavingCashierReset] = useState(false)
  const userRef = useRef<User | null>(null)
  userRef.current = user

  const refreshData = useCallback(async () => {
    const currentUser = userRef.current
    if (currentUser?.role === 'manager' || currentUser?.role === 'technician') {
      const [nextProducts, nextCustomers] = await Promise.all([
        api.getProducts(),
        currentUser.role === 'manager' ? api.getCustomers() : Promise.resolve([]),
      ])
      setProducts(nextProducts)
      setCustomers(nextCustomers)
      return
    }
    const [nextProducts, nextDashboard, nextCashierOverview, nextSupermarket, nextDepartments, nextCategories, nextProductFamilies, nextSuppliers, nextCustomers, nextPurchases, nextMovements, nextBatches, nextCreditDashboard] = await Promise.all([
      api.getProducts(),
      currentUser?.role === 'owner' ? api.getDashboardData() : Promise.resolve(null),
      currentUser?.role === 'cashier' ? api.getCashierOverview() : Promise.resolve(null),
      currentUser?.role === 'owner' ? api.getSupermarketDashboard() : Promise.resolve(null),
      api.getDepartments(),
      api.getCategories(),
      api.getProductFamilies(),
      api.getSuppliers(),
      api.getCustomers(),
      api.getPurchases(),
      api.getStockMovements(),
      api.getBatches(),
      api.getCreditDashboard(),
    ])
    setProducts(nextProducts)
    setDashboard(nextDashboard)
    setCashierOverview(nextCashierOverview)
    setSupermarketDashboard(nextSupermarket)
    setDepartments(nextDepartments)
    setCategories(nextCategories)
    setProductFamilies(nextProductFamilies)
    setSuppliers(nextSuppliers)
    setCustomers(nextCustomers)
    setPurchases(nextPurchases)
    setMovements(nextMovements)
    setBatches(nextBatches)
    setCreditDashboard(nextCreditDashboard)
  }, [])

  const refreshSmallItemData = useCallback(async (start = smallItemStartDate, end = smallItemEndDate) => {
    if (userRef.current?.role !== 'owner') return
    const [dashboardData, counts] = await Promise.all([
      api.getSmallItemDashboard(start, end),
      api.listStockCounts(),
    ])
    setSmallItemDashboard(dashboardData)
    setStockCounts(counts)
  }, [smallItemStartDate, smallItemEndDate])

  async function beginSmallItemCount() {
    setStockCountReason('')
    setStockApprovalReason('')
    setSelectedStockCount(null)
    setStockCountQuantities(Object.fromEntries(
      products.filter((product) => product.smallItem && product.active)
        .map((product) => [product.id, String(product.stock)]),
    ))
  }

  async function createSmallItemCount() {
    if (!stockCountReason.trim()) {
      setError('A stock-count reason is required.')
      return
    }
    const items = products
      .filter((product) => product.smallItem && product.active)
      .map((product) => ({
        productId: product.id,
        countedQuantity: Number(stockCountQuantities[product.id] ?? product.stock),
      }))
    if (items.length === 0) {
      setError('No small-item products are available to count.')
      return
    }
    if (items.some((item) => !Number.isFinite(item.countedQuantity) || item.countedQuantity < 0)) {
      setError('Every physical count must be zero or a positive quantity.')
      return
    }
    setStockCountBusy(true)
    setError('')
    try {
      const created = await api.createStockCount({ reason: stockCountReason.trim(), items })
      setSelectedStockCount(created)
      await refreshSmallItemData()
      setNotice(`Stock count ${created.countNumber} created and awaiting owner approval.`)
    } catch (countError) {
      setError(countError instanceof Error ? countError.message : 'Unable to create stock count.')
    } finally {
      setStockCountBusy(false)
    }
  }

  async function deleteProduct(product: Product) {
    if (!window.confirm(`Permanently delete "${product.name}"? This is allowed only when stock is zero and the product has no recorded history. Products with history must be deactivated instead.`)) return
    setError('')
    setNotice('')
    try {
      await api.deleteProduct(product.id)
      if (selectedProduct?.id === product.id) setSelectedProduct(null)
      setNotice(`${product.name} was deleted.`)
      await refreshData()
    } catch (productError) {
      setError(productError instanceof Error ? productError.message : 'Unable to delete product.')
    }
  }

  async function openStockCount(id: string) {
    try {
      setSelectedStockCount(await api.getStockCount(id))
      setStockApprovalReason('')
    } catch (countError) {
      setError(countError instanceof Error ? countError.message : 'Unable to load stock count.')
    }
  }

  async function runFreshStartReset() {
    if (!window.confirm('This creates a database backup, then clears this shop’s local business records and owner/staff accounts. It also disconnects cloud pairing and clears saved sign-in and M-Pesa credentials. The app license, receipt-printer/device settings, standard chart of accounts, and sample catalogue are retained. Existing records on a cloud server are not deleted. Continue?')) return
    setError('')
    setNotice('')
    setResettingBusinessData(true)
    try {
      const result = await api.resetBusinessData(freshStartConfirmation)
      if (result.signedOut) {
        setUser(null)
        setSetupRequired(true)
        setScreen('pos')
        setFreshStartConfirmation('')
        setNotice(`Fresh start complete. A safety database backup was saved to ${result.backupPath}.`)
      }
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : 'Unable to reset this shop.')
    } finally {
      setResettingBusinessData(false)
    }
  }

  async function approveSelectedStockCount() {
    if (!selectedStockCount) return
    setStockCountBusy(true)
    setError('')
    try {
      const approved = await api.approveStockCount(selectedStockCount.id, stockApprovalReason)
      setSelectedStockCount(approved)
      await Promise.all([refreshSmallItemData(), refreshData()])
      setNotice(`Stock count ${approved.countNumber} approved and posted to inventory.`)
    } catch (countError) {
      setError(countError instanceof Error ? countError.message : 'Unable to approve stock count.')
    } finally {
      setStockCountBusy(false)
    }
  }

  async function rejectSelectedStockCount() {
    if (!selectedStockCount) return
    if (!stockApprovalReason.trim()) {
      setError('A rejection reason is required.')
      return
    }
    setStockCountBusy(true)
    setError('')
    try {
      const rejected = await api.rejectStockCount(selectedStockCount.id, stockApprovalReason.trim())
      setSelectedStockCount(rejected)
      await refreshSmallItemData()
      setNotice(`Stock count ${rejected.countNumber} rejected.`)
    } catch (countError) {
      setError(countError instanceof Error ? countError.message : 'Unable to reject stock count.')
    } finally {
      setStockCountBusy(false)
    }
  }

  const refreshPurchaseWorkflow = useCallback(async () => {
    setPurchaseWorkflow(await api.getPurchaseWorkflow())
  }, [])

  async function processSmartPurchaseReceipt(
    receiptId: string,
    source: Uint8Array,
    mimeType: string,
    rotation: 0 | 90 | 180 | 270,
    crop: { left: number; top: number; width: number; height: number },
  ) {
    setSmartPurchaseBusy(true)
    setError('')
    const rawPages: string[] = []
    const confidenceScores: number[] = []
    let pageCount = 1
    const removeProgressListener = api.onSmartPurchaseOcrProgress((progress) => {
      if (progress.receiptId !== receiptId) return
      setSmartPurchaseProgress({ page: progress.pageNumber, pages: pageCount, status: progress.status, progress: progress.progress })
    })
    try {
      if (mimeType === 'application/pdf') {
        const [pdfjsLib, workerAsset] = await Promise.all([
          import('pdfjs-dist/legacy/build/pdf.mjs'),
          import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
        ])
        pdfjsLib.GlobalWorkerOptions.workerSrc = workerAsset.default
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(source) })
        try {
          const pdf = await loadingTask.promise
          pageCount = pdf.numPages
          if (pageCount > 30) throw new Error('PDF receipts are limited to 30 pages per scan.')
          for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
            setSmartPurchaseProgress({ page: pageNumber, pages: pageCount, status: 'Rendering PDF page', progress: 0 })
            const page = await pdf.getPage(pageNumber)
            const initialViewport = page.getViewport({ scale: 1 })
            const scale = Math.min(1.75, 2600 / Math.max(initialViewport.width, initialViewport.height))
            const viewport = page.getViewport({ scale })
            const canvas = document.createElement('canvas')
            canvas.width = Math.ceil(viewport.width)
            canvas.height = Math.ceil(viewport.height)
            const context = canvas.getContext('2d')
            if (!context) throw new Error('Could not render a page from this PDF.')
            await page.render({ canvas, canvasContext: context, viewport }).promise
            const pageImage = await canvasToJpegBytes(canvas, rotation, crop)
            const result = await api.recognizeSmartPurchasePage({ receiptId, pageNumber, imageData: pageImage })
            rawPages.push(result.text)
            confidenceScores.push(result.confidence)
            page.cleanup()
          }
        } finally {
          await loadingTask.destroy()
        }
      } else {
        setSmartPurchaseProgress({ page: 1, pages: 1, status: 'Preparing image', progress: 0 })
        const bitmap = await createImageBitmap(bytesAsBlob(source, mimeType))
        const sourceCanvas = document.createElement('canvas')
        const scale = Math.min(1, 2600 / Math.max(bitmap.width, bitmap.height))
        sourceCanvas.width = Math.max(1, Math.round(bitmap.width * scale))
        sourceCanvas.height = Math.max(1, Math.round(bitmap.height * scale))
        const sourceContext = sourceCanvas.getContext('2d')
        if (!sourceContext) throw new Error('Could not prepare this image for OCR.')
        sourceContext.drawImage(bitmap, 0, 0, sourceCanvas.width, sourceCanvas.height)
        bitmap.close()
        const pageImage = await canvasToJpegBytes(sourceCanvas, rotation, crop)
        const result = await api.recognizeSmartPurchasePage({ receiptId, pageNumber: 1, imageData: pageImage })
        rawPages.push(result.text)
        confidenceScores.push(result.confidence)
      }
      const rawText = rawPages.join('\n\n')
      const parsed = await api.extractSmartPurchaseReceipt(rawText)
      const matched = await api.matchSmartPurchaseProducts(parsed.lines.map((line) => line.description))
      const lines = parsed.lines.map((line, index) => {
        const result = matched[index]
        const exactProduct = result?.status === 'exact' ? result.candidates[0] : undefined
        return {
          ...line,
          productId: exactProduct?.id || '',
          matchStatus: result?.status || 'new',
          candidates: result?.candidates || [],
          purchaseUnit: line.purchaseUnit || exactProduct?.purchaseUnit || exactProduct?.unit || '',
          sellingUnitsPerPurchaseUnit: exactProduct?.purchaseToSellingQuantity || null,
          quantityPrecision: exactProduct?.quantityPrecision,
        }
      })
      const extraction: SmartPurchaseExtraction = {
        ...parsed,
        lines,
        rawText,
        pageCount,
        ocrConfidence: confidenceScores.length
          ? Math.round(confidenceScores.reduce((total, value) => total + value, 0) / confidenceScores.length)
          : undefined,
      }
      const saved = await api.saveSmartPurchaseExtraction({ receiptId, extractedData: extraction, ocrStatus: 'ready' })
      setSmartPurchaseData(saved.extractedData || extraction)
      setSmartPurchaseDrafts((current) => [saved, ...current.filter((draft) => draft.id !== saved.id)])
      setNotice(`Receipt text scanned across ${pageCount} page${pageCount === 1 ? '' : 's'}. Review every field before receiving stock.`)
    } catch (scanError) {
      let saveFailure = ''
      const failureData: SmartPurchaseExtraction = {
        supplierName: '', supplierPhone: '', supplierEmail: '', invoiceNumber: '', purchaseDate: null,
        subtotalCents: null, discountCents: 0, taxCents: 0, receiptTotalCents: null,
        lines: [], unparsedLines: [], rawText: '', pageCount,
      }
      try {
        const saved = await api.saveSmartPurchaseExtraction({ receiptId, extractedData: failureData, ocrStatus: 'failed' })
        setSmartPurchaseData(failureData)
        setSmartPurchaseDrafts((current) => [saved, ...current.filter((draft) => draft.id !== saved.id)])
      } catch (saveError) {
        saveFailure = ` Draft status could not be saved: ${saveError instanceof Error ? saveError.message : String(saveError)}`
      }
      setError(`${scanError instanceof Error ? scanError.message : 'Receipt scanning failed.'}${saveFailure}`)
    } finally {
      removeProgressListener()
      setSmartPurchaseProgress(null)
      setSmartPurchaseBusy(false)
    }
  }

  async function openSmartPurchaseDraft(draft: SmartPurchaseDraft, retryOcr = false) {
    setError('')
    try {
      const [details, source] = await Promise.all([
        api.getSmartPurchaseDraft(draft.id),
        api.readSmartPurchaseReceipt(draft.id),
      ])
      setSelectedSmartPurchaseDraftId(draft.id)
      setSmartPurchaseData(details.extractedData || null)
      setSmartPurchaseMimeType(source.mimeType)
      setSmartPurchaseSource(source.imageData)
      setSmartPurchaseRotation(0)
      setSmartPurchaseCrop({ left: 0, top: 0, width: 100, height: 100 })
      setSmartSupplierId('')
      setSmartPaidAmount('')
      if (retryOcr && details.status === 'draft') {
        await processSmartPurchaseReceipt(draft.id, source.imageData, source.mimeType, 0, { left: 0, top: 0, width: 100, height: 100 })
      }
    } catch (draftError) {
      setError(draftError instanceof Error ? draftError.message : 'Unable to open the saved receipt.')
    }
  }

  async function handleSmartPurchaseFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setError('')
    setNotice('')
    const validMimeTypes = ['image/jpeg', 'image/png', 'application/pdf']
    if (!validMimeTypes.includes(file.type)) {
      setError('Choose a JPG, PNG or PDF receipt.')
      return
    }
    if (file.size === 0 || file.size > 20 * 1024 * 1024) {
      setError('Receipt files must be smaller than 20 MB.')
      return
    }
    setSmartPurchaseBusy(true)
    try {
      const imageData = new Uint8Array(await file.arrayBuffer())
      const draft = await api.saveSmartPurchaseDraft({ fileName: file.name, mimeType: file.type, imageData })
      setSelectedSmartPurchaseDraftId(draft.id)
      setSmartPurchaseDrafts((current) => [draft, ...current.filter((item) => item.id !== draft.id)])
      await openSmartPurchaseDraft(draft, draft.ocrStatus !== 'ready')
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : 'Unable to save the receipt draft.')
    } finally {
      setSmartPurchaseBusy(false)
    }
  }

  async function saveSmartPurchaseDraft() {
    if (!smartPurchaseData || !selectedSmartPurchaseDraftId) return
    try {
      const saved = await api.saveSmartPurchaseExtraction({
        receiptId: selectedSmartPurchaseDraftId,
        extractedData: smartPurchaseData,
        ocrStatus: 'ready',
      })
      setSmartPurchaseDrafts((current) => [saved, ...current.filter((draft) => draft.id !== saved.id)])
      setNotice('Receipt review changes saved locally. Stock has not been changed.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save the receipt draft.')
    }
  }

  async function matchSmartPurchaseLine(index: number, productId: string) {
    if (!smartPurchaseData) return
    const line = smartPurchaseData.lines[index]
    if (!line) return
    const product = products.find((item) => item.id === productId)
      || line.candidates?.find((item) => item.id === productId)
    const matches = productId ? await api.matchSmartPurchaseProducts([line.description]) : []
    setSmartPurchaseData((current) => {
      if (!current) return current
      const lines = current.lines.map((item, lineIndex) => {
        if (lineIndex !== index) return item
        const matchStatus: SmartPurchaseLine['matchStatus'] = product?.id ? 'exact' : item.candidates?.length ? 'possible' : 'new'
        return {
          ...item,
          productId: product?.id || '',
          matchStatus,
          purchaseUnit: product ? item.purchaseUnit || product.purchaseUnit || product.unit : item.purchaseUnit,
          sellingUnitsPerPurchaseUnit: product ? product.purchaseToSellingQuantity : null,
          quantityPrecision: product?.quantityPrecision,
          candidates: matches[0]?.candidates || item.candidates || [],
        }
      })
      return { ...current, lines }
    })
  }

  function updateSmartPurchaseLine(index: number, changes: Partial<SmartPurchaseLine>) {
    setSmartPurchaseData((current) => current ? ({
      ...current,
      lines: current.lines.map((line, lineIndex) => lineIndex === index ? { ...line, ...changes } : line),
    }) : current)
  }

  async function registerSmartPurchaseSupplier(event?: React.FormEvent) {
    event?.preventDefault()
    if (!smartSupplierForm.name.trim()) return
    try {
      const saved = await api.saveSupplier({
        name: smartSupplierForm.name.trim(),
        businessName: smartSupplierForm.name.trim(),
        phone: smartSupplierForm.phone.trim(),
        email: smartSupplierForm.email.trim(),
        address: '',
        kraPin: '',
        contactPerson: '',
        paymentTerms: '',
      })
      await refreshData()
      setSmartSupplierId(saved.id)
      setSmartSupplierFormOpen(false)
      setSmartSupplierForm({ name: '', phone: '', email: '' })
      setNotice('Supplier registered. Verify the supplier selection before posting.')
    } catch (supplierError) {
      setError(supplierError instanceof Error ? supplierError.message : 'Unable to register the supplier.')
    }
  }

  async function postSmartPurchase(event: React.FormEvent) {
    event.preventDefault()
    if (!smartPurchaseData || !selectedSmartPurchaseDraftId) return
    setError('')
    try {
      if (!smartSupplierId) throw new Error('Select or register the receipt supplier.')
      const invoiceNumber = smartPurchaseData.invoiceNumber.trim()
      if (!invoiceNumber) throw new Error('Enter the invoice number shown on the receipt.')
      if (!smartPurchaseData.lines.length) throw new Error('Add at least one verified product line before posting.')
      const items = smartPurchaseData.lines.map((line) => {
        const quantity = Number(line.quantity)
        const unitCostCents = Number(line.unitCostCents)
        const conversionFactor = Number(line.sellingUnitsPerPurchaseUnit)
        if (!line.description.trim() || !Number.isFinite(quantity) || quantity <= 0) {
          throw new Error('Every purchase line needs a description and a positive quantity.')
        }
        if (line.unitCostCents === null || !Number.isSafeInteger(unitCostCents) || unitCostCents < 0) {
          throw new Error(`Enter a valid unit purchase cost for ${line.description}.`)
        }
        if (!Number.isFinite(conversionFactor) || conversionFactor <= 0) {
          throw new Error(`Enter a valid purchase-to-selling-unit conversion for ${line.description}.`)
        }
        const newProduct = line.productId ? undefined : {
          name: line.description.trim(),
          category: line.newProductCategory || '',
          department: line.newProductDepartment || '',
          sellingPriceCents: Number(line.newProductSellingPriceCents),
          purchaseUnit: line.purchaseUnit || 'each',
          sellingUnit: line.sellingUnit || 'each',
          purchaseToSellingQuantity: conversionFactor,
        }
        if (!line.productId && products.some((product) => product.name.trim().toLocaleLowerCase() === line.description.trim().toLocaleLowerCase())) {
          throw new Error(`A product named "${line.description}" already exists. Select it from the inventory match list instead of registering a duplicate.`)
        }
        if (!line.productId && (!Number.isSafeInteger(newProduct?.sellingPriceCents) || (newProduct?.sellingPriceCents || 0) <= 0)) {
          throw new Error(`Enter a verified selling price for new product ${line.description}.`)
        }
        if (!line.productId && !newProduct?.category && !newProduct?.department) {
          throw new Error(`Select a category or department for new product ${line.description}.`)
        }
        return {
          ...(line.productId ? { productId: line.productId } : { newProduct }),
          quantity,
          buyingPriceCents: unitCostCents,
          purchaseUnit: line.purchaseUnit || 'each',
          sellingUnitsReceived: quantity * conversionFactor,
        }
      })
      const lineTotalCents = items.reduce((total, item) => total + Math.round(item.buyingPriceCents * item.quantity), 0)
      const taxCents = Number(smartPurchaseData.taxCents) || 0
      const discountCents = Number(smartPurchaseData.discountCents) || 0
      const calculatedTotal = lineTotalCents + taxCents - discountCents
      const receiptTotal = smartPurchaseData.receiptTotalCents
      if (!Number.isSafeInteger(receiptTotal) || receiptTotal === null || receiptTotal < 0) {
        throw new Error('Enter the verified grand total from the receipt.')
      }
      if (Math.abs(receiptTotal - calculatedTotal) > 1) {
        throw new Error(`Receipt total differs from the verified line total by ${formatMoney(receiptTotal - calculatedTotal)}. Correct the lines, tax or discount first.`)
      }
      const paidCents = moneyToCents(smartPaidAmount)
      if (paidCents === null || paidCents < 0 || paidCents > calculatedTotal) {
        throw new Error('Enter a valid amount paid in KES (zero is allowed for supplier credit).')
      }
      if (!window.confirm(`Post supplier purchase ${invoiceNumber} for ${formatMoney(calculatedTotal)}? This will create purchase records and increase stock. The original receipt will be retained.`)) return
      setSmartPosting(true)
      await api.saveSmartPurchaseExtraction({
        receiptId: selectedSmartPurchaseDraftId,
        extractedData: smartPurchaseData,
        ocrStatus: 'ready',
      })
      const result = await api.receivePurchase({
        supplierId: smartSupplierId,
        invoiceNumber,
        reference: `${smartSupplierId}:${invoiceNumber}`.slice(0, 100),
        purchaseDate: smartPurchaseData.purchaseDate || new Date().toISOString(),
        paidCents,
        items,
        taxCents,
        discountCents,
        receiptTotalCents: receiptTotal,
        smartPurchaseDraftId: selectedSmartPurchaseDraftId,
        notes: `Posted from scanned receipt ${smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.fileName || ''}`,
      })
      const details = await api.getSmartPurchaseDraft(selectedSmartPurchaseDraftId)
      setSmartPurchaseDrafts((current) => [details, ...current.filter((draft) => draft.id !== details.id)])
      setSmartPurchaseData(details.extractedData || smartPurchaseData)
      await refreshData()
      setNotice(result.alreadyRecorded
        ? 'This receipt was already posted. Stock was not increased again.'
        : `Purchase ${invoiceNumber} posted and stock updated. The receipt is retained in local storage.`)
    } catch (postingError) {
      setError(postingError instanceof Error ? postingError.message : 'Unable to post this purchase.')
    } finally {
      setSmartPosting(false)
    }
  }

  async function saveReceiptDetails(event: React.FormEvent) {
    event.preventDefault()
    if (!selectedHistoryReceipt) return
    try {
      const updated = await api.updateReceiptDetails(selectedHistoryReceipt.id, receiptEditForm)
      setSelectedHistoryReceipt(updated)
      setReceiptHistory((current) => current.map((receiptItem) => receiptItem.id === updated.id ? updated : receiptItem))
      setEditingReceipt(false)
      setNotice(`Receipt ${updated.receiptNumber} details updated. Sale amounts and payment records were not changed.`)
    } catch (receiptError) {
      setError(receiptError instanceof Error ? receiptError.message : 'Unable to update receipt details.')
    }
  }

  async function voidSelectedReceipt(event: React.FormEvent) {
    event.preventDefault()
    if (!selectedHistoryReceipt) return
    setVoidingReceipt(true)
    try {
      await api.voidSale({
        saleId: selectedHistoryReceipt.id,
        method: voidMethod,
        reason: voidReason.trim(),
      })
      const history = await api.getSalesHistory()
      setReceiptHistory(history)
      const updated = history.find((receiptItem) => receiptItem.id === selectedHistoryReceipt.id)
      if (updated) setSelectedHistoryReceipt(updated)
      setReceiptVoidDialog(false)
      setVoidReason('')
      setNotice(`Receipt ${selectedHistoryReceipt.receiptNumber} was voided and recorded as a full refund. Issue the refund separately through the selected payment channel.`)
    } catch (voidError) {
      setError(voidError instanceof Error ? voidError.message : 'Unable to void this receipt.')
    } finally {
      setVoidingReceipt(false)
    }
  }

  async function createCreditCustomer(event: React.FormEvent) {
    event.preventDefault()
    if (!creditCustomerForm.name.trim()) return
    setSavingCreditCustomer(true)
    try {
      const customer = await api.saveCustomer({
        name: creditCustomerForm.name.trim(),
        phone: creditCustomerForm.phone.trim(),
        address: creditCustomerForm.address.trim(),
        creditLimitCents: 0,
      })
      await refreshData()
      const customerId = String((customer as Record<string, unknown>).id)
      setCreditCustomerDialog(false)
      setCreditCustomerForm({ name: '', phone: '', address: '' })
      if (screen === 'credit') await openCreditProfile(customerId)
      else setSelectedCustomerId(customerId)
      setNotice(`Credit customer ${String((customer as Record<string, unknown>).name || '')} saved.`)
    } catch (customerError) {
      setError(customerError instanceof Error ? customerError.message : 'Unable to create customer.')
    } finally {
      setSavingCreditCustomer(false)
    }
  }

  async function openCreditProfile(customerId: string) {
    setError('')
    setSelectedCreditCustomerId(customerId)
    setCreditPaymentAmount('')
    setCreditPaymentReference('')
    setCreditPaymentDate(todayBusinessDate())
    try {
      setCreditProfile(await api.getCustomerCreditProfile(customerId) as Record<string, any>)
      setScreen('credit')
    } catch (profileError) {
      setError(profileError instanceof Error ? profileError.message : 'Unable to open the customer credit profile.')
    }
  }

  async function receiveCreditPayment(event: React.FormEvent) {
    event.preventDefault()
    if (!selectedCreditCustomerId) return
    const amountCents = moneyToCents(creditPaymentAmount)
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a valid credit payment amount.')
      return
    }
    if (creditPaymentMethod === 'mpesa' && !creditPaymentUseStk && !creditPaymentReference.trim()) {
      setError('Enter the confirmed M-Pesa payment reference.')
      return
    }
    if (['bank', 'card'].includes(creditPaymentMethod) && !creditPaymentReference.trim()) {
      setError(`Enter the confirmed ${creditPaymentMethod === 'bank' ? 'bank transaction' : 'card terminal'} reference.`)
      return
    }
    if (creditPaymentMethod === 'mpesa' && creditPaymentUseStk && !creditPaymentPhone.replace(/\D/g, '').match(/^254\d{9}$/)) {
      setError('Enter a valid M-Pesa phone number in 254XXXXXXXXX format.')
      return
    }
    setSubmitting(true)
    try {
      const verifiedReference = creditPaymentMethod === 'mpesa' && creditPaymentUseStk
        ? await confirmMpesaStk(amountCents, creditPaymentPhone, 'ABBAH SHOP credit repayment')
        : creditPaymentReference.trim()
      const result = await api.recordCustomerPayments({
        customerId: selectedCreditCustomerId,
        payments: [{
          method: creditPaymentMethod,
          amountCents,
          reference: verifiedReference,
        }],
        transactionDate: creditPaymentDate,
        idempotencyKey: window.crypto.randomUUID(),
      })
      setNotice(`Credit payment received · ${(result as Record<string, any>).paymentReceiptNumber}`)
      await refreshData()
      await openCreditProfile(selectedCreditCustomerId)
      setCreditPaymentAmount('')
      setCreditPaymentReference('')
      setCreditPaymentDate(todayBusinessDate())
      setStkRequest(null)
      setStkRequestStatus('idle')
    } catch (paymentError) {
      setError(paymentError instanceof Error ? paymentError.message : 'Unable to record the credit payment.')
    } finally {
      setSubmitting(false)
    }
  }

  const refreshSeedCatalogue = useCallback(async () => {
    const result = await api.getSeedCatalogue(seedSearch, 100, seedOffset)
    setSeedProducts(result.items)
    setSeedProductCount(result.total)
  }, [seedSearch, seedOffset])

  async function refreshSeedCatalogueImages() {
    setRefreshingSeedImages(true)
    setError('')
    try {
      const result = await api.refreshSeedCatalogueImages()
      await refreshSeedCatalogue()
      setNotice(`Sample catalogue images refreshed: ${result.updatedTemplates + result.createdTemplates} templates from ${result.matchedUniqueNames} representative searches.`)
    } catch (imageError) {
      setError(imageError instanceof Error ? imageError.message : 'Unable to refresh the sample catalogue images.')
    } finally {
      setRefreshingSeedImages(false)
    }
  }

  const refreshPosState = useCallback(async () => {
    const [shift, held, availableRegisters, configuration] = await Promise.all([
      api.getOpenShift(),
      api.getHeldTransactions(),
      api.getRegisters(),
      api.getPosConfiguration(),
    ])
    setCashierShift(shift)
    setHeldTransactions(held)
    setRegisters(availableRegisters)
    setPosConfiguration(configuration)
  }, [])

  async function printCurrentReceipt() {
    setError('')
    try {
      const result = await api.printReceipt()
      if (!result.success) setError(result.error || 'Receipt printing failed.')
    } catch (printError) {
      setError(printError instanceof Error ? printError.message : 'Receipt printing failed.')
    }
  }

  useEffect(() => {
    if (!user) {
      setCashierShift(null)
      setHeldTransactions([])
      return
    }
    if (isProcurementRole(user.role) || user.role === 'manager' || user.role === 'technician') {
      setCashierShift(null)
      setHeldTransactions([])
      return
    }
    void refreshPosState().catch((posError) => {
      setError(posError instanceof Error ? posError.message : 'Unable to load cashier shift and parked transactions.')
    })
  }, [refreshPosState, user])

  useEffect(() => {
    if (!user || !['owner', 'cashier'].includes(user.role) || !['pos', 'credit', 'settings'].includes(screen)) return
    void api.getMpesaConfiguration().then(setMpesaConfiguration).catch((configurationError) => {
      setError(configurationError instanceof Error ? configurationError.message : 'Unable to load Daraja settings.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!user || user.role !== 'owner' || !['creditors', 'reports'].includes(screen)) return
    void api.getCreditors().then(setCreditors).catch((creditorError) => {
      setError(creditorError instanceof Error ? creditorError.message : 'Unable to load creditor records.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!user || user.role !== 'owner') return
    if (screen === 'expenses') {
      void api.getExpenses().then(setExpenses).catch((expenseError) => {
        setError(expenseError instanceof Error ? expenseError.message : 'Unable to load expenses.')
      })
    }
    if (screen === 'payments') {
      void api.getPaymentRecords().then(setPaymentRecords).catch((paymentError) => {
        setError(paymentError instanceof Error ? paymentError.message : 'Unable to load payment records.')
      })
    }
    if (screen === 'refunds') {
      Promise.all([api.getRefundRecords(), api.getSalesHistory()]).then(([nextRefunds, sales]) => {
        setRefundRecords(nextRefunds)
        setRefundSales(sales)
      }).catch((refundError) => {
        setError(refundError instanceof Error ? refundError.message : 'Unable to load refunds and sales.')
      })
    }
    if (screen === 'branches') {
      void api.getBranches().then(setBranches).catch((branchError) => {
        setError(branchError instanceof Error ? branchError.message : 'Unable to load branches.')
      })
    }
    if (screen === 'expiry') {
      void api.getBatches().then(setBatches).catch((batchError) => {
        setError(batchError instanceof Error ? batchError.message : 'Unable to load expiring batches.')
      })
    }
  }, [screen, user])

  useEffect(() => {
    if (!user || user.role !== 'owner' || screen !== 'accounts') return
    void api.getAccounts().then(setAccounts).catch((accountError) => {
      setError(accountError instanceof Error ? accountError.message : 'Unable to load the Chart of Accounts.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!selectedCreditorId || screen !== 'creditors') return
    void api.getCreditorTransactions(selectedCreditorId).then(setCreditorTransactions).catch((creditorError) => {
      setError(creditorError instanceof Error ? creditorError.message : 'Unable to load creditor history.')
    })
  }, [screen, selectedCreditorId])

  useEffect(() => {
    if (!user || user.role !== 'owner' || screen !== 'reports') return
    void api.getFinancialReport(reportDates.startDate, reportDates.endDate).then(setFinancialReport).catch((reportError) => {
      setError(reportError instanceof Error ? reportError.message : 'Unable to load the financial report.')
    })
  }, [reportDates.endDate, reportDates.startDate, screen, user])

  useEffect(() => {
    if (!user || user.role !== 'owner' || screen !== 'dashboard') return
    let active = true
    setOverviewLoading(true)
    setOverviewError('')
    void api.getOverviewAnalytics(overviewDates.startDate, overviewDates.endDate)
      .then((analytics) => {
        if (active) setOverviewAnalytics(analytics)
      })
      .catch((analyticsError) => {
        if (active) setOverviewError(analyticsError instanceof Error ? analyticsError.message : 'Unable to load business analytics.')
      })
      .finally(() => {
        if (active) setOverviewLoading(false)
      })
    return () => { active = false }
  }, [overviewDates.endDate, overviewDates.startDate, screen, user])

  useEffect(() => {
    if (!user || screen !== 'receipts') return
    void api.getSalesHistory().then(setReceiptHistory).catch((historyError) => {
      setError(historyError instanceof Error ? historyError.message : 'Unable to load receipt history.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!selectedHistoryReceipt || screen !== 'receipts') return
    window.requestAnimationFrame(() => receiptDetailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }, [screen, selectedHistoryReceipt])

  useEffect(() => {
    if (!user || screen !== 'credit') return
    void api.getCreditDashboard().then((nextDashboard) => {
      setCreditDashboard(nextDashboard)
    }).catch((creditError) => {
      setError(creditError instanceof Error ? creditError.message : 'Unable to load customer credit accounts.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!user || user.role !== 'owner' || screen !== 'smartPurchases') return
    void api.getSmartPurchaseDrafts().then(setSmartPurchaseDrafts).catch((draftError) => {
      setError(draftError instanceof Error ? draftError.message : 'Unable to load saved purchase receipt drafts.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!smartPurchaseSource || !smartPurchaseMimeType) {
      setSmartPurchasePreviewUrl('')
      return
    }
    const url = URL.createObjectURL(bytesAsBlob(smartPurchaseSource, smartPurchaseMimeType))
    setSmartPurchasePreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [smartPurchaseMimeType, smartPurchaseSource])

  useEffect(() => {
    const updateNetworkStatus = () => setNetworkOnline(navigator.onLine)
    window.addEventListener('online', updateNetworkStatus)
    window.addEventListener('offline', updateNetworkStatus)
    return () => {
      window.removeEventListener('online', updateNetworkStatus)
      window.removeEventListener('offline', updateNetworkStatus)
    }
  }, [])

  useEffect(() => {
    let active = true
    async function initialize() {
      try {
        const [setupStatus, currentUser, appVersion, initialLicenseStatus, initialDemoMode] = await Promise.all([
          api.getSetupStatus(),
          api.getCurrentUser(),
          api.getAppVersion(),
          isBrowser ? Promise.resolve(null) : api.getOfflineLicenseStatus(),
          api.getDemoMode(),
        ])
        if (!active) return
        setSetupRequired(setupStatus.setupRequired)
        setLicenseStatus(initialLicenseStatus)
        setDemoMode(initialDemoMode)
        userRef.current = currentUser
        setUser(currentUser)
        setVersion(appVersion)
        if (currentUser && isProcurementRole(currentUser.role)) {
          setScreen('procurement')
          await refreshPurchaseWorkflow()
        } else if (currentUser?.role === 'manager' || currentUser?.role === 'technician') {
          setScreen('repairs')
          await refreshData()
        } else if (currentUser) {
          setScreen('pos')
          await refreshData()
        }
      } catch (initializationError) {
        if (active) setError(initializationError instanceof Error ? initializationError.message : 'Unable to start the application.')
      } finally {
        if (active) setLoading(false)
      }
    }
    void initialize()
    return () => { active = false }
  }, [refreshData, refreshPurchaseWorkflow])

  useEffect(() => {
    if (isBrowser || !licenseStatus || licenseStatus.status === 'licensed') return
    const timer = window.setInterval(() => {
      void api.getOfflineLicenseStatus().then(setLicenseStatus).catch((licenseError) => {
        setError(licenseError instanceof Error ? licenseError.message : 'Unable to refresh license status.')
      })
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [licenseStatus])

  useEffect(() => {
    if (loading || setupRequired || user) return
    let active = true
    async function loadRememberedLogin() {
      try {
        const savedLogin = await api.getRememberedLogin()
        if (!active) return
        if (savedLogin) {
          setLoginForm(savedLogin)
          setRememberPassword(true)
          return
        }
        const savedPhone = window.localStorage.getItem('abbah-shop-remembered-phone')
        if (savedPhone) {
          setLoginForm((current) => ({ ...current, phone: savedPhone }))
          setRememberPassword(true)
        }
      } catch (storageError) {
        if (active) setError(storageError instanceof Error ? storageError.message : 'Could not read the saved login.')
      }
    }
    void loadRememberedLogin()
    return () => { active = false }
  }, [loading, setupRequired, user])

  useEffect(() => {
    if (user && screen === 'seedCatalogue') void refreshSeedCatalogue()
  }, [refreshSeedCatalogue, screen, user])

  useEffect(() => {
    if (user?.role !== 'owner' || screen !== 'inventory') return
    void refreshSmallItemData(smallItemStartDate, smallItemEndDate).catch((dashboardError) => {
      setError(dashboardError instanceof Error ? dashboardError.message : 'Unable to load small-item inventory.')
    })
  }, [refreshSmallItemData, screen, smallItemStartDate, smallItemEndDate, user])

  useEffect(() => {
    if (user?.role !== 'owner' || screen !== 'staff') return
    void api.getStaff().then(setStaff).catch((staffError) => {
      setError(staffError instanceof Error ? staffError.message : 'Unable to load staff accounts.')
    })
  }, [screen, user])

  useEffect(() => {
    if (user?.role !== 'owner' || screen !== 'settings') return
    void api.getOwnerRecoveryStatus().then((status) => {
      setOwnerRecoveryKeyConfigured(status.configured)
    }).catch((recoveryStatusError) => {
      setError(recoveryStatusError instanceof Error ? recoveryStatusError.message : 'Unable to load recovery key status.')
    })
  }, [screen, user])

  useEffect(() => {
    if (user?.role !== 'owner' || screen !== 'settings') return
    void api.getReceiptPrinterSettings().then(({ settings, printers }) => {
      setReceiptPrinterSettings(settings)
      setReceiptPrinters(printers)
    }).catch((printerError) => {
      setError(printerError instanceof Error ? printerError.message : 'Unable to load receipt printer settings.')
    })
  }, [screen, user])

  useEffect(() => {
    if (!user || screen !== 'procurement') return
    void refreshPurchaseWorkflow().catch((workflowError) => {
      setError(workflowError instanceof Error ? workflowError.message : 'Unable to load the procurement workspace.')
    })
  }, [refreshPurchaseWorkflow, screen, user])

  useEffect(() => {
    if (!printingShelfLabels) return
    const printTimer = window.setTimeout(() => window.print(), 100)
    const finishPrinting = () => setPrintingShelfLabels(false)
    window.addEventListener('afterprint', finishPrinting, { once: true })
    return () => {
      window.clearTimeout(printTimer)
      window.removeEventListener('afterprint', finishPrinting)
    }
  }, [printingShelfLabels])

  useEffect(() => {
    if (screen !== 'pos' || receipt) return
    scannerInputRef.current?.focus()
  }, [screen, receipt])

  useEffect(() => {
    if (screen !== 'pos') setPosNavigationOpen(false)
  }, [screen])

  useEffect(() => {
    if (!posNavigationOpen) return
    const closeNavigationOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setPosNavigationOpen(false)
      posMenuButtonRef.current?.focus()
    }
    window.addEventListener('keydown', closeNavigationOnEscape)
    return () => window.removeEventListener('keydown', closeNavigationOnEscape)
  }, [posNavigationOpen])

  useEffect(() => {
    if (!selectedProduct && !productImagePreview && !familyProduct) return
    const closeProductDialogOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (productImagePreview) setProductImagePreview(null)
      else if (familyProduct) setFamilyProduct(null)
      else setSelectedProduct(null)
    }
    window.addEventListener('keydown', closeProductDialogOnEscape)
    return () => window.removeEventListener('keydown', closeProductDialogOnEscape)
  }, [familyProduct, productImagePreview, selectedProduct])

  useEffect(() => {
    if (screen !== 'pos') return
    const handlePosShortcut = (event: KeyboardEvent) => {
      if (event.key === 'F2') {
        event.preventDefault()
        scannerInputRef.current?.focus()
      } else if (event.ctrlKey && event.key === 'Enter' && Object.values(cart).some((quantity) => quantity > 0)) {
        event.preventDefault()
        setPaymentError('')
        setPaymentModal(true)
      } else if (event.key === 'Escape' && paymentModal && !['pending', 'successful'].includes(stkRequestStatus)) {
        setPaymentModal(false)
        setPaymentError('')
      }
    }
    window.addEventListener('keydown', handlePosShortcut)
    return () => window.removeEventListener('keydown', handlePosShortcut)
  }, [screen, cart, paymentModal, stkRequestStatus])

  useEffect(() => {
    if (!receipt || autoPrintError) return
    let active = true
    const timer = window.setTimeout(() => {
      void api.printReceipt().then((result) => {
        if (!active) return
        if (result.success) {
          setReceipt(null)
          setNotice(`Receipt ${receipt.receiptNumber} printed. Ready for the next customer.`)
          window.setTimeout(() => scannerInputRef.current?.focus(), 0)
        } else {
          setAutoPrintError(result.error || 'Automatic receipt printing failed. Print it manually before starting the next sale.')
        }
      }).catch((printError) => {
        if (active) setAutoPrintError(printError instanceof Error ? printError.message : 'Automatic receipt printing failed.')
      })
    }, 350)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [receipt, autoPrintError])

  useEffect(() => {
    if (!receipt || !autoPrintError) return
    const finishManualPrint = () => {
      setReceipt(null)
      setAutoPrintError('')
      setNotice(`Receipt ${receipt.receiptNumber} printed. Ready for the next customer.`)
      window.setTimeout(() => scannerInputRef.current?.focus(), 0)
    }
    window.addEventListener('afterprint', finishManualPrint, { once: true })
    return () => window.removeEventListener('afterprint', finishManualPrint)
  }, [receipt, autoPrintError])

  const visibleProducts = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return products.filter((product) => {
      if (!product.active) return false
      if (selectedPosCategory !== 'All' && product.category !== selectedPosCategory) return false
      if (selectedPosDepartment !== 'All' && product.department !== selectedPosDepartment) return false
      return !query || productSearchText(product).includes(query)
    })
  }, [products, search, selectedPosCategory, selectedPosDepartment])
  const groupedPosProducts = useMemo(() => {
    const groups = new Map<string, { id: string; familyName: string; products: Product[] }>()
    for (const product of visibleProducts) {
      const id = product.familyId || `product:${product.id}`
      const group = groups.get(id) || { id, familyName: product.familyName || '', products: [] }
      group.products.push(product)
      groups.set(id, group)
    }
    return Array.from(groups.values())
  }, [visibleProducts])
  const displayedProductGroups = useMemo(() => groupedPosProducts.slice(0, posProductLimit), [groupedPosProducts, posProductLimit])
  const catalogueFilteredProducts = useMemo(() => {
    const query = catalogueSearch.trim().toLocaleLowerCase()
    return products.filter((product) => {
      if (catalogueStatusFilter === 'Active' && !product.active) return false
      if (catalogueStatusFilter === 'Inactive' && product.active) return false
      if (catalogueCategory !== 'All' && product.category !== catalogueCategory) return false
      if (catalogueBrand !== 'All' && product.brand !== catalogueBrand) return false
      if (catalogueStockFilter === 'In stock' && product.stock <= 0) return false
      if (catalogueStockFilter === 'Low stock' && (product.stock <= 0 || product.stock > product.minimumStock)) return false
      if (catalogueStockFilter === 'Out of stock' && product.stock > 0) return false
      return !query || productSearchText(product).includes(query)
    }).sort((left, right) => {
      if (catalogueSort === 'price-low') return left.sellingPriceCents - right.sellingPriceCents || left.name.localeCompare(right.name)
      if (catalogueSort === 'price-high') return right.sellingPriceCents - left.sellingPriceCents || left.name.localeCompare(right.name)
      if (catalogueSort === 'stock-low') return left.stock - right.stock || left.name.localeCompare(right.name)
      if (catalogueSort === 'stock-high') return right.stock - left.stock || left.name.localeCompare(right.name)
      return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
    })
  }, [catalogueBrand, catalogueCategory, catalogueSearch, catalogueSort, catalogueStatusFilter, catalogueStockFilter, products])
  const catalogueGroups = useMemo(() => {
    const groups = new Map<string, { id: string; familyName: string; products: Product[] }>()
    for (const product of catalogueFilteredProducts) {
      const id = product.familyId || `product:${product.id}`
      const group = groups.get(id) || { id, familyName: product.familyName || '', products: [] }
      group.products.push(product)
      groups.set(id, group)
    }
    return Array.from(groups.values())
  }, [catalogueFilteredProducts])
  const cataloguePageGroups = useMemo(() => catalogueGroups.slice(cataloguePage * 50, (cataloguePage + 1) * 50), [catalogueGroups, cataloguePage])
  const cataloguePageCount = Math.max(1, Math.ceil(catalogueGroups.length / 50))
  const activeBatches = useMemo(() => batches.filter((batch) => batch.quantity > 0), [batches])
  const filteredExpiryBatches = useMemo(() => {
    const query = expirySearch.trim().toLocaleLowerCase()
    return activeBatches.filter((batch) => {
      if (expiryFilter !== 'All' && batch.expiryStatus !== expiryFilter) return false
      const text = `${batch.productName} ${batch.batchNumber} ${batch.supplierName}`.toLocaleLowerCase()
      return !query || text.includes(query)
    })
  }, [activeBatches, expiryFilter, expirySearch])
  const selectedRefundSale = useMemo(() => refundSales.find((sale) => String(sale.id) === refundSaleId), [refundSaleId, refundSales])
  const selectedRefundLines = useMemo(() => selectedRefundSale?.items.flatMap((item) => {
    const unitQuantity = Number(refundQuantities[item.saleItemId || ''])
    const conversionFactor = item.conversionFactor || 1
    const quantity = unitQuantity * conversionFactor
    if (!item.saleItemId || !Number.isSafeInteger(unitQuantity) || unitQuantity <= 0 || !Number.isSafeInteger(quantity)) return []
    return [{ saleItemId: item.saleItemId, quantity, unitQuantity, restock: refundRestock[item.saleItemId] !== false, unitPriceCents: item.unitPriceCents }]
  }) || [], [refundQuantities, refundRestock, selectedRefundSale])
  const estimatedRefundCents = selectedRefundLines.reduce((sum, item) => sum + item.unitPriceCents * item.unitQuantity, 0)
  const availableRefundCents = selectedRefundSale
    ? Math.max(0, Math.min(selectedRefundSale.totalCents, selectedRefundSale.amountPaidCents ?? selectedRefundSale.totalCents) - selectedRefundSale.refundedCents)
    : 0

  useEffect(() => {
    if (!selectedRefundSale) {
      setRefundAmount('')
      return
    }
    const estimate = Math.min(estimatedRefundCents, availableRefundCents)
    setRefundAmount(estimate > 0 ? (estimate / 100).toFixed(2) : '')
  }, [availableRefundCents, estimatedRefundCents, selectedRefundSale])
  const catalogueCategories = useMemo(() => ['All', ...Array.from(new Set(products.map((product) => product.category.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b))], [products])
  const catalogueBrands = useMemo(() => ['All', ...Array.from(new Set(products.map((product) => product.brand.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b))], [products])
  const posCategories = useMemo(() => ['All', ...Array.from(new Set(
    products.filter((product) => product.active && product.category.trim()).map((product) => product.category.trim()),
  )).sort((left, right) => left.localeCompare(right))], [products])
  const posDepartments = useMemo(() => ['All', ...Array.from(new Set(
    products.filter((product) => product.active && product.department.trim()).map((product) => product.department.trim()),
  )).sort((left, right) => left.localeCompare(right))], [products])
  const visibleCreditCustomers = useMemo(() => (
    ((creditDashboard?.customers as Array<Record<string, any>> | undefined) || []).filter((customer) => {
      const needle = creditSearch.trim().toLowerCase()
      return !needle || String(customer.name).toLowerCase().includes(needle) || String(customer.phone || '').includes(needle)
    })
  ), [creditDashboard, creditSearch])
  const shelfLabelProducts = useMemo(() => products.filter((product) => (
    product.active
    && Boolean(product.barcode || product.alternativeBarcode || product.sku || product.barcodes?.length)
    && (!catalogueSearch.trim() || `${product.name} ${product.barcode} ${product.alternativeBarcode} ${product.sku} ${(product.barcodes || []).join(' ')}`.toLocaleLowerCase().includes(catalogueSearch.trim().toLocaleLowerCase()))
  )), [catalogueSearch, products])

  const cartLines = useMemo(() => Object.entries(cart).flatMap(([key, quantity]) => {
    const [productId, lineUnitCode] = splitCartLineKey(key)
    const product = products.find((candidate) => candidate.id === productId && candidate.active)
    if (!product) return []
    const unitCode = lineUnitCode || cartUnits[productId] || product.sellingUnit || product.stockUnit || product.unit
    const unit = (product.units || []).find((candidate) => candidate.unitCode === unitCode)
      || (product.units || []).find((candidate) => candidate.isSelling)
    const conversionFactor = unit?.conversionToBase || 1
    const unitPriceCents = cartOverrides[productId]?.unitPriceCents
      ?? ((unit?.sellingPriceCents || 0) > 0 ? (unit?.sellingPriceCents || 0) : product.sellingPriceCents)
    return [{
      key,
      product,
      quantity,
      unitCode: unit?.unitCode || unitCode,
      conversionFactor,
      baseQuantity: quantity * conversionFactor,
      unitPriceCents,
      override: cartOverrides[productId],
      totalCents: Math.round(unitPriceCents * quantity),
    }]
  }), [cart, cartUnits, cartOverrides, products])
  function cartBaseQuantity(product: Product, quantities: Record<string, number> = cart): number {
    return Object.entries(quantities).reduce((total, [key, quantity]) => {
      const [productId, lineUnitCode] = splitCartLineKey(key)
      if (productId !== product.id) return total
      const unitCode = lineUnitCode || cartUnits[product.id] || product.sellingUnit || product.stockUnit || product.unit
      const factor = product.units.find((unit) => unit.unitCode === unitCode)?.conversionToBase || 1
      return total + quantity * factor
    }, 0)
  }
  const cartSubtotal = cartLines.reduce((sum, line) => sum + line.totalCents, 0)
  const transactionDiscountCents = moneyToCents(transactionDiscount) || 0
  const cartTotal = Math.max(0, cartSubtotal - transactionDiscountCents)
  const hasActiveMpesaRequest = ['pending', 'successful'].includes(stkRequestStatus)

  async function confirmMpesaStk(amountCents: number, phone: string, description: string) {
    const normalizedPhone = phone.replace(/\D/g, '')
    let activeRequest = stkRequest
    if (activeRequest && (activeRequest.amountCents !== amountCents || activeRequest.phone !== normalizedPhone)) {
      if (stkRequestStatus === 'pending' || stkRequestStatus === 'successful') {
        throw new Error('An earlier M-Pesa prompt is still pending or already paid. Resolve it before requesting a different amount.')
      }
      activeRequest = null
    }
    if (!activeRequest || stkRequestStatus === 'failed') {
      const request = await api.initiateMpesaStk({ phone: normalizedPhone, amountCents, description })
      activeRequest = { checkoutRequestId: request.CheckoutRequestID, amountCents, phone: normalizedPhone }
      setStkRequest(activeRequest)
      setStkRequestStatus('pending')
    }

    for (let attempt = 0; attempt < 40; attempt += 1) {
      const status = await api.queryMpesaStk(activeRequest.checkoutRequestId)
      if (status.status === 'successful') {
        setStkRequestStatus('successful')
        return activeRequest.checkoutRequestId
      }
      if (status.status === 'failed') {
        setStkRequestStatus('failed')
        throw new Error(status.resultDescription || 'The M-Pesa request was not completed.')
      }
      setStkRequestStatus('pending')
      await new Promise((resolve) => window.setTimeout(resolve, 3000))
    }
    throw new Error('M-Pesa is still processing. Keep this checkout open and try again to check the same request; do not send a new prompt.')
  }

  async function handleSetup(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (setupForm.password !== setupForm.confirmPassword) {
      setError('Passwords do not match.')
      return
    }
    try {
      const result = await api.setupOwner({
        name: setupForm.name,
        phone: setupForm.phone,
        password: setupForm.password,
      })
      setSetupRequired(false)
      setLicenseStatus(result.licenseStatus)
      userRef.current = result.user
      setUser(result.user)
      setRecoveryKeyToShow(result.recoveryKey)
      setScreen('pos')
      await refreshData()
    } catch (setupError) {
      setError(setupError instanceof Error ? setupError.message : 'Could not create the owner account.')
    }
  }

  async function importOfflineLicense() {
    setError('')
    setNotice('')
    setImportingLicense(true)
    try {
      const result = await api.importOfflineLicense()
      if (!result.canceled && result.status) {
        setLicenseStatus(result.status)
        setNotice(`Lifetime license activated for ${result.status.merchantName || 'this installation'}.`)
      }
    } catch (licenseError) {
      setError(licenseError instanceof Error ? licenseError.message : 'Could not import the activation file.')
    } finally {
      setImportingLicense(false)
    }
  }

  async function activateOnlineLicense() {
    setError('')
    setNotice('')
    setImportingLicense(true)
    try {
      const status = await api.activateOnlineLicense(onlineLicenseActivationCode.trim())
      setLicenseStatus(status)
      setOnlineLicenseActivationCode('')
      setNotice(`Online lifetime activation completed for ${status.merchantName || 'this installation'}.`)
    } catch (activationError) {
      setError(activationError instanceof Error ? activationError.message : 'Online activation could not be completed.')
    } finally {
      setImportingLicense(false)
    }
  }

  async function handleLogin(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setPasswordResetRequestMessage('')
    try {
      const signedInUser = await api.login(loginForm)
      try {
        if (rememberPassword) await api.saveRememberedLogin(loginForm)
        else await api.clearRememberedLogin()
        window.localStorage.removeItem('abbah-shop-remembered-phone')
      } catch (storageError) {
        setError(storageError instanceof Error ? `Signed in, but could not update saved login details: ${storageError.message}` : 'Signed in, but could not update saved login details.')
      }
      userRef.current = signedInUser
      setUser(signedInUser)
      setLoginForm((current) => ({ ...current, password: '' }))
      if (signedInUser.role === 'manager' || signedInUser.role === 'technician') {
        setScreen('repairs')
        await refreshData()
      } else if (isProcurementRole(signedInUser.role)) {
        setScreen('procurement')
        await refreshPurchaseWorkflow()
      } else {
        setScreen('pos')
        await refreshData()
      }
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : 'Unable to sign in.')
    }
  }

  async function handleStartDemo(role: 'owner' | 'cashier') {
    setError('')
    setStartingDemo(role)
    try {
      const result = await api.startDemo(role)
      setLoginForm({ phone: '', password: '' })
      setRememberPassword(false)
      userRef.current = result.user
      setUser(result.user)
      setDemoMode(result.demo)
      setScreen('pos')
      await refreshData()
    } catch (demoError) {
      setError(demoError instanceof Error ? demoError.message : 'Unable to start the demo.')
    } finally {
      setStartingDemo(null)
    }
  }

  async function handleCloudActivation(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setNotice('')
    if (cloudActivationForm.password !== cloudActivationForm.confirmPassword) {
      setError('The new passwords do not match.')
      return
    }
    const phone = cloudActivationForm.phone.trim()
    const password = cloudActivationForm.password
    try {
      await api.activateOwnerDashboard({
        phone,
        activationCode: cloudActivationForm.activationCode.trim(),
        password,
      })
      setShowCloudActivation(false)
      setLoginForm({ phone, password })
      setCloudActivationForm({ phone: '', activationCode: '', password: '', confirmPassword: '' })
      const signedInUser = await api.login({ phone, password })
      userRef.current = signedInUser
      setUser(signedInUser)
      setLoginForm({ phone, password: '' })
      setNotice('Online owner admin access is active.')
      setScreen('pos')
      await refreshData()
    } catch (activationError) {
      setError(activationError instanceof Error ? activationError.message : 'Unable to activate online owner access.')
    }
  }

  async function forgetRememberedLogin() {
    try {
      await api.clearRememberedLogin()
      window.localStorage.removeItem('abbah-shop-remembered-phone')
    } catch (storageError) {
      setError(storageError instanceof Error ? `Could not clear saved login details: ${storageError.message}` : 'Could not clear saved login details.')
    }
  }

  async function handleRecoveryReset(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setPasswordResetRequestMessage('')
    if (recoveryForm.password !== recoveryForm.confirmPassword) {
      setError('The new passwords do not match.')
      return
    }
    try {
      const result = await api.resetAccountPasswordWithRecoveryKey({
        phone: recoveryForm.phone,
        recoveryKey: recoveryForm.recoveryKey,
        password: recoveryForm.password,
      })
      setShowRecoveryReset(false)
      setLoginForm({ phone: result.phone, password: '' })
      setRecoveryForm({ phone: '', recoveryKey: '', password: '', confirmPassword: '' })
      setPasswordResetRequestMessage(`${result.name}'s password was reset. The one-time recovery key has been used; sign in and create a new key in System Settings.`)
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : 'Unable to reset the account password.')
    }
  }

  async function handleLocalOwnerReset(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    setPasswordResetRequestMessage('')
    if (recoveryForm.password !== recoveryForm.confirmPassword) {
      setError('The new passwords do not match.')
      return
    }
    try {
      const result = await api.resetOwnerPasswordLocally({
        phone: recoveryForm.phone,
        password: recoveryForm.password,
      })
      if (result.canceled || !result.user || !result.backupPath) return
      setShowLocalRecovery(false)
      setShowRecoveryReset(false)
      setLoginForm({ phone: result.user.phone, password: '' })
      setRecoveryForm({ phone: '', recoveryKey: '', password: '', confirmPassword: '' })
      setPasswordResetRequestMessage(`Owner password reset. Safety backup created at ${result.backupPath}. Sign in with your new password.`)
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : 'Unable to reset the owner password.')
    }
  }

  async function createOwnerRecoveryKey(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    try {
      const result = await api.createOwnerRecoveryKey(recoveryKeyCurrentPassword)
      setRecoveryKeyCurrentPassword('')
      setOwnerRecoveryKeyConfigured(true)
      setRecoveryKeyToShow(result.recoveryKey)
    } catch (recoveryKeyError) {
      setError(recoveryKeyError instanceof Error ? recoveryKeyError.message : 'Unable to create the owner recovery key.')
    }
  }

  async function handleLogout() {
    let logoutError: unknown
    try {
      await api.logout()
    } catch (error) {
      logoutError = error
    }
    userRef.current = null
    setUser(null)
    setDemoMode(false)
    setReceipt(null)
    setCart({})
    setCartUnits({})
    setSelectedProduct(null)
    setProductImagePreview(null)
    setFamilyProduct(null)
    setScreen('pos')
    try {
      setSetupRequired((await api.getSetupStatus()).setupRequired)
    } catch (statusError) {
      if (!logoutError) logoutError = statusError
    }
    if (logoutError) {
      setError(logoutError instanceof Error ? logoutError.message : 'Could not finish signing out.')
    }
  }

  function startProductEdit(product: Product) {
    setEditingProduct(product)
    setProductForm({
      name: product.name,
      barcode: product.barcode,
      category: product.category,
      smallItem: product.smallItem,
      purchasePriceCents: product.purchasePriceCents,
      sellingPriceCents: product.sellingPriceCents,
      stock: product.stock,
      minimumStock: product.minimumStock,
      unit: product.unit,
      sku: product.sku,
      alternativeBarcode: product.alternativeBarcode,
      department: product.department,
      subcategory: product.subcategory,
      brand: product.brand,
      manufacturer: product.manufacturer,
      description: product.description,
      size: product.size,
      weight: product.weight,
      volume: product.volume,
      colour: product.colour,
      material: product.material,
      packagingType: product.packagingType,
      countryOfOrigin: product.countryOfOrigin,
      storageInstructions: product.storageInstructions,
      ingredients: product.ingredients,
      warranty: product.warranty,
      notes: product.notes,
      imageUrl: product.imageUrl,
      wholesalePriceCents: product.wholesalePriceCents,
      retailPriceCents: product.retailPriceCents,
      maximumStock: product.maximumStock,
      reorderLevel: product.reorderLevel,
      reorderQuantity: product.reorderQuantity,
      stockUnit: product.stockUnit,
      purchaseUnit: product.units.find((unit) => unit.unitCode === product.purchaseUnit)?.unitName || product.purchaseUnit,
      sellingUnit: product.sellingUnit,
      purchaseToSellingQuantity: product.purchaseToSellingQuantity,
      baseUnitType: product.units.find((unit) => unit.isBase)?.unitType || 'custom',
      units: (product.units || []).filter((unit) => !unit.isBase).map((unit) => ({
        unitCode: unit.unitCode,
        unitName: unit.unitName,
        unitType: unit.unitType,
        conversionToBase: unit.conversionToBase,
        isPurchase: unit.isPurchase,
        isSelling: unit.isSelling,
        purchasePriceCents: unit.purchasePriceCents,
        sellingPriceCents: unit.sellingPriceCents,
      })),
      quantityPrecision: product.quantityPrecision,
      taxCategory: product.taxCategory,
      vatRateBasisPoints: product.vatRateBasisPoints,
      taxInclusive: product.taxInclusive,
    })
    const purchaseUnit = product.units.find((unit) => unit.unitCode === product.purchaseUnit)
    const purchasePriceCents = purchaseUnit?.purchasePriceCents
      || Math.round(product.purchasePriceCents * (purchaseUnit?.conversionToBase || product.purchaseToSellingQuantity || 1))
    setPurchasePrice((purchasePriceCents / 100).toFixed(2))
    setSellingPrice((product.sellingPriceCents / 100).toFixed(2))
  }

  function resetProductForm() {
    setEditingProduct(null)
    setProductForm(initialProduct)
    setPurchasePrice('')
    setSellingPrice('')
  }

  function openProductFamilyEditor(product: Product) {
    setFamilyProduct(product)
    setFamilyAssignmentId(product.familyId || '')
    setNewFamilyName('')
  }

  async function saveProductFamilyAssignment(event: React.FormEvent) {
    event.preventDefault()
    if (!familyProduct) return
    setError('')
    try {
      let familyId = familyAssignmentId || null
      if (newFamilyName.trim()) {
        const family = await api.createProductFamily(newFamilyName.trim())
        familyId = family.id
      }
      const updated = await api.assignProductFamily(familyProduct.id, familyId)
      setSelectedProduct((current) => current?.id === updated.id ? updated : current)
      setFamilyProduct(null)
      setNotice(familyId ? `${updated.name} is now assigned to a product family.` : `${updated.name} was removed from its product family.`)
      await refreshData()
    } catch (familyError) {
      setError(familyError instanceof Error ? familyError.message : 'Unable to update the product family.')
    }
  }

  async function openProductBarcodes(product: Product) {
    setBarcodeProduct(product)
    setNewBarcode('')
    setNewBarcodeType('alternate')
    try {
      setProductBarcodes(await api.getProductBarcodes(product.id))
    } catch (barcodeError) {
      setError(barcodeError instanceof Error ? barcodeError.message : 'Unable to load product barcodes.')
    }
  }

  async function addProductBarcode(event: React.FormEvent) {
    event.preventDefault()
    if (!barcodeProduct) return
    try {
      await api.addProductBarcode({
        productId: barcodeProduct.id,
        barcode: newBarcode,
        barcodeType: newBarcodeType,
      })
      setProductBarcodes(await api.getProductBarcodes(barcodeProduct.id))
      setNewBarcode('')
      setNotice(`Barcode added to ${barcodeProduct.name}.`)
      await refreshData()
    } catch (barcodeError) {
      setError(barcodeError instanceof Error ? barcodeError.message : 'Unable to add barcode.')
    }
  }

  async function saveUnitConversion(event: React.FormEvent) {
    event.preventDefault()
    const factor = Number(unitConversion.factor)
    try {
      const saved = await api.saveUnitConversion({
        fromUnit: unitConversion.fromUnit,
        toUnit: unitConversion.toUnit,
        factor,
      })
      setNotice(`Conversion saved: 1 ${saved.fromUnit} = ${saved.factor} ${saved.toUnit}.`)
    } catch (conversionError) {
      setError(conversionError instanceof Error ? conversionError.message : 'Unable to save unit conversion.')
    }
  }

  async function saveProduct(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    const purchaseCents = moneyToCents(purchasePrice)
    const sellingCents = moneyToCents(sellingPrice)
    if (purchaseCents === null || sellingCents === null || sellingCents <= 0) {
      setError('Enter valid prices with no more than two decimal places. Selling price must be greater than zero.')
      return
    }
    try {
      const baseUnitCode = (productForm.stockUnit || productForm.unit).trim().toLowerCase()
      const purchaseUnitName = (productForm.purchaseUnit || productForm.unit).trim()
      const purchaseUnitCode = purchaseUnitName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || baseUnitCode
      const configuredPurchaseUnit = (productForm.units || []).find((unit) => unit.unitCode === purchaseUnitCode)
      const conversionToBase = configuredPurchaseUnit?.conversionToBase
        || (purchaseUnitCode === baseUnitCode ? 1 : productForm.purchaseToSellingQuantity || 1)
      const units = [...(productForm.units || [])]
      const purchaseUnitIndex = units.findIndex((unit) => unit.unitCode === purchaseUnitCode)
      if (purchaseUnitCode !== baseUnitCode && purchaseUnitIndex < 0) {
        units.push({
          unitCode: purchaseUnitCode,
          unitName: purchaseUnitName,
          unitType: 'packaging',
          conversionToBase,
          isPurchase: true,
          isSelling: false,
          purchasePriceCents: purchaseCents,
          sellingPriceCents: 0,
        })
      } else if (purchaseUnitIndex >= 0) {
        units[purchaseUnitIndex] = { ...units[purchaseUnitIndex], isPurchase: true, purchasePriceCents: purchaseCents }
      }
      const input = {
        ...productForm,
        purchaseUnit: purchaseUnitCode,
        purchasePriceCents: Math.round(purchaseCents / conversionToBase),
        purchaseToSellingQuantity: conversionToBase,
        units,
        sellingPriceCents: sellingCents,
      }
      if (editingProduct) await api.updateProduct(editingProduct.id, input)
      else await api.addProduct(input)
      resetProductForm()
      setNotice(editingProduct ? 'Product updated.' : 'Product added.')
      await refreshData()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save product.')
    }
  }

  function generateInternalPlu() {
    let code = ''
    do {
      code = String(Math.floor(100000 + Math.random() * 900000))
    } while (products.some((product) => product.barcode === code || product.alternativeBarcode === code || product.sku === code))
    setProductForm((current) => ({ ...current, barcode: code }))
  }

  async function toggleProduct(product: Product) {
    setError('')
    try {
      await api.setProductActive(product.id, !product.active)
      await refreshData()
    } catch (productError) {
      setError(productError instanceof Error ? productError.message : 'Unable to change product status.')
    }
  }

  async function saveStockAdjustment(event: React.FormEvent) {
    event.preventDefault()
    if (!stockProduct) return
    const delta = Number(stockDelta)
    if (!Number.isFinite(delta) || delta === 0
      || (stockProduct.quantityPrecision === 0 && !Number.isSafeInteger(delta))
      || (stockProduct.quantityPrecision === 3 && Math.abs(Math.round(delta * 1000) - delta * 1000) > 1e-7)) {
      setError(stockProduct.quantityPrecision === 3
        ? 'Enter a non-zero quantity with no more than three decimal places.'
        : 'Enter a non-zero whole number of units to add or remove.')
      return
    }
    try {
      await api.adjustStock(stockProduct.id, delta, stockReason)
      setNotice(`Stock updated for ${stockProduct.name}.`)
      setStockProduct(null)
      setStockDelta('')
      setStockReason('')
      await refreshData()
    } catch (stockError) {
      setError(stockError instanceof Error ? stockError.message : 'Unable to adjust stock.')
    }
  }

  function changeQuantity(product: Product, change: number, selectedUnitCode?: string) {
    const unitCode = selectedUnitCode || cartUnits[product.id] || product.sellingUnit || product.stockUnit || product.unit
    const key = cartLineKey(product.id, unitCode)
    const conversionFactor = product.units.find((candidate) => candidate.unitCode === unitCode)?.conversionToBase || 1
    setCart((current) => {
      const quantity = (current[key] || 0) + change
      const next = { ...current }
      if (quantity <= 0) {
        delete next[key]
        if (!Object.keys(next).some((cartKey) => splitCartLineKey(cartKey)[0] === product.id)) {
          setCartOverrides((overrides) => {
            const nextOverrides = { ...overrides }
            delete nextOverrides[product.id]
            return nextOverrides
          })
        }
        return next
      }
      if (product.quantityPrecision === 0 && !Number.isSafeInteger(quantity)) {
        setError(`${product.name} is sold in whole ${product.unit} units.`)
        return current
      }
      if (product.quantityPrecision === 3 && Math.abs(Math.round(quantity * 1000) - quantity * 1000) > 1e-7) {
        setError(`${product.name} quantity supports at most three decimal places.`)
        return current
      }
      next[key] = quantity
      if (cartBaseQuantity(product, next) > product.stock) {
        setError(`Only ${product.stock} ${product.stockUnit || product.unit} available for ${product.name}.`)
        return current
      }
      setError('')
      return next
    })
  }

  function setCartQuantity(product: Product, value: string, unitCode: string) {
    const quantity = Number(value)
    const key = cartLineKey(product.id, unitCode)
    if (!Number.isFinite(quantity) || quantity <= 0
      || (product.quantityPrecision === 0 && !Number.isSafeInteger(quantity))
      || (product.quantityPrecision === 3 && Math.abs(Math.round(quantity * 1000) - quantity * 1000) > 1e-7)) return
    setCart((current) => {
      const next = { ...current, [key]: quantity }
      if (cartBaseQuantity(product, next) > product.stock) {
        setError(`Only ${product.stock} ${product.stockUnit || product.unit} available for ${product.name}.`)
        return current
      }
      setError('')
      return next
    })
  }

  function handleProductScan(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== posConfiguration.scannerSuffix) return
    const code = search.trim().toLocaleLowerCase()
    if (!code) return
    const now = Date.now()
    if (posConfiguration.duplicateScanWindowMs > 0
      && lastScanRef.current?.code === code
      && now - lastScanRef.current.timestamp < posConfiguration.duplicateScanWindowMs) {
      event.preventDefault()
      setScanFeedback('Repeated scan ignored. Wait briefly before scanning the same item again.')
      setSearch('')
      return
    }
    const matches = products.filter((product) => product.active && [
      product.barcode, product.alternativeBarcode, product.sku, ...(product.barcodes || []),
    ].some((value) => value.toLocaleLowerCase() === code))
    if (matches.length === 1) {
      event.preventDefault()
      const product = matches[0]
      const unitCode = cartUnits[product.id] || product.sellingUnit || product.stockUnit || product.unit
      const unitFactor = product.units.find((unit) => unit.unitCode === unitCode)?.conversionToBase || 1
      const scanQuantity = product.quantityPrecision === 3 ? Math.min(0.1, product.stock / unitFactor) : 1
      if (product.stock < scanQuantity * unitFactor) {
        setScanFeedback(`${product.name} is out of stock.`)
        setError(`${product.name} is out of stock.`)
        return
      }
      if (cartBaseQuantity(product) + scanQuantity * unitFactor > product.stock) {
        setScanFeedback(`Only ${product.stock} ${product.stockUnit || product.unit} available for ${product.name}.`)
        setError(`Only ${product.stock} ${product.stockUnit || product.unit} available for ${product.name}.`)
        return
      }
      changeQuantity(product, scanQuantity, unitCode)
      lastScanRef.current = { code, timestamp: now }
      setSearch('')
      setScanFeedback(`${product.name} added · ${formatQuantity(cartBaseQuantity(product) + scanQuantity * unitFactor)} ${product.stockUnit || product.unit} in basket`)
      return
    }
    if (/^\d{5,}$/.test(code)) {
      event.preventDefault()
      setScanFeedback('Barcode not found. Add this product with its verified barcode first.')
      setError('Barcode not found. Add the product with its verified barcode in Products & stock, then scan again.')
    }
  }

  function openPayment() {
    openPaymentForMode('single')
  }

  function openPaymentForMode(mode: 'single' | 'mixed' | 'credit') {
    if (cartLines.length === 0 || submitting || !cashierShift) return
    if (transactionDiscountCents > cartSubtotal) {
      setError('Transaction discount cannot exceed the basket subtotal.')
      return
    }
    if (transactionDiscountCents > 0 && !transactionDiscountReason.trim()) {
      setError('Enter a reason for the transaction discount.')
      return
    }
    setPaymentMethod('cash')
    setPaymentMode(mode)
    setMixedCash('')
    setMixedMpesa('')
    setCashTendered('')
    setPaymentReference('')
    setPaymentError('')
    setNewCreditCustomerName('')
    setNewCreditCustomerPhone('')
    setCreditDueDate('')
    const customer = customers.find((candidate) => String(candidate.id) === selectedCustomerId)
    setMpesaPhone(String(customer?.phone || ''))
    setMpesaUseStk(mpesaConfiguration.configured)
    setOwnerApprovalPhone(user?.role === 'owner' ? user.phone : '')
    setOwnerApprovalPassword('')
    setPaymentModal(true)
  }

  async function confirmPayment(event: React.FormEvent) {
    event.preventDefault()
    if (cartLines.length === 0 || submitting) return
    if (paymentMode === 'credit' && !selectedCustomerId && !newCreditCustomerName.trim()) {
      setPaymentError('Select an existing customer or enter a new credit customer name.')
      return
    }
    let mixedPayments: Array<{ method: 'cash' | 'mpesa'; amountCents: number; reference?: string }> = []
    let mixedMpesaAmountCents = 0
    if (paymentMode === 'mixed') {
      const cashCents = mixedCash.trim() ? moneyToCents(mixedCash) : 0
      const mpesaCents = mixedMpesa.trim() ? moneyToCents(mixedMpesa) : 0
      if (cashCents === null || mpesaCents === null) {
        setPaymentError('Enter valid cash and M-Pesa amounts.')
        return
      }
      const paidCents = cashCents + mpesaCents
      if (paidCents <= 0 || paidCents > cartTotal) {
        setPaymentError(`Mixed payments must be greater than zero and no more than ${formatMoney(cartTotal)}.`)
        return
      }
      if (paidCents < cartTotal && !selectedCustomerId) {
        setPaymentError('Select a customer when the mixed payment leaves an outstanding balance.')
        return
      }
      mixedMpesaAmountCents = mpesaCents
      if (mpesaCents > 0 && !mpesaUseStk && !paymentReference.trim()) {
        setPaymentError('Enter the confirmed M-Pesa transaction code.')
        return
      }
      if (cashCents > 0) mixedPayments.push({ method: 'cash', amountCents: cashCents })
      if (mpesaCents > 0) mixedPayments.push({ method: 'mpesa', amountCents: mpesaCents, reference: paymentReference.trim() })
    }
    const reference = paymentReference.trim()
    if (paymentMode === 'single' && paymentMethod !== 'cash' && !(paymentMethod === 'mpesa' && mpesaUseStk) && !reference) {
      setPaymentError(`Enter the confirmed ${paymentMethod.toUpperCase()} receipt or transaction reference.`)
      return
    }
    const stkAmountCents = paymentMode === 'mixed'
      ? mixedMpesaAmountCents
      : paymentMode === 'single' && paymentMethod === 'mpesa' && mpesaUseStk
        ? cartTotal
        : 0
    if (stkAmountCents > 0 && !mpesaPhone.replace(/\D/g, '').match(/^254\d{9}$/)) {
      setPaymentError('Enter a valid M-Pesa phone number in 254XXXXXXXXX format.')
      return
    }
    const tenderedCents = paymentMethod === 'cash' ? moneyToCents(cashTendered) : null
    if (paymentMode === 'single' && paymentMethod === 'cash') {
      if (tenderedCents === null || tenderedCents < cartTotal) {
        setPaymentError(`Cash received must be at least ${formatMoney(cartTotal)}.`)
        return
      }
    }
    setSubmitting(true)
    setPaymentError('')
    try {
      let verifiedMpesaReference = reference
      if (stkAmountCents > 0 && mpesaUseStk) {
        verifiedMpesaReference = await confirmMpesaStk(stkAmountCents, mpesaPhone, `ABBAH SHOP ${paymentMode === 'mixed' ? 'mixed' : 'sale'}`)
        setPaymentReference(verifiedMpesaReference)
      }
      if (paymentMode === 'mixed' && mixedMpesaAmountCents > 0 && mpesaUseStk) {
        mixedPayments = mixedPayments.map((payment) => payment.method === 'mpesa'
          ? { ...payment, reference: verifiedMpesaReference }
          : payment)
      }
      let creditCustomerId = selectedCustomerId
      if (paymentMode === 'credit' && !creditCustomerId) {
        if (!newCreditCustomerName.trim()) throw new Error('Enter the credit customer name.')
        const createdCustomer = await api.saveCustomer({
          name: newCreditCustomerName.trim(),
          phone: newCreditCustomerPhone.trim(),
          address: '',
          creditLimitCents: 0,
        }) as Record<string, unknown>
        creditCustomerId = String(createdCustomer.id)
        setSelectedCustomerId(creditCustomerId)
      }
      const saleItems = cartLines.map(({ product, quantity, unitCode }) => ({
        productId: product.id,
        quantity,
        unit: unitCode,
      }))
      let completedSale: Sale
      if (paymentMode === 'mixed') {
        completedSale = await api.advancedCheckout({
          transactionId: window.crypto.randomUUID(),
          items: saleItems,
          payments: mixedPayments,
          customerId: selectedCustomerId || null,
          options: {
            ...(cartLines.some((line) => line.override) ? {
              priceOverrides: cartLines.flatMap((line) => line.override ? [{ productId: line.product.id, unitPriceCents: line.unitPriceCents, reason: line.override.reason }] : []),
            } : {}),
            ...(transactionDiscountCents > 0 ? { transactionDiscountCents, discountReason: transactionDiscountReason } : {}),
            ...((moneyToCents(mixedCash) || 0) + (moneyToCents(mixedMpesa) || 0) < cartTotal && creditDueDate ? { dueDate: creditDueDate } : {}),
            supervisorPhone: ownerApprovalPhone,
            supervisorPassword: ownerApprovalPassword,
          },
        })
      } else if (paymentMode === 'credit') {
        completedSale = await api.advancedCheckout({
          transactionId: window.crypto.randomUUID(),
          items: saleItems,
          payments: [{ method: 'credit', amountCents: 0 }],
          customerId: creditCustomerId,
          options: {
            ...(cartLines.some((line) => line.override) ? {
              priceOverrides: cartLines.flatMap((line) => line.override ? [{ productId: line.product.id, unitPriceCents: line.unitPriceCents, reason: line.override.reason }] : []),
            } : {}),
            ...(transactionDiscountCents > 0 ? { transactionDiscountCents, discountReason: transactionDiscountReason } : {}),
            ...(creditDueDate ? { dueDate: creditDueDate } : {}),
            supervisorPhone: ownerApprovalPhone,
            supervisorPassword: ownerApprovalPassword,
          },
        })
      } else {
        completedSale = await api.completePosSale(saleItems, {
          method: paymentMethod,
          ...(paymentMethod === 'cash' ? { cashReceivedCents: tenderedCents ?? 0 } : { reference: verifiedMpesaReference }),
        ...(cartLines.some((line) => line.override) ? {
          priceOverrides: cartLines.flatMap((line) => line.override ? [{
            productId: line.product.id,
            unitPriceCents: line.unitPriceCents,
            reason: line.override.reason,
          }] : []),
          supervisorPhone: ownerApprovalPhone,
          supervisorPassword: ownerApprovalPassword,
        } : {}),
        ...(transactionDiscountCents > 0 ? {
          transactionDiscountCents,
          discountReason: transactionDiscountReason,
          supervisorPhone: ownerApprovalPhone,
          supervisorPassword: ownerApprovalPassword,
        } : {}),
        ...(selectedCustomerId ? { customerId: selectedCustomerId } : {}),
        transactionId: window.crypto.randomUUID(),
        })
      }
      setPaymentModal(false)
      setAutoPrintError('')
      setReceipt(completedSale)
      setCart({})
      setCartUnits({})
      setStkRequest(null)
      setStkRequestStatus('idle')
      setCartOverrides({})
      setSelectedCustomerId('')
      setNewCreditCustomerName('')
      setNewCreditCustomerPhone('')
      setTransactionDiscount('')
      setTransactionDiscountReason('')
      setCreditDueDate('')
      setNotice(`Payment confirmed · ${completedSale.receiptNumber}. Printing receipt…`)
      try {
        await refreshData()
        await refreshPosState()
      } catch {
        setNotice(`Payment confirmed · ${completedSale.receiptNumber}. Stock was updated; dashboard refresh failed.`)
      }

    } catch (checkoutError) {
      setPaymentError(checkoutError instanceof Error ? checkoutError.message : 'Payment could not be recorded.')
      try {
        await refreshData()
      } catch (refreshError) {
        setError(refreshError instanceof Error ? refreshError.message : 'Could not refresh stock after the failed checkout.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  function openPriceOverride(product: Product) {
    const current = cartOverrides[product.id]
    setEditingOverrideProduct(product)
    setOverridePrice(((current?.unitPriceCents ?? product.sellingPriceCents) / 100).toFixed(2))
    setOverrideReason(current?.reason || '')
  }

  function savePriceOverride(event: React.FormEvent) {
    event.preventDefault()
    if (!editingOverrideProduct) return
    const unitPriceCents = moneyToCents(overridePrice)
    if (unitPriceCents === null || unitPriceCents <= 0) {
      setError('Enter a valid override price greater than zero.')
      return
    }
    if (!overrideReason.trim()) {
      setError('Enter a reason for the price override.')
      return
    }
    setCartOverrides((current) => ({
      ...current,
      [editingOverrideProduct.id]: { unitPriceCents, reason: overrideReason.trim() },
    }))
    setEditingOverrideProduct(null)
    setError('')
  }

  async function parkCurrentSale() {
    if (!cashierShift || cartLines.length === 0 || shiftBusy) return
    setShiftBusy(true)
    setShiftError('')
    try {
      const payload = {
        items: cartLines.map(({ product, quantity, unitCode }) => ({
          productId: product.id,
          quantity,
          unit: unitCode,
        })),
        overrides: cartLines.flatMap((line) => line.override ? [{
          productId: line.product.id,
          unitPriceCents: line.unitPriceCents,
          reason: line.override.reason,
        }] : []),
      }
      await api.holdTransaction({
        transactionId: window.crypto.randomUUID(),
        cartPayload: payload,
      })
      setCart({})
      setCartUnits({})
      setCartOverrides({})
      setSelectedCustomerId('')
      setTransactionDiscount('')
      setTransactionDiscountReason('')
      await refreshPosState()
      setNotice('Sale parked. Start serving the next customer or resume it below.')
      scannerInputRef.current?.focus()
    } catch (holdError) {
      setShiftError(holdError instanceof Error ? holdError.message : 'Unable to park this sale.')
    } finally {
      setShiftBusy(false)
    }
  }

  async function resumeHeldSale(transactionId: string) {
    if (!cashierShift || cartLines.length > 0 || shiftBusy) return
    setShiftBusy(true)
    setShiftError('')
    try {
      const held = await api.resumeHeldTransaction(transactionId)
      const parsed = JSON.parse(String(held.cart_payload)) as {
        items?: Array<{ productId: string; quantity: number; unit?: string }>
        overrides?: Array<{ productId: string; unitPriceCents: number; reason: string }>
      } | Array<{ productId: string; quantity: number; unit?: string }>
      const payload = Array.isArray(parsed) ? { items: parsed, overrides: [] } : parsed
      if (!payload.items) throw new Error('Parked sale data is incomplete.')
      setCart(payload.items.reduce<Record<string, number>>((items, item) => {
        const unitCode = item.unit || products.find((product) => product.id === item.productId)?.sellingUnit || 'piece'
        const key = cartLineKey(item.productId, unitCode)
        items[key] = (items[key] || 0) + item.quantity
        return items
      }, {}))
      setCartUnits(Object.fromEntries(payload.items.map((item) => [
        item.productId,
        item.unit || products.find((product) => product.id === item.productId)?.sellingUnit || 'piece',
      ])))
      setCartOverrides(Object.fromEntries((payload.overrides || []).map((override) => [
        override.productId,
        { unitPriceCents: override.unitPriceCents, reason: override.reason },
      ])))
      await refreshPosState()
      setNotice('Parked sale resumed.')
      scannerInputRef.current?.focus()
    } catch (resumeError) {
      setShiftError(resumeError instanceof Error ? resumeError.message : 'Unable to resume the parked sale.')
    } finally {
      setShiftBusy(false)
    }
  }

  async function startCashierShift() {
    const openingBalanceCents = moneyToCents(openingFloat)
    if (openingBalanceCents === null || openingBalanceCents < 0) {
      setShiftError('Enter a valid opening float amount in KES.')
      return
    }
    setShiftBusy(true)
    setShiftError('')
    try {
      await api.openShift({ openingBalanceCents, branchId: 'main', registerId: posConfiguration.terminalId })
      setOpeningFloat('')
      await refreshPosState()
      setNotice(`Cashier shift opened on ${posConfiguration.terminalId}. POS is ready.`)
      scannerInputRef.current?.focus()
    } catch (openError) {
      setShiftError(openError instanceof Error ? openError.message : 'Unable to open the cashier shift.')
    } finally {
      setShiftBusy(false)
    }
  }

  async function savePosConfiguration() {
    if (user?.role !== 'owner') return
    try {
      const configuration = await api.savePosConfiguration(posConfiguration)
      setPosConfiguration(configuration)
      setNotice(`POS configured for ${configuration.terminalId} with ${configuration.scannerSuffix} scanner suffix.`)
    } catch (configurationError) {
      setError(configurationError instanceof Error ? configurationError.message : 'Unable to save POS configuration.')
    }
  }

  async function saveReceiptPrinterSettings(event: React.FormEvent) {
    event.preventDefault()
    if (user?.role !== 'owner') return
    setSavingReceiptPrinterSettings(true)
    setError('')
    try {
      const settings = await api.saveReceiptPrinterSettings(receiptPrinterSettings)
      setReceiptPrinterSettings(settings)
      setNotice('Receipt printer settings saved for this computer.')
    } catch (printerError) {
      setError(printerError instanceof Error ? printerError.message : 'Unable to save receipt printer settings.')
    } finally {
      setSavingReceiptPrinterSettings(false)
    }
  }

  async function cancelCurrentTransaction() {
    if (!cancelReason.trim() || !cancelApproverPhone.trim() || !cancelApproverPassword) {
      setError('Enter the cancellation reason and owner credentials.')
      return
    }
    setShiftBusy(true)
    try {
      await api.cancelCurrentTransaction({
        reason: cancelReason,
        approverPhone: cancelApproverPhone,
        approverPassword: cancelApproverPassword,
      })
      setCart({})
      setCartUnits({})
      setCartOverrides({})
      setSelectedCustomerId('')
      setTransactionDiscount('')
      setTransactionDiscountReason('')
      setCancelTransactionModal(false)
      setCancelReason('')
      setCancelApproverPhone('')
      setCancelApproverPassword('')
      setNotice('Current transaction canceled and recorded in the audit log.')
      scannerInputRef.current?.focus()
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : 'Unable to cancel the transaction.')
    } finally {
      setShiftBusy(false)
    }
  }

  async function finishCashierShift() {
    if (cartLines.length > 0) {
      setShiftError('Park or complete the current basket before closing your shift.')
      return
    }
    const actualCashCents = moneyToCents(closingCash)
    if (actualCashCents === null || actualCashCents < 0) {
      setShiftError('Enter the cash counted in the till in KES.')
      return
    }
    setShiftBusy(true)
    setShiftError('')
    try {
      const result = await api.closeShift({ actualCashCents, notes: '' })
      const expected = Number(result.expected_cash_cents)
      const difference = Number(result.shortage_cents) > 0
        ? ` Short by ${formatMoney(Number(result.shortage_cents))}.`
        : Number(result.overage_cents) > 0 ? ` Over by ${formatMoney(Number(result.overage_cents))}.` : ' Till balanced.'
      setClosingCash('')
      await refreshPosState()
      setNotice(`Shift closed. Expected cash ${formatMoney(expected)}.${difference}`)
    } catch (closeError) {
      setShiftError(closeError instanceof Error ? closeError.message : 'Unable to close the cashier shift.')
    } finally {
      setShiftBusy(false)
    }
  }

  async function addCashier(event: React.FormEvent) {
    event.preventDefault()
    setSavingCashier(true)
    setError('')
    try {
      await api.createCashier(cashierForm)
      setCashierForm({ name: '', phone: '', password: '', jobRole: 'cashier' })
      setNotice('Staff account created. Share the sign-in phone and temporary password securely.')
      setStaff(await api.getStaff())
    } catch (cashierError) {
      setError(cashierError instanceof Error ? cashierError.message : 'Unable to create staff account.')
    } finally {
      setSavingCashier(false)
    }
  }

  async function submitPurchaseRequest(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    const quantity = Number(purchaseRequestForm.quantity)
    if (!purchaseRequestForm.productId || !Number.isFinite(quantity) || quantity <= 0) {
      setError('Choose a product and enter a positive request quantity.')
      return
    }
    try {
      const request = await api.createPurchaseRequest({
        department: purchaseRequestForm.department,
        notes: purchaseRequestForm.notes,
        items: [{ productId: purchaseRequestForm.productId, quantity, unit: purchaseRequestForm.unit || undefined }],
      })
      setPurchaseRequestForm((current) => ({ ...current, notes: '' }))
      setNotice(`Purchase request ${request.request_number} submitted for purchasing review.`)
      await refreshPurchaseWorkflow()
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to submit the purchase request.')
    }
  }

  function startPurchaseOrder(requestId: string) {
    const request = purchaseWorkflow?.requests.find((item) => item.id === requestId)
    if (!request) return
    setPurchaseOrderDraftId(requestId)
    setPurchaseOrderSupplierId(purchaseWorkflow?.suppliers[0]?.id || '')
    setPurchaseOrderUnitCosts(Object.fromEntries(request.items.map((item) => [item.product_id, ''])))
    setPurchaseOrderExpectedDate('')
  }

  async function submitPurchaseOrder(event: React.FormEvent) {
    event.preventDefault()
    const request = purchaseWorkflow?.requests.find((item) => item.id === purchaseOrderDraftId)
    if (!request || !purchaseOrderSupplierId) {
      setError('Choose a supplier for this purchase order.')
      return
    }
    const items: Array<{ productId: string; unitCostCents: number }> = []
    for (const item of request.items) {
      const unitCostCents = moneyToCents(purchaseOrderUnitCosts[item.product_id] || '')
      if (unitCostCents === null || unitCostCents <= 0) {
        setError('Enter a positive KES unit cost for every requested product.')
        return
      }
      items.push({ productId: item.product_id, unitCostCents })
    }
    setError('')
    try {
      const order = await api.createPurchaseOrder({
        purchaseRequestId: request.id,
        supplierId: purchaseOrderSupplierId,
        expectedDeliveryDate: purchaseOrderExpectedDate || undefined,
        items,
      })
      setPurchaseOrderDraftId('')
      setPurchaseOrderSupplierId('')
      setPurchaseOrderUnitCosts({})
      setNotice(`Purchase order ${order.order_number} created for ${order.supplierName}.`)
      await refreshPurchaseWorkflow()
    } catch (orderError) {
      setError(orderError instanceof Error ? orderError.message : 'Unable to create the purchase order.')
    }
  }

  async function submitGoodsReceipt(event: React.FormEvent) {
    event.preventDefault()
    const order = purchaseWorkflow?.orders.find((item) => item.id === receivingOrderId)
    if (!order) return
    const items = order.items
      .map((item) => ({ purchaseOrderItemId: item.id, quantity: Number(receiptQuantity[item.id] || 0) }))
      .filter((item) => item.quantity > 0)
    if (items.length === 0 || items.some((item) => !Number.isFinite(item.quantity))) {
      setError('Enter at least one valid quantity physically received.')
      return
    }
    setError('')
    try {
      const receipt = await api.receivePurchaseOrder({
        purchaseOrderId: order.id,
        deliveryNote: receiptDeliveryNote,
        items,
      })
      setReceivingOrderId('')
      setReceiptDeliveryNote('')
      setReceiptQuantity({})
      setNotice(`Goods receipt ${receipt.receiptNumber} recorded. Stock increased by the confirmed quantities.`)
      await refreshPurchaseWorkflow()
    } catch (receiptError) {
      setError(receiptError instanceof Error ? receiptError.message : 'Unable to record the goods receipt.')
    }
  }

  async function submitSupplierInvoice(event: React.FormEvent) {
    event.preventDefault()
    const amountCents = moneyToCents(supplierInvoiceForm.amount)
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a positive supplier invoice amount in KES.')
      return
    }
    setError('')
    try {
      const invoice = await api.recordSupplierInvoice({
        purchaseOrderId: invoiceOrderId,
        invoiceNumber: supplierInvoiceForm.invoiceNumber,
        invoiceDate: supplierInvoiceForm.invoiceDate,
        dueDate: supplierInvoiceForm.dueDate || undefined,
        amountCents,
        notes: supplierInvoiceForm.notes,
      })
      setInvoiceOrderId('')
      setSupplierInvoiceForm((current) => ({ ...current, invoiceNumber: '', amount: '', dueDate: '', notes: '' }))
      setNotice(`Supplier invoice ${invoice.invoice_number} recorded. Outstanding balance: ${formatMoney(invoice.amount_cents)}.`)
      await refreshPurchaseWorkflow()
    } catch (invoiceError) {
      setError(invoiceError instanceof Error ? invoiceError.message : 'Unable to record the supplier invoice.')
    }
  }

  async function submitSupplierInvoicePayment(event: React.FormEvent) {
    event.preventDefault()
    const amountCents = moneyToCents(supplierPaymentForm.amount)
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a positive payment amount in KES.')
      return
    }
    setError('')
    try {
      const payment = await api.recordSupplierInvoicePayment({
        invoiceId: supplierPaymentInvoiceId,
        amountCents,
        paymentMethod: supplierPaymentForm.paymentMethod,
        reference: supplierPaymentForm.reference,
        notes: supplierPaymentForm.notes,
      })
      setSupplierPaymentInvoiceId('')
      setSupplierPaymentForm((current) => ({ ...current, amount: '', reference: '', notes: '' }))
      setNotice(`Supplier payment recorded. Invoice balance remaining: ${formatMoney(payment.balanceCents)}.`)
      await refreshPurchaseWorkflow()
    } catch (paymentError) {
      setError(paymentError instanceof Error ? paymentError.message : 'Unable to record the supplier payment.')
    }
  }

  async function resetStaffPassword(event: React.FormEvent) {
    event.preventDefault()
    if (!resettingCashierId) return
    if (!window.confirm('Reset this cashier password? The cashier will need to sign in again using the new password.')) return
    setSavingCashierReset(true)
    setError('')
    try {
      const result = await api.resetStaffPassword({ staffId: resettingCashierId, password: cashierResetPassword })
      setCashierResetPassword('')
      setResettingCashierId('')
      setNotice(`Password reset for ${result.name}. Give the new password directly to the cashier.`)
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : 'Unable to reset the cashier password.')
    } finally {
      setSavingCashierReset(false)
    }
  }

  async function submitExpense(event: React.FormEvent) {
    event.preventDefault()
    const amountCents = moneyToCents(expenseForm.amount)
    if (amountCents === null || amountCents <= 0) {
      setError('Enter an expense amount greater than zero.')
      return
    }
    setSavingExpense(true)
    setError('')
    try {
      const savedExpense = await api.recordExpense({
        category: expenseForm.category.trim(),
        description: expenseForm.description.trim(),
        amountCents,
        paymentMethod: expenseForm.paymentMethod,
      })
      setExpenses((current) => [savedExpense, ...current])
      setExpenseForm({ category: '', description: '', amount: '', paymentMethod: 'cash' })
      setNotice('Expense recorded and included in financial reports for its date.')
      try {
        setFinancialReport(await api.getFinancialReport(reportDates.startDate, reportDates.endDate))
      } catch (reportError) {
        setError(`Expense was saved, but the report could not be refreshed: ${reportError instanceof Error ? reportError.message : 'Unknown error'}`)
      }
    } catch (expenseError) {
      setError(expenseError instanceof Error ? expenseError.message : 'Unable to record the expense.')
    } finally {
      setSavingExpense(false)
    }
  }

  async function submitBranch(event: React.FormEvent) {
    event.preventDefault()
    setSavingBranch(true)
    setError('')
    try {
      await api.createBranch({
        name: branchForm.name.trim(),
        address: branchForm.address.trim(),
        phone: branchForm.phone.trim(),
      })
      setBranches(await api.getBranches())
      setBranchForm({ name: '', address: '', phone: '' })
      setBranchDialogOpen(false)
      setNotice('Branch added.')
    } catch (branchError) {
      setError(branchError instanceof Error ? branchError.message : 'Unable to add branch.')
    } finally {
      setSavingBranch(false)
    }
  }

  async function submitRefund(event: React.FormEvent) {
    event.preventDefault()
    if (!selectedRefundSale) {
      setError('Select a paid sale to refund.')
      return
    }
    if (Number(selectedRefundSale.balanceCents || 0) > 0) {
      setError('Resolve the customer credit balance before refunding this sale.')
      return
    }
    if (!selectedRefundLines.length) {
      setError('Enter a refund quantity for at least one sale item.')
      return
    }
    for (const line of selectedRefundLines) {
      const saleItem = selectedRefundSale.items.find((item) => item.saleItemId === line.saleItemId)
      const remaining = saleItem ? saleItem.quantity - Number(saleItem.refundedQuantity || 0) : 0
      if (!Number.isSafeInteger(line.quantity) || line.quantity > remaining) {
        setError('A refund quantity exceeds the remaining refundable quantity.')
        return
      }
    }
    const amountCents = moneyToCents(refundAmount)
    if (amountCents === null || amountCents <= 0 || amountCents > availableRefundCents) {
      setError('Enter the actual refund amount. It cannot exceed the remaining amount paid for this sale.')
      return
    }
    if (!refundReason.trim()) {
      setError('Enter a reason for the refund.')
      return
    }
    if (!window.confirm(`Record a ${formatMoney(amountCents)} refund for receipt ${selectedRefundSale.receiptNumber}?`)) return
    setSavingRefund(true)
    setError('')
    try {
      await api.createRefund({
        saleId: selectedRefundSale.id,
        items: selectedRefundLines.map(({ saleItemId, quantity, restock }) => ({ saleItemId, quantity, restock })),
        amountCents,
        method: refundMethod,
        reason: refundReason.trim(),
      })
      const [nextRefunds, sales] = await Promise.all([api.getRefundRecords(), api.getSalesHistory()])
      setRefundRecords(nextRefunds)
      setRefundSales(sales)
      setRefundSaleId('')
      setRefundQuantities({})
      setRefundRestock({})
      setRefundReason('')
      setNotice(`Refund of ${formatMoney(amountCents)} recorded for receipt ${selectedRefundSale.receiptNumber}.`)
    } catch (refundError) {
      setError(refundError instanceof Error ? refundError.message : 'Unable to record the refund.')
    } finally {
      setSavingRefund(false)
    }
  }

  async function submitExpiredBatchWriteOff(event: React.FormEvent) {
    event.preventDefault()
    if (!writeOffBatchId) return
    if (!window.confirm('Write off the entire expired batch and remove its quantity from product stock?')) return
    setSavingBatchWriteOff(true)
    setError('')
    try {
      const result = await api.writeOffExpiredBatch(writeOffBatchId, writeOffReason.trim())
      setWriteOffBatchId('')
      setWriteOffReason('')
      setNotice(`${formatQuantity(result.quantity)} ${result.unit} written off from ${result.productName}.`)
      await refreshData()
    } catch (writeOffError) {
      setError(writeOffError instanceof Error ? writeOffError.message : 'Unable to write off the expired batch.')
    } finally {
      setSavingBatchWriteOff(false)
    }
  }

  async function saveDepartment() {
    const name = window.prompt('Department name')
    if (!name) return
    const description = window.prompt('Department description') || ''
    try {
      await api.saveDepartment({ name, description })
      setNotice('Department saved.')
      await refreshData()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save department.')
    }
  }

  async function editDepartment(department: Department) {
    const name = window.prompt('Department name', department.name)
    if (!name) return
    const description = window.prompt('Department description', department.description || '') || ''
    try {
      await api.saveDepartment({ id: department.id, name, description })
      setNotice('Department updated.')
      await refreshData()
    } catch (departmentError) {
      setError(departmentError instanceof Error ? departmentError.message : 'Unable to update department.')
    }
  }

  async function saveCategory() {
    const name = window.prompt('Category name')
    if (!name) return
    const departmentName = window.prompt('Department name (optional)') || ''
    const department = departments.find((item) => item.name.toLowerCase() === departmentName.toLowerCase())
    try {
      await api.saveCategory({ name, departmentId: department?.id || null, description: '' })
      setNotice('Category saved.')
      await refreshData()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save category.')
    }
  }

  async function editCategory(category: Category) {
    const name = window.prompt('Category name', category.name)
    if (!name) return
    const description = window.prompt('Category description', category.description || '') || ''
    try {
      await api.saveCategory({
        id: category.id,
        name,
        departmentId: category.departmentId,
        description,
      })
      setNotice('Category updated.')
      await refreshData()
    } catch (categoryError) {
      setError(categoryError instanceof Error ? categoryError.message : 'Unable to update category.')
    }
  }

  async function saveSupplier() {
    setSupplierModalOpen(true)
  }

  async function submitSupplier(event: React.FormEvent) {
    event.preventDefault()
    if (!supplierForm.name.trim()) {
      setError('Enter the supplier name.')
      return
    }
    try {
      await api.saveSupplier({
        name: supplierForm.name.trim(),
        phone: supplierForm.phone.trim(),
        email: supplierForm.email.trim(),
        address: supplierForm.address.trim(),
        kraPin: supplierForm.kraPin.trim(),
        contactPerson: supplierForm.contactPerson.trim(),
        paymentTerms: supplierForm.paymentTerms.trim(),
        businessName: supplierForm.name.trim(),
      })
      setSupplierModalOpen(false)
      setSupplierForm({ name: '', phone: '', email: '', address: '', kraPin: '', contactPerson: '', paymentTerms: '' })
      setNotice('Supplier saved.')
      await refreshData()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save supplier.')
    }
  }

  async function addCreditor() {
    setCreditorForm({ name: '', phone: '', email: '', openingBalance: '0', transactionDate: todayBusinessDate(), notes: '' })
    setCreditorDialogOpen(true)
  }

  async function submitCreditor(event: React.FormEvent) {
    event.preventDefault()
    const openingBalanceCents = moneyToCents(creditorForm.openingBalance || '0')
    if (openingBalanceCents === null) {
      setError('Enter a valid opening balance in KES.')
      return
    }
    setSavingCreditor(true)
    setError('')
    try {
      const creditor = await api.saveCreditor({
        name: creditorForm.name.trim(),
        phone: creditorForm.phone.trim(),
        email: creditorForm.email.trim(),
        notes: creditorForm.notes.trim(),
        openingBalanceCents,
        transactionDate: creditorForm.transactionDate,
      })
      const id = String(creditor.id)
      setSelectedCreditorId(id)
      setCreditors(await api.getCreditors())
      setCreditorTransactions(await api.getCreditorTransactions(id))
      setCreditorDialogOpen(false)
      setNotice('Creditor account saved.')
    } catch (creditorError) {
      setError(creditorError instanceof Error ? creditorError.message : 'Unable to save creditor account.')
    } finally {
      setSavingCreditor(false)
    }
  }

  function openCreditorActivity(creditor: { id: string; name: string }, transactionType: 'debt' | 'payment') {
    setCreditorActivity({ creditor, transactionType })
    setCreditorActivityForm({ amount: '', description: '', paymentMethod: 'cash', reference: '', transactionDate: todayBusinessDate() })
    setError('')
  }

  async function submitCreditorActivity(event: React.FormEvent) {
    event.preventDefault()
    if (!creditorActivity) return
    const { creditor, transactionType } = creditorActivity
    const amountCents = moneyToCents(creditorActivityForm.amount)
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a positive amount in KES.')
      return
    }
    setSavingCreditorActivity(true)
    setError('')
    try {
      await api.recordCreditorTransaction({
        creditorId: creditor.id,
        transactionType,
        amountCents,
        description: creditorActivityForm.description.trim(),
        ...(transactionType === 'payment' ? {
          paymentMethod: creditorActivityForm.paymentMethod,
          reference: creditorActivityForm.reference.trim(),
        } : {}),
        transactionDate: creditorActivityForm.transactionDate,
      })
      setCreditors(await api.getCreditors())
      setCreditorTransactions(await api.getCreditorTransactions(creditor.id))
      setCreditorActivity(null)
      setNotice(transactionType === 'debt' ? 'Creditor debt recorded.' : 'Creditor payment recorded.')
    } catch (activityError) {
      setError(activityError instanceof Error ? activityError.message : 'Unable to record creditor activity.')
    } finally {
      setSavingCreditorActivity(false)
    }
  }

  async function saveMpesaSettings(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    try {
      const saved = await api.saveMpesaConfiguration(mpesaSettingsForm)
      setMpesaConfiguration(saved)
      setMpesaSettingsForm((current) => ({ ...current, consumerKey: '', consumerSecret: '', passkey: '' }))
      setMpesaTestState({ status: 'idle', message: '' })
      setNotice('Daraja credentials were encrypted and saved on this device.')
    } catch (configurationError) {
      setError(configurationError instanceof Error ? configurationError.message : 'Unable to save Daraja credentials.')
    }
  }

  async function testMpesaCredentials() {
    setMpesaTestState({ status: 'testing', message: 'Checking credentials with Daraja OAuth…' })
    try {
      const result = await api.testMpesaCredentials({
        environment: mpesaSettingsForm.environment,
        consumerKey: mpesaSettingsForm.consumerKey,
        consumerSecret: mpesaSettingsForm.consumerSecret,
      })
      setMpesaTestState({
        status: 'success',
        message: `Daraja OAuth connected successfully in ${result.environment} mode. No payment prompt was sent.`,
      })
    } catch (testError) {
      setMpesaTestState({
        status: 'error',
        message: testError instanceof Error ? testError.message : 'Daraja credential verification failed.',
      })
    }
  }

  async function selectProductImage(product: Product) {
    try {
      const result = await api.selectProductImage(product.id)
      if (!result.canceled) {
        setNotice('Product image updated.')
        await refreshData()
        setProductImagePreview(null)
        setSelectedProduct((current) => current?.id === product.id ? null : current)
      }
    } catch (imageError) {
      setError(imageError instanceof Error ? imageError.message : 'Unable to upload product image.')
    }
  }

  function openSeedProductForm(seedProduct: SampleProduct) {
    setError('')
    setSeedFormError('')
    setSeedAddStatus(null)
    setSeedProductForm({
      name: seedProduct.name.replace(/^Sample\s+/i, ''),
      purchasePrice: '',
      sellingPrice: '',
      stock: '0',
      barcode: '',
    })
    setSeedProductToAdd(seedProduct)
  }

  async function addFromSeedCatalogue(event: React.FormEvent) {
    event.preventDefault()
    if (!seedProductToAdd || addingSeedProduct) return
    const name = seedProductForm.name.trim()
    const purchaseCents = moneyToCents(seedProductForm.purchasePrice)
    const sellingCents = moneyToCents(seedProductForm.sellingPrice)
    const stock = Number(seedProductForm.stock)
    if (purchaseCents === null || sellingCents === null || sellingCents <= 0 || !Number.isSafeInteger(stock) || stock < 0) {
      setSeedFormError('Enter valid prices with up to two decimals and a non-negative whole opening stock quantity.')
      return
    }
    if (!name) {
      setSeedFormError('Enter the product name before adding it.')
      return
    }
    setSeedFormError('')
    setAddingSeedProduct(true)
    try {
      const addedProduct = await api.addSeedProduct(seedProductToAdd.id, {
        name,
        sku: seedProductToAdd.source_sku,
        barcode: seedProductForm.barcode.trim(),
        purchasePriceCents: purchaseCents,
        sellingPriceCents: sellingCents,
        stock,
      })
      setSeedProductToAdd(null)
      setSeedAddStatus({ name: addedProduct.name, stock: addedProduct.stock })
      setNotice(`${addedProduct.name} added to Products & stock with ${addedProduct.stock} opening stock.`)
      try {
        await Promise.all([refreshData(), refreshSeedCatalogue()])
      } catch (refreshError) {
        setError(`Added ${addedProduct.name} successfully, but the display could not refresh. Reopen Products & stock to see it.`)
      }
    } catch (addError) {
      setSeedFormError(addError instanceof Error ? addError.message : 'Unable to add sample catalogue product.')
    } finally {
      setAddingSeedProduct(false)
    }
  }

  async function selectImportFile() {
    try {
      const result = await api.selectImportFile()
      if (result.canceled || !result.records) return
      setImportRecords(result.records)
      setImportFailures([])
      setImportPreview(await api.previewProductImport(result.records))
      setNotice(`${result.records.length} records ready for preview.`)
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : 'Unable to read import file.')
    }
  }

  async function importProducts() {
    if (importRecords.length === 0) return
    try {
      const result = await api.importProducts(importRecords)
      setImportFailures(result.failed)
      setNotice(`${result.successful.length} imported; ${result.failed.length} failed.`)
      setImportPreview([])
      setImportRecords([])
      await refreshData()
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : 'Import could not be completed.')
    }
  }

  async function downloadImportTemplate() {
    try {
      const result = await api.downloadImportTemplate()
      if (!result.canceled) setNotice(`Template saved to ${result.filePath}`)
    } catch (templateError) {
      setError(templateError instanceof Error ? templateError.message : 'Unable to save the CSV template.')
    }
  }

  async function selectSupplierInvoice() {
    try {
      const result = await api.selectImportFile()
      if (result.canceled || !result.records) return
      const lines: ReceivingLine[] = result.records.map((record) => {
        const barcode = firstColumn(record, ['barcode', 'ean', 'upc', 'gtin', 'product barcode'])
        const sku = firstColumn(record, ['sku', 'item code', 'product code', 'supplier code', 'item number'])
        const suppliedName = firstColumn(record, ['name', 'product name', 'item name', 'description', 'item description'])
        const matches = products.filter((product) => (
          (barcode && [product.barcode, product.alternativeBarcode].includes(barcode))
          || (sku && product.sku === sku)
        ))
        const matched = [...new Map(matches.map((product) => [product.id, product])).values()]
        const exactNameMatches = suppliedName
          ? products.filter((product) => product.name.toLocaleLowerCase() === suppliedName.toLocaleLowerCase())
          : []
        const product = matched.length === 1 ? matched[0] : matched.length === 0 && exactNameMatches.length === 1 ? exactNameMatches[0] : undefined
        const name = suppliedName || product?.name || ''
        const quantity = Number(firstColumn(record, ['quantity', 'qty', 'received quantity', 'stock count']))
        const buyingPriceCents = moneyToCents(firstColumn(record, ['buying price', 'purchase price', 'unit cost', 'cost', 'price']))
        const suppliedSellingPrice = firstColumn(record, ['selling price', 'retail price'])
        const sellingPriceCents = suppliedSellingPrice ? moneyToCents(suppliedSellingPrice) : null
        const category = firstColumn(record, ['category', 'product category'])
        const department = firstColumn(record, ['department', 'division'])
        const taxCategory = firstColumn(record, ['tax category', 'tax code', 'etims code'])
        const vatRateText = firstColumn(record, ['vat rate', 'tax rate']).replace(/%$/, '').trim()
        const vatRate = vatRateText ? Number(vatRateText) : 0
        const errors: string[] = []
        if (matched.length > 1) errors.push('Barcode and supplier code match multiple products; resolve the catalogue codes.')
        if (matched.length === 0 && exactNameMatches.length > 1) errors.push('Product name matches multiple catalogue items; add its barcode or SKU to the invoice.')
        if (!name) errors.push('Product description is required.')
        if (!Number.isSafeInteger(quantity) || quantity <= 0) errors.push('Received quantity must be a positive whole number.')
        if (buyingPriceCents === null) errors.push('A valid buying/unit cost in KES is required.')
        if (!product && (!sellingPriceCents || sellingPriceCents <= 0)) errors.push('New products need a verified selling price in the invoice file or product catalogue.')
        if (!product && !category && !department) errors.push('New products need a category or department before receiving.')
        if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) errors.push('VAT rate must be between 0 and 100 percent.')
        return {
          ...(product ? { productId: product.id } : {}),
          productName: name,
          barcode,
          sku,
          category,
          department,
          quantity,
          buyingPriceCents: buyingPriceCents ?? 0,
          sellingPriceCents,
          taxCategory,
          vatRateBasisPoints: Math.round(vatRate * 100),
          batchNumber: firstColumn(record, ['batch', 'batch number', 'lot number']),
          expiryDate: firstColumn(record, ['expiry date', 'expiry']),
          errors,
        }
      })
      if (lines.length === 0) throw new Error('Supplier invoice file has no product rows.')
      setReceivingLines(lines)
      setReceivingItems('')
      setNotice(`Loaded ${lines.length} supplier invoice line(s). Review matched products and prices before receiving.`)
    } catch (invoiceError) {
      setError(invoiceError instanceof Error ? invoiceError.message : 'Unable to read supplier invoice.')
    }
  }

  function updateReceivingLine(index: number, changes: Partial<ReceivingLine>) {
    setReceivingLines((current) => current.map((line, lineIndex) => {
      if (lineIndex !== index) return line
      const updated = { ...line, ...changes }
      const errors = line.errors.filter((message) => {
        if (message === 'Product description is required.' && updated.productName.trim()) return false
        if (message.startsWith('New products need a verified selling price') && updated.sellingPriceCents && updated.sellingPriceCents > 0) return false
        if (message === 'New products need a category or department before receiving.' && (updated.category.trim() || updated.department.trim())) return false
        if (message === 'VAT rate must be between 0 and 100 percent.' && updated.vatRateBasisPoints >= 0 && updated.vatRateBasisPoints <= 10000) return false
        return true
      })
      if (!updated.productName.trim() && !errors.includes('Product description is required.')) errors.push('Product description is required.')
      if (!updated.productId && (!updated.sellingPriceCents || updated.sellingPriceCents <= 0)
        && !errors.some((message) => message.startsWith('New products need a verified selling price'))) {
        errors.push('New products need a verified selling price in the invoice file or product catalogue.')
      }
      if (!updated.productId && !updated.category.trim() && !updated.department.trim()
        && !errors.includes('New products need a category or department before receiving.')) {
        errors.push('New products need a category or department before receiving.')
      }
      return { ...updated, errors }
    }))
  }

  async function submitGoodsReceiving(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    try {
      const paidCents = moneyToCents(receivingPaid)
      if (paidCents === null) throw new Error('Enter the amount paid in KES, for example 1000.00.')
      let items: Array<Record<string, unknown>>
      if (receivingLines.length > 0) {
        const invalidRows = receivingLines.filter((line) => line.errors.length > 0)
        if (invalidRows.length > 0) throw new Error(`Correct the ${invalidRows.length} supplier invoice line(s) marked with errors before receiving.`)
        items = receivingLines.map((line) => ({
          ...(line.productId ? { productId: line.productId } : {
            newProduct: {
              name: line.productName,
              barcode: line.barcode,
              sku: line.sku,
              category: line.category,
              department: line.department,
              sellingPriceCents: line.sellingPriceCents,
              taxCategory: line.taxCategory,
              vatRateBasisPoints: line.vatRateBasisPoints,
            },
          }),
          quantity: line.quantity,
          buyingPriceCents: line.buyingPriceCents,
          batchNumber: line.batchNumber,
          expiryDate: line.expiryDate,
        }))
      } else {
        items = JSON.parse(receivingItems)
        if (!Array.isArray(items) || items.length === 0) throw new Error('Load a supplier invoice or enter a JSON array of purchase items.')
      }
      const result = await api.receivePurchase({
        supplierId: receivingSupplier,
        invoiceNumber: receivingInvoice,
        reference: receivingReference,
        paidCents,
        items,
      })
      setNotice(result.alreadyRecorded
        ? `Purchase reference ${receivingReference} was already received. Stock was not changed again.`
        : `Goods received: ${items.length} line(s) processed and inventory updated.`)
      setReceivingInvoice('')
      setReceivingReference('')
      setReceivingPaid('')
      setReceivingItems('')
      setReceivingLines([])
      await refreshData()
    } catch (receivingError) {
      setError(receivingError instanceof Error ? receivingError.message : 'Unable to receive goods.')
    }
  }

  function downloadCsv(filename: string, rows: Array<Record<string, string | number>>) {
    const headers = rows.length ? Object.keys(rows[0]) : []
    const csv = [headers.join(','), ...rows.map((row) => headers.map((header) => `"${String(row[header] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.click()
    URL.revokeObjectURL(url)
  }

  async function downloadFinancialReportPdf() {
    try {
      const result = await api.saveFinancialReportPdf(reportDates)
      if (!result.canceled && result.filePath) setNotice(`PDF report saved to ${result.filePath}`)
    } catch (reportError) {
      setError(reportError instanceof Error ? reportError.message : 'Unable to save the PDF report.')
    }
  }

  async function runBackup(restore: boolean) {
    setError('')
    setNotice('')
    try {
      if (restore && !window.confirm('Restore replaces the current shop database with the selected backup. A safety backup will be created first. Continue?')) return
      const result = restore ? await api.restoreBackup() : await api.createBackup()
      if (result.canceled) return
      if (result.signedOut) {
        setUser(null)
        setSetupRequired(false)
        setNotice('Backup restored. Sign in using the account stored in that backup.')
        return
      }
      setNotice(`Backup saved to ${result.filePath}`)
    } catch (backupError) {
      setError(backupError instanceof Error ? backupError.message : 'Backup operation failed.')
    }
  }

  if (loading) return <main className="center-screen"><p>Starting ABBAH SHOP…</p></main>

  if (!user) {
    return (
      <main className="auth-page">
        <section className="auth-visual" aria-label="ABBAH SHOP point of sale preview">
          <div className="auth-visual-copy">
            <div className="auth-brand"><span className="brand-mark">A</span><strong>ABBAH SHOP</strong></div>
            <p className="eyebrow">SMART ELECTRONICS RETAIL MANAGEMENT</p>
            <h2>Every sale,<br />beautifully handled.</h2>
            <p>Products, payments and your team in one reliable electronics retail workspace.</p>
            <div className="auth-feature-points"><span>● Fast checkout</span><span>● Live stock control</span><span>● Secure cashier access</span></div>
          </div>
        </section>
        <form className="auth-card" onSubmit={showCloudActivation ? handleCloudActivation : showLocalRecovery ? handleLocalOwnerReset : showRecoveryReset ? handleRecoveryReset : setupRequired ? handleSetup : handleLogin}>
          <div className="auth-card-heading">
            <p className="eyebrow">{showCloudActivation ? 'OWNER ACTIVATION' : setupRequired ? 'FIRST-TIME SETUP' : 'WELCOME BACK'}</p>
            <h1>{showCloudActivation ? 'Activate owner admin access' : setupRequired ? 'Create your owner account' : 'Sign in to your shop'}</h1>
            <p className="muted">{showCloudActivation ? 'Use the one-time code created from System Settings on the shop computer.' : setupRequired ? 'Set up secure owner access for this computer.' : isBrowser ? 'Sign in with the owner phone number and cloud access password.' : showLocalRecovery ? 'Recover the owner account using this computer.' : showRecoveryReset ? 'Reset an account with the one-time recovery key created by the shop owner.' : 'Only accounts created by the shop owner can sign in.'}</p>
          </div>
          {error && <div className="alert error" role="alert">{error}</div>}
          {passwordResetRequestMessage && <div className="alert success" role="status">{passwordResetRequestMessage}</div>}
          {!showCloudActivation && (
            <>
          {!isBrowser && licenseStatus && (
            <section className={`license-panel ${licenseStatus.status === 'licensed' ? 'licensed' : licenseStatus.status === 'expired' || licenseStatus.status === 'clock_rollback' || licenseStatus.status === 'invalid_license' ? 'expired' : ''}`} aria-label="Trial and activation">
              <div className="panel-heading">
                <div>
                  <p className="eyebrow">OFFLINE ACTIVATION</p>
                  <strong>{licenseStatus.status === 'licensed'
                    ? `Licensed to ${licenseStatus.merchantName}`
                    : licenseStatus.status === 'trial_available'
                      ? '14-day free trial'
                      : licenseStatus.status === 'trial_active'
                        ? `${licenseStatus.daysRemaining} trial day${licenseStatus.daysRemaining === 1 ? '' : 's'} remaining`
                        : licenseStatus.status === 'clock_rollback'
                          ? 'System date changed'
                          : licenseStatus.status === 'invalid_license'
                            ? licenseStatus.recoveryRequired
                              ? 'Activation data needs recovery'
                              : 'Activation needs attention'
                            : 'Trial ended · read-only'}</strong>
                  <p className="muted">{licenseStatus.status === 'trial_available'
                    ? 'Your trial starts when you create the owner account.'
                    : licenseStatus.status === 'trial_active'
                      ? `Trial ends ${new Date(licenseStatus.trialEndsAt || '').toLocaleDateString('en-KE')}.`
                      : licenseStatus.status === 'licensed'
                        ? 'Lifetime activation · minor and bug-fix updates included.'
                        : licenseStatus.status === 'clock_rollback'
                          ? 'The computer date moved backwards. Import a valid activation file to continue making changes.'
                          : licenseStatus.status === 'invalid_license'
                            ? licenseStatus.recoveryRequired
                              ? 'The saved trial data could not be read. Sales and setup are locked to protect your shop. Share this installation ID with your Abbah Shop administrator to request a recovery activation. Your shop data is unchanged.'
                              : 'The saved license could not be verified. Import a valid activation file.'
                            : 'Sales and edits are disabled. Existing records remain available for viewing and backup.'}</p>
                </div>
              </div>
              {licenseStatus.status !== 'licensed' && <p className="license-payment-note">Contact your Abbah Shop administrator to request a lifetime activation file. No payment is processed by this app.</p>}
              <p className="license-installation-id"><span>Installation ID</span><code>{licenseStatus.installationId}</code></p>
              {!licenseStatus.licensingReady && <p className="alert warning license-setup-note">Activation is not configured in this app build yet. Contact your Abbah Shop administrator.</p>}
              <button className="button secondary wide" type="button" disabled={!licenseStatus.licensingReady || importingLicense} onClick={() => void importOfflineLicense()}>
                {importingLicense ? 'Checking activation…' : 'Import lifetime activation file'}
              </button>
              <label>One-time online activation code
                <input
                  autoComplete="off"
                  maxLength={32}
                  value={onlineLicenseActivationCode}
                  onChange={(event) => setOnlineLicenseActivationCode(event.target.value.toUpperCase())}
                  placeholder="ABCD-EFGH-JKLM-NPQR"
                />
              </label>
              <button
                className="button primary wide"
                type="button"
                disabled={!licenseStatus.licensingReady || importingLicense || !onlineLicenseActivationCode.trim()}
                onClick={() => void activateOnlineLicense()}
              >
                {importingLicense ? 'Activating online…' : 'Activate online'}
              </button>
              <small className="muted">Share only the installation ID with your Abbah Shop administrator. Do not send passwords, recovery keys or business data.</small>
            </section>
          )}
          {setupRequired && (
            <label>Owner name
              <input autoComplete="name" required maxLength={120} value={setupForm.name} onChange={(event) => setSetupForm({ ...setupForm, name: event.target.value })} />
            </label>
          )}
          <label>{setupRequired ? 'Owner phone number' : 'Phone number'}
            <input autoComplete="username" required inputMode="tel" placeholder="254712345678" value={setupRequired ? setupForm.phone : showLocalRecovery || showRecoveryReset ? recoveryForm.phone : loginForm.phone} onChange={(event) => {
              if (setupRequired) setSetupForm({ ...setupForm, phone: event.target.value })
              else if (showLocalRecovery || showRecoveryReset) setRecoveryForm({ ...recoveryForm, phone: event.target.value })
              else setLoginForm({ ...loginForm, phone: event.target.value })
            }} />
          </label>
          {!showRecoveryReset && !showLocalRecovery && (
            <label>Password
              <span className="auth-password-field">
                <input autoComplete={setupRequired ? 'new-password' : 'current-password'} required minLength={isBrowser ? 14 : 6} maxLength={256} type={showAuthPassword ? 'text' : 'password'} value={setupRequired ? setupForm.password : loginForm.password} onChange={(event) => setupRequired ? setSetupForm({ ...setupForm, password: event.target.value }) : setLoginForm({ ...loginForm, password: event.target.value })} />
                <button className="auth-password-toggle" type="button" aria-label={showAuthPassword ? 'Hide password' : 'Show password'} aria-pressed={showAuthPassword} onClick={() => setShowAuthPassword((visible) => !visible)}>{showAuthPassword ? 'Hide' : 'Show'}</button>
              </span>
            </label>
          )}
          {setupRequired && (
            <label>Confirm password
              <input autoComplete="new-password" required minLength={6} maxLength={256} type={showAuthPassword ? 'text' : 'password'} value={setupForm.confirmPassword} onChange={(event) => setSetupForm({ ...setupForm, confirmPassword: event.target.value })} />
            </label>
          )}
          {showRecoveryReset && (
            <>
              <label>Owner recovery key
                <input required autoComplete="off" maxLength={128} value={recoveryForm.recoveryKey} onChange={(event) => setRecoveryForm({ ...recoveryForm, recoveryKey: event.target.value.trim() })} />
              </label>
              <label>New password
                <input required autoComplete="new-password" minLength={8} maxLength={256} type={showAuthPassword ? 'text' : 'password'} value={recoveryForm.password} onChange={(event) => setRecoveryForm({ ...recoveryForm, password: event.target.value })} />
              </label>
              <label>Confirm new password
                <input required autoComplete="new-password" minLength={8} maxLength={256} type={showAuthPassword ? 'text' : 'password'} value={recoveryForm.confirmPassword} onChange={(event) => setRecoveryForm({ ...recoveryForm, confirmPassword: event.target.value })} />
              </label>
              <p className="auth-reset-note">The recovery key is one-time and is invalidated after a successful reset. If you did not save a key, this computer cannot reset the owner password from this screen.</p>
            </>
          )}
          {showLocalRecovery && (
            <>
              <label>New owner password
                <input required autoComplete="new-password" minLength={8} maxLength={256} type={showAuthPassword ? 'text' : 'password'} value={recoveryForm.password} onChange={(event) => setRecoveryForm({ ...recoveryForm, password: event.target.value })} />
              </label>
              <label>Confirm new password
                <input required autoComplete="new-password" minLength={8} maxLength={256} type={showAuthPassword ? 'text' : 'password'} value={recoveryForm.confirmPassword} onChange={(event) => setRecoveryForm({ ...recoveryForm, confirmPassword: event.target.value })} />
              </label>
              <div className="alert info">This resets only the owner password and saves a full database backup first. Windows account/file access is the authorization for this local recovery. You must confirm in a separate system dialog.</div>
            </>
          )}
          {!setupRequired && !isBrowser && !showRecoveryReset && !showLocalRecovery && (
            <>
              <div className="auth-login-options">
                <label className="checkbox-field"><input type="checkbox" checked={rememberPassword} onChange={(event) => {
                  const shouldRememberPassword = event.target.checked
                  setRememberPassword(shouldRememberPassword)
                  if (!shouldRememberPassword) void forgetRememberedLogin()
                }} />Remember password securely on this computer</label>
                <button className="auth-link" type="button" onClick={() => {
                  setError('')
                  setRecoveryForm({ phone: loginForm.phone, recoveryKey: '', password: '', confirmPassword: '' })
                  setShowRecoveryReset(true)
                }}>Forgot password?</button>
              </div>
              <p className="auth-reset-note">Use your saved recovery key to reset an account on this computer.</p>
            </>
          )}
          <button className="button primary wide auth-submit" type="submit">{setupRequired ? 'Create owner account' : showLocalRecovery ? 'Continue to local recovery' : showRecoveryReset ? 'Reset password' : 'Sign in securely'}</button>
          {!isBrowser && !showRecoveryReset && !showLocalRecovery && (
            <section className="auth-demo-options" aria-label="Try a demo">
              <p>Want to explore first? Demo activity uses temporary sample data and is discarded when you exit.</p>
              <div className="auth-demo-actions">
                <button className="button secondary" type="button" disabled={startingDemo !== null} onClick={() => void handleStartDemo('owner')}>
                  {startingDemo === 'owner' ? 'Preparing owner demo…' : 'Try demo as shop owner'}
                </button>
                <button className="button secondary" type="button" disabled={startingDemo !== null} onClick={() => void handleStartDemo('cashier')}>
                  {startingDemo === 'cashier' ? 'Preparing cashier demo…' : 'Try demo as a cashier'}
                </button>
              </div>
            </section>
          )}
          {showRecoveryReset || showLocalRecovery ? (
            <div className="stack">
              {showRecoveryReset && (
                <button className="button secondary wide" type="button" onClick={() => {
                  setShowRecoveryReset(false)
                  setShowLocalRecovery(true)
                  setRecoveryForm((current) => ({ ...current, recoveryKey: '' }))
                  setError('')
                }}>I don’t have a recovery key</button>
              )}
              {showLocalRecovery && (
                <button className="button secondary wide" type="button" onClick={() => {
                  setShowLocalRecovery(false)
                  setShowRecoveryReset(true)
                  setError('')
                }}>Use a recovery key instead</button>
              )}
              <button className="button ghost wide" type="button" onClick={() => {
                setShowRecoveryReset(false)
                setShowLocalRecovery(false)
                setError('')
              }}>Back to sign in</button>
            </div>
          ) : (
            <>
              {!isBrowser && (
                <>
                  <p className="auth-security-note"><span aria-hidden="true">●</span> Your password stays protected on this shop computer.</p>
                </>
              )}
              {isBrowser && <p className="auth-security-note"><span aria-hidden="true">●</span> Cloud access is owner-only and protected by a secure session.</p>}
            </>
          )}
            </>
          )}
          {showCloudActivation && (
            <>
              <label>Owner phone number
                <input autoComplete="username" required inputMode="tel" placeholder="254712345678" value={cloudActivationForm.phone} onChange={(event) => setCloudActivationForm({ ...cloudActivationForm, phone: event.target.value })} />
              </label>
              <label>One-time activation code
                <input autoComplete="off" required minLength={24} maxLength={128} value={cloudActivationForm.activationCode} onChange={(event) => setCloudActivationForm({ ...cloudActivationForm, activationCode: event.target.value.trim() })} />
              </label>
              <label>New dashboard password
                <input autoComplete="new-password" required minLength={14} maxLength={256} type="password" value={cloudActivationForm.password} onChange={(event) => setCloudActivationForm({ ...cloudActivationForm, password: event.target.value })} />
              </label>
              <label>Confirm new dashboard password
                <input autoComplete="new-password" required minLength={14} maxLength={256} type="password" value={cloudActivationForm.confirmPassword} onChange={(event) => setCloudActivationForm({ ...cloudActivationForm, confirmPassword: event.target.value })} />
              </label>
              <p className="auth-reset-note">The code works once, expires after 15 minutes, and requires the owner phone number. Choose a password with at least 14 characters.</p>
              <button className="button primary wide auth-submit" type="submit">Activate admin access</button>
              <button className="button ghost wide" type="button" onClick={() => {
                setShowCloudActivation(false)
                setCloudActivationForm({ phone: '', activationCode: '', password: '', confirmPassword: '' })
                setError('')
              }}>Back to sign in</button>
            </>
          )}
          {isBrowser && !showCloudActivation && (
            <button className="button ghost wide" type="button" onClick={() => {
              setShowCloudActivation(true)
              setError('')
              setCloudActivationForm((current) => ({ ...current, phone: loginForm.phone }))
            }}>Activate owner admin access</button>
          )}
        </form>
      </main>
    )
  }

  function renderCatalogueProductCard(product: Product) {
    const isOwner = user?.role === 'owner'
    const stockStatus = !product.active || product.stock <= 0
      ? 'unavailable'
      : product.stock <= product.minimumStock ? 'low' : 'available'
    const stockLabel = !product.active
      ? 'Inactive'
      : product.stock <= 0
        ? 'Out of stock'
        : stockStatus === 'low' ? 'Low stock' : 'In stock'
    return <article key={product.id} className={`product-tile catalogue-product-tile${!product.active ? ' inactive-product-tile' : ''}`} aria-label={product.name}>
      <span className="pos-product-media">
        <button type="button" className="pos-image-preview-button" onClick={() => setProductImagePreview(product)} aria-label={`Preview image for ${product.name}`}>
          {product.imageUrl ? <img className="product-tile-image" src={product.imageUrl} alt="" loading="lazy" /> : <span className="product-image-placeholder" aria-hidden="true">{product.name.slice(0, 1).toUpperCase()}</span>}
        </button>
        <span className={`pos-stock-badge ${stockStatus}`}>{stockLabel}</span>
      </span>
      <div className="pos-product-info">
        <button type="button" className="pos-product-name" onClick={() => setSelectedProduct(product)}>{product.name}</button>
        <small>{[product.department, product.category, product.brand].filter(Boolean).join(' · ') || 'Uncategorized'}</small>
        <small className="pos-product-code">{[product.sku, product.barcode || product.barcodes?.[0] || product.alternativeBarcode].filter(Boolean).join(' · ') || 'No SKU or barcode'}</small>
        <b>{formatMoney(product.sellingPriceCents)} <small>/ {product.sellingUnit || product.unit}</small></b>
        <span className="pos-stock-remaining">{formatQuantity(product.stock)} {product.sellingUnit || product.unit} on hand{isOwner ? ` · Buy ${formatMoney(product.purchasePriceCents)}` : ''}</span>
      </div>
      {isOwner && <div className="catalogue-product-actions">
        <details className="product-actions-menu">
          <summary aria-label={`Actions for ${product.name}`}>Actions</summary>
          <div className="product-actions-popover">
            <button type="button" onClick={() => setSelectedProduct(product)}>View details</button>
            <button type="button" onClick={() => void selectProductImage(product)}>Upload / replace image</button>
            <button type="button" onClick={() => startProductEdit(product)} disabled={!product.active}>Edit product</button>
            <button type="button" onClick={() => openProductFamilyEditor(product)} disabled={product.isSample}>Group variants</button>
            <button type="button" onClick={() => void openProductBarcodes(product)}>Manage barcodes</button>
            <button type="button" onClick={() => { setStockProduct(product); setStockDelta(''); setStockReason('') }} disabled={!product.active}>Adjust stock</button>
            <button type="button" className="danger-text" onClick={() => void toggleProduct(product)}>{product.active ? 'Deactivate' : 'Reactivate'}</button>
            <button type="button" className="danger-text" onClick={() => void deleteProduct(product)} disabled={product.isSample}>Delete unused product</button>
          </div>
        </details>
      </div>}
    </article>
  }

  function renderPosProductGroup(group: { id: string; familyName: string; products: Product[] }) {
    const isFamily = !group.id.startsWith('product:')
    const rememberedVariantId = selectedPosVariants[group.id] || ''
    const selectedId = group.products.length === 1
      ? group.products[0].id
      : group.products.some((candidate) => candidate.id === rememberedVariantId) ? rememberedVariantId : ''
    const product = group.products.find((candidate) => candidate.id === selectedId)
    const imageProduct = product || group.products[0]
    const selectedUnitCode = product
      ? cartUnits[product.id] || product.sellingUnit || product.stockUnit || product.unit
      : ''
    const selectedUnit = product?.units.find((unit) => unit.unitCode === selectedUnitCode)
    const selectedConversion = selectedUnit?.conversionToBase || 1
    const remainingStock = product ? product.stock - cartBaseQuantity(product) : 0
    const unavailable = !product
      || product.stock < (product.quantityPrecision === 3 ? 0.1 : 1)
      || remainingStock < selectedConversion
    const stockLabel = !product
      ? 'Choose a variant'
      : product.stock <= 0
        ? 'Out of stock'
        : remainingStock <= 0
          ? 'All stock in basket'
          : `${formatQuantity(remainingStock)} ${product.stockUnit || product.unit} left`
    const stockStatus = !product || remainingStock <= 0
      ? 'unavailable'
      : remainingStock <= product.minimumStock ? 'low' : 'available'
    const displayName = isFamily && group.products.length > 1 ? group.familyName : (product?.name || imageProduct.name)
    return <article key={group.id} className={`product-tile${isFamily ? ' product-tile-family' : ''}`} role="group" aria-label={isFamily ? `${group.familyName} product variants` : imageProduct.name}>
      <span className="pos-product-media">
        <button type="button" className="pos-image-preview-button" onClick={() => setProductImagePreview(imageProduct)} aria-label={`Preview image for ${displayName}`}>
          {imageProduct.imageUrl ? <img className="product-tile-image" src={imageProduct.imageUrl} alt="" loading="lazy" /> : <span className="product-image-placeholder" aria-hidden="true">{displayName.slice(0, 1).toUpperCase()}</span>}
        </button>
        <span className={`pos-stock-badge ${stockStatus}`}>{!product ? 'Choose variant' : product.stock <= 0 ? 'Out of stock' : remainingStock <= 0 ? 'In basket' : remainingStock <= product.minimumStock ? 'Low stock' : 'In stock'}</span>
      </span>
      <div className="pos-product-info">
        <button type="button" className="pos-product-name" onClick={() => setSelectedProduct(product || imageProduct)}>{displayName}</button>
        {isFamily && group.products.length > 1
          ? <label className="pos-variant-picker">Choose size / pack
            <select value={selectedId} onChange={(event) => setSelectedPosVariants((current) => ({ ...current, [group.id]: event.target.value }))}>
              <option value="">Select variant</option>
              {group.products.map((variant) => {
                const identifiers = [variant.sku, variant.barcode].filter(Boolean).join(' · ')
                return <option key={variant.id} value={variant.id}>
                  {productVariantLabel(variant, group.familyName)} — {formatMoney(variant.sellingPriceCents)} — {formatQuantity(variant.stock)} {variant.sellingUnit || variant.unit}{identifiers ? ` · ${identifiers}` : ''}
                </option>
              })}
            </select>
          </label>
          : <small>{product?.department || product?.category || 'General'}{product?.brand ? ` · ${product.brand}` : ''}</small>}
        {product && <small className="pos-product-code">{[product.sku, product.barcode || product.barcodes?.[0]].filter(Boolean).join(' · ') || product.description || product.sellingUnit}</small>}
        <b>{product ? formatMoney(selectedUnit?.sellingPriceCents || product.sellingPriceCents) : `${group.products.length} variants`}{product && <small> / {selectedUnit?.unitName || product.sellingUnit || product.unit}</small>}</b>
        <span className="pos-stock-remaining">{stockLabel}</span>
      </div>
      {product && <label className="pos-variant-picker">Sell as
        <select aria-label={`Selling unit for ${product.name}`} value={selectedUnitCode} onChange={(event) => setCartUnits((current) => ({ ...current, [product.id]: event.target.value }))}>
          {(product.units || []).filter((unit) => unit.isSelling).map((unit) => <option key={unit.unitCode} value={unit.unitCode}>{unit.unitName} · {formatMoney(unit.sellingPriceCents || product.sellingPriceCents)}</option>)}
          {!(product.units || []).some((unit) => unit.isSelling) && <option value={product.sellingUnit || product.unit}>{product.sellingUnit || product.unit}</option>}
        </select>
      </label>}
      <button type="button" className="pos-product-add-button" disabled={unavailable} onClick={() => {
        if (!product) return
        changeQuantity(product, product.quantityPrecision === 3 ? Math.min(0.1, remainingStock / selectedConversion) : 1, selectedUnitCode)
        setPosMobilePanel('cart')
      }} aria-label={product ? `Add ${product.name} to basket for ${formatMoney(product.sellingPriceCents)}` : `Select a ${group.familyName} variant first`}>
        <span className="pos-product-add-plus" aria-hidden="true">+</span>
      </button>
    </article>
  }

  return (
    <div className={screen === 'pos' ? 'app-shell pos-app-shell' : 'app-shell'}>
      {recoveryKeyToShow && (
        <div className="modal-backdrop">
          <section className="payment-dialog panel recovery-key-dialog" role="dialog" aria-modal="true" aria-labelledby="recovery-key-title">
            <p className="eyebrow">SAVE THIS KEY NOW</p>
            <h2 id="recovery-key-title">Owner recovery key</h2>
            <p className="muted">This key is shown once and can reset an account password one time. Store it somewhere private and separate from this computer.</p>
            <code className="recovery-key-value">{recoveryKeyToShow}</code>
            <button className="button primary wide" type="button" onClick={() => setRecoveryKeyToShow('')}>I saved the recovery key</button>
          </section>
        </div>
      )}
      <aside className={`sidebar ${screen === 'pos' ? `pos-navigation-drawer${posNavigationOpen ? ' is-open' : ''}` : ''}`} aria-hidden={screen === 'pos' && !posNavigationOpen}>
        <div className="sidebar-brand"><div className="brand-mark small">A</div><div><strong>ABBAH SHOP</strong><span>RETAIL MANAGEMENT SYSTEM</span></div></div>
        <nav id="app-navigation" className="main-nav" aria-label="Main navigation">
          {(user.role === 'owner' || user.role === 'cashier') && (
            <>
              <p className="nav-section">SHOP SECTIONS</p>
              <button className={screen === 'pos' ? 'nav-item selected' : 'nav-item'} onClick={() => { setScreen('pos'); setReceipt(null) }}>Point of Sale</button>
              <button className={screen === 'dashboard' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('dashboard')}>Overview</button>
              {user.role === 'owner' && <button className={screen === 'creditors' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('creditors')}>Creditors</button>}
              {user.role === 'owner' && <button className={screen === 'reports' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('reports')}>Financial Reports</button>}
              {user.role === 'owner' && <button className={screen === 'inventory' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('inventory')}>Inventory</button>}
              {user.role === 'owner' && <button className={screen === 'catalogue' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('catalogue')}>Product Catalogue</button>}
              {user.role === 'owner' && <button className={screen === 'seedCatalogue' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('seedCatalogue')}>Sample Catalogue</button>}
              {user.role === 'owner' && <button className={screen === 'departments' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('departments')}>Categories &amp; Departments</button>}
              {user.role === 'owner' && <button className={screen === 'movements' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('movements')}>Stock Movement</button>}
              {user.role === 'owner' && <button className={screen === 'suppliers' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('suppliers')}>Suppliers</button>}
              {user.role === 'owner' && <button className={screen === 'purchases' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('purchases')}>Purchases</button>}
              {user.role === 'owner' && <button className={screen === 'expenses' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('expenses')}>Expenses</button>}
              {user.role === 'owner' && <button className={screen === 'import' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('import')}>Bulk Import</button>}
              {user.role === 'owner' && <button className={screen === 'expiry' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('expiry')}>Expiry Management</button>}
            </>
          )}
          {(user.role === 'owner' || user.role === 'cashier') && (
            <>
              <p className="nav-section">OTHER SHOP TOOLS</p>
              <button className={screen === 'products' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('products')}>Products &amp; stock</button>
              <button className={screen === 'receipts' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('receipts')}>Receipt history</button>
              <button className={screen === 'credit' ? 'nav-item selected' : 'nav-item'} onClick={() => { setError(''); setCreditProfile(null); setScreen('credit') }}>Customer Credit</button>
              <button className={screen === 'shifts' ? 'nav-item selected' : 'nav-item'} onClick={() => { setShiftError(''); setScreen('shifts') }}>Cashier Shifts</button>
            </>
          )}
          {['owner', 'manager', 'cashier', 'technician'].includes(user.role) && (
            <>
              <p className="nav-section">REPAIR &amp; SERVICES</p>
              <button className={screen === 'repairs' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('repairs')}>Repair Centre</button>
              <button className={screen === 'serviceJobs' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('serviceJobs')}>Service jobs</button>
              {(user.role === 'owner' || user.role === 'manager' || user.role === 'cashier') && <button className={screen === 'quickServices' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('quickServices')}>Quick services</button>}
              {user.role === 'owner' && <button className={screen === 'serviceCatalog' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('serviceCatalog')}>Service catalogue</button>}
              {(user.role === 'owner' || user.role === 'manager' || user.role === 'cashier') && <button className={screen === 'customerHistory' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('customerHistory')}>Customer history</button>}
              {(user.role === 'owner' || user.role === 'manager') && <button className={screen === 'jobReports' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('jobReports')}>Repair &amp; service reports</button>}
            </>
          )}
          {user.role === 'owner' && (
            <>
              <p className="nav-section">ADMINISTRATION</p>
              <button className={screen === 'accounts' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('accounts')}>Accounting - Chart of Accounts</button>
              <button className={screen === 'customers' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('customers')}>Customers</button>
              <button className={screen === 'loyalty' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('loyalty')}>Loyalty</button>
              <button className={screen === 'promotions' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('promotions')}>Promotions</button>
              <button className={screen === 'payments' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('payments')}>Payments</button>
              <button className={screen === 'refunds' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('refunds')}>Refunds</button>
              <button className={screen === 'staff' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('staff')}>Admin: Staff &amp; Passwords</button>
              <button className={screen === 'branches' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('branches')}>Branches</button>
              <button className={screen === 'settings' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('settings')}>System Settings</button>
              <button className={screen === 'backup' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('backup')}>Backups</button>
            </>
          )}
          {(user.role === 'owner' || isProcurementRole(user.role)) && (
            <>
              <p className="nav-section">ELECTRONICS RETAIL</p>
              {isProcurementRole(user.role) && <button className={screen === 'procurement' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('procurement')}>Procurement workspace</button>}
              {user.role === 'owner' && <button className={screen === 'procurement' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('procurement')}>Procurement workflow</button>}
              {user.role === 'owner' && <button className={screen === 'smartPurchases' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('smartPurchases')}>Smart Purchase Scanner</button>}
              {user.role === 'owner' && <button className={screen === 'receiving' ? 'nav-item selected' : 'nav-item'} onClick={() => setScreen('receiving')}>Goods Receiving</button>}
            </>
          )}
        </nav>
        <div className="sidebar-footer"><span>{user.name}</span><small>{user.role}</small><button type="button" className="button wide sidebar-sign-out" onClick={handleLogout}>Sign out</button><small>Version {version}</small></div>
      </aside>
      {screen === 'pos' && posNavigationOpen && <button type="button" className="pos-drawer-backdrop" aria-label="Close navigation menu" onClick={() => setPosNavigationOpen(false)} />}

      <main className={screen === 'pos' ? 'main-content pos-main-content' : 'main-content'}>
        {demoMode && (
          <section className="demo-mode-banner" role="status">
            <div><strong>Temporary demo mode</strong><span>Changes use sample data only and are discarded when you exit. Cloud sync, M-Pesa, printing and backups are disabled.</span></div>
            <button type="button" className="button secondary" onClick={() => void handleLogout()}>Exit demo</button>
          </section>
        )}
        <header className={`page-header ${screen === 'pos' ? 'pos-page-header' : ''}`}>
          <div className={screen === 'pos' ? 'pos-page-heading' : ''}>
            {screen === 'pos' && <button ref={posMenuButtonRef} type="button" className="pos-menu-toggle" aria-label="Open navigation menu" aria-expanded={posNavigationOpen} aria-controls="app-navigation" onClick={() => setPosNavigationOpen(true)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg></button>}
            {screen === 'pos' && <span className="brand-mark small pos-brand-mark">A</span>}
            <div><p className="eyebrow">SMART ELECTRONICS RETAIL MANAGEMENT</p><h1>{screenTitle(screen)}</h1></div>
          </div>
          {screen === 'pos' && !cashierShift && (
            <div className="alert info pos-shift-reminder">
              <span>Open a cashier shift before checkout.</span>
              <button className="button secondary" type="button" onClick={() => setScreen('shifts')}>Go to Cashier Shifts</button>
            </div>
          )}
          <span className="user-chip">{user.name} · {user.role}</span>
        </header>
        {error && <div className="alert error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}
        {notice && <div className="alert success" role="status">{notice}<button onClick={() => setNotice('')} aria-label="Dismiss notice">×</button></div>}
        {!demoMode && !isBrowser && licenseStatus && ['expired', 'clock_rollback', 'invalid_license'].includes(licenseStatus.status) && (
          <div className="alert warning license-expired-banner" role="status">
            <span>{licenseStatus.status === 'expired' ? 'The 14-day trial has ended. The shop is read-only; view and back up your records, then import a lifetime license.' : licenseStatus.status === 'clock_rollback' ? 'The system date changed. The shop is read-only until a valid lifetime license is imported.' : licenseStatus.recoveryRequired ? 'Local activation data could not be read. Sales and setup are locked. Share the installation ID above with your Abbah Shop administrator to request a recovery activation.' : 'The saved license is invalid. The shop is read-only until a valid lifetime license is imported.'}</span>
            <button type="button" className="button secondary" disabled={!licenseStatus.licensingReady || importingLicense} onClick={() => void importOfflineLicense()}>
              {importingLicense ? 'Checking…' : 'Import activation'}
            </button>
          </div>
        )}
        {!demoMode && !isBrowser && licenseStatus?.status === 'trial_active' && (
          <div className="alert info license-trial-banner" role="status">
            <span>Free trial: {licenseStatus.daysRemaining} day{licenseStatus.daysRemaining === 1 ? '' : 's'} left. Contact your Abbah Shop administrator about lifetime activation. Installation ID: <code>{licenseStatus.installationId}</code></span>
            <button type="button" className="button secondary" disabled={!licenseStatus.licensingReady || importingLicense} onClick={() => void importOfflineLicense()}>
              Import activation
            </button>
          </div>
        )}
        {paymentModal && screen === 'pos' && !receipt && (
          <div className="modal-backdrop">
            <form className="payment-dialog pos-payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="payment-title" onSubmit={(event) => void confirmPayment(event)}>
              <div className="panel-heading"><div><p className="eyebrow">SECURE CHECKOUT</p><h2 id="payment-title">Complete sale</h2><p className="muted">{formatQuantity(cartLines.reduce((count, line) => count + line.quantity, 0))} units · stock updates after payment confirmation</p></div><button type="button" className="text-button" onClick={() => { setPaymentModal(false); setOwnerApprovalPassword('') }} disabled={submitting || ['pending', 'successful'].includes(stkRequestStatus)}>Cancel</button></div>
              <div className="payment-due"><span>Total due</span><strong>{formatMoney(cartTotal)}</strong></div>
              <div className="pos-payment-breakdown"><div><span>Subtotal</span><strong>{formatMoney(cartSubtotal)}</strong></div><div><span>Discount</span><strong>{transactionDiscountCents > 0 ? `−${formatMoney(transactionDiscountCents)}` : formatMoney(0)}</strong></div></div>
              <label>Payment type<select disabled={hasActiveMpesaRequest} value={paymentMode} onChange={(event) => { setPaymentMode(event.target.value === 'mixed' ? 'mixed' : event.target.value === 'credit' ? 'credit' : 'single'); setPaymentError('') }}><option value="single">Single payment</option><option value="mixed">Mixed / partial payment</option><option value="credit">Full credit sale</option></select></label>
              {paymentMode === 'single' && <label>Payment method<select disabled={hasActiveMpesaRequest} value={paymentMethod} onChange={(event) => { if (isPaymentMethod(event.target.value)) setPaymentMethod(event.target.value); setPaymentError('') }}><option value="cash">Cash</option><option value="mpesa">M-Pesa (manual confirmation)</option><option value="card">Card terminal</option><option value="bank">Bank transfer</option></select></label>}
              {paymentMode === 'single' && paymentMethod === 'cash' ? (
                <>
                  <label>Cash received (KES)<input autoFocus inputMode="decimal" placeholder="Enter amount received" value={cashTendered} onChange={(event) => setCashTendered(event.target.value)} /></label>
                  {(() => {
                    const received = moneyToCents(cashTendered)
                    if (received === null) return null
                    return received >= cartTotal
                      ? <div className="change-due"><span>Change to give</span><strong>{formatMoney(received - cartTotal)}</strong></div>
                      : <div className="pos-payment-balance"><span>Still to receive</span><strong>{formatMoney(cartTotal - received)}</strong></div>
                  })()}
                </>
              ) : paymentMode === 'single' && paymentMethod === 'mpesa' ? (
                <>
                  {mpesaConfiguration.configured && <label className="checkbox-field"><input type="checkbox" disabled={hasActiveMpesaRequest} checked={mpesaUseStk} onChange={(event) => setMpesaUseStk(event.target.checked)} /> Send an M-Pesa STK prompt</label>}
                  {mpesaUseStk ? (
                    <>
                      <label>Customer M-Pesa phone (254XXXXXXXXX)<input required disabled={hasActiveMpesaRequest} inputMode="tel" value={mpesaPhone} onChange={(event) => setMpesaPhone(event.target.value)} placeholder="254712345678" /></label>
                      <div className={`alert ${stkRequestStatus === 'pending' ? 'warning' : stkRequestStatus === 'successful' ? 'success' : stkRequestStatus === 'failed' ? 'error' : 'info'} payment-warning`}>{stkRequestStatus === 'pending' ? 'STK prompt sent. Ask the customer to enter their PIN; this checkout verifies the result before recording the sale.' : stkRequestStatus === 'successful' ? 'M-Pesa payment verified. Complete this checkout to record the sale.' : stkRequestStatus === 'failed' ? 'M-Pesa payment verification failed. Start a new STK request before continuing.' : mpesaConfiguration.configured ? 'A prompt will be sent for the exact M-Pesa amount. STK is limited to whole KES.' : 'STK is not configured. Ask the owner to configure Daraja and a public HTTPS callback under System Settings.'}</div>
                      {stkRequestStatus === 'failed' && <button type="button" className="button secondary" onClick={() => { setStkRequest(null); setStkRequestStatus('idle') }}>Start a new STK request</button>}
                    </>
                  ) : (
                    <>
                      <label>M-Pesa transaction code<input autoFocus maxLength={100} value={paymentReference} onChange={(event) => setPaymentReference(event.target.value)} /></label>
                      <div className="alert info payment-warning">Check the customer’s successful till notification and enter its real transaction code.</div>
                    </>
                  )}
                </>
              ) : paymentMode === 'single' ? (
                <>
                  <label>{paymentMethod === 'mpesa' ? 'M-Pesa transaction code' : paymentMethod === 'card' ? 'Card terminal reference' : 'Bank transaction reference'}<input autoFocus maxLength={100} value={paymentReference} onChange={(event) => setPaymentReference(event.target.value)} /></label>
                  <div className="alert info payment-warning">The card/bank terminal is not connected. Verify that payment has cleared on your terminal/bank before confirming.</div>
                </>
              ) : null}
              {paymentMode === 'mixed' && (
                <>
                  <label>Cash amount (KES)<input disabled={hasActiveMpesaRequest} inputMode="decimal" value={mixedCash} onChange={(event) => setMixedCash(event.target.value)} placeholder="0.00" /></label>
                  <label>M-Pesa amount (KES)<input disabled={hasActiveMpesaRequest} inputMode="decimal" value={mixedMpesa} onChange={(event) => setMixedMpesa(event.target.value)} placeholder="0.00" /></label>
                  {moneyToCents(mixedMpesa) !== null && (moneyToCents(mixedMpesa) || 0) > 0 && mpesaConfiguration.configured && <label className="checkbox-field"><input type="checkbox" disabled={hasActiveMpesaRequest} checked={mpesaUseStk} onChange={(event) => setMpesaUseStk(event.target.checked)} /> Send an M-Pesa STK prompt for this amount</label>}
                  {moneyToCents(mixedMpesa) !== null && (moneyToCents(mixedMpesa) || 0) > 0 && mpesaUseStk
                    ? <label>Customer M-Pesa phone (254XXXXXXXXX)<input required disabled={hasActiveMpesaRequest} inputMode="tel" value={mpesaPhone} onChange={(event) => setMpesaPhone(event.target.value)} placeholder="254712345678" /></label>
                    : moneyToCents(mixedMpesa) !== null && (moneyToCents(mixedMpesa) || 0) > 0
                      ? <label>M-Pesa transaction code<input maxLength={100} value={paymentReference} onChange={(event) => setPaymentReference(event.target.value)} /></label>
                      : null}
                  {stkRequestStatus === 'pending' && <div className="alert warning">STK prompt sent. Waiting for the customer’s PIN and verifying with Daraja before recording this payment.</div>}
                  {stkRequestStatus === 'successful' && <div className="alert success">M-Pesa payment verified. Complete this checkout to record the sale.</div>}
                  {stkRequestStatus === 'failed' && <button type="button" className="button secondary" onClick={() => { setStkRequest(null); setStkRequestStatus('idle') }}>Start a new STK request</button>}
                  <div className="pos-payment-balance"><span>Received so far</span><strong>{formatMoney((moneyToCents(mixedCash) || 0) + (moneyToCents(mixedMpesa) || 0))}</strong><span>Balance</span><strong>{formatMoney(Math.max(0, cartTotal - (moneyToCents(mixedCash) || 0) - (moneyToCents(mixedMpesa) || 0)))}</strong></div>
                  {(moneyToCents(mixedCash) || 0) + (moneyToCents(mixedMpesa) || 0) < cartTotal && <label>Credit due date (optional)<input type="date" value={creditDueDate} onChange={(event) => setCreditDueDate(event.target.value)} /></label>}
                  <div className="alert info">Leave part unpaid only after selecting a customer. The remaining amount becomes that customer's credit balance.</div>
                </>
              )}
              {paymentMode === 'credit' && (
                <>
                  <label>Existing customer<select value={selectedCustomerId} onChange={(event) => { setSelectedCustomerId(event.target.value); if (event.target.value) { setNewCreditCustomerName(''); setNewCreditCustomerPhone('') } }}><option value="">Add a new credit customer / creditor</option>{customers.map((customer) => <option key={String(customer.id)} value={String(customer.id)}>{String(customer.name)} · {String(customer.phone || 'No phone')}</option>)}</select></label>
                  {!selectedCustomerId && (
                    <>
                      <label>Credit customer / creditor name<input required maxLength={120} value={newCreditCustomerName} onChange={(event) => setNewCreditCustomerName(event.target.value)} placeholder="Name of person or creditor" /></label>
                      <label>Phone number (optional)<input inputMode="tel" value={newCreditCustomerPhone} onChange={(event) => setNewCreditCustomerPhone(event.target.value)} placeholder="254XXXXXXXXX" /></label>
                    </>
                  )}
                  <label>Credit due date (optional)<input type="date" value={creditDueDate} onChange={(event) => setCreditDueDate(event.target.value)} /></label>
                  <div className="pos-payment-balance"><span>Paid now</span><strong>{formatMoney(0)}</strong><span>Customer balance</span><strong>{formatMoney(cartTotal)}</strong></div>
                  <div className="alert info">This sale will deduct stock once and add the full {formatMoney(cartTotal)} to the selected or newly entered customer's outstanding balance.</div>
                </>
              )}
              {cancelTransactionModal && screen === 'pos' && (
                <div className="modal-backdrop">
                  <form className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="cancel-title" onSubmit={(event) => { event.preventDefault(); void cancelCurrentTransaction() }}>
                    <div className="panel-heading"><div><p className="eyebrow">AUTHORIZED VOID</p><h2 id="cancel-title">Cancel current transaction</h2><p className="muted">The basket will be cleared and the cancellation will be recorded.</p></div></div>
                    <label>Cancellation reason<input autoFocus required maxLength={300} value={cancelReason} onChange={(event) => setCancelReason(event.target.value)} /></label>
                    <label>Owner phone number<input required inputMode="tel" value={cancelApproverPhone || (user.role === 'owner' ? user.phone : '')} onChange={(event) => setCancelApproverPhone(event.target.value)} /></label>
                    <label>Owner password<input required type="password" value={cancelApproverPassword} onChange={(event) => setCancelApproverPassword(event.target.value)} /></label>
                    <div className="form-actions"><button type="button" className="button ghost" disabled={shiftBusy} onClick={() => setCancelTransactionModal(false)}>Keep transaction</button><button type="submit" className="button danger" disabled={shiftBusy}>{shiftBusy ? 'Canceling…' : 'Authorize cancellation'}</button></div>
                  </form>
                </div>
              )}
              {(cartLines.some((line) => line.override) || transactionDiscountCents > 0) && (
                <section className="override-approval">
                  <div className="alert info">This basket has an authorized price change. An owner must approve it by entering their account credentials. Approval and the reason will be recorded with the sale.</div>
                  <label>Owner phone number<input autoComplete="username" inputMode="tel" required value={ownerApprovalPhone || (user.role === 'owner' ? user.phone : '')} onChange={(event) => setOwnerApprovalPhone(event.target.value)} /></label>
                  <label>Owner password<input autoComplete="current-password" type="password" required value={ownerApprovalPassword} onChange={(event) => setOwnerApprovalPassword(event.target.value)} /></label>
                </section>
              )}
              {paymentError && <div className="alert error" role="alert">{paymentError}</div>}
              <div className="form-actions"><button type="button" className="button ghost" disabled={submitting || ['pending', 'successful'].includes(stkRequestStatus)} onClick={() => { setPaymentModal(false); setOwnerApprovalPassword('') }}>Back to basket</button><button type="submit" className="button primary" disabled={submitting}>{submitting ? (stkRequestStatus === 'pending' ? 'Verifying M-Pesa…' : 'Recording…') : stkRequestStatus === 'pending' ? 'Check payment again' : 'Confirm payment'}</button></div>
            </form>
          </div>
        )}
        {editingOverrideProduct && (
          <div className="modal-backdrop">
            <form className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="override-title" onSubmit={(event) => savePriceOverride(event)}>
              <div className="panel-heading"><div><p className="eyebrow">SUPERVISOR CONTROL</p><h2 id="override-title">Override selling price</h2><p className="muted">{editingOverrideProduct.name} · usual {formatMoney(editingOverrideProduct.sellingPriceCents)} per {editingOverrideProduct.sellingUnit}</p></div></div>
              <label>New unit price (KES)<input autoFocus required inputMode="decimal" value={overridePrice} onChange={(event) => setOverridePrice(event.target.value)} /></label>
              <label>Reason for override<input required maxLength={300} value={overrideReason} onChange={(event) => setOverrideReason(event.target.value)} placeholder="Manager-approved promotion, price match…" /></label>
              <p className="small muted">The cashier can prepare the override, but checkout is blocked until the owner approves with their password.</p>
              <div className="form-actions"><button type="button" className="button ghost" onClick={() => setEditingOverrideProduct(null)}>Cancel</button><button type="submit" className="button primary">Apply to basket</button></div>
            </form>
          </div>
        )}
        {barcodeProduct && (
          <div className="modal-backdrop">
            <section className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="barcode-title">
              <div className="panel-heading"><div><p className="eyebrow">PRODUCT IDENTIFIERS</p><h2 id="barcode-title">{barcodeProduct.name}</h2><p className="muted">Add supplier, alternate or internal barcodes. Duplicate codes are rejected.</p></div><button type="button" className="text-button" onClick={() => setBarcodeProduct(null)}>Close</button></div>
              <div className="table-wrap"><table><thead><tr><th>Barcode</th><th>Type</th><th>Primary</th></tr></thead><tbody>{productBarcodes.map((barcode) => <tr key={barcode.id}><td><strong>{barcode.barcode}</strong></td><td>{barcode.barcodeType}</td><td>{barcode.isPrimary ? 'Yes' : 'No'}</td></tr>)}</tbody></table></div>
              <form className="barcode-add-form" onSubmit={(event) => void addProductBarcode(event)}>
                <label>Barcode<input autoFocus required maxLength={80} value={newBarcode} onChange={(event) => setNewBarcode(event.target.value)} /></label>
                <label>Barcode type<select value={newBarcodeType} onChange={(event) => setNewBarcodeType(event.target.value as typeof newBarcodeType)}><option value="alternate">Alternate</option><option value="supplier">Supplier</option><option value="internal">Internal</option><option value="primary">Primary</option></select></label>
                <button className="button primary" type="submit">Add barcode</button>
              </form>
            </section>
          </div>
        )}
        {seedProductToAdd && (
          <div className="modal-backdrop">
            <form className="seed-product-form panel" role="dialog" aria-modal="true" aria-labelledby="seed-product-form-title" onSubmit={(event) => void addFromSeedCatalogue(event)}>
              <h2 id="seed-product-form-title">Add product to Products &amp; stock</h2>
              <p className="muted">Enter the real product details and verified prices. The opening quantity will be added to your stock.</p>
              {seedFormError && <div className="alert error" role="alert">{seedFormError}</div>}
              <label>Product name<input autoFocus required maxLength={200} value={seedProductForm.name} onChange={(event) => setSeedProductForm({ ...seedProductForm, name: event.target.value })} /></label>
              <label>Buying price (KES)<input required inputMode="decimal" placeholder="e.g. 85.00" value={seedProductForm.purchasePrice} onChange={(event) => setSeedProductForm({ ...seedProductForm, purchasePrice: event.target.value })} /></label>
              <label>Selling price (KES)<input required inputMode="decimal" placeholder="e.g. 100.00" value={seedProductForm.sellingPrice} onChange={(event) => setSeedProductForm({ ...seedProductForm, sellingPrice: event.target.value })} /></label>
              <label>Opening stock quantity<input required type="number" min="0" step="1" value={seedProductForm.stock} onChange={(event) => setSeedProductForm({ ...seedProductForm, stock: event.target.value })} /></label>
              <label>Verified supplier barcode (optional)<input maxLength={80} value={seedProductForm.barcode} onChange={(event) => setSeedProductForm({ ...seedProductForm, barcode: event.target.value })} /></label>
              <div className="form-actions">
                <button type="button" className="button ghost" disabled={addingSeedProduct} onClick={() => setSeedProductToAdd(null)}>Cancel</button>
                <button type="submit" className="button primary" disabled={addingSeedProduct}>{addingSeedProduct ? 'Adding…' : 'Add product and stock'}</button>
              </div>
            </form>
          </div>
        )}

        {screen === 'repairs' && <RepairServices mode="repairs" user={user} products={products} />}
        {screen === 'serviceJobs' && <RepairServices mode="serviceJobs" user={user} products={products} />}
        {screen === 'quickServices' && <RepairServices mode="quickServices" user={user} products={products} />}
        {screen === 'serviceCatalog' && <RepairServices mode="serviceCatalog" user={user} products={products} />}
        {screen === 'customerHistory' && <RepairServices mode="customerHistory" user={user} products={products} />}
        {screen === 'jobReports' && <RepairServices mode="jobReports" user={user} products={products} />}

        {screen === 'dashboard' && (
          <section className="stack">
            {user.role === 'owner' ? (
              <>
                <section className="panel overview-controls">
                  <div className="panel-heading">
                    <div><p className="eyebrow">BUSINESS PERFORMANCE</p><h2>Shop overview</h2><p className="muted">Sales, margins, cash collection, inventory and customer credit from this computer.</p></div>
                    <div className="overview-heading-actions">
                      {overviewAnalytics && <button type="button" className="button secondary" onClick={() => downloadCsv(`abbah-shop-overview-${overviewAnalytics.startDate}-${overviewAnalytics.endDate}.csv`, [
                        { section: 'P&L', metric: 'Sales before refunds', amountCents: overviewAnalytics.current.salesBeforeRefundsCents, count: overviewAnalytics.current.transactionCount },
                        { section: 'P&L', metric: 'Refunds', amountCents: overviewAnalytics.current.refundCents, count: '' },
                        { section: 'P&L', metric: 'Net sales', amountCents: overviewAnalytics.current.netSalesCents, count: '' },
                        { section: 'P&L', metric: 'Cost of goods sold', amountCents: overviewAnalytics.current.costOfGoodsSoldCents, count: overviewAnalytics.current.costedSaleLines },
                        { section: 'P&L', metric: 'Gross profit estimate', amountCents: overviewAnalytics.current.grossProfitCents, count: '' },
                        { section: 'P&L', metric: 'Operating expenses', amountCents: overviewAnalytics.current.operatingExpensesCents, count: '' },
                        { section: 'P&L', metric: 'Net profit estimate', amountCents: overviewAnalytics.current.estimatedNetProfitCents, count: '' },
                        { section: 'P&L', metric: 'Transaction discounts', amountCents: overviewAnalytics.current.discountsCents, count: '' },
                        ...overviewAnalytics.categoryPerformance.map((row) => ({ section: 'Category', metric: row.category, amountCents: row.salesCents, count: row.quantity })),
                        ...overviewAnalytics.topProducts.map((row) => ({ section: 'Product', metric: row.name, amountCents: row.salesCents, count: row.quantity })),
                        ...overviewAnalytics.paymentMix.map((row) => ({ section: 'Payment', metric: formatPaymentMethod(row.method), amountCents: row.amountCents, count: row.count })),
                        ...overviewAnalytics.expenses.map((row) => ({ section: 'Expense', metric: row.category, amountCents: row.amountCents, count: row.count })),
                        ...overviewAnalytics.recentSales.map((row) => ({ section: 'Sale', metric: row.receiptNumber, amountCents: row.totalCents, count: `${row.customerName} · ${row.paymentMethod}` })),
                      ])}>Export overview CSV</button>}
                    </div>
                  </div>
                  <div className="overview-filter-row">
                    <div className="report-period-controls" role="group" aria-label="Overview period">
                      {(['daily', 'weekly', 'monthly', 'yearly'] as ReportPeriod[]).map((period) => <button key={period} type="button" className={overviewPeriod === period ? 'selected' : ''} aria-pressed={overviewPeriod === period} onClick={() => { setOverviewPeriod(period); setOverviewDates(overviewPeriodBounds(period)) }}>{period[0].toUpperCase() + period.slice(1)}</button>)}
                    </div>
                    <div className="overview-date-controls">
                      <label>From<input type="date" value={overviewDates.startDate} onChange={(event) => { setOverviewPeriod('custom'); setOverviewDates((current) => ({ ...current, startDate: event.target.value })) }} /></label>
                      <label>To<input type="date" value={overviewDates.endDate} onChange={(event) => { setOverviewPeriod('custom'); setOverviewDates((current) => ({ ...current, endDate: event.target.value })) }} /></label>
                    </div>
                  </div>
                </section>
                {overviewError && <div className="alert error" role="alert">{overviewError}</div>}
                {overviewLoading && !overviewAnalytics && <section className="panel"><p className="muted">Loading shop analytics…</p></section>}
                {overviewAnalytics && overviewAnalytics.startDate === overviewDates.startDate && overviewAnalytics.endDate === overviewDates.endDate && (
                  <>
                    <div className="metric-grid overview-metrics">
                      <OverviewMetric title="Sales before refunds" value={formatMoney(overviewAnalytics.current.salesBeforeRefundsCents)} current={overviewAnalytics.current.salesBeforeRefundsCents} previous={overviewAnalytics.previous.salesBeforeRefundsCents} />
                      <OverviewMetric title="Net sales after refunds" value={formatMoney(overviewAnalytics.current.netSalesCents)} current={overviewAnalytics.current.netSalesCents} previous={overviewAnalytics.previous.netSalesCents} />
                      <OverviewMetric title="Gross profit estimate" value={formatMoney(overviewAnalytics.current.grossProfitCents)} current={overviewAnalytics.current.grossProfitCents} previous={overviewAnalytics.previous.grossProfitCents} />
                      <OverviewMetric title="Net profit estimate" value={formatMoney(overviewAnalytics.current.estimatedNetProfitCents)} current={overviewAnalytics.current.estimatedNetProfitCents} previous={overviewAnalytics.previous.estimatedNetProfitCents} />
                      <OverviewMetric title="Sales transactions" value={String(overviewAnalytics.current.transactionCount)} current={overviewAnalytics.current.transactionCount} previous={overviewAnalytics.previous.transactionCount} />
                      <OverviewMetric title="Average basket" value={formatMoney(overviewAnalytics.current.averageOrderCents)} current={overviewAnalytics.current.averageOrderCents} previous={overviewAnalytics.previous.averageOrderCents} />
                    </div>
                    <div className="overview-period-note">
                      <span>{overviewAnalytics.startDate} – {overviewAnalytics.endDate}</span>
                      <span>Compared with {overviewAnalytics.comparisonStartDate} – {overviewAnalytics.comparisonEndDate}</span>
                      <span>All financial values in KES</span>
                    </div>
                    <section className="panel overview-pnl-panel">
                      <div className="panel-heading"><div><p className="eyebrow">PERIOD P&amp;L</p><h2>Profit and loss estimate</h2><p className="muted">Sales totals already include recorded transaction discounts.</p></div></div>
                      <div className="overview-pnl-list">
                        <div><span>Sales before refunds <small>after transaction discounts</small></span><strong>{formatMoney(overviewAnalytics.current.salesBeforeRefundsCents)}</strong></div>
                        <div><span>Less: refunds</span><strong>− {formatMoney(overviewAnalytics.current.refundCents)}</strong></div>
                        <div className="subtotal"><span>Net sales</span><strong>{formatMoney(overviewAnalytics.current.netSalesCents)}</strong></div>
                        <div><span>Less: cost of goods sold <small>net of returned stock costs</small></span><strong>{formatMoney(overviewAnalytics.current.costOfGoodsSoldCents)}</strong></div>
                        <div className="subtotal"><span>Gross profit estimate</span><strong>{formatMoney(overviewAnalytics.current.grossProfitCents)}</strong></div>
                        <div><span>Less: operating expenses</span><strong>− {formatMoney(overviewAnalytics.current.operatingExpensesCents)}</strong></div>
                        <div className="total"><span>Estimated net profit</span><strong>{formatMoney(overviewAnalytics.current.estimatedNetProfitCents)}</strong></div>
                        <p>Transaction discounts issued: {formatMoney(overviewAnalytics.current.discountsCents)} · Supplier purchases are not included as operating expenses.</p>
                      </div>
                    </section>
                    <section className="overview-insights">
                      <div><strong>Stock watch</strong><span>{overviewAnalytics.inventory.lowStockProducts} low-stock item(s), including {overviewAnalytics.inventory.outOfStockProducts} out of stock.</span></div>
                      <div><strong>Margin</strong><span>{overviewAnalytics.current.netSalesCents > 0 ? `${(overviewAnalytics.current.grossProfitCents / overviewAnalytics.current.netSalesCents * 100).toFixed(1)}% estimated gross margin after refunds.` : 'Net sales are zero or negative for this period.'}</span></div>
                      <div><strong>Cost coverage</strong><span>{overviewAnalytics.current.totalSaleLines === 0 ? 'No sale lines in this date range.' : `${overviewAnalytics.current.costedSaleLines} of ${overviewAnalytics.current.totalSaleLines} sale line(s) have a recorded purchase cost.`}</span></div>
                    </section>
                    <div className="overview-chart-grid three-up">
                      <OverviewTrendChart analytics={overviewAnalytics} />
                      <OverviewBarList title="Payments received" subtitle="Completed sale payments and customer credit collections" items={overviewAnalytics.paymentMix.map((row) => ({ label: formatPaymentMethod(row.method), value: row.amountCents, detail: `${row.count} payment(s)` }))} />
                    </div>
                    <div className="overview-chart-grid">
                      <OverviewBarList title="Category performance" subtitle="Item-line sales less recorded item refunds" items={overviewAnalytics.categoryPerformance.map((row) => ({ label: row.category, value: row.salesCents, detail: `${formatQuantity(row.quantity)} units` }))} />
                      <OverviewBarList title="Top-selling products" subtitle="By recorded item-line sales in this period" items={overviewAnalytics.topProducts.map((row) => ({ label: row.name, value: row.salesCents, detail: `${formatQuantity(row.quantity)} units` }))} />
                      <OverviewBarList title="Operating expenses" subtitle="Recorded expenses by category" items={overviewAnalytics.expenses.map((row) => ({ label: row.category, value: row.amountCents, detail: `${row.count} record(s)` }))} />
                    </div>
                    <section className="panel overview-operations-panel">
                      <div className="panel-heading"><div><p className="eyebrow">CURRENT POSITION</p><h2>Inventory, credit and purchasing</h2><p className="muted">Inventory and outstanding balances are current snapshots; purchases are shown separately from operating expenses.</p></div></div>
                      <div className="overview-operations-grid">
                        <article><span>Inventory at cost</span><strong>{formatMoney(overviewAnalytics.inventory.costValueCents)}</strong><small>{overviewAnalytics.inventory.activeProducts} active products · retail value {formatMoney(overviewAnalytics.inventory.retailValueCents)}</small></article>
                        <article><span>Stock alerts</span><strong>{overviewAnalytics.inventory.lowStockProducts} low / {overviewAnalytics.inventory.outOfStockProducts} out</strong><small>{overviewAnalytics.inventory.expiredBatches} expired · {overviewAnalytics.inventory.expiringSoonBatches} expiring within 10 days</small></article>
                        <article><span>Customer credit outstanding</span><strong>{formatMoney(overviewAnalytics.credit.outstandingCents)}</strong><small>{overviewAnalytics.credit.customersOwing} customer(s) owe · {formatMoney(overviewAnalytics.credit.overdueCents)} overdue</small></article>
                        <article><span>Customer payments collected</span><strong>{formatMoney(overviewAnalytics.current.customerCollectionsCents)}</strong><small>Collected against existing credit during this period</small></article>
                        <article><span>Supplier purchases</span><strong>{formatMoney(overviewAnalytics.purchases.totalCents)}</strong><small>{overviewAnalytics.purchases.count} purchase(s) · paid to date {formatMoney(overviewAnalytics.purchases.paidCents)}</small></article>
                        <article><span>Supplier balances</span><strong>{formatMoney(overviewAnalytics.purchases.supplierOutstandingCents)}</strong><small>Outstanding supplier balance as currently recorded</small></article>
                      </div>
                    </section>
                    <section className="panel">
                      <div className="panel-heading"><div><h2>Recent sales</h2><p className="muted">Receipts in the selected date range, recorded on this computer.</p></div><div className="form-actions"><button className="button secondary" onClick={() => setScreen('receipts')}>Receipt history</button><button className="button primary" onClick={() => { setScreen('pos'); setReceipt(null) }}>New sale</button></div></div>
                      {overviewAnalytics.recentSales.length === 0 ? <EmptyState text="No sales were recorded in this date range." /> : (
                        <div className="table-wrap"><table><thead><tr><th>Receipt</th><th>Date</th><th>Customer</th><th>Payment</th><th className="right">Total</th><th className="right">Refunded</th></tr></thead><tbody>
                          {overviewAnalytics.recentSales.map((sale) => <tr key={sale.id}><td className="receipt-number">{sale.receiptNumber}</td><td>{formatDate(sale.createdAt)}</td><td>{sale.customerName}</td><td>{formatPaymentMethod(sale.paymentMethod)}</td><td className="right">{formatMoney(sale.totalCents)}</td><td className="right">{formatMoney(sale.refundedCents)}</td></tr>)}
                        </tbody></table></div>
                      )}
                    </section>
                    <p className="small muted overview-accounting-note">Profit is an estimate based on sale-time unit-cost snapshots and recorded refunds. Lines without a recorded purchase cost may understate cost of goods sold. Transaction-level discounts are included in sales totals but are not allocated to product categories.</p>
                  </>
                )}
              </>
            ) : (
              <>
                {!cashierOverview ? (
                  <section className="panel"><div className="cashier-overview-skeleton"><span /><span /><span /><span /></div><p className="muted">Loading your shift and sales summary…</p></section>
                ) : (
                  <>
                    <section className="cashier-welcome panel">
                      <div><p className="eyebrow">CASHIER WORKSPACE · {cashierOverview.date}</p><h2>Welcome, {cashierOverview.cashierName}</h2><p className="muted">Your sales, till status and daily tasks—all in one place.</p></div>
                      <div className="cashier-quick-actions">
                        <button className="button primary" onClick={() => { setScreen('pos'); setReceipt(null) }}>Start a sale</button>
                        <button className="button secondary" onClick={() => setScreen('receipts')}>My receipts</button>
                        <button className="button secondary" onClick={() => setScreen('shifts')}>Cashier shift</button>
                      </div>
                    </section>
                    <div className="metric-grid cashier-metrics">
                      <OverviewMetric title="Sales today · after discounts" value={formatMoney(cashierOverview.today.salesCents)} current={cashierOverview.today.salesCents} previous={cashierOverview.yesterday.salesCents} />
                      <OverviewMetric title="Net sales · after refunds" value={formatMoney(cashierOverview.today.netSalesCents)} current={cashierOverview.today.netSalesCents} previous={cashierOverview.yesterday.netSalesCents} />
                      <OverviewMetric title="Completed transactions" value={String(cashierOverview.today.transactionCount)} current={cashierOverview.today.transactionCount} previous={cashierOverview.yesterday.transactionCount} />
                      <OverviewMetric title="Average sale" value={formatMoney(cashierOverview.today.averageSaleCents)} current={cashierOverview.today.averageSaleCents} previous={cashierOverview.yesterday.averageSaleCents} />
                    </div>
                    <div className="overview-period-note cashier-period-note">
                      <span>Today's completed sales are compared with yesterday.</span>
                      <span>Sales totals exclude separate customer-credit collections.</span>
                    </div>
                    <section className={`cashier-shift-card panel ${cashierOverview.shift ? 'open' : 'closed'}`}>
                      <div className="cashier-shift-heading">
                        <div><p className="eyebrow">{cashierOverview.shift ? 'ACTIVE REGISTER' : 'SHIFT STATUS'}</p><h2>{cashierOverview.shift ? `Shift open · ${cashierOverview.shift.registerId}` : 'No shift is currently open'}</h2>
                          <p className="muted">{cashierOverview.shift ? `Opened ${formatDate(cashierOverview.shift.openedAt)} · your till is ready for checkout.` : 'Open a shift before completing POS sales.'}</p>
                        </div>
                        <button className="button primary" onClick={() => setScreen('shifts')}>{cashierOverview.shift ? 'View shift & close till' : 'Open cashier shift'}</button>
                      </div>
                      {cashierOverview.shift ? (
                        <div className="cashier-shift-summary">
                          <article><span>Expected cash in drawer</span><strong>{formatMoney(cashierOverview.shift.expectedCashCents)}</strong><small>Opening float + cash sales + deposits − withdrawals − recorded till refunds</small></article>
                          <article><span>Cash sales this shift</span><strong>{formatMoney(cashierOverview.shift.cashSalesCents)}</strong><small>Actual sale payments; change is not counted as till income</small></article>
                          <article><span>Sales this shift</span><strong>{formatMoney(cashierOverview.shift.salesCents)}</strong><small>{cashierOverview.shift.transactionCount} completed sale(s) · {formatQuantity(cashierOverview.shift.itemsSold)} items</small></article>
                          <article><span>Opening float</span><strong>{formatMoney(cashierOverview.shift.openingBalanceCents)}</strong><small>Register {cashierOverview.shift.registerId}</small></article>
                        </div>
                      ) : <div className="cashier-no-shift-note">You can browse products and prepare the basket, but checkout stays disabled until you open a shift.</div>}
                    </section>
                    <section className="cashier-task-row">
                      <button type="button" className="cashier-task-card" onClick={() => setScreen('shifts')}><span className="cashier-task-icon">▤</span><span><strong>{cashierOverview.heldTransactions} parked sale(s)</strong><small>Resume a saved basket when the customer is ready</small></span><b>View →</b></button>
                      <button type="button" className={`cashier-task-card ${cashierOverview.lowStockProducts > 0 ? 'attention' : ''}`} onClick={() => setScreen('products')}><span className="cashier-task-icon">!</span><span><strong>{cashierOverview.lowStockProducts} low-stock alert(s)</strong><small>Let the stock controller know if an item is unavailable</small></span><b>Products →</b></button>
                      <button type="button" className="cashier-task-card" onClick={() => setScreen('credit')}><span className="cashier-task-icon">KES</span><span><strong>{formatMoney(cashierOverview.customerCollections.amountCents)} credit collected</strong><small>{cashierOverview.customerCollections.count} customer payment(s) recorded today, shown separately from sales</small></span><b>Credit →</b></button>
                    </section>
                    <div className="overview-chart-grid cashier-chart-grid">
                      <OverviewBarList title="Your payment mix today" subtitle="Completed payments attached to your sales" items={cashierOverview.paymentMix.map((row) => ({ label: formatPaymentMethod(row.method), value: row.amountCents, detail: `${row.count} payment(s)` }))} />
                      <section className="overview-chart-panel cashier-shift-payments">
                        <div className="overview-chart-heading"><div><h3>Shift till movement</h3><p className="muted">Cash reconciliation movements for your active shift</p></div></div>
                        {cashierOverview.shift ? (
                          <div className="cashier-movement-list">
                            <div><span>Opening float</span><strong>{formatMoney(cashierOverview.shift.openingBalanceCents)}</strong></div>
                            <div><span>Cash sale payments</span><strong>+ {formatMoney(cashierOverview.shift.cashSalesCents)}</strong></div>
                            <div><span>Cash deposits</span><strong>+ {formatMoney(cashierOverview.shift.depositsCents)}</strong></div>
                            <div><span>Cash withdrawals</span><strong>− {formatMoney(cashierOverview.shift.withdrawalsCents)}</strong></div>
                            <div><span>Recorded till refunds</span><strong>− {formatMoney(cashierOverview.shift.refundsCents)}</strong></div>
                            <div className="total"><span>Expected cash</span><strong>{formatMoney(cashierOverview.shift.expectedCashCents)}</strong></div>
                          </div>
                        ) : <EmptyState text="Open a shift to see your till reconciliation." />}
                      </section>
                    </div>
                    <section className="panel">
                      <div className="panel-heading"><div><p className="eyebrow">YOUR ACTIVITY</p><h2>Recent sales today</h2><p className="muted">Only transactions processed under your cashier account are shown.</p></div><div className="form-actions"><button className="button secondary" onClick={() => setScreen('receipts')}>Receipt history</button><button className="button primary" disabled={!cashierOverview.shift} onClick={() => { setScreen('pos'); setReceipt(null) }}>New sale</button></div></div>
                      {cashierOverview.recentSales.length === 0 ? <EmptyState text="No completed sales have been recorded for your account today." /> : (
                        <div className="table-wrap"><table><thead><tr><th>Receipt</th><th>Time</th><th>Customer</th><th>Payment</th><th className="right">Sale total</th><th className="right">Refunded</th><th className="right">Credit due</th></tr></thead><tbody>
                          {cashierOverview.recentSales.map((sale) => <tr key={sale.id}><td className="receipt-number">{sale.receiptNumber}</td><td>{formatDate(sale.createdAt)}</td><td>{sale.customerName}</td><td>{formatPaymentMethod(sale.paymentMethod)}</td><td className="right">{formatMoney(sale.totalCents)}</td><td className="right">{formatMoney(sale.refundedCents)}</td><td className="right">{formatMoney(sale.balanceCents)}</td></tr>)}
                        </tbody></table></div>
                      )}
                    </section>
                    <p className="small muted overview-accounting-note">Figures on this page are limited to your cashier account except low-stock alert count. Customer credit collections are displayed separately and are not added to sales or till cash automatically.</p>
                  </>
                )}
              </>
            )}
          </section>
        )}

        {screen === 'receipts' && (
          <section className="stack">
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">SALES RECORDS</p><h2>Receipt history</h2><p className="muted">Search recent completed sales, review receipt details and reprint customer copies.</p></div></div>
              <label className="receipt-search">Search receipt, customer or phone<input className="search-input" value={receiptSearch} onChange={(event) => setReceiptSearch(event.target.value)} placeholder="e.g. ABB00124 or customer name" /></label>
              {receiptHistory.length === 0 ? <EmptyState text="No completed sales have been recorded yet." /> : (
                <div className="table-wrap"><table><thead><tr><th>Receipt</th><th>Date</th><th>Customer</th><th>Cashier</th><th>Payment</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody>
                  {receiptHistory.filter((item) => !receiptSearch.trim() || `${item.receiptNumber} ${item.customerName || ''} ${item.customerPhone || ''}`.toLocaleLowerCase().includes(receiptSearch.trim().toLocaleLowerCase())).map((item) => (
                    <tr key={item.id} className={selectedHistoryReceipt?.id === item.id ? 'selected-row' : ''}>
                      <td className="receipt-number">{item.receiptNumber}</td><td>{formatDate(item.createdAt)}</td><td>{item.customerName || 'Walk-in'}{item.customerPhone && <small className="table-subtext">{item.customerPhone}</small>}</td><td>{item.cashierName}</td><td>{formatPaymentMethod(item.paymentMethod)}</td><td><strong>{formatMoney(item.totalCents)}</strong></td><td><span className={`receipt-status ${item.voided ? 'voided' : item.refundedCents > 0 ? 'refunded' : item.paymentStatus?.toLowerCase().includes('pending') ? 'pending' : item.paymentStatus?.toLowerCase().includes('fail') ? 'failed' : 'successful'}`}>{item.voided ? 'Voided' : item.refundedCents > 0 ? 'Partially refunded' : item.paymentStatus || 'Paid'}</span></td><td><button type="button" className="button secondary" aria-label={`View receipt ${item.receiptNumber}`} onClick={() => { setSelectedHistoryReceipt(item); setEditingReceipt(false) }}>View</button></td>
                    </tr>
                  ))}
                </tbody></table></div>
              )}
              <p className="small muted">Showing the latest 500 sales. Voided receipts remain in this history for audit purposes.</p>
            </section>
            {selectedHistoryReceipt && (
              <section className="receipt-history-detail" ref={receiptDetailRef}>
                <section className="panel no-print">
                  <div className="panel-heading"><div><p className="eyebrow">RECEIPT ACTIONS</p><h2>{selectedHistoryReceipt.receiptNumber}</h2><p className="muted">Completed {formatDate(selectedHistoryReceipt.createdAt)} · cashier {selectedHistoryReceipt.cashierName}</p></div><button className="button ghost" onClick={() => { setSelectedHistoryReceipt(null); setEditingReceipt(false) }}>Close</button></div>
                  <div className="receipt-action-buttons">
                    <button className="button primary" onClick={() => void printCurrentReceipt()}>Reprint receipt</button>
                    {user.role === 'owner' && <button className="button secondary" onClick={() => { setReceiptEditForm({ customerName: selectedHistoryReceipt.customerName || '', customerPhone: selectedHistoryReceipt.customerPhone || '', receiptNote: selectedHistoryReceipt.receiptNote || '' }); setEditingReceipt((current) => !current) }}>{editingReceipt ? 'Close editor' : 'Edit receipt details'}</button>}
                    {user.role === 'owner' && <button className="button danger" disabled={selectedHistoryReceipt.voided || selectedHistoryReceipt.refundedCents > 0 || (selectedHistoryReceipt.balanceCents || 0) > 0 || selectedHistoryReceipt.items.some((item) => !Number.isSafeInteger(item.quantity))} onClick={() => { setVoidReason(''); setReceiptVoidDialog(true) }}>Void (full refund)</button>}
                  </div>
                  {selectedHistoryReceipt.balanceCents && selectedHistoryReceipt.balanceCents > 0 ? <p className="small muted">This sale has an outstanding customer-credit balance and cannot be voided here.</p> : selectedHistoryReceipt.refundedCents > 0 && !selectedHistoryReceipt.voided ? <p className="small muted">A sale with an existing partial refund cannot be voided. Continue through the normal refund workflow.</p> : null}
                </section>
                {editingReceipt && user.role === 'owner' && <form className="panel product-form receipt-edit-form no-print" onSubmit={(event) => void saveReceiptDetails(event)}>
                  <h3 className="wide-field">Edit receipt display details</h3>
                  <p className="small muted wide-field">These fields are saved as receipt-only snapshots. They do not change sale totals, customer accounts or payment records.</p>
                  <label>Customer name<input maxLength={120} value={receiptEditForm.customerName} onChange={(event) => setReceiptEditForm({ ...receiptEditForm, customerName: event.target.value })} /></label>
                  <label>Customer phone<input maxLength={24} value={receiptEditForm.customerPhone} onChange={(event) => setReceiptEditForm({ ...receiptEditForm, customerPhone: event.target.value })} /></label>
                  <label className="wide-field">Receipt note<input maxLength={300} value={receiptEditForm.receiptNote} onChange={(event) => setReceiptEditForm({ ...receiptEditForm, receiptNote: event.target.value })} placeholder="Optional note printed on the customer copy" /></label>
                  <div className="form-actions"><button className="button primary" type="submit">Save receipt details</button></div>
                </form>}
                <section className="panel receipt-print">
                  <div className="receipt-brand"><div className="brand-mark">A</div><h2>ABBAH SHOP</h2><p>RETAIL MANAGEMENT · {formatPaymentMethod(selectedHistoryReceipt.paymentMethod)} sale receipt</p></div>
                  <p className="receipt-number">{selectedHistoryReceipt.receiptNumber}</p><p className="muted">{formatDate(selectedHistoryReceipt.createdAt)}</p>
                  {selectedHistoryReceipt.customerName && <p className="muted">Customer: {selectedHistoryReceipt.customerName}{selectedHistoryReceipt.customerPhone ? ` · ${selectedHistoryReceipt.customerPhone}` : ''}</p>}
                  {selectedHistoryReceipt.receiptNote && <p className="receipt-note">{selectedHistoryReceipt.receiptNote}</p>}
                  <div className="receipt-lines">{selectedHistoryReceipt.items.map((item, index) => <div className="receipt-line" key={`${item.productId}-${index}`}><span>{item.productName} × {formatQuantity(item.unitQuantity ?? item.quantity)} {item.unitName || item.unit || ''}</span><strong>{formatMoney(item.totalCents)}</strong></div>)}</div>
                  {(selectedHistoryReceipt.discountCents || 0) > 0 && <div className="receipt-line"><span>Transaction discount</span><strong>-{formatMoney(selectedHistoryReceipt.discountCents || 0)}</strong></div>}
                  <div className="receipt-total"><span>Total · {formatPaymentMethod(selectedHistoryReceipt.paymentMethod)}</span><strong>{formatMoney(selectedHistoryReceipt.totalCents)}</strong></div>
                  {selectedHistoryReceipt.amountPaidCents !== undefined && <div className="receipt-line"><span>Amount paid</span><strong>{formatMoney(selectedHistoryReceipt.amountPaidCents)}</strong></div>}
                  {selectedHistoryReceipt.balanceCents !== undefined && selectedHistoryReceipt.balanceCents > 0 && <div className="receipt-line"><span>Outstanding balance</span><strong>{formatMoney(selectedHistoryReceipt.balanceCents)}</strong></div>}
                  {selectedHistoryReceipt.dueDate && <div className="receipt-line"><span>Credit due date</span><strong>{selectedHistoryReceipt.dueDate}</strong></div>}
                  {selectedHistoryReceipt.refundedCents > 0 && <div className="receipt-line"><span>Refunded</span><strong>{formatMoney(selectedHistoryReceipt.refundedCents)}</strong></div>}
                  <div className="receipt-line"><span>Payment status</span><strong>{selectedHistoryReceipt.voided ? 'VOIDED' : (selectedHistoryReceipt.paymentStatus || 'paid').replace('_', ' ').toUpperCase()}</strong></div>
                  <p className="receipt-thanks">Thank you for shopping with us.</p>
                  <div className="receipt-actions no-print"><button className="button primary" onClick={() => void printCurrentReceipt()}>Reprint receipt</button></div>
                </section>
              </section>
            )}
            {receiptVoidDialog && selectedHistoryReceipt && <div className="modal-backdrop no-print">
              <form className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="void-receipt-title" onSubmit={(event) => void voidSelectedReceipt(event)}>
                <div className="panel-heading"><div><p className="eyebrow">AUDITED VOID</p><h2 id="void-receipt-title">Void {selectedHistoryReceipt.receiptNumber}?</h2></div><button type="button" className="text-button" onClick={() => setReceiptVoidDialog(false)} disabled={voidingReceipt}>Cancel</button></div>
                <div className="alert info">This records a full refund, restores sale quantities to stock and preserves the original receipt. It does not send money; issue the refund separately through the selected payment channel. Only fully paid, unrefunded, whole-unit sales are eligible.</div>
                <p><strong>Full amount: {formatMoney(selectedHistoryReceipt.totalCents)}</strong></p>
                <label>Refund method<select value={voidMethod} onChange={(event) => setVoidMethod(event.target.value as 'cash' | 'mpesa' | 'bank' | 'card')}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank transfer</option><option value="card">Card</option></select></label>
                <label>Reason for void<input required maxLength={300} value={voidReason} onChange={(event) => setVoidReason(event.target.value)} /></label>
                <div className="form-actions"><button className="button danger" disabled={voidingReceipt}>{voidingReceipt ? 'Recording…' : 'Record full refund and void'}</button></div>
              </form>
            </div>}
          </section>
        )}

        {screen === 'smartPurchases' && user.role === 'owner' && (
          <section className="stack smart-purchase-screen">
            <section className="panel">
              <div className="panel-heading">
                <div><p className="eyebrow">LOCAL OCR · HUMAN REVIEW REQUIRED</p><h2>Smart Purchase Scanner</h2><p className="muted">Capture supplier receipts, check the extracted details and confirm before inventory is changed.</p></div>
                <div className="form-actions">
                  <button className="button secondary" onClick={() => smartCameraInput.current?.click()} disabled={smartPurchaseBusy}>Use camera</button>
                  <button className="button primary" onClick={() => smartFileInput.current?.click()} disabled={smartPurchaseBusy}>Upload image or PDF</button>
                  <input ref={smartCameraInput} className="visually-hidden" type="file" accept="image/jpeg,image/png" capture="environment" onChange={(event) => void handleSmartPurchaseFile(event)} />
                  <input ref={smartFileInput} className="visually-hidden" type="file" accept="image/jpeg,image/png,application/pdf" onChange={(event) => void handleSmartPurchaseFile(event)} />
                </div>
              </div>
              <div className="alert info">Receipt files and drafts stay on this computer and are included in database backups. OCR runs locally using the bundled English language model. Purchase sync is not configured; posted purchase records remain local.</div>
              <p className="small muted">JPG, PNG or PDF · maximum 20 MB · PDFs up to 30 pages. Clear photos and printed English receipts work best. Confirm supplier, quantities, units, prices and totals yourself.</p>
            </section>

            <section className="panel">
              <div className="panel-heading"><div><h2>Saved receipt drafts</h2><p className="muted">Drafts are saved locally; posted receipts cannot be posted a second time.</p></div><button className="button secondary" onClick={() => void api.getSmartPurchaseDrafts().then(setSmartPurchaseDrafts).catch((loadError) => setError(loadError instanceof Error ? loadError.message : 'Unable to refresh drafts.'))}>Refresh</button></div>
              {smartPurchaseDrafts.length === 0 ? <EmptyState text="No receipt drafts yet. Use the camera or upload a supplier receipt to begin." /> : (
                <div className="table-wrap"><table><thead><tr><th>Receipt file</th><th>Saved</th><th>Supplier / invoice</th><th>OCR</th><th>Status</th><th></th></tr></thead><tbody>
                  {smartPurchaseDrafts.map((draft) => <tr key={draft.id} className={selectedSmartPurchaseDraftId === draft.id ? 'selected-row' : ''}>
                    <td><strong>{draft.fileName}</strong></td><td>{formatDate(draft.createdAt)}</td><td>{draft.supplierName || 'Not extracted'}{draft.invoiceNumber && <small className="table-subtext">{draft.invoiceNumber}</small>}</td>
                    <td>{draft.ocrStatus}</td><td><span className={`receipt-status ${draft.status === 'posted' ? 'successful' : 'pending'}`}>{draft.status === 'posted' ? 'Posted' : 'Draft'}</span></td>
                    <td><button className="button secondary" onClick={() => void openSmartPurchaseDraft(draft)}>{draft.status === 'posted' ? 'View receipt' : 'Review draft'}</button>{draft.status === 'draft' && draft.ocrStatus !== 'ready' && <button className="button ghost" disabled={smartPurchaseBusy} onClick={() => void openSmartPurchaseDraft(draft, true)}>Retry OCR</button>}</td>
                  </tr>)}
                </tbody></table></div>
              )}
            </section>

            {selectedSmartPurchaseDraftId && smartPurchaseData && (
              <>
                <section className="panel smart-receipt-preview-panel">
                  <div className="panel-heading"><div><p className="eyebrow">SOURCE RECEIPT</p><h2>{smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.fileName || 'Receipt preview'}</h2><p className="muted">Rotate or adjust the crop before scanning again. The saved source file is never altered.</p></div>
                    {smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'draft' && <button className="button secondary" disabled={smartPurchaseBusy} onClick={() => smartPurchaseSource && void processSmartPurchaseReceipt(selectedSmartPurchaseDraftId, smartPurchaseSource, smartPurchaseMimeType, smartPurchaseRotation, smartPurchaseCrop)}>Re-scan receipt</button>}
                  </div>
                  {smartPurchaseMimeType === 'application/pdf' ? <iframe className="smart-purchase-pdf-preview" title="Original supplier receipt PDF" src={smartPurchasePreviewUrl} /> : smartPurchasePreviewUrl && (
                    <div className="smart-purchase-image-frame"><img src={smartPurchasePreviewUrl} alt="Original supplier receipt" style={{ transform: `rotate(${smartPurchaseRotation}deg)` }} /></div>
                  )}
                  {smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'draft' && (
                    <div className="smart-purchase-controls">
                      <div className="form-actions"><span className="small muted">Rotate:</span>{([90, 180, 270] as const).map((degrees) => <button key={degrees} type="button" className="button ghost" onClick={() => setSmartPurchaseRotation((current) => ((current + degrees) % 360) as 0 | 90 | 180 | 270)}>+{degrees}°</button>)}</div>
                      <div className="smart-crop-controls">
                        <label>Crop left (%)<input type="number" min="0" max="99" value={smartPurchaseCrop.left} onChange={(event) => setSmartPurchaseCrop({ ...smartPurchaseCrop, left: Number(event.target.value) })} /></label>
                        <label>Crop top (%)<input type="number" min="0" max="99" value={smartPurchaseCrop.top} onChange={(event) => setSmartPurchaseCrop({ ...smartPurchaseCrop, top: Number(event.target.value) })} /></label>
                        <label>Crop width (%)<input type="number" min="1" max={100 - smartPurchaseCrop.left} value={smartPurchaseCrop.width} onChange={(event) => setSmartPurchaseCrop({ ...smartPurchaseCrop, width: Number(event.target.value) })} /></label>
                        <label>Crop height (%)<input type="number" min="1" max={100 - smartPurchaseCrop.top} value={smartPurchaseCrop.height} onChange={(event) => setSmartPurchaseCrop({ ...smartPurchaseCrop, height: Number(event.target.value) })} /></label>
                      </div>
                    </div>
                  )}
                  {smartPurchaseProgress && <div className="smart-ocr-progress" role="status"><span>Page {smartPurchaseProgress.page} of {smartPurchaseProgress.pages} · {smartPurchaseProgress.status}</span><progress max="1" value={smartPurchaseProgress.progress} /></div>}
                </section>

                <form className="stack" onSubmit={(event) => void postSmartPurchase(event)}>
                  <section className="panel">
                    <div className="panel-heading"><div><p className="eyebrow">VERIFY HEADER DETAILS</p><h2>Supplier and invoice</h2><p className="muted">OCR suggestions are not verified; correct or complete every field.</p></div><span className={`receipt-status ${smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted' ? 'successful' : 'pending'}`}>{smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted' ? 'Stock posted' : 'Review required'}</span></div>
                    <div className="smart-purchase-header-fields">
                      <label>Supplier<select disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} required value={smartSupplierId} onChange={(event) => setSmartSupplierId(event.target.value)}><option value="">Select verified supplier</option>{suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}{supplier.phone ? ` · ${supplier.phone}` : ''}</option>)}</select></label>
                      <button type="button" className="button secondary smart-add-supplier" disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} onClick={() => {
                        if (!smartSupplierFormOpen) setSmartSupplierForm({ name: smartPurchaseData.supplierName, phone: smartPurchaseData.supplierPhone, email: smartPurchaseData.supplierEmail })
                        setSmartSupplierFormOpen((open) => !open)
                      }}>Register supplier</button>
                      <label>Invoice / receipt number<input required disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} maxLength={100} value={smartPurchaseData.invoiceNumber} onChange={(event) => setSmartPurchaseData({ ...smartPurchaseData, invoiceNumber: event.target.value })} /></label>
                      <label>Purchase date<input type="date" disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} value={smartPurchaseData.purchaseDate || ''} onChange={(event) => setSmartPurchaseData({ ...smartPurchaseData, purchaseDate: event.target.value || null })} /></label>
                      <label>Receipt grand total (KES)<input type="number" min="0" step="0.01" disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} value={smartPurchaseData.receiptTotalCents === null ? '' : (smartPurchaseData.receiptTotalCents / 100).toFixed(2)} onChange={(event) => setSmartPurchaseData({ ...smartPurchaseData, receiptTotalCents: event.target.value === '' ? null : moneyToCents(event.target.value) })} /></label>
                      <label>Tax / VAT (KES)<input type="number" min="0" step="0.01" disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} value={(smartPurchaseData.taxCents / 100).toFixed(2)} onChange={(event) => setSmartPurchaseData({ ...smartPurchaseData, taxCents: moneyToCents(event.target.value) || 0 })} /></label>
                      <label>Discount (KES)<input type="number" min="0" step="0.01" disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} value={(smartPurchaseData.discountCents / 100).toFixed(2)} onChange={(event) => setSmartPurchaseData({ ...smartPurchaseData, discountCents: moneyToCents(event.target.value) || 0 })} /></label>
                    </div>
                    {smartSupplierFormOpen && <div className="smart-supplier-form">
                      <h3>Register supplier</h3><label>Supplier name<input required maxLength={120} value={smartSupplierForm.name} onChange={(event) => setSmartSupplierForm({ ...smartSupplierForm, name: event.target.value })} /></label>
                      <label>Phone<input maxLength={24} value={smartSupplierForm.phone} onChange={(event) => setSmartSupplierForm({ ...smartSupplierForm, phone: event.target.value })} /></label>
                      <label>Email<input type="email" maxLength={160} value={smartSupplierForm.email} onChange={(event) => setSmartSupplierForm({ ...smartSupplierForm, email: event.target.value })} /></label>
                      <button type="button" className="button primary" onClick={() => void registerSmartPurchaseSupplier()}>Save supplier</button>
                    </div>}
                    {smartPurchaseData.ocrConfidence !== undefined && <p className="small muted">OCR confidence indicator: {smartPurchaseData.ocrConfidence}% · verify against the original receipt.</p>}
                  </section>

                  <section className="panel">
                    <div className="panel-heading"><div><p className="eyebrow">HUMAN VERIFICATION</p><h2>Purchase line items</h2><p className="muted">Only matched products or explicitly completed new-product details can be posted.</p></div>
                      {smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'draft' && <button type="button" className="button secondary" onClick={() => setSmartPurchaseData({ ...smartPurchaseData, lines: [...smartPurchaseData.lines, { description: '', quantity: null, purchaseUnit: '', unitCostCents: null, lineTotalCents: null, unitCostSource: 'printed', matchStatus: 'new', candidates: [], sellingUnitsPerPurchaseUnit: 1 }] })}>Add purchase line</button>}
                    </div>
                    {smartPurchaseData.lines.length === 0 ? <EmptyState text="No purchase lines were parsed. Add each line manually from the receipt." /> : (
                      <div className="smart-purchase-lines">
                        {smartPurchaseData.lines.map((line, index) => {
                          const posted = smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'
                          const lineTotal = Number(line.quantity || 0) * Number(line.unitCostCents || 0)
                          return <article className="smart-purchase-line" key={`${index}-${line.description}`}>
                            <div className="smart-line-title"><span>Line {index + 1}</span><span className={`match-badge ${line.productId ? 'matched' : line.matchStatus === 'possible' ? 'possible' : 'unmatched'}`}>{line.productId ? 'Product selected' : line.matchStatus === 'possible' ? 'Possible match · choose' : 'New product · complete details'}</span>{!posted && <button type="button" className="text-button danger-text" onClick={() => setSmartPurchaseData({ ...smartPurchaseData, lines: smartPurchaseData.lines.filter((_item, lineIndex) => lineIndex !== index) })}>Remove line</button>}</div>
                            <div className="smart-line-fields">
                              <label className="smart-line-description">Description<input required disabled={posted} value={line.description} onChange={(event) => updateSmartPurchaseLine(index, { description: event.target.value })} /></label>
                              <label>Quantity<input required type="number" min="0.001" step="any" disabled={posted} value={line.quantity ?? ''} onChange={(event) => updateSmartPurchaseLine(index, { quantity: event.target.value === '' ? null : Number(event.target.value) })} /></label>
                              <label>Purchase unit<input maxLength={30} disabled={posted} placeholder="carton, box, each" value={line.purchaseUnit} onChange={(event) => updateSmartPurchaseLine(index, { purchaseUnit: event.target.value })} /></label>
                              <label>Unit cost (KES)<input required type="number" min="0" step="0.01" disabled={posted} value={line.unitCostCents === null ? '' : (line.unitCostCents / 100).toFixed(2)} onChange={(event) => updateSmartPurchaseLine(index, { unitCostCents: event.target.value === '' ? null : moneyToCents(event.target.value) })} /></label>
                              <label>Line total (KES)<input readOnly value={(lineTotal / 100).toFixed(2)} /></label>
                              <label className="smart-line-product">Match inventory<select disabled={posted} value={line.productId || ''} onChange={(event) => void matchSmartPurchaseLine(index, event.target.value)}><option value="">Choose product / register new</option>{products.filter((product) => product.active).map((product) => <option key={product.id} value={product.id}>{product.name} · {product.sku || product.barcode || product.category}</option>)}</select></label>
                              <label>Units received per purchase unit<input required type="number" min="0.001" step="any" disabled={posted} value={line.sellingUnitsPerPurchaseUnit ?? ''} onChange={(event) => updateSmartPurchaseLine(index, { sellingUnitsPerPurchaseUnit: event.target.value === '' ? null : Number(event.target.value) })} /></label>
                            </div>
                            {!line.productId && !posted && <div className="smart-new-product-fields">
                              <strong>New product setup</strong>
                              <label>Category<select value={line.newProductCategory || ''} onChange={(event) => updateSmartPurchaseLine(index, { newProductCategory: event.target.value })}><option value="">Select category</option>{categories.map((category) => <option key={category.id} value={category.name}>{category.name}</option>)}</select></label>
                              <label>Department<select value={line.newProductDepartment || ''} onChange={(event) => updateSmartPurchaseLine(index, { newProductDepartment: event.target.value })}><option value="">Optional department</option>{departments.map((department) => <option key={department.id} value={department.name}>{department.name}</option>)}</select></label>
                              <label>Selling unit<input maxLength={30} value={line.sellingUnit || 'each'} onChange={(event) => updateSmartPurchaseLine(index, { sellingUnit: event.target.value })} /></label>
                              <label>Verified selling price (KES)<input type="number" min="0.01" step="0.01" value={line.newProductSellingPriceCents ? (line.newProductSellingPriceCents / 100).toFixed(2) : ''} onChange={(event) => updateSmartPurchaseLine(index, { newProductSellingPriceCents: event.target.value === '' ? undefined : moneyToCents(event.target.value) || undefined })} /></label>
                            </div>}
                          </article>
                        })}
                      </div>
                    )}
                    {smartPurchaseData.unparsedLines.length > 0 && <div className="smart-unparsed-lines"><h3>Unclear or unparsed receipt lines</h3><p className="small muted">These were not interpreted as product entries. Add a line to review manually or leave it out.</p>{smartPurchaseData.unparsedLines.map((text, index) => <div key={`${index}-${text}`}><span>{text}</span><button type="button" className="button ghost" disabled={smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted'} onClick={() => setSmartPurchaseData({ ...smartPurchaseData, lines: [...smartPurchaseData.lines, { description: text, quantity: null, purchaseUnit: '', unitCostCents: null, lineTotalCents: null, unitCostSource: 'printed', matchStatus: 'new', candidates: [], sellingUnitsPerPurchaseUnit: 1 }], unparsedLines: smartPurchaseData.unparsedLines.filter((_line, lineIndex) => lineIndex !== index) })}>Review as product</button></div>)}</div>}
                  </section>

                  <section className="panel smart-purchase-total-panel">
                    <div><p className="eyebrow">TOTAL RECONCILIATION</p><h2>Review before posting</h2><p className="muted">Line items + tax − discount must match the receipt total within KES 0.01.</p></div>
                    <div className="smart-total-grid"><span>Verified line total</span><strong>{formatMoney(smartPurchaseData.lines.reduce((total, line) => total + Math.round(Number(line.quantity || 0) * Number(line.unitCostCents || 0)), 0))}</strong><span>Tax / VAT</span><strong>{formatMoney(smartPurchaseData.taxCents)}</strong><span>Discount</span><strong>−{formatMoney(smartPurchaseData.discountCents)}</strong><span>Calculated total</span><strong>{formatMoney(smartPurchaseData.lines.reduce((total, line) => total + Math.round(Number(line.quantity || 0) * Number(line.unitCostCents || 0)), 0) + smartPurchaseData.taxCents - smartPurchaseData.discountCents)}</strong><span>Receipt total</span><strong>{smartPurchaseData.receiptTotalCents === null ? 'Missing' : formatMoney(smartPurchaseData.receiptTotalCents)}</strong><span>Difference</span><strong>{smartPurchaseData.receiptTotalCents === null ? 'Enter receipt total' : formatMoney(smartPurchaseData.receiptTotalCents - (smartPurchaseData.lines.reduce((total, line) => total + Math.round(Number(line.quantity || 0) * Number(line.unitCostCents || 0)), 0) + smartPurchaseData.taxCents - smartPurchaseData.discountCents))}</strong></div>
                    {smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'draft' && <div className="smart-post-actions">
                      <label>Amount paid (KES)<input type="number" min="0" step="0.01" value={smartPaidAmount} onChange={(event) => setSmartPaidAmount(event.target.value)} placeholder="0.00 if supplier credit" /></label>
                      <p className="small muted">Zero means no amount was paid; the purchase remains payable to the supplier.</p>
                      <div className="form-actions"><button type="button" className="button secondary" onClick={() => void saveSmartPurchaseDraft()}>Save review draft</button><button className="button primary" disabled={smartPosting || smartPurchaseBusy}>{smartPosting ? 'Posting purchase…' : 'Confirm and receive stock'}</button></div>
                    </div>}
                    {smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.status === 'posted' && <div className="alert success">This purchase was posted on {formatDate(smartPurchaseDrafts.find((draft) => draft.id === selectedSmartPurchaseDraftId)?.postedAt || '')}. It cannot be posted again.</div>}
                  </section>
                </form>
              </>
            )}
          </section>
        )}

        {screen === 'seedCatalogue' && user.role === 'owner' && (
          <section className="stack">
            <section className="panel">
              <div className="panel-heading">
                <div><h2>Sample product library</h2><p className="muted">{seedProductCount.toLocaleString()} generic templates available · separate from your live products and stock</p></div>
                <div className="catalogue-tools">
                  <input className="search-input" aria-label="Search sample catalogue" placeholder="Search name, department or category" value={seedSearch} onChange={(event) => { setSeedSearch(event.target.value); setSeedOffset(0) }} />
                  <button className="button secondary" disabled={refreshingSeedImages} onClick={() => void refreshSeedCatalogueImages()}>{refreshingSeedImages ? 'Searching Wikimedia…' : 'Find real / representative photos'}</button>
                </div>
              </div>
              <div className="alert info">These are generic sample product templates, not verified brands or supplier products. They have no commercial barcodes or stock. Images found by the refresh action are representative Wikimedia Commons photos; commercial packaging and brands may differ. Enter verified product details before adding a template to live stock.</div>
              {seedAddStatus && <div className="alert success seed-add-status" role="status">{seedAddStatus.name} was added to Products &amp; stock with {seedAddStatus.stock} opening stock. It is available in the POS now.</div>}
              {seedProducts.length === 0 ? <EmptyState text="No matching templates. Use the Products & stock section to add your own product." /> : (
                <div className="product-grid catalogue-product-grid sample-product-grid">
                  {seedProducts.map((item) => <article key={item.id} className="product-tile catalogue-product-tile sample-product-tile">
                    <span className="pos-product-media">
                      <img className="product-tile-image" src={item.imageData} alt={`${item.imageKind === 'wikimedia' ? 'Representative photo' : 'Generated illustration'} for ${item.name.replace(/^Sample\s+/i, '')}`} loading="lazy" />
                      <span className="pos-stock-badge sample-template-badge">Sample template</span>
                    </span>
                    <div className="pos-product-info">
                      <strong>{item.name.replace(/^Sample\s+/i, '')}</strong>
                      <small>{item.department} · {item.category}</small>
                      <small className="pos-product-code">Template SKU · {item.source_sku}</small>
                      <span className="sample-product-note">{item.imageKind === 'wikimedia' ? 'Representative photo · not a verified brand' : 'Generated illustration · not a verified product photo'}</span>
                      {item.sourceUrl && <a className="text-button sample-image-source" href={item.sourceUrl} target="_blank" rel="noreferrer">Image source</a>}
                    </div>
                    <button className="button primary sample-product-add" onClick={() => openSeedProductForm(item)}>Add to Products &amp; stock</button>
                  </article>)}
                </div>
              )}
              <div className="catalogue-pagination">
                <span className="muted">Showing {seedProductCount === 0 ? 0 : seedOffset + 1}–{Math.min(seedOffset + seedProducts.length, seedProductCount)} of {seedProductCount}</span>
                <div className="form-actions">
                  <button className="button secondary" disabled={seedOffset === 0} onClick={() => setSeedOffset(Math.max(0, seedOffset - 100))}>Previous</button>
                  <button className="button secondary" disabled={seedOffset + 100 >= seedProductCount} onClick={() => setSeedOffset(seedOffset + 100)}>Next</button>
                </div>
              </div>
            </section>
          </section>
        )}

        {screen === 'products' && (
          <section className="stack">
            <div className="metric-grid product-overview">
              <Metric title="Active products" value={String(products.filter((product) => product.active).length)} />
              <Metric title="Units in stock" value={String(products.filter((product) => product.active).reduce((total, product) => total + product.stock, 0).toLocaleString())} />
              <Metric title="Low / out of stock" value={String(products.filter((product) => product.active && product.stock <= product.minimumStock).length)} />
              <Metric title="Departments" value={String(departments.length)} />
            </div>
            {user.role === 'owner' && (
              <section className="panel">
                <div className="panel-heading"><div><p className="eyebrow">{editingProduct ? 'PRODUCT DETAILS' : 'QUICK SETUP'}</p><h2>{editingProduct ? `Edit ${editingProduct.name}` : 'Add a product'}</h2><p className="muted">Set the scan code, selling price and available stock. Required details are marked in the form.</p></div>{editingProduct && <button className="button ghost" onClick={resetProductForm}>Cancel edit</button>}</div>
                <form className="product-form" onSubmit={saveProduct}>
                  <label>Product name<input required maxLength={120} value={productForm.name} onChange={(event) => setProductForm({ ...productForm, name: event.target.value })} /></label>
                  <label>Barcode / internal PLU<input maxLength={80} value={productForm.barcode} onChange={(event) => setProductForm({ ...productForm, barcode: event.target.value })} /><button className="text-button" type="button" onClick={generateInternalPlu}>Generate internal 6-digit PLU</button></label>
                  <label>SKU<input maxLength={80} value={productForm.sku || ''} onChange={(event) => setProductForm({ ...productForm, sku: event.target.value })} /></label>
                  <label>Department<select value={productForm.department || ''} onChange={(event) => setProductForm({ ...productForm, department: event.target.value })}><option value="">Select department</option>{departments.map((department) => <option key={department.id} value={department.name}>{department.name}</option>)}</select></label>
                  <label>Category<input list="product-categories" maxLength={80} value={productForm.category} onChange={(event) => setProductForm({ ...productForm, category: event.target.value })} /><datalist id="product-categories">{categories.map((category) => <option key={category.id} value={category.name} />)}</datalist></label>
                  <label className="checkbox-field"><input type="checkbox" checked={productForm.smallItem === true} onChange={(event) => setProductForm({ ...productForm, smallItem: event.target.checked })} /> Fast-moving small item / general merchandise</label>
                  <label>Product type<input maxLength={80} value={productForm.productType || ''} onChange={(event) => setProductForm({ ...productForm, productType: event.target.value })} /></label>
                  <label>Brand<input maxLength={80} value={productForm.brand || ''} onChange={(event) => setProductForm({ ...productForm, brand: event.target.value })} /></label>
                  <label>Manufacturer<input maxLength={80} value={productForm.manufacturer || ''} onChange={(event) => setProductForm({ ...productForm, manufacturer: event.target.value })} /></label>
                  <label>Size / pack<input maxLength={80} value={productForm.size || ''} onChange={(event) => setProductForm({ ...productForm, size: event.target.value })} /></label>
                  <label>Weight<input maxLength={80} value={productForm.weight || ''} onChange={(event) => setProductForm({ ...productForm, weight: event.target.value })} /></label>
                  <label>Volume<input maxLength={80} value={productForm.volume || ''} onChange={(event) => setProductForm({ ...productForm, volume: event.target.value })} placeholder="e.g. 500 ml" /></label>
                  <label>Country of origin<input maxLength={80} value={productForm.countryOfOrigin || ''} onChange={(event) => setProductForm({ ...productForm, countryOfOrigin: event.target.value })} /></label>
                  <label className="wide-field">Description<textarea rows={3} maxLength={2000} value={productForm.description || ''} onChange={(event) => setProductForm({ ...productForm, description: event.target.value })} /></label>
                  <label className="wide-field">Storage instructions<textarea rows={2} maxLength={2000} value={productForm.storageInstructions || ''} onChange={(event) => setProductForm({ ...productForm, storageInstructions: event.target.value })} /></label>
                  <details className="product-extra-fields wide-field"><summary>More product attributes</summary><div>
                    <label>Packaging type<input maxLength={80} value={productForm.packagingType || ''} onChange={(event) => setProductForm({ ...productForm, packagingType: event.target.value })} placeholder="Bottle, packet, carton…" /></label>
                    <label>Colour<input maxLength={80} value={productForm.colour || ''} onChange={(event) => setProductForm({ ...productForm, colour: event.target.value })} /></label>
                    <label>Material<input maxLength={80} value={productForm.material || ''} onChange={(event) => setProductForm({ ...productForm, material: event.target.value })} /></label>
                    <label>Warranty<input maxLength={200} value={productForm.warranty || ''} onChange={(event) => setProductForm({ ...productForm, warranty: event.target.value })} /></label>
                    <label className="wide-field">Ingredients<textarea rows={2} maxLength={2000} value={productForm.ingredients || ''} onChange={(event) => setProductForm({ ...productForm, ingredients: event.target.value })} /></label>
                    <label className="wide-field">Product notes<textarea rows={2} maxLength={2000} value={productForm.notes || ''} onChange={(event) => setProductForm({ ...productForm, notes: event.target.value })} /></label>
                  </div></details>
                  <label>Base stock unit<input required maxLength={30} value={productForm.stockUnit || productForm.unit} disabled={Boolean(editingProduct)} onChange={(event) => setProductForm({ ...productForm, unit: event.target.value, stockUnit: event.target.value, sellingUnit: event.target.value })} placeholder="piece, kg, litre…" />{editingProduct && <small className="muted">Base unit is fixed after creation so historical stock and transactions remain consistent.</small>}</label>
                  <label>Base measurement type<select value={productForm.baseUnitType || 'count'} disabled={Boolean(editingProduct)} onChange={(event) => setProductForm({ ...productForm, baseUnitType: event.target.value as typeof productForm.baseUnitType })}><option value="count">Counting units</option><option value="packaging">Packaging units</option><option value="weight">Weight</option><option value="liquid">Liquid measurement</option><option value="length">Length</option><option value="custom">Custom / other</option></select></label>
                  <label>Quantity handling<select value={productForm.quantityPrecision || 0} onChange={(event) => setProductForm({ ...productForm, quantityPrecision: Number(event.target.value) as 0 | 3 })}><option value="0">Whole units (pieces, bottles, packs)</option><option value="3">Measured quantity (kg, g, litre, metre)</option></select></label>
                  <label>Purchase unit<input maxLength={30} value={productForm.purchaseUnit || productForm.unit} onChange={(event) => setProductForm({ ...productForm, purchaseUnit: event.target.value })} placeholder="carton, sack, each…" /></label>
                  <label>Units per purchase unit<input required type="number" min="0.001" step="0.001" value={productForm.purchaseToSellingQuantity || 1} onChange={(event) => setProductForm({ ...productForm, purchaseToSellingQuantity: Number(event.target.value) })} /><small className="muted">Example: 1 carton = 12 bottles. Stock is recorded in the base stock unit.</small></label>
                  <details className="product-extra-fields wide-field" open={false}>
                    <summary>Multiple units, conversions and unit prices</summary>
                    <div className="multi-unit-editor">
                      <p className="muted">Add packaging or measurement units. Each conversion is relative to the base stock unit.</p>
                      {(productForm.units || []).map((unit, index) => (
                        <div className="multi-unit-row" key={`${unit.unitCode}-${index}`}>
                          <label>Unit name<input required list="abbah-unit-list" maxLength={60} value={unit.unitName} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, unitName: event.target.value, unitCode: event.target.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || item.unitCode } : item),
                          }))} /></label>
                          <label>Unit type<select value={unit.unitType} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, unitType: event.target.value as typeof item.unitType } : item),
                          }))}><option value="count">Counting</option><option value="packaging">Packaging</option><option value="weight">Weight</option><option value="liquid">Liquid</option><option value="length">Length</option><option value="custom">Custom</option></select></label>
                          <label>1 unit = base units<input type="number" min="0.001" step="0.001" value={unit.conversionToBase} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, conversionToBase: Number(event.target.value) } : item),
                          }))} /></label>
                          <label>Purchase price (KES)<input type="number" min="0" step="0.01" value={(unit.purchasePriceCents / 100).toFixed(2)} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, purchasePriceCents: moneyToCents(event.target.value) || 0 } : item),
                          }))} /></label>
                          <label>Selling price (KES)<input type="number" min="0" step="0.01" value={(unit.sellingPriceCents / 100).toFixed(2)} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, sellingPriceCents: moneyToCents(event.target.value) || 0 } : item),
                          }))} /></label>
                          <label className="checkbox-field"><input type="checkbox" checked={unit.isPurchase} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, isPurchase: event.target.checked } : item),
                          }))} /> Purchase</label>
                          <label className="checkbox-field"><input type="checkbox" checked={unit.isSelling} onChange={(event) => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).map((item, itemIndex) => itemIndex === index ? { ...item, isSelling: event.target.checked } : item),
                          }))} /> Sell</label>
                          <button className="text-button danger-text" type="button" onClick={() => setProductForm((current) => ({
                            ...current,
                            units: (current.units || []).filter((_, itemIndex) => itemIndex !== index),
                          }))}>Remove unit</button>
                        </div>
                      ))}
                      <datalist id="abbah-unit-list">
                        {['Piece','Dozen','Half Dozen','Pair','Set','Pack','Packet','Roll','Carton','Box','Crate','Tray','Bale','Sack','Bag','Bundle','Case','Tin','Bottle','Can','Jar','Kilogram','Gram','Milligram','Tonne','Litre','Millilitre','Gallon','Metre','Centimetre','Foot'].map((unit) => <option key={unit} value={unit} />)}
                      </datalist>
                      <button className="button secondary" type="button" onClick={() => setProductForm((current) => ({
                        ...current,
                        units: [...(current.units || []), {
                          unitCode: `unit_${(current.units || []).length + 1}`,
                          unitName: '',
                          unitType: 'custom',
                          conversionToBase: 1,
                          isPurchase: true,
                          isSelling: true,
                          purchasePriceCents: 0,
                          sellingPriceCents: 0,
                        }],
                      }))}>Add another unit</button>
                    </div>
                  </details>
                  <label>Buying price (KES per {productForm.purchaseUnit || productForm.unit})<input required inputMode="decimal" placeholder="0.00" value={purchasePrice} onChange={(event) => setPurchasePrice(event.target.value)} /></label>
                  <label>Selling price (KES per {productForm.sellingUnit || productForm.unit})<input required inputMode="decimal" placeholder="0.00" value={sellingPrice} onChange={(event) => setSellingPrice(event.target.value)} /></label>
                  <label>{editingProduct ? 'Current stock' : 'Opening stock'} ({productForm.stockUnit || productForm.unit})<input required type="number" min="0" step={productForm.quantityPrecision === 3 ? '0.001' : '1'} value={productForm.stock} disabled={Boolean(editingProduct)} onChange={(event) => setProductForm({ ...productForm, stock: Number(event.target.value) })} />{editingProduct && <small className="muted">Use stock adjustment below to change on-hand quantity.</small>}</label>
                  <label>Low-stock alert at ({productForm.stockUnit || productForm.unit})<input required type="number" min="0" step={productForm.quantityPrecision === 3 ? '0.001' : '1'} value={productForm.minimumStock} onChange={(event) => setProductForm({ ...productForm, minimumStock: Number(event.target.value) })} /></label>
                  <label>Tax category / eTIMS code<input maxLength={80} placeholder="Use the code supplied by your accountant" value={productForm.taxCategory || ''} onChange={(event) => setProductForm({ ...productForm, taxCategory: event.target.value })} /></label>
                  <label>VAT rate (%)<input type="number" min="0" max="100" step="0.01" value={((productForm.vatRateBasisPoints || 0) / 100).toFixed(2)} onChange={(event) => setProductForm({ ...productForm, vatRateBasisPoints: Math.round(Number(event.target.value || 0) * 100) })} /></label>
                  <label className="checkbox-field"><input type="checkbox" checked={productForm.taxInclusive !== false} onChange={(event) => setProductForm({ ...productForm, taxInclusive: event.target.checked })} /> Selling price includes tax</label>
                  <div className="form-actions"><button className="button primary" type="submit">{editingProduct ? 'Save changes' : 'Add product'}</button></div>
                </form>
              </section>
            )}
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">LIVE INVENTORY</p><h2>Product catalogue</h2><p className="muted">{products.filter((item) => item.active).length} active products · search names, variants, descriptions, SKU and barcodes</p></div><div className="catalogue-tools"><input className="search-input" aria-label="Search products, variants, SKU or barcode" placeholder="Search products…" value={catalogueSearch} onChange={(event) => { setCatalogueSearch(event.target.value); setCataloguePage(0) }} /><button className="button secondary" disabled={!shelfLabelProducts.length} onClick={() => setPrintingShelfLabels(true)}>Print labels ({shelfLabelProducts.length})</button></div></div>
              <div className="catalogue-filter-grid">
                <label>Category<select value={catalogueCategory} onChange={(event) => { setCatalogueCategory(event.target.value); setCataloguePage(0) }}>{catalogueCategories.map((category) => <option key={category}>{category}</option>)}</select></label>
                <label>Brand<select value={catalogueBrand} onChange={(event) => { setCatalogueBrand(event.target.value); setCataloguePage(0) }}>{catalogueBrands.map((brand) => <option key={brand}>{brand}</option>)}</select></label>
                <label>Stock status<select value={catalogueStockFilter} onChange={(event) => { setCatalogueStockFilter(event.target.value); setCataloguePage(0) }}><option>All</option><option>In stock</option><option>Low stock</option><option>Out of stock</option></select></label>
                <label>Product status<select value={catalogueStatusFilter} onChange={(event) => { setCatalogueStatusFilter(event.target.value); setCataloguePage(0) }}><option>Active</option><option>Inactive</option><option>All</option></select></label>
                <label>Sort by<select value={catalogueSort} onChange={(event) => { setCatalogueSort(event.target.value); setCataloguePage(0) }}><option value="name">Name</option><option value="price-low">Price: low to high</option><option value="price-high">Price: high to low</option><option value="stock-low">Stock: low to high</option><option value="stock-high">Stock: high to low</option></select></label>
              </div>
              <p className="small muted">Family groups are created only when you assign products to them. Barcode scans and sales continue to target each product’s own ID, price and stock; USB and wireless keyboard scanners remain supported.</p>
              {products.length === 0 ? <EmptyState text="No products yet. Add your first product above." /> : (
                <>
                  {cataloguePageGroups.length === 0 ? <EmptyState text="No products match these filters." /> : <div className="product-grid catalogue-product-grid">
                    {cataloguePageGroups.map((group) => {
                      if (group.id.startsWith('product:') || group.products.length === 1) return renderCatalogueProductCard(group.products[0])
                      const expanded = expandedFamilyIds.includes(group.id)
                      const familyProduct = group.products[0]
                      return <div key={group.id} className="catalogue-family-group">
                        <article className="product-tile catalogue-family-card">
                          <span className="pos-product-media">
                            <button type="button" className="pos-image-preview-button" onClick={() => setProductImagePreview(familyProduct)} aria-label={`Preview image for ${group.familyName}`}>
                              {familyProduct.imageUrl ? <img className="product-tile-image" src={familyProduct.imageUrl} alt="" loading="lazy" /> : <span className="product-image-placeholder" aria-hidden="true">{group.familyName.slice(0, 1).toUpperCase()}</span>}
                            </button>
                            <span className="pos-stock-badge">{group.products.length} variants</span>
                          </span>
                          <div className="pos-product-info">
                            <strong>{group.familyName}</strong>
                            <small>{familyProduct.department || familyProduct.category || 'Product family'}</small>
                            <span className="pos-stock-remaining">Each variant has its own price and stock</span>
                          </div>
                          <div className="catalogue-family-actions">
                            <button type="button" className="button secondary" aria-expanded={expanded} onClick={() => setExpandedFamilyIds((current) => expanded ? current.filter((id) => id !== group.id) : [...current, group.id])}>{expanded ? 'Hide variants' : 'View variants'}</button>
                            {user.role === 'owner' && <button type="button" className="text-button" onClick={() => openProductFamilyEditor(familyProduct)}>Manage family</button>}
                          </div>
                        </article>
                        {expanded && <div className="product-grid catalogue-family-products">{group.products.map(renderCatalogueProductCard)}</div>}
                      </div>
                    })}
                  </div>}
                  <div className="catalogue-pagination">
                    <span className="muted">Showing {catalogueGroups.length ? cataloguePage * 50 + 1 : 0}–{Math.min((cataloguePage + 1) * 50, catalogueGroups.length)} of {catalogueGroups.length} product groups</span>
                    <div className="form-actions"><button className="button secondary" disabled={cataloguePage === 0} onClick={() => setCataloguePage((page) => Math.max(0, page - 1))}>Previous</button><button className="button secondary" disabled={cataloguePage + 1 >= cataloguePageCount} onClick={() => setCataloguePage((page) => Math.min(cataloguePageCount - 1, page + 1))}>Next</button></div>
                  </div>
                </>
              )}
              {stockProduct && <form className="stock-adjust-form" onSubmit={saveStockAdjustment}><h3>Adjust stock · {stockProduct.name}</h3><p className="muted">Current stock: {formatQuantity(stockProduct.stock)} {stockProduct.stockUnit || stockProduct.unit}. Enter adjustments in the base stock unit. Use a positive number to receive stock or a negative number to record a loss.</p><label>Quantity change<input autoFocus required type="number" step={stockProduct.quantityPrecision === 3 ? '0.001' : '1'} value={stockDelta} onChange={(event) => setStockDelta(event.target.value)} placeholder={stockProduct.quantityPrecision === 3 ? 'e.g. 1.250 or -0.5' : 'e.g. 12 or -2'} /></label><label>Reason<input required maxLength={200} value={stockReason} onChange={(event) => setStockReason(event.target.value)} placeholder="Delivery, damage, stock count..." /></label><div className="form-actions"><button type="button" className="button ghost" onClick={() => setStockProduct(null)}>Cancel</button><button className="button primary" type="submit">Save adjustment</button></div></form>}
            </section>
          </section>
        )}

        {screen === 'pos' && (
          <section className="stack pos-screen-layout">
          <div className="pos-mobile-tabs" role="tablist" aria-label="POS panels">
            <button type="button" role="tab" aria-selected={posMobilePanel === 'products'} onClick={() => setPosMobilePanel('products')}>Products <span>{visibleProducts.length.toLocaleString()}</span></button>
            <button type="button" role="tab" aria-selected={posMobilePanel === 'cart'} onClick={() => setPosMobilePanel('cart')}>Basket <span>{formatQuantity(cartLines.reduce((count, line) => count + line.quantity, 0))}</span></button>
          </div>
          <section className={`pos-layout ${posMobilePanel === 'cart' ? 'show-cart' : 'show-products'}`}>
            <section className="panel product-picker">
              <div className="pos-catalogue-heading">
                <div><p className="eyebrow">PRODUCT DISCOVERY</p><h2>Find products</h2><p className="muted">Scan a barcode or search by product name, SKU or barcode.</p></div>
                <div className="pos-catalogue-meta"><span className={networkOnline ? 'pos-connectivity online' : 'pos-connectivity offline'}><span aria-hidden="true" />{networkOnline ? 'Terminal ready' : 'Offline mode'}</span><span className="keyboard-hint"><kbd>F2</kbd> scanner</span></div>
              </div>
              <div className="pos-search-wrap">
                <svg className="pos-search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></svg>
                <label className="visually-hidden" htmlFor="pos-scanner">Scan barcode or search products</label>
                <input id="pos-scanner" ref={scannerInputRef} className="search-input full scanner-input" autoFocus aria-label="Scan or search product" placeholder="Scan barcode or type a product name…" value={search} onChange={(event) => { setSearch(event.target.value); setPosProductLimit(120); setScanFeedback('') }} onKeyDown={handleProductScan} />
                {search && <button className="pos-search-clear" type="button" onClick={() => { setSearch(''); setPosProductLimit(120); setScanFeedback(''); scannerInputRef.current?.focus() }} aria-label="Clear product search">Clear</button>}
              </div>
              <p className={scanFeedback ? 'scan-feedback has-feedback' : 'scan-feedback'} role="status">{scanFeedback || `Scanner ready · ${visibleProducts.length.toLocaleString()} product${visibleProducts.length === 1 ? '' : 's'} available`}</p>
              <div className="pos-filter-group" aria-label="Filter products by department">
                <span>Departments</span><div className="pos-category-list">
                  {posDepartments.map((department) => <button key={department} type="button" className={selectedPosDepartment === department ? 'category-chip selected' : 'category-chip'} aria-pressed={selectedPosDepartment === department} onClick={() => { setSelectedPosDepartment(department); setSelectedPosCategory('All'); setPosProductLimit(120) }}>{department === 'All' ? 'All departments' : department}</button>)}
                </div>
              </div>
              <div className="pos-filter-group" aria-label="Filter products by category">
                <span>Categories</span><div className="pos-category-list">
                  {posCategories.map((category) => <button key={category} type="button" className={selectedPosCategory === category ? 'category-chip selected' : 'category-chip'} aria-pressed={selectedPosCategory === category} onClick={() => { setSelectedPosCategory(category); setSelectedPosDepartment('All'); setPosProductLimit(120) }}>{category === 'All' ? 'All categories' : category}</button>)}
                </div>
              </div>
              <div className="pos-product-grid-heading"><strong>Products</strong><span>{visibleProducts.length.toLocaleString()} found</span></div>
              <div className="product-grid">
                <button type="button" className="product-tile pos-scan-tile" onClick={() => { setSearch(''); setPosProductLimit(120); setScanFeedback(''); scannerInputRef.current?.focus() }} aria-label="Focus barcode scanner">
                  <span className="pos-scan-graphic"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M7 12V8h8M33 8h8v8M41 32v8h-8M15 40H7v-8M13 18v12m4-12v12m4-12v12m4-12v12m4-12v12m4-12v12" /></svg></span>
                  <span className="pos-scan-copy"><strong>Scan item barcode</strong><small>Scanner ready · press F2</small></span>
                </button>
                {displayedProductGroups.map(renderPosProductGroup)}
                {groupedPosProducts.length === 0 && <div className="pos-no-products"><span aria-hidden="true">⌕</span><strong>No products found</strong><small>Try another name, barcode or category filter.</small></div>}
                {displayedProductGroups.length < groupedPosProducts.length && <button type="button" className="pos-load-more" onClick={() => setPosProductLimit((current) => current + 120)}>Show more products <span>{displayedProductGroups.length} of {groupedPosProducts.length.toLocaleString()} product groups</span></button>}
              </div>
            </section>
            <aside className="panel cart-panel">
              {receipt ? (
                <div className="receipt-print">
                  <div className="receipt-brand"><div className="brand-mark">A</div><h2>ABBAH SHOP</h2><p>RETAIL MANAGEMENT · {formatPaymentMethod(receipt.paymentMethod)} sale receipt</p></div>
                  <p className="receipt-number">{receipt.receiptNumber}</p><p className="muted">{formatDate(receipt.createdAt)}</p>
                  {receipt.customerName && <p className="muted">Customer: {receipt.customerName}{receipt.customerPhone ? ` · ${receipt.customerPhone}` : ''}</p>}
                  {receipt.receiptNote && <p className="receipt-note">{receipt.receiptNote}</p>}
                  <div className="receipt-lines">{receipt.items.map((item) => <div className="receipt-line" key={`${item.productId}:${item.unit || 'base'}`}><span>{item.productName} × {formatQuantity(item.unitQuantity ?? item.quantity)} {item.unitName || item.unit || ''}</span><strong>{formatMoney(item.totalCents)}</strong></div>)}</div>
                  {(receipt.discountCents || 0) > 0 && <div className="receipt-line"><span>Transaction discount</span><strong>-{formatMoney(receipt.discountCents || 0)}</strong></div>}
                  <div className="receipt-total"><span>Total paid · {formatPaymentMethod(receipt.paymentMethod)}</span><strong>{formatMoney(receipt.totalCents)}</strong></div>
                  {receipt.amountPaidCents !== undefined && <div className="receipt-line"><span>Amount paid</span><strong>{formatMoney(receipt.amountPaidCents)}</strong></div>}
                  {receipt.balanceCents !== undefined && receipt.balanceCents > 0 && <div className="receipt-line"><span>Outstanding balance</span><strong>{formatMoney(receipt.balanceCents)}</strong></div>}
                  {receipt.dueDate && <div className="receipt-line"><span>Credit due date</span><strong>{receipt.dueDate}</strong></div>}
                  {receipt.paymentStatus && <div className="receipt-line"><span>Payment status</span><strong>{receipt.paymentStatus.replace('_', ' ').toUpperCase()}</strong></div>}
                  {receipt.cashReceivedCents !== undefined && <div className="receipt-line"><span>Cash received</span><strong>{formatMoney(receipt.cashReceivedCents)}</strong></div>}
                  {receipt.changeCents !== undefined && <div className="receipt-line"><span>Change</span><strong>{formatMoney(receipt.changeCents)}</strong></div>}
                  <p className="receipt-thanks">Thank you for shopping with us.</p>
                  {autoPrintError && <div className="alert error no-print" role="alert">{autoPrintError}</div>}
                  <div className="receipt-actions no-print"><button className="button primary" onClick={() => void printCurrentReceipt()}>Print receipt</button><button className="button ghost" onClick={() => { setReceipt(null); setAutoPrintError(''); window.setTimeout(() => scannerInputRef.current?.focus(), 0) }}>Next sale</button></div>
                </div>
              ) : (
                <>
                  <div className="pos-cart-heading">
                    <div><p className="eyebrow">CURRENT SALE</p><h2>Basket <span className="basket-count">{formatQuantity(cartLines.reduce((count, line) => count + line.quantity, 0))}</span></h2><p className="muted">{cartLines.length} unique item{cartLines.length === 1 ? '' : 's'} · {posConfiguration.terminalId}</p></div>
                    <button className="text-button danger-text" onClick={() => { if (window.confirm('Clear this basket? You will need owner authorization to record the cancellation.')) setCancelTransactionModal(true) }} disabled={!cartLines.length}>Clear basket</button>
                  </div>
                  {cartLines.length === 0 ? <div className="pos-empty-cart"><span className="pos-empty-cart-icon" aria-hidden="true"><svg viewBox="0 0 48 48"><path d="M7 9h5l4.3 21.2a4 4 0 0 0 3.9 3.2h17a4 4 0 0 0 3.9-3.1L44 17H15" /><circle cx="20" cy="40" r="2" /><circle cx="36" cy="40" r="2" /></svg></span><strong>Basket is ready</strong><p>Scan a barcode or add products from the catalogue.</p></div> : <div className="cart-lines">{cartLines.map(({ key, product, quantity, unitCode, conversionFactor, unitPriceCents, override, totalCents }) => <div className="cart-line" key={key}>
                    <div className="cart-line-product">
                      {product.imageUrl ? <img className="cart-product-thumb" src={product.imageUrl} alt="" loading="lazy" /> : <span className="cart-product-thumb fallback" aria-hidden="true">{product.name.slice(0, 1).toUpperCase()}</span>}
                      <div className="cart-line-details"><strong className="cart-item-name">{product.name}</strong><small>{formatMoney(unitPriceCents)} / {product.units.find((unit) => unit.unitCode === unitCode)?.unitName || unitCode}{override ? ' · override pending owner approval' : ''}</small><div className="cart-line-actions"><button className="text-button" onClick={() => openPriceOverride(product)}>{override ? 'Edit price' : 'Price override'}</button>{override && <button className="text-button danger-text" onClick={() => setCartOverrides((current) => { const next = { ...current }; delete next[product.id]; return next })}>Remove override</button>}</div></div>
                    </div>
                    <div className="quantity-control">
                      <button aria-label={`Remove ${product.quantityPrecision === 3 ? '0.1' : 'one'} ${product.units.find((unit) => unit.unitCode === unitCode)?.unitName || unitCode} of ${product.name}`} onClick={() => changeQuantity(product, product.quantityPrecision === 3 ? -0.1 : -1, unitCode)}>−</button>
                      <CartQuantityInput product={product} quantity={quantity} unitCode={unitCode} maxQuantity={Math.max(0, (product.stock - (cartBaseQuantity(product) - quantity * conversionFactor)) / conversionFactor)} onCommit={setCartQuantity} />
                      <button aria-label={`Add ${product.quantityPrecision === 3 ? '0.1' : 'one'} ${product.units.find((unit) => unit.unitCode === unitCode)?.unitName || unitCode} of ${product.name}`} onClick={() => changeQuantity(product, product.quantityPrecision === 3 ? 0.1 : 1, unitCode)}>+</button>
                    </div>
                    <div className="cart-line-total"><strong>{formatMoney(totalCents)}</strong><small>{formatQuantity(quantity * conversionFactor)} {product.stockUnit || product.unit}</small><button className="cart-remove" type="button" aria-label={`Remove ${product.name} ${product.units.find((unit) => unit.unitCode === unitCode)?.unitName || unitCode} line from basket`} onClick={() => changeQuantity(product, -quantity, unitCode)}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6h12M8 6V4h4v2m-7 0 1 11h8l1-11M8 9v5m4-5v5" /></svg></button></div>
                  </div>)}</div>}
                  <div className="cart-options">
                    <label><span>Customer <small>(optional)</small></span><select value={selectedCustomerId} onChange={(event) => setSelectedCustomerId(event.target.value)}><option value="">Walk-in customer</option>{customers.map((customer) => <option key={String(customer.id)} value={String(customer.id)}>{String(customer.name)} · {String(customer.phone || 'No phone')}</option>)}</select></label>
                    <button type="button" className="button ghost pos-new-credit-button" onClick={() => {
                      if (!cashierShift) {
                        setError('Open a cashier shift before starting a credit sale.')
                        setScreen('shifts')
                        return
                      }
                      if (!cartLines.length) {
                        setError('Add products to the basket before starting a credit sale.')
                        return
                      }
                      openPaymentForMode('credit')
                    }}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v14M3 10h14" /></svg> New credit customer</button>
                    <label><span>Transaction discount <small className="muted">(KES)</small></span><input inputMode="decimal" value={transactionDiscount} onChange={(event) => setTransactionDiscount(event.target.value)} placeholder="0.00" /></label>
                    {transactionDiscountCents > 0 && <label>Discount reason<input maxLength={300} value={transactionDiscountReason} onChange={(event) => setTransactionDiscountReason(event.target.value)} placeholder="Promotion, customer offer…" /></label>}
                  </div>
                  <section className="panel pos-financial-summary" aria-label="Sale summary and payment">
                    <div className="pos-financial-breakdown">
                      <div><span>Subtotal</span><strong>{formatMoney(cartSubtotal)}</strong></div>
                      <div><span>Discount</span><strong>{transactionDiscountCents > 0 ? `−${formatMoney(transactionDiscountCents)}` : formatMoney(0)}</strong></div>
                    </div>
                    <div className="pos-total-due"><span>Total to pay</span><strong>{formatMoney(cartTotal)}</strong></div>
                    <div className="pos-financial-actions">
                      <button type="button" className="button secondary pos-park-button" disabled={!cartLines.length || !cashierShift || shiftBusy} onClick={() => void parkCurrentSale()}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4v12m8-12v12" /></svg>Park sale</button>
                      <button type="button" className="button primary checkout-button" disabled={!cartLines.length || submitting || !cashierShift} onClick={openPayment}><svg viewBox="0 0 22 22" aria-hidden="true"><rect x="2.5" y="5" width="17" height="13" rx="2" /><path d="M2.5 9h17M6 14h4" /></svg>COMPLETE PAYMENT<span>{formatMoney(cartTotal)}</span></button>
                    </div>
                    <p className="small muted">{cashierShift ? 'F2 scanner · Ctrl + Enter payment · Stock changes only after confirmation.' : 'Open a cashier shift in Cashier Shifts before checkout.'}</p>
                  </section>
                </>
              )}
            </aside>
          </section>
          </section>
        )}

        {screen === 'catalogue' && user.role === 'owner' && (
          <section className="stack">
            <div className="metric-grid">
              <Metric title="Registered products" value={String(supermarketDashboard?.totalProducts || 0)} />
              <Metric title="Active products" value={String(supermarketDashboard?.activeProducts || 0)} />
              <Metric title="Out of stock" value={String(supermarketDashboard?.outOfStockProducts || 0)} />
              <Metric title="Low stock" value={String(supermarketDashboard?.lowStockProducts || 0)} />
            </div>
            <section className="panel">
              <div className="panel-heading"><div><h2>Product catalogue</h2><p className="muted">Images, barcodes, departments and electronics attributes</p></div><button className="button primary" onClick={() => setScreen('products')}>Add / edit products</button></div>
              {products.length === 0
                ? <EmptyState text="No products yet. Add your first product in Products & stock." />
                : <div className="product-grid catalogue-product-grid">{products.map(renderCatalogueProductCard)}</div>}
            </section>
          </section>
        )}

        {screen === 'departments' && user.role === 'owner' && (
          <section className="stack">
            <section className="panel"><div className="panel-heading"><div><h2>Departments</h2><p className="muted">Add departments and sample categories</p></div><div className="form-actions"><button className="button primary" onClick={() => void saveDepartment()}>Add department</button><button className="button secondary" onClick={() => void saveCategory()}>Add category</button></div></div>
              <div className="table-wrap"><table><thead><tr><th>Department</th><th>Description</th><th>Categories</th><th>Action</th></tr></thead><tbody>{departments.map((department) => <tr key={department.id}><td><strong>{department.name}</strong></td><td>{department.description || '—'}</td><td>{department.categoryCount || 0}</td><td><button className="text-button" onClick={() => void editDepartment(department)}>Edit</button></td></tr>)}</tbody></table></div>
            </section>
            <section className="panel"><div className="panel-heading"><div><h2>Categories &amp; subcategories</h2></div></div>
              <div className="table-wrap"><table><thead><tr><th>Department</th><th>Category</th><th>Description</th><th>Action</th></tr></thead><tbody>{categories.map((category) => <tr key={category.id}><td>{category.departmentName || '—'}</td><td><strong>{category.name}</strong></td><td>{category.description || '—'}</td><td><button className="text-button" onClick={() => void editCategory(category)}>Edit</button></td></tr>)}</tbody></table></div>
            </section>
            <section className="panel">
              <div className="panel-heading"><div><h2>Unit conversions</h2><p className="muted">Define how purchase units convert to selling units.</p></div></div>
              <form className="unit-conversion-form" onSubmit={(event) => void saveUnitConversion(event)}>
                <label>From unit<input required maxLength={30} value={unitConversion.fromUnit} onChange={(event) => setUnitConversion({ ...unitConversion, fromUnit: event.target.value })} /></label>
                <label>To unit<input required maxLength={30} value={unitConversion.toUnit} onChange={(event) => setUnitConversion({ ...unitConversion, toUnit: event.target.value })} /></label>
                <label>Units per source unit<input required type="number" min="0.001" step="0.001" value={unitConversion.factor} onChange={(event) => setUnitConversion({ ...unitConversion, factor: event.target.value })} /></label>
                <button className="button primary" type="submit">Save conversion</button>
              </form>
            </section>
          </section>
        )}

        {screen === 'inventory' && user.role === 'owner' && (
          <section className="stack">
            <div className="metric-grid">
              <Metric title="Inventory at buying cost" value={formatMoney(supermarketDashboard?.inventoryCostCents || 0)} />
              <Metric title="Potential selling value" value={formatMoney(supermarketDashboard?.inventorySellingCents || 0)} />
              <Metric title="Estimated gross profit" value={formatMoney(supermarketDashboard?.estimatedGrossProfitCents || 0)} />
              <Metric title="Low stock" value={String(supermarketDashboard?.lowStockProducts || 0)} />
            </div>
            <section className="panel"><div className="panel-heading"><div><p className="eyebrow">FAST-MOVING MERCHANDISE</p><h2>Small-item dashboard</h2><p className="muted">Actual small-item sales, stock and movement for the selected dates.</p></div><div className="inline-controls"><label>From<input type="date" value={smallItemStartDate} onChange={(event) => setSmallItemStartDate(event.target.value)} /></label><label>To<input type="date" value={smallItemEndDate} onChange={(event) => setSmallItemEndDate(event.target.value)} /></label></div></div>
              <div className="metric-grid">
                <Metric title="Small-item products" value={String(smallItemDashboard?.productCount || 0)} />
                <Metric title="Units in stock" value={String(smallItemDashboard?.unitsInStock || 0)} />
                <Metric title="Units sold" value={String(smallItemDashboard?.unitsSold || 0)} />
                <Metric title="Sales revenue" value={formatMoney(smallItemDashboard?.revenueCents || 0)} />
                <Metric title="Gross profit" value={formatMoney(smallItemDashboard?.grossProfitCents || 0)} />
                <Metric title="Low / out of stock" value={`${smallItemDashboard?.lowStockProducts || 0} / ${smallItemDashboard?.outOfStockProducts || 0}`} />
              </div>
              <div className="split-grid">
                <div><h3>Fastest-selling</h3><div className="table-wrap"><table><thead><tr><th>Product</th><th>Units</th><th>Revenue</th></tr></thead><tbody>{(smallItemDashboard?.fastestSelling || []).map((item) => <tr key={item.id}><td><strong>{item.name}</strong><br /><small>{item.category || 'Other'}</small></td><td>{item.unitsSold}</td><td>{formatMoney(item.revenueCents)}</td></tr>)}</tbody></table></div></div>
                <div><h3>Slowest-moving</h3><div className="table-wrap"><table><thead><tr><th>Product</th><th>Stock</th><th>Units sold</th></tr></thead><tbody>{(smallItemDashboard?.slowestMoving || []).map((item) => <tr key={item.id}><td><strong>{item.name}</strong><br /><small>{item.category || 'Other'}</small></td><td>{item.stock}</td><td>{item.unitsSold}</td></tr>)}</tbody></table></div></div>
              </div>
            </section>
            <section className="panel"><div className="panel-heading"><div><p className="eyebrow">PHYSICAL STOCK COUNT</p><h2>Reconciliation</h2><p className="muted">Enter counts in each product's base stock unit; owner approval posts approved variances to the shared ledger.</p></div><button type="button" className="button primary" onClick={() => void beginSmallItemCount()}>Start small-item count</button></div>
              {Object.keys(stockCountQuantities).length > 0 && <div>
                <label>Count reason / explanation<input required maxLength={500} value={stockCountReason} onChange={(event) => setStockCountReason(event.target.value)} placeholder="Example: Closing-stock count" /></label>
                <div className="table-wrap"><table><thead><tr><th>Product</th><th>Expected units</th><th>Physically counted</th><th>Base stock unit</th></tr></thead><tbody>{products.filter((product) => product.smallItem && product.active).map((product) => <tr key={product.id}><td><strong>{product.name}</strong></td><td>{formatQuantity(product.stock)}</td><td><input type="number" min="0" step={product.quantityPrecision === 3 ? '0.001' : '1'} value={stockCountQuantities[product.id] ?? String(product.stock)} onChange={(event) => setStockCountQuantities((current) => ({ ...current, [product.id]: event.target.value }))} /></td><td>{product.stockUnit || product.unit}</td></tr>)}</tbody></table></div>
                <div className="form-actions"><button type="button" className="button ghost" onClick={() => setStockCountQuantities({})}>Cancel</button><button type="button" className="button primary" disabled={stockCountBusy} onClick={() => void createSmallItemCount()}>{stockCountBusy ? 'Saving...' : 'Create count for approval'}</button></div>
              </div>}
              <div className="table-wrap"><table><thead><tr><th>Count</th><th>Status</th><th>Reason</th><th>Counted by</th><th>Created</th><th>Action</th></tr></thead><tbody>{stockCounts.map((count) => <tr key={count.id}><td><strong>{count.countNumber}</strong></td><td>{count.status.replace('_', ' ')}</td><td>{count.reason}</td><td>{count.countedBy}</td><td>{formatDate(count.createdAt)}</td><td><button type="button" className="text-button" onClick={() => void openStockCount(count.id)}>Review</button></td></tr>)}</tbody></table></div>
              {selectedStockCount && <div className="panel nested-panel"><div className="panel-heading"><div><h3>{selectedStockCount.countNumber}</h3><p className="muted">Status: {selectedStockCount.status.replace('_', ' ')} · {selectedStockCount.reason}</p></div></div>
                <div className="table-wrap"><table><thead><tr><th>Product</th><th>Expected</th><th>Actual</th><th>Variance</th><th>Missing/excess value</th></tr></thead><tbody>{selectedStockCount.items.map((item) => <tr key={item.id}><td>{item.productName}</td><td>{item.expectedQuantity}</td><td>{item.countedQuantity}</td><td>{item.variance > 0 ? '+' : ''}{item.variance}</td><td>{formatMoney(item.varianceValueCents)}</td></tr>)}</tbody></table></div>
                {selectedStockCount.status === 'pending_approval' && <div><label>Approval or rejection explanation<input maxLength={500} value={stockApprovalReason} onChange={(event) => setStockApprovalReason(event.target.value)} placeholder="Owner note required for rejection" /></label><div className="form-actions"><button type="button" className="button ghost" disabled={stockCountBusy} onClick={() => void rejectSelectedStockCount()}>Reject</button><button type="button" className="button primary" disabled={stockCountBusy} onClick={() => void approveSelectedStockCount()}>{stockCountBusy ? 'Posting...' : 'Approve and post variance'}</button></div></div>}
              </div>}
            </section>
            <section className="panel"><div className="panel-heading"><div><h2>Inventory &amp; reorder</h2><p className="muted">Stock counts and reorder thresholds</p></div></div>
              <div className="table-wrap"><table><thead><tr><th>Product</th><th>Location</th><th>Base unit / available</th><th>Equivalent units</th><th>Purchase unit</th><th>Cost per base unit</th><th>Selling prices</th><th>Stock value</th><th>Low-stock alert</th><th>Status</th></tr></thead><tbody>
                {products.map((product) => {
                  const baseUnit = product.stockUnit || product.unit
                  const purchaseUnit = product.units.find((unit) => unit.unitCode === product.purchaseUnit)
                  const sellingPrices = product.units.filter((unit) => unit.isSelling).map((unit) => `${unit.unitName}: ${formatMoney(unit.sellingPriceCents || product.sellingPriceCents)}`).join(' · ')
                  return <tr key={product.id}>
                    <td><strong>{product.name}</strong></td>
                    <td>{product.storageLocation || 'Main store'}</td>
                    <td>{formatQuantity(product.stock)} {baseUnit}</td>
                    <td>{formatStockEquivalent(product)}</td>
                    <td>{purchaseUnit?.unitName || product.purchaseUnit || baseUnit}</td>
                    <td>{formatMoney(product.purchasePriceCents)} / {baseUnit}</td>
                    <td>{sellingPrices || `${formatMoney(product.sellingPriceCents)} / ${product.sellingUnit || baseUnit}`}</td>
                    <td>{formatMoney(product.stock * product.purchasePriceCents)}</td>
                    <td>{formatQuantity(product.minimumStock)} {baseUnit}</td>
                    <td>{product.stock === 0 ? 'Out of stock' : product.stock <= product.minimumStock ? 'Low stock' : 'Available'}</td>
                  </tr>
                })}
              </tbody></table></div>
            </section>
          </section>
        )}

        {screen === 'movements' && user.role === 'owner' && (
          <section className="panel"><div className="panel-heading"><div><h2>Stock movement history</h2><p className="muted">Audit trail for purchases, sales and adjustments</p></div></div>
            <div className="table-wrap"><table><thead><tr><th>Date</th><th>Product</th><th>Type</th><th>Base stock change</th><th>Transaction unit</th><th>Previous</th><th>New</th><th>Reference</th><th>User</th></tr></thead><tbody>
              {movements.map((movement) => {
                const product = products.find((candidate) => candidate.id === movement.productId)
                const baseUnit = product?.stockUnit || product?.unit || ''
                const unitSnapshot = movement.unitName
                  ? `${formatQuantity(movement.unitQuantity || 0)} ${movement.unitName} (×${formatQuantity(movement.conversionFactor || 1)})`
                  : '—'
                return <tr key={movement.id}>
                  <td>{formatDate(movement.createdAt)}</td>
                  <td>{movement.productName}</td>
                  <td>{movement.movementType}</td>
                  <td>{movement.delta > 0 ? '+' : ''}{formatQuantity(movement.delta)} {baseUnit}</td>
                  <td>{unitSnapshot}</td>
                  <td>{formatQuantity(movement.previousQuantity)} {baseUnit}</td>
                  <td>{formatQuantity(movement.newQuantity)} {baseUnit}</td>
                  <td>{movement.referenceNumber || '—'}</td>
                  <td>{movement.userName}</td>
                </tr>
              })}
            </tbody></table></div>
          </section>
        )}

        {screen === 'suppliers' && user.role === 'owner' && (
          <section className="panel"><div className="panel-heading"><div><h2>Suppliers</h2><p className="muted">Supplier records and outstanding balances</p></div><button type="button" className="button primary" onClick={saveSupplier}>Add supplier</button></div>
            {supplierModalOpen && (
              <div className="modal-backdrop">
                <form className="supplier-dialog panel" role="dialog" aria-modal="true" aria-labelledby="supplier-title" onSubmit={(event) => void submitSupplier(event)}>
                  <div className="panel-heading"><div><p className="eyebrow">SUPPLIERS</p><h2 id="supplier-title">Add supplier</h2><p className="muted">Create a supplier account for purchases and outstanding balances.</p></div><button type="button" className="text-button" onClick={() => setSupplierModalOpen(false)}>Close</button></div>
                  <div className="supplier-form-grid">
                    <label>Supplier name<input autoFocus required value={supplierForm.name} onChange={(event) => setSupplierForm({ ...supplierForm, name: event.target.value })} /></label>
                    <label>Phone<input inputMode="tel" value={supplierForm.phone} onChange={(event) => setSupplierForm({ ...supplierForm, phone: event.target.value })} /></label>
                    <label>Email<input type="email" value={supplierForm.email} onChange={(event) => setSupplierForm({ ...supplierForm, email: event.target.value })} /></label>
                    <label>KRA PIN<input value={supplierForm.kraPin} onChange={(event) => setSupplierForm({ ...supplierForm, kraPin: event.target.value })} /></label>
                    <label>Contact person<input value={supplierForm.contactPerson} onChange={(event) => setSupplierForm({ ...supplierForm, contactPerson: event.target.value })} /></label>
                    <label>Payment terms<input value={supplierForm.paymentTerms} onChange={(event) => setSupplierForm({ ...supplierForm, paymentTerms: event.target.value })} placeholder="Example: Net 30" /></label>
                    <label className="wide-field">Physical address<input value={supplierForm.address} onChange={(event) => setSupplierForm({ ...supplierForm, address: event.target.value })} /></label>
                  </div>
                  <div className="form-actions"><button type="button" className="button ghost" onClick={() => setSupplierModalOpen(false)}>Cancel</button><button type="submit" className="button primary">Save supplier</button></div>
                </form>
              </div>
            )}
            <div className="table-wrap"><table><thead><tr><th>Supplier</th><th>Phone</th><th>Email</th><th>KRA PIN</th><th>Contact</th><th>Payment terms</th><th>Outstanding</th></tr></thead><tbody>
              {suppliers.map((supplier) => <tr key={supplier.id}><td><strong>{supplier.name}</strong></td><td>{supplier.phone || '—'}</td><td>{supplier.email || '—'}</td><td>{supplier.kra_pin || '—'}</td><td>{supplier.contact_person || '—'}</td><td>{supplier.payment_terms || '—'}</td><td>{formatMoney(supplier.outstanding_balance_cents)}</td></tr>)}
            </tbody></table></div>
          </section>
        )}

        {screen === 'creditors' && user.role === 'owner' && (
          <section className="stack">
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">PAYABLE ACCOUNTS</p><h2>Creditors</h2><p className="muted">Track non-supplier debts, opening balances, new obligations and partial payments.</p></div><button type="button" className="button primary" onClick={() => void addCreditor()}>Add creditor</button></div>
              <div className="table-wrap"><table><thead><tr><th>Creditor</th><th>Phone</th><th>Email</th><th>Balance owed</th><th>Actions</th></tr></thead><tbody>
                {creditors.map((creditor) => <tr key={creditor.id} className={selectedCreditorId === creditor.id ? 'selected-row' : ''}>
                  <td><button className="text-button" onClick={() => setSelectedCreditorId(creditor.id)}><strong>{creditor.name}</strong></button></td><td>{creditor.phone || '—'}</td><td>{creditor.email || '—'}</td><td><strong>{formatMoney(creditor.balance_cents)}</strong></td>
                  <td><button className="text-button" onClick={() => openCreditorActivity(creditor, 'debt')}>Record debt</button><button className="text-button" disabled={creditor.balance_cents <= 0} onClick={() => openCreditorActivity(creditor, 'payment')}>Record payment</button><button className="text-button" onClick={() => setSelectedCreditorId(creditor.id)}>History</button></td>
                </tr>)}
              </tbody></table></div>
              {creditors.length === 0 && <EmptyState text="No creditor accounts yet. Add a creditor to record a balance owed." />}
              {creditorDialogOpen && <div className="modal-backdrop">
                <form className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="creditor-create-title" onSubmit={(event) => void submitCreditor(event)}>
                  <div className="panel-heading"><div><p className="eyebrow">PAYABLE ACCOUNTS</p><h2 id="creditor-create-title">Add creditor</h2><p className="muted">Enter contact details and any opening balance currently owed.</p></div></div>
                  <label>Creditor name<input autoFocus required maxLength={120} value={creditorForm.name} onChange={(event) => setCreditorForm({ ...creditorForm, name: event.target.value })} /></label>
                  <label>Phone (optional)<input inputMode="tel" maxLength={30} value={creditorForm.phone} onChange={(event) => setCreditorForm({ ...creditorForm, phone: event.target.value })} /></label>
                  <label>Email (optional)<input type="email" maxLength={120} value={creditorForm.email} onChange={(event) => setCreditorForm({ ...creditorForm, email: event.target.value })} /></label>
                  <label>Opening balance owed (KES)<input required inputMode="decimal" value={creditorForm.openingBalance} onChange={(event) => setCreditorForm({ ...creditorForm, openingBalance: event.target.value })} /></label>
                  <label>Opening balance date<input required type="date" max={todayBusinessDate()} value={creditorForm.transactionDate} onChange={(event) => setCreditorForm({ ...creditorForm, transactionDate: event.target.value })} /></label>
                  <label>Notes (optional)<textarea rows={3} maxLength={1000} value={creditorForm.notes} onChange={(event) => setCreditorForm({ ...creditorForm, notes: event.target.value })} /></label>
                  <div className="form-actions"><button type="button" className="button ghost" disabled={savingCreditor} onClick={() => setCreditorDialogOpen(false)}>Cancel</button><button type="submit" className="button primary" disabled={savingCreditor}>{savingCreditor ? 'Saving…' : 'Save creditor'}</button></div>
                </form>
              </div>}
              {creditorActivity && <div className="modal-backdrop">
                <form className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="creditor-activity-title" onSubmit={(event) => void submitCreditorActivity(event)}>
                  <div className="panel-heading"><div><p className="eyebrow">PAYABLE ACCOUNTS</p><h2 id="creditor-activity-title">{creditorActivity.transactionType === 'debt' ? 'Record creditor debt' : 'Record creditor payment'}</h2><p className="muted">{creditorActivity.creditor.name}</p></div></div>
                  <label>Amount (KES)<input autoFocus required inputMode="decimal" value={creditorActivityForm.amount} onChange={(event) => setCreditorActivityForm({ ...creditorActivityForm, amount: event.target.value })} /></label>
                  <label>Transaction date<input required type="date" max={todayBusinessDate()} value={creditorActivityForm.transactionDate} onChange={(event) => setCreditorActivityForm({ ...creditorActivityForm, transactionDate: event.target.value })} /></label>
                  <label>Description or reason<input maxLength={300} value={creditorActivityForm.description} onChange={(event) => setCreditorActivityForm({ ...creditorActivityForm, description: event.target.value })} /></label>
                  {creditorActivity.transactionType === 'payment' && <>
                    <label>Payment method<select value={creditorActivityForm.paymentMethod} onChange={(event) => {
                      const method = event.target.value
                      if (method === 'cash' || method === 'mpesa' || method === 'bank' || method === 'card') setCreditorActivityForm({ ...creditorActivityForm, paymentMethod: method })
                    }}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank transfer</option><option value="card">Card</option></select></label>
                    <label>Reference (optional)<input maxLength={100} value={creditorActivityForm.reference} onChange={(event) => setCreditorActivityForm({ ...creditorActivityForm, reference: event.target.value })} /></label>
                  </>}
                  <div className="form-actions"><button type="button" className="button ghost" disabled={savingCreditorActivity} onClick={() => setCreditorActivity(null)}>Cancel</button><button type="submit" className="button primary" disabled={savingCreditorActivity}>{savingCreditorActivity ? 'Saving…' : 'Save entry'}</button></div>
                </form>
              </div>}
            </section>
            {selectedCreditorId && (
              <section className="panel">
                <div className="panel-heading"><div><h2>{creditors.find((creditor) => creditor.id === selectedCreditorId)?.name || 'Creditor ledger'}</h2><p className="muted">Debt and payment history</p></div><button className="button secondary" onClick={() => setSelectedCreditorId('')}>Close</button></div>
                <div className="table-wrap"><table><thead><tr><th>Date</th><th>Entry</th><th>Description</th><th>Method / reference</th><th>Amount</th><th>Recorded by</th></tr></thead><tbody>
                  {creditorTransactions.map((transaction) => <tr key={String(transaction.id)}>
                    <td>{String(transaction.transaction_date || '—')}<small>{formatDate(String(transaction.created_at))}</small></td><td>{String(transaction.transaction_type).toUpperCase()}</td><td>{String(transaction.description || '—')}</td><td>{transaction.payment_method ? `${formatPaymentMethod(String(transaction.payment_method))} · ${String(transaction.reference || '—')}` : '—'}</td><td>{formatMoney(Number(transaction.amount_cents || 0))}</td><td>{String(transaction.recorded_by_name || '—')}</td>
                  </tr>)}
                </tbody></table></div>
                {creditorTransactions.length === 0 && <EmptyState text="No entries for this creditor yet." />}
              </section>
            )}
          </section>
        )}

        {screen === 'procurement' && purchaseWorkflow && (
          <section className="stack procurement-workspace" aria-label="Procurement and accounts payable">
            <section className="panel procurement-intro">
              <p className="eyebrow">REQUEST · ORDER · RECEIVE · PAY</p>
              <h2>Procurement workflow</h2>
              <p className="muted">Each stage is handled by its assigned staff role. Stock changes only when the warehouse confirms a delivery against an open purchase order.</p>
            </section>

            {(user.role === 'owner' || user.role === 'inventory_requester') && (
              <section className="panel">
                <div className="panel-heading"><div><p className="eyebrow">INVENTORY DEPARTMENT</p><h2>Raise a purchase request</h2><p className="muted">Choose a live catalogue product and the quantity needed in its purchase unit.</p></div></div>
                <form className="procurement-form" onSubmit={(event) => void submitPurchaseRequest(event)}>
                  <label>Department<input required maxLength={80} value={purchaseRequestForm.department} onChange={(event) => setPurchaseRequestForm({ ...purchaseRequestForm, department: event.target.value })} /></label>
                  <label>Product<select required value={purchaseRequestForm.productId} onChange={(event) => {
                    const product = purchaseWorkflow.products.find((candidate) => candidate.id === event.target.value)
                    setPurchaseRequestForm({ ...purchaseRequestForm, productId: event.target.value, unit: product?.purchaseUnit || product?.units.find((unit) => unit.isPurchase)?.unitCode || product?.stockUnit || product?.unit || '', quantity: '1' })
                  }}><option value="">Select a product</option>{purchaseWorkflow.products.map((product) => <option key={product.id} value={product.id}>{product.name} · stock {formatQuantity(product.stock)} {product.stockUnit || product.unit}</option>)}</select></label>
                  {purchaseRequestForm.productId && <label>Purchase unit<select required value={purchaseRequestForm.unit} onChange={(event) => setPurchaseRequestForm({ ...purchaseRequestForm, unit: event.target.value })}>
                    {(purchaseWorkflow.products.find((product) => product.id === purchaseRequestForm.productId)?.units || []).filter((unit) => unit.isPurchase).map((unit) => <option key={unit.unitCode} value={unit.unitCode}>{unit.unitName} ({formatQuantity(unit.conversionToBase)} {purchaseWorkflow.products.find((product) => product.id === purchaseRequestForm.productId)?.stockUnit || 'base units'})</option>)}
                  </select></label>}
                  <label>Quantity requested<input required type="number" min="0.001" step="any" value={purchaseRequestForm.quantity} onChange={(event) => setPurchaseRequestForm({ ...purchaseRequestForm, quantity: event.target.value })} /></label>
                  <label>Notes<input maxLength={1000} value={purchaseRequestForm.notes} onChange={(event) => setPurchaseRequestForm({ ...purchaseRequestForm, notes: event.target.value })} placeholder="Reason or urgency" /></label>
                  <button className="button primary" type="submit">Submit purchase request</button>
                </form>
                <div className="table-wrap procurement-list"><table><thead><tr><th>Request</th><th>Requested by</th><th>Product / quantity</th><th>Status</th><th>Date</th></tr></thead><tbody>
                  {purchaseWorkflow.requests.map((request) => <tr key={request.id}><td><strong>{request.request_number}</strong></td><td>{request.requesterName}</td><td>{request.items.map((item) => `${item.product_name} · ${formatQuantity(item.quantity)} ${item.unit}`).join(', ')}</td><td><span className={`receipt-status ${request.status === 'pending' ? 'pending' : request.status === 'ordered' ? 'successful' : 'voided'}`}>{request.status}</span></td><td>{formatDate(request.created_at)}</td></tr>)}
                </tbody></table></div>
                {purchaseWorkflow.requests.length === 0 && <EmptyState text="No purchase requests have been raised." />}
              </section>
            )}

            {(user.role === 'owner' || user.role === 'purchasing_manager') && (
              <section className="panel">
                <div className="panel-heading"><div><p className="eyebrow">PURCHASING</p><h2>Review requests and create orders</h2><p className="muted">Select the supplier and agree the cost before issuing a purchase order.</p></div></div>
                {purchaseWorkflow.requests.filter((request) => request.status === 'pending').map((request) => (
                  <article className="procurement-card" key={request.id}>
                    <div className="procurement-card-heading"><div><strong>{request.request_number}</strong><p className="muted">{request.department} · requested by {request.requesterName}</p></div><span className="receipt-status pending">Pending</span></div>
                    <div className="table-wrap"><table><thead><tr><th>Product</th><th>Quantity</th><th>Available stock</th></tr></thead><tbody>{request.items.map((item) => <tr key={item.id}><td>{item.product_name}</td><td>{formatQuantity(item.quantity)} {item.unit}</td><td>{formatQuantity(item.stock)} {item.stock_unit}</td></tr>)}</tbody></table></div>
                    {purchaseOrderDraftId === request.id ? (
                      <form className="procurement-form procurement-order-form" onSubmit={(event) => void submitPurchaseOrder(event)}>
                        <label>Supplier<select required value={purchaseOrderSupplierId} onChange={(event) => setPurchaseOrderSupplierId(event.target.value)}><option value="">Select supplier</option>{purchaseWorkflow.suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}</select></label>
                        {request.items.map((item) => <label key={item.product_id}>Unit cost · {item.product_name} (KES)<input required inputMode="decimal" value={purchaseOrderUnitCosts[item.product_id] || ''} onChange={(event) => setPurchaseOrderUnitCosts({ ...purchaseOrderUnitCosts, [item.product_id]: event.target.value })} placeholder="0.00" /></label>)}
                        <label>Expected delivery<input type="date" value={purchaseOrderExpectedDate} onChange={(event) => setPurchaseOrderExpectedDate(event.target.value)} /></label>
                        <div className="form-actions"><button className="button secondary" type="button" onClick={() => setPurchaseOrderDraftId('')}>Cancel</button><button className="button primary" type="submit">Create purchase order</button></div>
                      </form>
                    ) : <button className="button primary" type="button" disabled={purchaseWorkflow.suppliers.length === 0} onClick={() => startPurchaseOrder(request.id)}>Select supplier and create PO</button>}
                  </article>
                ))}
                {purchaseWorkflow.requests.every((request) => request.status !== 'pending') && <EmptyState text="There are no pending purchase requests." />}
                <div className="procurement-order-list">
                  <h3>Purchase orders</h3>
                  {purchaseWorkflow.orders.map((order) => <article className="procurement-card compact" key={order.id}>
                    <div className="procurement-card-heading"><div><strong>{order.order_number}</strong><p className="muted">{order.supplierName} · {order.requestNumber || 'legacy order'}</p></div><span className={`receipt-status ${order.status === 'received' ? 'successful' : order.status === 'cancelled' ? 'voided' : 'pending'}`}>{order.status}</span></div>
                    <p className="small muted">{order.items.map((item) => `${item.productName}: ${formatQuantity(item.quantity)} ${item.unit} at ${formatMoney(item.unitCostCents)} per unit`).join(' · ')}</p>
                  </article>)}
                  {purchaseWorkflow.orders.length === 0 && <EmptyState text="No purchase orders have been issued." />}
                </div>
              </section>
            )}

            {(user.role === 'owner' || user.role === 'warehouse_officer') && (
              <section className="panel">
                <div className="panel-heading"><div><p className="eyebrow">WAREHOUSE</p><h2>Confirm delivered quantities</h2><p className="muted">Enter only the quantities physically counted. Partial deliveries are supported; unreceived stock is not added.</p></div></div>
                {purchaseWorkflow.orders.filter((order) => ['submitted', 'partial'].includes(order.status)).map((order) => (
                  <article className="procurement-card" key={order.id}>
                    <div className="procurement-card-heading"><div><strong>{order.order_number}</strong><p className="muted">{order.supplierName} · expected {order.expected_delivery_date || 'date not specified'}</p></div><span className="receipt-status pending">{order.status}</span></div>
                    {receivingOrderId === order.id ? (
                      <form className="procurement-form" onSubmit={(event) => void submitGoodsReceipt(event)}>
                        {order.items.map((item) => <label key={item.id}>{item.productName} · remaining {formatQuantity(item.quantity - item.receivedQuantity)} {item.unit}<input type="number" min="0" max={item.quantity - item.receivedQuantity} step="any" value={receiptQuantity[item.id] || ''} onChange={(event) => setReceiptQuantity({ ...receiptQuantity, [item.id]: event.target.value })} placeholder="Quantity physically received" /></label>)}
                        <label>Delivery note / GRN reference<input maxLength={100} value={receiptDeliveryNote} onChange={(event) => setReceiptDeliveryNote(event.target.value)} /></label>
                        <div className="form-actions"><button className="button secondary" type="button" onClick={() => setReceivingOrderId('')}>Cancel</button><button className="button primary" type="submit">Confirm goods received</button></div>
                      </form>
                    ) : <>
                      <div className="table-wrap"><table><thead><tr><th>Product</th><th>Ordered</th><th>Received</th><th>Remaining</th></tr></thead><tbody>{order.items.map((item) => <tr key={item.id}><td>{item.productName}</td><td>{formatQuantity(item.quantity)} {item.unit}</td><td>{formatQuantity(item.receivedQuantity)}</td><td>{formatQuantity(item.quantity - item.receivedQuantity)}</td></tr>)}</tbody></table></div>
                      <button className="button primary" type="button" onClick={() => { setReceivingOrderId(order.id); setReceiptQuantity(Object.fromEntries(order.items.map((item) => [item.id, '']))) }}>Record delivery</button>
                    </>}
                  </article>
                ))}
                {purchaseWorkflow.orders.filter((order) => ['submitted', 'partial'].includes(order.status)).length === 0 && <EmptyState text="There are no open purchase orders awaiting delivery." />}
              </section>
            )}

            {(user.role === 'owner' || user.role === 'accounts_payable') && (
              <section className="panel">
                <div className="panel-heading"><div><p className="eyebrow">ACCOUNTS PAYABLE</p><h2>Supplier invoices and balances</h2><p className="muted">Record invoices after all goods on the order have been received, then allocate full or partial payments.</p></div></div>
                {purchaseWorkflow.invoiceOrders.map((order) => (
                  <article className="procurement-card" key={order.id}>
                    <div className="procurement-card-heading"><div><strong>{order.order_number}</strong><p className="muted">{order.supplierName} · goods received</p></div><span>{formatMoney(order.total_cents)}</span></div>
                    {invoiceOrderId === order.id ? (
                      <form className="procurement-form" onSubmit={(event) => void submitSupplierInvoice(event)}>
                        <label>Supplier invoice number<input required maxLength={100} value={supplierInvoiceForm.invoiceNumber} onChange={(event) => setSupplierInvoiceForm({ ...supplierInvoiceForm, invoiceNumber: event.target.value })} /></label>
                        <label>Invoice date<input required type="date" value={supplierInvoiceForm.invoiceDate} onChange={(event) => setSupplierInvoiceForm({ ...supplierInvoiceForm, invoiceDate: event.target.value })} /></label>
                        <label>Due date<input type="date" value={supplierInvoiceForm.dueDate} onChange={(event) => setSupplierInvoiceForm({ ...supplierInvoiceForm, dueDate: event.target.value })} /></label>
                        <label>Invoice total (KES)<input required inputMode="decimal" value={supplierInvoiceForm.amount} onChange={(event) => setSupplierInvoiceForm({ ...supplierInvoiceForm, amount: event.target.value })} placeholder="0.00" /></label>
                        <label>Notes<input maxLength={1000} value={supplierInvoiceForm.notes} onChange={(event) => setSupplierInvoiceForm({ ...supplierInvoiceForm, notes: event.target.value })} /></label>
                        <div className="form-actions"><button className="button secondary" type="button" onClick={() => setInvoiceOrderId('')}>Cancel</button><button className="button primary" type="submit">Record supplier invoice</button></div>
                      </form>
                    ) : <button className="button primary" type="button" onClick={() => { setInvoiceOrderId(order.id); setSupplierInvoiceForm((current) => ({ ...current, amount: (order.total_cents / 100).toFixed(2) })) }}>Record invoice</button>}
                  </article>
                ))}
                {purchaseWorkflow.invoices.map((invoice) => (
                  <article className="procurement-card compact" key={invoice.id}>
                    <div className="procurement-card-heading"><div><strong>{invoice.invoice_number}</strong><p className="muted">{invoice.supplierName} · {invoice.orderNumber} · due {invoice.due_date || 'date not set'}</p></div><span className={`receipt-status ${invoice.status === 'paid' ? 'successful' : 'pending'}`}>{invoice.status}</span></div>
                    <div className="ap-invoice-summary"><span>Invoice total <strong>{formatMoney(invoice.amount_cents)}</strong></span><span>Paid <strong>{formatMoney(invoice.paid_cents)}</strong></span><span>Outstanding <strong>{formatMoney(invoice.balanceCents)}</strong></span></div>
                    {invoice.balanceCents > 0 && (supplierPaymentInvoiceId === invoice.id ? (
                      <form className="procurement-form ap-payment-form" onSubmit={(event) => void submitSupplierInvoicePayment(event)}>
                        <label>Payment amount (KES)<input required inputMode="decimal" value={supplierPaymentForm.amount} onChange={(event) => setSupplierPaymentForm({ ...supplierPaymentForm, amount: event.target.value })} placeholder="0.00" /></label>
                        <label>Payment method<select value={supplierPaymentForm.paymentMethod} onChange={(event) => { if (isPaymentMethod(event.target.value)) setSupplierPaymentForm({ ...supplierPaymentForm, paymentMethod: event.target.value }) }}><option value="bank">Bank transfer</option><option value="mpesa">M-Pesa</option><option value="cash">Cash</option><option value="card">Card</option></select></label>
                        <label>Payment reference<input maxLength={100} value={supplierPaymentForm.reference} onChange={(event) => setSupplierPaymentForm({ ...supplierPaymentForm, reference: event.target.value })} /></label>
                        <div className="form-actions"><button className="button secondary" type="button" onClick={() => setSupplierPaymentInvoiceId('')}>Cancel</button><button className="button primary" type="submit">Record payment</button></div>
                      </form>
                    ) : <button className="button secondary" type="button" onClick={() => { setSupplierPaymentInvoiceId(invoice.id); setSupplierPaymentForm((current) => ({ ...current, amount: (invoice.balanceCents / 100).toFixed(2) })) }}>Record payment</button>)}
                  </article>
                ))}
                {purchaseWorkflow.invoiceOrders.length === 0 && purchaseWorkflow.invoices.length === 0 && <EmptyState text="There are no received purchase orders waiting for invoices." />}
              </section>
            )}
          </section>
        )}

        {screen === 'purchases' && user.role === 'owner' && (
          <section className="panel"><div className="panel-heading"><div><h2>Purchases</h2><p className="muted">Supplier invoices and outstanding balances</p></div><button className="button primary" onClick={() => setScreen('receiving')}>Record goods</button></div>
            <div className="table-wrap"><table><thead><tr><th>Reference</th><th>Supplier</th><th>Invoice</th><th>Date</th><th>Total</th><th>Paid</th><th>Status</th></tr></thead><tbody>
              {purchases.map((purchase) => <tr key={String(purchase.id)}><td>{String(purchase.purchase_reference)}</td><td>{String(purchase.supplierName)}</td><td>{String(purchase.invoice_number)}</td><td>{formatDate(String(purchase.purchase_date))}</td><td>{formatMoney(Number(purchase.total_cents))}</td><td>{formatMoney(Number(purchase.paid_cents))}</td><td>{String(purchase.status)}</td></tr>)}
            </tbody></table></div>
          </section>
        )}

        {screen === 'receiving' && user.role === 'owner' && (
          <section className="panel receiving-panel"><div className="panel-heading"><div><h2>Goods receiving</h2><p className="muted">Import supplier delivery notes in CSV or Excel, review every line and receive stock once per purchase reference.</p></div><button className="button secondary" type="button" onClick={() => void selectSupplierInvoice()}>Import supplier invoice CSV / Excel</button></div>
            <div className="alert info">Match rows by barcode or SKU. Unmatched invoice rows become new products only after you enter a verified selling price. Supplier formats vary; use columns for barcode/SKU, product name, quantity, unit cost, selling price (for new items), category, batch and expiry.</div>
            {receivingLines.length > 0 && <div className="table-wrap"><table><thead><tr><th>Product / match</th><th>Barcode / SKU</th><th>Qty received</th><th>Buying cost</th><th>Selling price for new item</th><th>Tax code / rate</th><th>Review</th></tr></thead><tbody>
              {receivingLines.map((line, index) => <tr key={`${line.productId || line.sku || line.barcode || line.productName}-${index}`}>
                <td><strong>{line.productName || 'Unnamed invoice item'}</strong><small>{line.productId ? 'Matched to existing product' : 'Will create a new product'}</small>{!line.productId && <><input aria-label={`New product name for invoice line ${index + 1}`} value={line.productName} onChange={(event) => updateReceivingLine(index, { productName: event.target.value })} placeholder="Confirm product name" /><input aria-label={`Category for ${line.productName}`} value={line.category} onChange={(event) => updateReceivingLine(index, { category: event.target.value })} placeholder="Category (or department)" /><input aria-label={`Department for ${line.productName}`} value={line.department} onChange={(event) => updateReceivingLine(index, { department: event.target.value })} placeholder="Department (or category)" /></>}</td>
                <td>{line.barcode || line.sku || 'No code'}</td><td>{line.quantity}</td><td>{formatMoney(line.buyingPriceCents)}</td>
                <td>{line.productId ? '—' : <input aria-label={`Selling price for ${line.productName}`} inputMode="decimal" placeholder="KES" value={line.sellingPriceCents === null ? '' : (line.sellingPriceCents / 100).toFixed(2)} onChange={(event) => updateReceivingLine(index, { sellingPriceCents: event.target.value ? moneyToCents(event.target.value) : null })} />}</td>
                <td>{line.productId ? '—' : <><input aria-label={`Tax code for ${line.productName}`} value={line.taxCategory} onChange={(event) => updateReceivingLine(index, { taxCategory: event.target.value })} placeholder="Tax/eTIMS code" /><input aria-label={`VAT rate for ${line.productName}`} type="number" min="0" max="100" step="0.01" value={line.vatRateBasisPoints / 100} onChange={(event) => updateReceivingLine(index, { vatRateBasisPoints: Math.round(Number(event.target.value || 0) * 100) })} placeholder="VAT %" /></>}</td>
                <td>{line.errors.length ? <span className="stock-warning">{line.errors.join('; ')}</span> : 'Ready'}</td>
              </tr>)}
            </tbody></table></div>}
            <form className="product-form" onSubmit={submitGoodsReceiving}>
              <label>Supplier<select value={receivingSupplier} onChange={(event) => setReceivingSupplier(event.target.value)} required><option value="">Select supplier</option>{suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}</select></label>
              <label>Invoice number<input required value={receivingInvoice} onChange={(event) => setReceivingInvoice(event.target.value)} /></label>
              <label>Purchase reference<input required value={receivingReference} onChange={(event) => setReceivingReference(event.target.value)} placeholder="PO / GRN reference" /></label>
              <label>Amount paid (KES)<input required inputMode="decimal" placeholder="0.00" value={receivingPaid} onChange={(event) => setReceivingPaid(event.target.value)} /></label>
              <details className="wide-field"><summary>Manual purchase items (advanced)</summary><label>JSON line items<textarea rows={6} value={receivingItems} onChange={(event) => { setReceivingItems(event.target.value); setReceivingLines([]) }} placeholder={'[{\"productId\":\"...\",\"quantity\":12,\"buyingPriceCents\":8500,\"batchNumber\":\"LOT-1\",\"expiryDate\":\"2027-01-31\"}]'} /></label></details>
              <div className="form-actions"><button className="button primary" type="submit">Receive goods</button></div>
            </form>
          </section>
        )}

        {screen === 'expiry' && user.role === 'owner' && (
          <section className="stack">
            <div className="metric-grid">
              <Metric title="Expired stock batches" value={String(activeBatches.filter((batch) => batch.expiryStatus === 'expired').length)} />
              <Metric title="Expiring within 7 days" value={String(activeBatches.filter((batch) => batch.expiryStatus === '7_days').length)} />
              <Metric title="Expiring in 8–30 days" value={String(activeBatches.filter((batch) => batch.expiryStatus === '30_days').length)} />
              <Metric title="Expiring in 31–60 days" value={String(activeBatches.filter((batch) => batch.expiryStatus === '60_days').length)} />
            </div>
            <section className="panel"><div className="panel-heading"><div><p className="eyebrow">FEFO STOCK CONTROL</p><h2>Batch &amp; expiry management</h2><p className="muted">Review remaining batch quantities, prioritize earliest expiry, and write off confirmed expired stock with an audit reason.</p></div></div>
              <div className="expiry-tools">
                <input className="search-input" aria-label="Search expiring batches" placeholder="Search product, batch or supplier" value={expirySearch} onChange={(event) => setExpirySearch(event.target.value)} />
                <label>Status<select value={expiryFilter} onChange={(event) => setExpiryFilter(event.target.value as typeof expiryFilter)}><option value="All">All with stock</option><option value="expired">Expired</option><option value="7_days">Within 7 days</option><option value="30_days">8–30 days</option><option value="60_days">31–60 days</option><option value="valid">Not due yet</option><option value="not_applicable">No expiry date</option></select></label>
              </div>
              {filteredExpiryBatches.length === 0 ? <EmptyState text={activeBatches.length ? 'No batches match this search and status.' : 'No batches with remaining stock are being tracked.'} /> : (
                <div className="table-wrap"><table><thead><tr><th>Product</th><th>Batch</th><th>Expiry</th><th>Quantity</th><th>Cost value</th><th>Supplier</th><th>Status</th><th>Action</th></tr></thead><tbody>
                  {filteredExpiryBatches.map((batch) => <tr key={batch.id}>
                    <td><strong>{batch.productName}</strong></td><td>{batch.batchNumber}</td><td>{batch.expiryDate || 'Not applicable'}</td><td>{formatQuantity(batch.quantity)}</td><td>{formatMoney(batch.buyingPriceCents * batch.quantity)}</td><td>{batch.supplierName || '—'}</td>
                    <td><span className={`expiry-status-pill ${batch.expiryStatus}`}>{batch.expiryStatus === 'expired' ? 'Expired' : batch.expiryStatus === '7_days' ? 'Within 7 days' : batch.expiryStatus === '30_days' ? '8–30 days' : batch.expiryStatus === '60_days' ? '31–60 days' : batch.expiryStatus === 'valid' ? 'Not due' : 'No expiry date'}</span></td>
                    <td>{batch.expiryStatus === 'expired' ? <button type="button" className="text-button danger-text" disabled={(batch.productStock ?? batch.quantity) < batch.quantity} title={(batch.productStock ?? batch.quantity) < batch.quantity ? 'Reconcile batch and product stock first' : 'Write off confirmed expired stock'} onClick={() => { setWriteOffBatchId(batch.id); setWriteOffReason('') }}>Write off</button> : '—'}</td>
                  </tr>)}
                </tbody></table></div>
              )}
              {writeOffBatchId && <form className="stock-adjust-form expiry-writeoff-form" onSubmit={(event) => void submitExpiredBatchWriteOff(event)}>
                <h3>Write off expired batch · {batches.find((batch) => batch.id === writeOffBatchId)?.productName || 'Selected batch'}</h3>
                <p className="muted">This will remove the batch quantity from product stock and record the reason in the stock movement audit trail.</p>
                <label>Reason for write-off<input required maxLength={300} value={writeOffReason} onChange={(event) => setWriteOffReason(event.target.value)} placeholder="Expired, confirmed by physical stock check" /></label>
                <div className="form-actions"><button type="button" className="button ghost" disabled={savingBatchWriteOff} onClick={() => setWriteOffBatchId('')}>Cancel</button><button type="submit" className="button primary" disabled={savingBatchWriteOff}>{savingBatchWriteOff ? 'Writing off…' : 'Confirm write-off'}</button></div>
              </form>}
            </section>
          </section>
        )}

        {screen === 'import' && user.role === 'owner' && (
          <section className="stack">
            <section className="panel"><div className="panel-heading"><div><h2>Bulk product import</h2><p className="muted">CSV and Excel XLS/XLSX imports; opening stock is recorded in the stock-movement audit trail</p></div><div className="form-actions"><button className="button secondary" onClick={() => void downloadImportTemplate()}>Download CSV template</button><button className="button primary" onClick={() => void selectImportFile()}>Choose CSV / Excel</button></div></div>
              <div className="alert info">Required: item name, buying price, selling price. Recommended: barcode, category or department, opening stock count, tax category/code and VAT rate. Prices may be entered in KES (e.g. 85.50); legacy templates using integer cents remain supported. Format barcode cells as text in Excel to preserve leading zeroes. A scanner can fill a focused barcode field; the app does not supply an unverified global barcode database.</div>
              {importPreview.length === 0 ? <EmptyState text="No import file previewed." /> : (
                <div className="table-wrap"><table><thead><tr><th>Row</th><th>Product / barcode</th><th>Department / category</th><th>Buying / selling</th><th>Opening stock</th><th>Tax code / rate</th><th>Errors</th><th>Warnings</th></tr></thead><tbody>{importPreview.map((row) => {
                  const purchaseCents = Number(row.record.purchasePriceCents)
                  const sellingCents = Number(row.record.sellingPriceCents)
                  return <tr key={row.row}>
                    <td>{row.row}</td>
                    <td><strong>{String(row.record.name || '—')}</strong><small>{String(row.record.barcode || row.record.sku || 'No barcode / SKU')}</small></td>
                    <td>{String(row.record.department || '—')} / {String(row.record.category || '—')}</td>
                    <td>{Number.isSafeInteger(purchaseCents) ? formatMoney(purchaseCents) : '—'} / {Number.isSafeInteger(sellingCents) ? formatMoney(sellingCents) : '—'}</td>
                    <td>{String(row.record.stock ?? 0)}</td>
                    <td>{String(row.record.taxCategory || '—')} / {((Number(row.record.vatRateBasisPoints) || 0) / 100).toFixed(2)}%</td>
                    <td>{row.errors.join('; ') || '—'}</td><td>{row.warnings.join('; ') || '—'}</td>
                  </tr>
                })}</tbody></table></div>
              )}
              {importFailures.length > 0 && <div className="table-wrap"><h3>Rows not imported</h3><table><thead><tr><th>Row</th><th>Reason</th></tr></thead><tbody>{importFailures.map((failure) => <tr key={`${failure.row}-${failure.error}`}><td>{failure.row}</td><td>{failure.error}</td></tr>)}</tbody></table></div>}
              {importPreview.length > 0 && <div className="form-actions"><button className="button primary" disabled={importPreview.some((row) => row.errors.length > 0)} onClick={() => void importProducts()}>Import products and opening stock</button></div>}
            </section>
          </section>
        )}

        {screen === 'reports' && user.role === 'owner' && (
          <section className="stack">
            <section className="panel financial-report-panel">
              <div className="panel-heading"><div><p className="eyebrow">FINANCE &amp; OPERATIONS</p><h2>Daily, weekly, monthly and yearly reports</h2><p className="muted">Sales, payment methods, customer credit, expenses, refunds, purchases, supplier/creditor balances and stock movement summaries.</p></div></div>
              <div className="report-period-controls" role="group" aria-label="Report period">
                {(['daily', 'weekly', 'monthly', 'yearly'] as ReportPeriod[]).map((period) => <button key={period} type="button" className={reportPeriod === period ? 'selected' : ''} aria-pressed={reportPeriod === period} onClick={() => { setReportPeriod(period); setReportDates(reportPeriodBounds(period)) }}>{period[0].toUpperCase() + period.slice(1)}</button>)}
              </div>
              <div className="report-date-controls">
                <label>From<input type="date" value={reportDates.startDate} onChange={(event) => setReportDates((current) => ({ ...current, startDate: event.target.value }))} /></label>
                <label>To<input type="date" value={reportDates.endDate} onChange={(event) => setReportDates((current) => ({ ...current, endDate: event.target.value }))} /></label>
                <div className="report-output-actions"><button className="button primary" onClick={() => void downloadFinancialReportPdf()}>Download PDF</button><button className="button secondary" onClick={() => window.print()}>Print report</button></div>
              </div>
              {financialReport && (
                <div className="financial-report-content">
                  <p className="muted">Showing {financialReport.startDate} through {financialReport.endDate}.</p>
                  <div className="metric-grid">
                    <Metric title="Sales" value={formatMoney(Number(financialReport.sales.totalCents || 0))} />
                    <Metric title="Sales transactions" value={String(financialReport.sales.count || 0)} />
                    <Metric title="Paid at checkout" value={formatMoney(Number(financialReport.sales.paidCents || 0))} />
                    <Metric title="Discounts granted" value={formatMoney(Number(financialReport.sales.discountCents || 0))} />
                    <Metric title="Credit remaining on sales" value={formatMoney(Number(financialReport.sales.balanceCents || 0))} />
                    <Metric title="Credit collected" value={formatMoney(Number(financialReport.creditCollections.amountCents || 0))} />
                    <Metric title="Refunds" value={formatMoney(Number(financialReport.refunds.amountCents || 0))} />
                    <Metric title="Stock movements" value={String(financialReport.stockMovements.count || 0)} />
                  </div>
                  <VerticalBarChart title="Sales trend · gross sales before refunds" data={financialReport.salesTrend as Array<{ period: string; count: number; totalCents: number }>} />
                  <section className="report-chart-panel">
                    <div className="report-chart-heading"><div><h3>Payment mix</h3><p className="muted">Completed payments by channel</p></div></div>
                    {(financialReport.paymentsByMethod as Array<Record<string, unknown>>).length === 0 ? <EmptyState text="No payments were recorded for this period." /> : (
                      <div className="report-method-chart">{(financialReport.paymentsByMethod as Array<Record<string, unknown>>).map((row) => {
                        const paymentRows = financialReport.paymentsByMethod as Array<Record<string, unknown>>
                        const maximum = Math.max(...paymentRows.map((paymentRow) => Number(paymentRow.amountCents || 0)), 1)
                        const amount = Number(row.amountCents || 0)
                        return <div className="report-method-row" key={String(row.method)}><span>{formatPaymentMethod(String(row.method))}</span><div className="report-bar-track"><div className="report-bar-fill" style={{ width: `${Math.max(2, amount / maximum * 100)}%` }} /></div><strong>{formatMoney(amount)}</strong></div>
                      })}</div>
                    )}
                  </section>
                  <h3>Payment methods</h3>
                  <div className="table-wrap"><table><thead><tr><th>Method</th><th>Count</th><th>Amount</th></tr></thead><tbody>{(financialReport.paymentsByMethod as Array<Record<string, unknown>>).map((row) => <tr key={String(row.method)}><td>{formatPaymentMethod(String(row.method))}</td><td>{String(row.count)}</td><td>{formatMoney(Number(row.amountCents || 0))}</td></tr>)}</tbody></table></div>
                  <h3>Expenses</h3>
                  <div className="table-wrap"><table><thead><tr><th>Category</th><th>Transactions</th><th>Amount</th></tr></thead><tbody>{(financialReport.expenses as Array<Record<string, unknown>>).map((row) => <tr key={String(row.category)}><td>{String(row.category)}</td><td>{String(row.count)}</td><td>{formatMoney(Number(row.amountCents || 0))}</td></tr>)}</tbody></table></div>
                  <h3>Purchases</h3>
                  <div className="table-wrap"><table><thead><tr><th>Date</th><th>Supplier</th><th>Invoice</th><th>Total</th><th>Paid</th><th>Outstanding</th></tr></thead><tbody>{(financialReport.purchases as Array<Record<string, unknown>>).map((row, index) => <tr key={`${String(row.reference)}-${index}`}><td>{formatDate(String(row.date))}</td><td>{String(row.supplier)}</td><td>{String(row.invoice)}</td><td>{formatMoney(Number(row.totalCents || 0))}</td><td>{formatMoney(Number(row.paidCents || 0))}</td><td>{formatMoney(Number(row.balanceCents || 0))}</td></tr>)}</tbody></table></div>
                  <h3>Outstanding supplier and creditor balances</h3>
                  <div className="report-balance-columns">
                    <div><h4>Suppliers</h4>{(financialReport.supplierBalances as Array<Record<string, unknown>>).map((row) => <p key={String(row.name)}>{String(row.name)} <strong>{formatMoney(Number(row.balanceCents || 0))}</strong></p>)}</div>
                    <div><h4>Other creditors</h4>{(financialReport.creditorBalances as Array<Record<string, unknown>>).map((row) => <p key={String(row.name)}>{String(row.name)} <strong>{formatMoney(Number(row.balanceCents || 0))}</strong></p>)}</div>
                  </div>
                </div>
              )}
            </section>
            <div className="metric-grid"><Metric title="Catalogue" value={String(supermarketDashboard?.totalProducts || 0)} /><Metric title="Stock value" value={formatMoney(supermarketDashboard?.inventoryCostCents || 0)} /><Metric title="Supplier balance" value={formatMoney(supermarketDashboard?.supplierBalancesCents || 0)} /><Metric title="Creditor balance" value={formatMoney(creditors.reduce((sum, creditor) => sum + creditor.balance_cents, 0))} /></div>
            <section className="panel"><div className="panel-heading"><div><h2>Inventory exports</h2><p className="muted">CSV reports for catalogue, stock and purchases</p></div></div>
              <div className="backup-actions">
                <button className="button secondary" onClick={() => downloadCsv('abbah-shop-product-catalogue.csv', products.map((item) => ({ name: item.name, sku: item.sku, barcode: item.barcode, department: item.department, category: item.category, stock: item.stock, buyingCostCents: item.purchasePriceCents, sellingPriceCents: item.sellingPriceCents })))}>Product catalogue CSV</button>
                <button className="button secondary" onClick={() => downloadCsv('abbah-shop-stock-movements.csv', movements.map((item) => ({ date: item.createdAt, product: item.productName, type: item.movementType, change: item.delta, previous: item.previousQuantity, next: item.newQuantity, reference: item.referenceNumber })))}>Stock movements CSV</button>
                <button className="button secondary" onClick={() => downloadCsv('abbah-shop-purchases.csv', purchases)}>Purchases CSV</button>
              </div>
            </section>
          </section>
        )}

        {screen === 'staff' && user.role === 'owner' && (
          <section className="stack">
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">REGISTER ACCESS</p><h2>Create staff account</h2><p className="muted">Assign a cashier, manager, technician, inventory, purchasing, warehouse or accounts-payable role. Each staff member signs in separately.</p></div></div>
              <form className="product-form" onSubmit={(event) => void addCashier(event)}>
                <label>Staff member name<input required maxLength={120} value={cashierForm.name} onChange={(event) => setCashierForm({ ...cashierForm, name: event.target.value })} /></label>
                <label>Kenyan phone number<input required inputMode="tel" placeholder="254712345678" value={cashierForm.phone} onChange={(event) => setCashierForm({ ...cashierForm, phone: event.target.value })} /></label>
                <label>Temporary password<input required type="password" minLength={8} maxLength={256} autoComplete="new-password" value={cashierForm.password} onChange={(event) => setCashierForm({ ...cashierForm, password: event.target.value })} /><small className="muted">Use at least 8 characters. The staff member signs in with this phone number and password.</small></label>
                <label>Role<select value={cashierForm.jobRole} onChange={(event) => { if (isStaffRole(event.target.value)) setCashierForm({ ...cashierForm, jobRole: event.target.value }) }}>
                  <option value="cashier">Cashier</option>
                  <option value="manager">Manager</option>
                  <option value="technician">Technician</option>
                  <option value="inventory_requester">Inventory requester</option>
                  <option value="purchasing_manager">Purchasing manager</option>
                  <option value="warehouse_officer">Warehouse officer</option>
                  <option value="accounts_payable">Accounts payable</option>
                </select></label>
                <div className="form-actions"><button className="button primary" disabled={savingCashier}>{savingCashier ? 'Creating…' : 'Create staff account'}</button></div>
              </form>
            </section>
            <section className="panel">
              <div className="panel-heading"><div><h2>Staff accounts</h2><p className="muted">{staff.length} authorized login account(s). Owners can reset any staff password here.</p></div></div>
              <div className="table-wrap"><table><thead><tr><th>Name</th><th>Phone</th><th>Role</th><th>Account created</th><th>Access</th></tr></thead><tbody>
                {staff.map((member) => <tr key={member.id}><td><strong>{member.name}</strong></td><td>{member.phone}</td><td>{member.role.replace(/_/g, ' ')}</td><td>{formatDate(member.createdAt)}</td><td>{member.role !== 'owner' && <button className="text-button" type="button" onClick={() => { setResettingCashierId(member.id); setCashierResetPassword(''); setError('') }}>Reset password</button>}</td></tr>)}
              </tbody></table></div>
              {resettingCashierId && (
                <form className="cashier-reset-form" onSubmit={(event) => void resetStaffPassword(event)}>
                  <div><strong>Owner-approved password reset</strong><p className="small muted">Set a new password of at least 8 characters. The staff member will be signed out on active sessions.</p></div>
                  <label>New password<input required type="password" autoComplete="new-password" minLength={8} maxLength={256} value={cashierResetPassword} onChange={(event) => setCashierResetPassword(event.target.value)} /></label>
                  <div className="form-actions"><button className="button secondary" type="button" onClick={() => { setResettingCashierId(''); setCashierResetPassword('') }}>Cancel</button><button className="button primary" disabled={savingCashierReset}>{savingCashierReset ? 'Resetting…' : 'Confirm password reset'}</button></div>
                </form>
              )}
            </section>
          </section>
        )}

        {screen === 'shifts' && (
          <section className="stack">
            <section className="panel cashier-shift-panel">
              <div className="panel-heading">
                <div><p className="eyebrow">CASHIER CONTROL</p><h2>{cashierShift ? `Shift open · ${cashierShift.registerId}` : 'No cashier shift is open'}</h2><p className="muted">{cashierShift ? `${user.name} · Opened ${formatDate(cashierShift.openedAt)} · Opening float ${formatMoney(cashierShift.openingBalanceCents)}` : `${user.name} · Open a shift before completing POS sales.`}</p></div>
                <div className="pos-status-group"><span className={`connection-status ${networkOnline ? 'online' : 'offline'}`}>{networkOnline ? 'Network available' : 'Offline-first'}</span><span className="register-status">{posConfiguration.terminalId} · Local POS</span></div>
              </div>
              {user.role === 'owner' && <details className="pos-settings">
                <summary>Terminal and scanner settings</summary>
                <div className="pos-settings-grid">
                  <label>Terminal register<select value={posConfiguration.terminalId} onChange={(event) => setPosConfiguration({ ...posConfiguration, terminalId: event.target.value })}>{registers.map((register) => <option key={register.id} value={register.id}>{register.name}</option>)}</select></label>
                  <label>Scanner suffix<select value={posConfiguration.scannerSuffix} onChange={(event) => setPosConfiguration({ ...posConfiguration, scannerSuffix: event.target.value === 'Tab' ? 'Tab' : 'Enter' })}><option value="Enter">Enter</option><option value="Tab">Tab</option></select></label>
                  <label>Duplicate scan protection (ms)<input type="number" min="0" max="5000" step="100" value={posConfiguration.duplicateScanWindowMs} onChange={(event) => setPosConfiguration({ ...posConfiguration, duplicateScanWindowMs: Number(event.target.value) })} /></label>
                  <button className="button secondary" type="button" onClick={() => void savePosConfiguration()}>Save terminal settings</button>
                </div>
              </details>}
              {user.role !== 'owner' && <p className="small muted">Terminal and scanner configuration is managed by the shop owner.</p>}
              {!cashierShift ? (
                <div className="shift-actions"><label>Opening float (KES)<input inputMode="decimal" value={openingFloat} onChange={(event) => setOpeningFloat(event.target.value)} placeholder="0.00" /></label><button className="button primary" disabled={shiftBusy} onClick={() => void startCashierShift()}>{shiftBusy ? 'Opening…' : 'Open shift'}</button></div>
              ) : (
                <div className="shift-actions"><label>Cash counted at closing (KES)<input inputMode="decimal" value={closingCash} onChange={(event) => setClosingCash(event.target.value)} placeholder="Enter till cash count" /></label><button className="button secondary" disabled={shiftBusy || cartLines.length > 0} onClick={() => void finishCashierShift()}>{shiftBusy ? 'Closing…' : 'Close and reconcile shift'}</button></div>
              )}
              {cashierShift && cartLines.length > 0 && <p className="small muted">Complete or park the current basket in POS before closing the shift.</p>}
              {shiftError && <div className="alert error" role="alert">{shiftError}</div>}
            </section>
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">PARKED TRANSACTIONS</p><h2>Parked sales ({heldTransactions.length})</h2><p className="muted">Resume a parked basket when you’re ready to continue it.</p></div><button className="button secondary" onClick={() => setScreen('pos')}>Open POS</button></div>
              {heldTransactions.length === 0 ? <EmptyState text="There are no parked sales for this register." /> : <div className="held-transactions">
                {heldTransactions.map((held) => {
                  const transactionId = String(held.transaction_id)
                  return <div className="held-transaction" key={String(held.id)}>
                    <span><strong>Parked basket</strong><small>{formatDate(String(held.created_at))}</small></span>
                    <button className="button secondary" disabled={!cashierShift || cartLines.length > 0 || shiftBusy} onClick={() => { setScreen('pos'); void resumeHeldSale(transactionId) }}>Resume in POS</button>
                  </div>
                })}
              </div>}
            </section>
          </section>
        )}

        {screen === 'credit' && (
          <section className="stack">
            <div className="metric-grid">
              <Metric title="Total outstanding" value={formatMoney(Number(creditDashboard?.totalOutstandingCents || 0))} />
              <Metric title="Customers owing" value={String(creditDashboard?.customersOwing || 0)} />
              <Metric title="Collected today" value={formatMoney(Number(creditDashboard?.collectedTodayCents || 0))} />
              <Metric title="Overdue balance" value={formatMoney(Number(creditDashboard?.overdueBalanceCents || 0))} />
            </div>
            <section className="panel">
              <div className="panel-heading"><div><p className="eyebrow">CREDIT MANAGEMENT</p><h2>Outstanding customer accounts</h2><p className="muted">Search by customer name, phone number or membership number.</p></div><button className="button primary" type="button" onClick={() => { setCreditCustomerForm({ name: '', phone: '', address: '' }); setCreditCustomerDialog(true) }}>New customer</button></div>
              <input className="search-input full" value={creditSearch} onChange={(event) => setCreditSearch(event.target.value)} placeholder="Search customer or phone number" />
              <div className="table-wrap"><table><thead><tr><th>Customer</th><th>Phone</th><th>Outstanding</th><th>Transactions</th><th>Last payment</th><th>Action</th></tr></thead><tbody>
                {visibleCreditCustomers.length === 0
                  ? <tr><td colSpan={6} className="muted">{creditSearch.trim() ? 'No matching customers with an outstanding balance.' : 'No customers currently have an outstanding credit balance.'}</td></tr>
                  : visibleCreditCustomers.map((customer) => <tr key={String(customer.id)}>
                  <td><strong>{String(customer.name)}</strong></td>
                  <td>{String(customer.phone || '—')}</td>
                  <td className="right"><strong>{formatMoney(Number(customer.credit_balance_cents || 0))}</strong></td>
                  <td>{String(customer.outstanding_transactions || 0)}</td>
                  <td>{customer.last_payment_date ? formatDate(String(customer.last_payment_date)) : '—'}</td>
                  <td><button className="button secondary" onClick={() => void openCreditProfile(String(customer.id))}>Open profile</button></td>
                </tr>)}
              </tbody></table></div>
              {creditCustomerDialog && <div className="modal-backdrop">
                <form className="payment-dialog panel" role="dialog" aria-modal="true" aria-labelledby="credit-customer-title" onSubmit={(event) => void createCreditCustomer(event)}>
                  <div className="panel-heading"><div><p className="eyebrow">CUSTOMER CREDIT</p><h2 id="credit-customer-title">Add a credit customer</h2><p className="muted">A phone number is optional; if supplied, use 254XXXXXXXXX.</p></div></div>
                  <label>Customer name<input autoFocus required maxLength={120} value={creditCustomerForm.name} onChange={(event) => setCreditCustomerForm({ ...creditCustomerForm, name: event.target.value })} /></label>
                  <label>Phone number (optional)<input inputMode="tel" maxLength={24} placeholder="254712345678" value={creditCustomerForm.phone} onChange={(event) => setCreditCustomerForm({ ...creditCustomerForm, phone: event.target.value })} /></label>
                  <label>Address (optional)<input maxLength={300} value={creditCustomerForm.address} onChange={(event) => setCreditCustomerForm({ ...creditCustomerForm, address: event.target.value })} /></label>
                  <div className="form-actions"><button type="button" className="button ghost" disabled={savingCreditCustomer} onClick={() => setCreditCustomerDialog(false)}>Cancel</button><button className="button primary" disabled={savingCreditCustomer}>{savingCreditCustomer ? 'Saving…' : 'Save customer'}</button></div>
                </form>
              </div>}
            </section>
            {creditProfile && (
              <section className="panel">
                <div className="panel-heading"><div><p className="eyebrow">CUSTOMER CREDIT PROFILE</p><h2>{String((creditProfile.customer as any).name)}</h2><p className="muted">{String((creditProfile.customer as any).phone || 'No phone')} · ID {(creditProfile.customer as any).id}</p></div></div>
                <div className="metric-grid">
                  <Metric title="Outstanding" value={formatMoney(Number((creditProfile.customer as any).credit_balance_cents || 0))} />
                  <Metric title="Credit limit" value={formatMoney(Number((creditProfile.customer as any).credit_limit_cents || 0))} />
                  <Metric title="Credit purchases" value={formatMoney(Number(creditProfile.totalPurchasesCents || 0))} />
                  <Metric title="Payments received" value={formatMoney(Number(creditProfile.totalPaymentsCents || 0))} />
                </div>
                <form className="product-form" onSubmit={(event) => void receiveCreditPayment(event)}>
                  <label>Payment amount (KES)<input required disabled={hasActiveMpesaRequest} inputMode="decimal" value={creditPaymentAmount} onChange={(event) => setCreditPaymentAmount(event.target.value)} /></label>
                  <label>Payment date<input required type="date" max={todayBusinessDate()} disabled={hasActiveMpesaRequest} value={creditPaymentDate} onChange={(event) => setCreditPaymentDate(event.target.value)} /></label>
                  <label>Payment method<select disabled={hasActiveMpesaRequest} value={creditPaymentMethod} onChange={(event) => {
                    const method = event.target.value
                    if (method === 'cash' || method === 'mpesa' || method === 'bank' || method === 'card') setCreditPaymentMethod(method)
                  }}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank transfer</option><option value="card">Card</option></select></label>
                  {creditPaymentMethod === 'mpesa' && mpesaConfiguration.configured && <label className="checkbox-field"><input type="checkbox" disabled={hasActiveMpesaRequest} checked={creditPaymentUseStk} onChange={(event) => setCreditPaymentUseStk(event.target.checked)} /> Send an M-Pesa STK prompt</label>}
                  {creditPaymentMethod === 'mpesa' && creditPaymentUseStk
                    ? <label>M-Pesa phone (254XXXXXXXXX)<input required disabled={hasActiveMpesaRequest} inputMode="tel" value={creditPaymentPhone} onChange={(event) => setCreditPaymentPhone(event.target.value)} placeholder="254712345678" /></label>
                    : creditPaymentMethod !== 'cash'
                      ? <label>{creditPaymentMethod === 'mpesa' ? 'M-Pesa reference' : creditPaymentMethod === 'bank' ? 'Bank transaction reference' : 'Card terminal reference'}<input required maxLength={100} value={creditPaymentReference} onChange={(event) => setCreditPaymentReference(event.target.value)} /></label>
                      : null}
                  {creditPaymentMethod === 'mpesa' && creditPaymentUseStk && stkRequestStatus === 'pending' && <div className="alert warning">STK prompt sent. Waiting for verified M-Pesa payment.</div>}
                  {creditPaymentMethod === 'mpesa' && creditPaymentUseStk && stkRequestStatus === 'failed' && <button type="button" className="button secondary" onClick={() => { setStkRequest(null); setStkRequestStatus('idle') }}>Start a new STK request</button>}
                  <div className="form-actions"><button className="button primary" disabled={submitting}>{submitting ? (stkRequestStatus === 'pending' ? 'Verifying M-Pesa…' : 'Recording…') : stkRequestStatus === 'pending' ? 'Check payment again' : 'Receive payment'}</button><button type="button" className="button secondary" onClick={() => window.print()}>Print statement</button></div>
                </form>
                <h3>Credit purchases</h3>
                <div className="table-wrap"><table><thead><tr><th>Receipt</th><th>Date</th><th>Due date</th><th>Original</th><th>Paid</th><th>Balance</th><th>Status</th></tr></thead><tbody>
                  {(creditProfile.purchases as Array<any>).map((sale) => <tr key={String(sale.id)}><td>{String(sale.receipt_number)}</td><td>{formatDate(String(sale.created_at))}</td><td>{sale.due_date ? String(sale.due_date) : '—'}</td><td>{formatMoney(Number(sale.total_cents || 0))}</td><td>{formatMoney(Number(sale.amount_paid_cents || 0))}</td><td>{formatMoney(Number(sale.balance_cents || 0))}</td><td>{String(sale.payment_status).replace('_', ' ').toUpperCase()}</td></tr>)}
                </tbody></table></div>
                <h3>Payment history</h3>
                <div className="table-wrap"><table><thead><tr><th>Payment receipt</th><th>Payment date</th><th>Recorded at</th><th>Method</th><th>Reference</th><th>Amount</th><th>Balance after</th><th>Recorded by</th></tr></thead><tbody>
                  {(creditProfile.payments as Array<any>).map((payment) => <tr key={String(payment.id)}><td>{String(payment.payment_receipt_number || '—')}</td><td>{String(payment.transaction_date || '—')}</td><td>{formatDate(String(payment.created_at))}</td><td>{formatPaymentMethod(String(payment.payment_method))}</td><td>{String(payment.payment_reference || '—')}</td><td>{formatMoney(Number(payment.amount_cents || 0))}</td><td>{formatMoney(Number(payment.new_balance_cents || 0))}</td><td>{String(payment.recorded_by_name || '—')}</td></tr>)}
                </tbody></table></div>
                <div className="backup-actions">
                  <button className="button secondary" onClick={() => {
                    const customer = creditProfile.customer as any
                    const message = `ABBAH SHOP account: ${customer.name}. Outstanding balance: ${formatMoney(Number(customer.credit_balance_cents || 0))}. Please clear by the agreed date.`
                    window.open(`https://wa.me/${String(customer.phone || '').replace(/\D/g, '')}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer')
                  }}>Share WhatsApp reminder</button>
                  <button className="button secondary" onClick={() => {
                    const customer = creditProfile.customer as any
                    const message = `ABBAH SHOP: ${customer.name}, your outstanding balance is ${formatMoney(Number(customer.credit_balance_cents || 0))}.`
                    window.location.href = `sms:${String(customer.phone || '')}?body=${encodeURIComponent(message)}`
                  }}>Prepare SMS reminder</button>
                </div>
              </section>
            )}
          </section>
        )}

        {['customers','loyalty','promotions','expenses','payments','refunds','branches','settings'].includes(screen) && user.role === 'owner' && (
          <section className="stack">
            {!['expenses', 'payments', 'refunds', 'branches'].includes(screen) && <div className="metric-grid">
              <Metric title="Module" value={screenTitle(screen)} />
              <Metric title="Database" value="SQLite v17" />
              <Metric title="Access" value="Owner / authorized staff" />
              <Metric title="Status" value="Operational foundation" />
            </div>}
            <section className="panel">
              <div className="panel-heading">
                <div><h2>{screenTitle(screen)}</h2><p className="muted">{['expenses', 'payments', 'refunds', 'branches'].includes(screen) ? 'Review and record accountable business operations.' : 'Secure ERP operations are available through the application data layer.'}</p></div>
              </div>
              {screen === 'customers' && <div className="alert info">Customer profiles, loyalty balances, credit limits and customer payments are stored in the local SQLite customer tables. Customer accounts are searchable by name, phone or membership number.</div>}
              {screen === 'loyalty' && <div className="alert info">Points are added to customers after an advanced POS sale and can be redeemed or audited through the same customer account.</div>}
              {screen === 'promotions' && <div className="alert info">Percentage, fixed, BOGO, bundle and buy-X-save-Y promotion rules support dates, categories, brands, coupon codes and customer restrictions.</div>}
              {screen === 'expenses' && <div className="stack">
                <div className="alert info">Recorded expenses are included in estimated net profit for their transaction date. Supplier and customer payments remain listed separately.</div>
                <form className="product-form" onSubmit={(event) => void submitExpense(event)}>
                  <label>Category<input required maxLength={80} value={expenseForm.category} onChange={(event) => setExpenseForm({ ...expenseForm, category: event.target.value })} placeholder="Rent, transport, utilities" /></label>
                  <label>Description<input required maxLength={300} value={expenseForm.description} onChange={(event) => setExpenseForm({ ...expenseForm, description: event.target.value })} placeholder="What was paid for?" /></label>
                  <label>Amount (KES)<input required inputMode="decimal" value={expenseForm.amount} onChange={(event) => setExpenseForm({ ...expenseForm, amount: event.target.value })} placeholder="0.00" /></label>
                  <label>Payment method<select value={expenseForm.paymentMethod} onChange={(event) => { const method = event.target.value; if (method === 'cash' || method === 'mpesa' || method === 'bank' || method === 'card') setExpenseForm({ ...expenseForm, paymentMethod: method }) }}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank transfer</option><option value="card">Card</option></select></label>
                  <div className="form-actions"><button className="button primary" disabled={savingExpense}>{savingExpense ? 'Recording…' : 'Record expense'}</button></div>
                </form>
                <h3>Expense history ({expenses.length})</h3>
                {expenses.length === 0 ? <EmptyState text="No expenses have been recorded." /> : <div className="table-wrap"><table><thead><tr><th>Date</th><th>Category / description</th><th>Payment method</th><th>Recorded by</th><th className="right">Amount</th></tr></thead><tbody>
                  {expenses.map((expense) => <tr key={String(expense.id)}><td>{formatDate(String(expense.created_at || ''))}</td><td><strong>{String(expense.category || '—')}</strong><small>{String(expense.description || '—')}</small></td><td>{formatPaymentMethod(String(expense.payment_method || ''))}</td><td>{String(expense.recorded_by_name || '—')}</td><td className="right">{formatMoney(Number(expense.amount_cents || 0))}</td></tr>)}
                </tbody></table></div>}
              </div>}
              {screen === 'payments' && <div className="stack">
                <div className="alert info">Payment history combines sale payments, customer credit collections, supplier payments and creditor payments. M-Pesa transactions are recorded only after the configured verification flow.</div>
                {paymentRecords.length === 0 ? <EmptyState text="No payment records have been recorded." /> : <div className="table-wrap"><table><thead><tr><th>Business date / recorded at</th><th>Type / reference</th><th>Customer / supplier</th><th>Method</th><th>Transaction reference</th><th>Status</th><th>Recorded by</th><th className="right">Amount</th></tr></thead><tbody>
                  {paymentRecords.map((payment) => <tr key={String(payment.id)}><td>{String(payment.transactionDate || formatDate(String(payment.createdAt || '')))}{Boolean(payment.transactionDate) && <small>Recorded {formatDate(String(payment.createdAt || ''))}</small>}</td><td><strong>{String(payment.paymentType || 'Payment')}</strong><small>{String(payment.documentReference || '—')}</small></td><td>{String(payment.party || '—')}</td><td>{formatPaymentMethod(String(payment.paymentMethod || ''))}</td><td>{String(payment.reference || '—')}</td><td><span className={`receipt-status ${String(payment.status || '').toLowerCase()}`}>{String(payment.status || 'unknown').replace(/_/g, ' ')}</span></td><td>{String(payment.recordedBy || '—')}</td><td className="right">{formatMoney(Number(payment.amountCents || 0))}</td></tr>)}
                </tbody></table></div>}
              </div>}
              {screen === 'refunds' && <div className="stack">
                <div className="alert warning">Refunds are limited to fully paid sales. Confirm the original payment and actual amount returned; the reason and restocking choice are saved to the audit trail.</div>
                <form className="product-form refund-form" onSubmit={(event) => void submitRefund(event)}>
                  <label className="wide-field">Paid sale<select required value={refundSaleId} onChange={(event) => { setRefundSaleId(event.target.value); setRefundQuantities({}); setRefundRestock({}); setRefundReason('') }}><option value="">Select a receipt</option>{refundSales.filter((sale) => Number(sale.balanceCents || 0) === 0 && !sale.voided && sale.refundedCents < sale.totalCents).map((sale) => <option key={sale.id} value={String(sale.id)}>{sale.receiptNumber} · {sale.customerName || 'Walk-in'} · {formatDate(sale.createdAt)} · remaining {formatMoney(Math.max(0, Math.min(sale.totalCents, sale.amountPaidCents ?? sale.totalCents) - sale.refundedCents))}</option>)}</select></label>
                  {selectedRefundSale && <div className="refund-sale-summary wide-field"><strong>{selectedRefundSale.receiptNumber} · {selectedRefundSale.customerName || 'Walk-in customer'}</strong><span>Original {formatMoney(selectedRefundSale.totalCents)} · Refunded {formatMoney(selectedRefundSale.refundedCents)} · Remaining paid {formatMoney(availableRefundCents)}</span></div>}
                  {selectedRefundSale && <div className="refund-items wide-field"><h3>Select items and quantities</h3>{selectedRefundSale.items.map((item, index) => {
                    const saleItemId = item.saleItemId || ''
                    const conversionFactor = item.conversionFactor || 1
                    const remaining = (item.quantity - Number(item.refundedQuantity || 0)) / conversionFactor
                    const soldQuantity = item.unitQuantity ?? item.quantity
                    const supportsWholeQuantity = Number.isSafeInteger(item.quantity)
                    return <div className="refund-item-row" key={saleItemId || `${item.productId}-${index}`}>
                      <div><strong>{item.productName}</strong><small>{formatQuantity(soldQuantity)} {item.unitName || item.unit || ''} sold · {formatQuantity(Number(item.refundedQuantity || 0) / conversionFactor)} already refunded · {formatMoney(item.unitPriceCents)} per {item.unitName || item.unit || 'unit'}</small></div>
                      <label>Qty ({item.unitName || item.unit || 'unit'})<input aria-label={`Refund quantity for ${item.productName}`} type="number" min="0" max={remaining} step="1" disabled={!supportsWholeQuantity || remaining <= 0} value={refundQuantities[saleItemId] || ''} onChange={(event) => setRefundQuantities({ ...refundQuantities, [saleItemId]: event.target.value })} /></label>
                      <label className="checkbox-field"><input type="checkbox" disabled={!refundQuantities[saleItemId]} checked={refundRestock[saleItemId] !== false} onChange={(event) => setRefundRestock({ ...refundRestock, [saleItemId]: event.target.checked })} /> Return to stock</label>
                      {!supportsWholeQuantity && <small className="stock-warning">Fractional-quantity refunds are not supported.</small>}
                    </div>
                  })}</div>}
                  {selectedRefundSale && <label>Actual refund amount (KES)<input required inputMode="decimal" value={refundAmount} onChange={(event) => setRefundAmount(event.target.value)} /><small className="muted">Estimated from item prices: {formatMoney(estimatedRefundCents)}. Adjust for any sale-level discount and verify the actual amount paid back.</small></label>}
                  <label>Refund method<select value={refundMethod} onChange={(event) => setRefundMethod(event.target.value as typeof refundMethod)}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank transfer</option><option value="card">Card</option><option value="credit">Customer credit</option></select></label>
                  <label className="wide-field">Reason<textarea required maxLength={300} rows={3} value={refundReason} onChange={(event) => setRefundReason(event.target.value)} placeholder="Reason for the refund" /></label>
                  <div className="form-actions wide-field"><button className="button primary" disabled={savingRefund || !selectedRefundSale || selectedRefundLines.length === 0}>{savingRefund ? 'Recording…' : 'Record refund'}</button></div>
                </form>
                <h3>Refund history ({refundRecords.length})</h3>
                {refundRecords.length === 0 ? <EmptyState text="No refunds have been recorded." /> : <div className="table-wrap"><table><thead><tr><th>Date / refund</th><th>Receipt</th><th>Customer</th><th>Items</th><th>Method</th><th>Reason</th><th>Recorded / authorized by</th><th className="right">Amount</th></tr></thead><tbody>
                  {refundRecords.map((refund) => <tr key={String(refund.id)}><td>{formatDate(String(refund.createdAt || ''))}<small>{String(refund.refundNumber || '—')}</small></td><td>{String(refund.receiptNumber || '—')}</td><td>{String(refund.customerName || '—')}</td><td>{Array.isArray(refund.items) ? refund.items.map((rawItem) => { const item = rawItem as Record<string, unknown>; return `${String(item.productName || 'Item')} × ${String(item.unitQuantity ?? item.quantity ?? 0)} ${String(item.unitName || item.unit || '')}${item.restock ? ' · restocked' : ''}` }).join(', ') : '—'}</td><td>{formatPaymentMethod(String(refund.refundMethod || ''))}</td><td>{String(refund.reason || '—')}</td><td>{String(refund.recordedBy || '—')} / {String(refund.authorizedBy || '—')}</td><td className="right">{formatMoney(Number(refund.amountCents || 0))}</td></tr>)}
                </tbody></table></div>}
              </div>}
              {screen === 'branches' && <div className="stack">
                <div className="panel-heading branch-heading"><div><p className="eyebrow">LOCATIONS &amp; REGISTERS</p><p className="muted">Each new branch is created with an active default register. Assign staff and select the branch register in cashier settings.</p></div><button type="button" className="button primary" onClick={() => { setBranchForm({ name: '', address: '', phone: '' }); setBranchDialogOpen(true) }}>Add branch</button></div>
                {branches.length === 0 ? <EmptyState text="No branches are available." /> : <div className="branch-list">{branches.map((branch) => <article className="branch-card" key={branch.id}><div><p className="eyebrow">{branch.active ? 'ACTIVE' : 'INACTIVE'}</p><h3>{branch.name}</h3><p className="muted">{branch.address || 'No address recorded'}{branch.phone ? ` · ${branch.phone}` : ''}</p></div><div className="branch-register-count"><strong>{branch.registerCount}</strong><span>active register{branch.registerCount === 1 ? '' : 's'}</span></div></article>)}</div>}
                {branchDialogOpen && <form className="product-form branch-form" onSubmit={(event) => void submitBranch(event)}>
                  <h3 className="wide-field">Add a branch</h3>
                  <label>Branch name<input required maxLength={120} value={branchForm.name} onChange={(event) => setBranchForm({ ...branchForm, name: event.target.value })} /></label>
                  <label>Phone (optional)<input inputMode="tel" maxLength={30} value={branchForm.phone} onChange={(event) => setBranchForm({ ...branchForm, phone: event.target.value })} /></label>
                  <label className="wide-field">Address (optional)<input maxLength={300} value={branchForm.address} onChange={(event) => setBranchForm({ ...branchForm, address: event.target.value })} /></label>
                  <div className="form-actions wide-field"><button type="button" className="button ghost" disabled={savingBranch} onClick={() => setBranchDialogOpen(false)}>Cancel</button><button className="button primary" disabled={savingBranch}>{savingBranch ? 'Saving…' : 'Create branch and register'}</button></div>
                </form>}
              </div>}
              {screen === 'settings' && (
                <div className="stack">
                  <section className="panel">
                    <div className="panel-heading"><div><p className="eyebrow">THIS COMPUTER</p><h3>Thermal receipt printer</h3><p className="muted">These choices are stored on this computer and do not change the Windows default printer. Set them separately on each POS computer.</p></div></div>
                    <form className="product-form" onSubmit={(event) => void saveReceiptPrinterSettings(event)}>
                      <label>Receipt printer<select value={receiptPrinterSettings.printerName} onChange={(event) => setReceiptPrinterSettings({ ...receiptPrinterSettings, printerName: event.target.value })}>
                        <option value="">Windows default printer</option>
                        {receiptPrinterSettings.printerName && !receiptPrinters.some((printer) => printer.name === receiptPrinterSettings.printerName) && <option value={receiptPrinterSettings.printerName}>{receiptPrinterSettings.printerName} (not currently available)</option>}
                        {receiptPrinters.map((printer) => <option key={printer.name} value={printer.name}>{printer.displayName}</option>)}
                      </select></label>
                      <label>Thermal roll width<select value={receiptPrinterSettings.rollWidthMm} onChange={(event) => setReceiptPrinterSettings({ ...receiptPrinterSettings, rollWidthMm: Number(event.target.value) as 58 | 80 })}>
                        <option value={80}>80 mm (72 mm printable area)</option>
                        <option value={58}>58 mm (48 mm printable area)</option>
                      </select></label>
                      <label>End feed gap<select value={receiptPrinterSettings.cutGapMm} onChange={(event) => setReceiptPrinterSettings({ ...receiptPrinterSettings, cutGapMm: Number(event.target.value) as 0 | 2 | 4 | 6 })}>
                        <option value={0}>No extra gap</option>
                        <option value={2}>2 mm</option>
                        <option value={4}>4 mm</option>
                        <option value={6}>6 mm</option>
                      </select></label>
                      <p className="small muted wide-field">The app sizes each receipt to its content and adds only the selected end gap. Automatic cutter behavior, if fitted, remains controlled by the printer/driver.</p>
                      <div className="form-actions wide-field"><button className="button primary" type="submit" disabled={savingReceiptPrinterSettings}>{savingReceiptPrinterSettings ? 'Saving…' : 'Save receipt printer settings'}</button></div>
                    </form>
                  </section>
                  <CloudSyncPanel />
                  {!isBrowser && user.role === 'owner' && (
                    <section className="panel danger-panel">
                      <div className="panel-heading"><div><p className="eyebrow">OWNER-ONLY · DESTRUCTIVE ACTION</p><h3>Fresh start for this shop</h3><p className="muted">Backs up the local database, removes shop records and user accounts, and disconnects cloud pairing. It does not delete remote cloud records or saved report files.</p></div></div>
                      <label>Type RESET to enable this action
                        <input autoComplete="off" value={freshStartConfirmation} onChange={(event) => setFreshStartConfirmation(event.target.value)} />
                      </label>
                      <div className="form-actions">
                        <button className="button danger" type="button" disabled={freshStartConfirmation !== 'RESET' || resettingBusinessData} onClick={() => void runFreshStartReset()}>
                          {resettingBusinessData ? 'Backing up and resetting…' : 'Back up and reset shop data'}
                        </button>
                      </div>
                    </section>
                  )}
                  <section className="panel">
                    <div className="panel-heading"><div><p className="eyebrow">ACCOUNT RECOVERY</p><h3>Owner recovery key</h3><p className="muted">{ownerRecoveryKeyConfigured ? 'A recovery key is configured. Creating another will invalidate the previous key.' : 'No recovery key is configured. Create one now and save it somewhere private.'}</p></div></div>
                    <form className="product-form" onSubmit={(event) => void createOwnerRecoveryKey(event)}>
                      <label>Confirm current owner password<input required type="password" autoComplete="current-password" value={recoveryKeyCurrentPassword} onChange={(event) => setRecoveryKeyCurrentPassword(event.target.value)} /></label>
                      <div className="form-actions"><button className="button primary" type="submit">{ownerRecoveryKeyConfigured ? 'Replace recovery key' : 'Create recovery key'}</button></div>
                    </form>
                    <p className="small muted">A successful login reset consumes the key. After signing in again, create a replacement here. The app does not send keys or passwords by email.</p>
                  </section>
                  <div className="alert info">
                    {mpesaConfiguration.configured
                      ? `Daraja is configured for ${mpesaConfiguration.environment} using business short code ${mpesaConfiguration.shortCode}. Credentials stay encrypted on this device and are never shown back in the app.`
                      : 'Configure the client’s Daraja sandbox credentials here. Consumer secrets are encrypted using this device’s operating-system credential store.'}
                    {' '}Test credentials checks Daraja OAuth only and does not send an STK prompt. Before requesting payments, configure a publicly reachable HTTPS callback URL that accepts Daraja STK notifications. Callbacks are acknowledged only; payment status must still be verified through Daraja.
                  </div>
                  {mpesaConfiguration.configured && <p className="small muted">Callback: {mpesaConfiguration.callbackUrl}</p>}
                  <form className="product-form" onSubmit={(event) => void saveMpesaSettings(event)}>
                    <label>Environment<select value={mpesaSettingsForm.environment} onChange={(event) => { setMpesaSettingsForm({ ...mpesaSettingsForm, environment: event.target.value === 'production' ? 'production' : 'sandbox' }); setMpesaTestState({ status: 'idle', message: '' }) }}><option value="sandbox">Sandbox / test</option><option value="production">Production / live payments</option></select></label>
                    <label>Business short code<input required maxLength={20} value={mpesaSettingsForm.shortCode} onChange={(event) => setMpesaSettingsForm({ ...mpesaSettingsForm, shortCode: event.target.value })} /></label>
                    <label>Daraja consumer key<input required autoComplete="off" value={mpesaSettingsForm.consumerKey} onChange={(event) => { setMpesaSettingsForm({ ...mpesaSettingsForm, consumerKey: event.target.value }); setMpesaTestState({ status: 'idle', message: '' }) }} /></label>
                    <label>Daraja consumer secret<input required type="password" autoComplete="new-password" value={mpesaSettingsForm.consumerSecret} onChange={(event) => { setMpesaSettingsForm({ ...mpesaSettingsForm, consumerSecret: event.target.value }); setMpesaTestState({ status: 'idle', message: '' }) }} /></label>
                    <label>STK passkey<input required type="password" autoComplete="new-password" value={mpesaSettingsForm.passkey} onChange={(event) => setMpesaSettingsForm({ ...mpesaSettingsForm, passkey: event.target.value })} /></label>
                    <label>STK callback URL<input required type="url" placeholder="https://your-domain.example/api/payments/mpesa/callback" value={mpesaSettingsForm.callbackUrl} onChange={(event) => setMpesaSettingsForm({ ...mpesaSettingsForm, callbackUrl: event.target.value })} /></label>
                    <label>Account reference<input required maxLength={12} value={mpesaSettingsForm.accountReference} onChange={(event) => setMpesaSettingsForm({ ...mpesaSettingsForm, accountReference: event.target.value })} /></label>
                    <label>Transaction type<select value={mpesaSettingsForm.transactionType} onChange={(event) => setMpesaSettingsForm({ ...mpesaSettingsForm, transactionType: event.target.value === 'CustomerBuyGoodsOnline' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline' })}><option value="CustomerPayBillOnline">PayBill</option><option value="CustomerBuyGoodsOnline">Buy Goods / Till</option></select></label>
                    <div className="form-actions"><button className="button secondary" type="button" disabled={mpesaTestState.status === 'testing' || !mpesaSettingsForm.consumerKey.trim() || !mpesaSettingsForm.consumerSecret.trim()} onClick={() => void testMpesaCredentials()}>{mpesaTestState.status === 'testing' ? 'Testing credentials…' : 'Test credentials'}</button><button className="button primary" type="submit">{mpesaConfiguration.configured ? 'Update encrypted Daraja settings' : 'Save Daraja settings'}</button></div>
                  </form>
                  {mpesaTestState.message && <div className={`alert ${mpesaTestState.status === 'success' ? 'success' : mpesaTestState.status === 'error' ? 'error' : 'info'}`} role={mpesaTestState.status === 'error' ? 'alert' : 'status'}>{mpesaTestState.message}</div>}
                  <div className="alert info">Never paste credentials into chat or share the consumer secret/passkey. Enter them only in this owner-only form. The connection test sends only the consumer credentials to the selected Daraja OAuth endpoint and does not create a transaction.</div>
                </div>
              )}
            </section>
          </section>
        )}

        {screen === 'accounts' && user.role === 'owner' && (
          <section className="stack">
            <div className="metric-grid">
              <Metric title="Accounts in chart" value={String(accounts.length)} />
              <Metric title="Active accounts" value={String(accounts.filter((account) => account.isActive).length)} />
              <Metric title="Financial balances" value="Not yet posted" />
              <Metric title="Accounting mode" value="Forward-only" />
            </div>
            <section className="panel">
              <div className="panel-heading">
                <div><p className="eyebrow">ACCOUNTING FOUNDATION · STAGE 2</p><h2>{accountForm.id ? 'Edit account' : 'Add account'}</h2><p className="muted">Set up account categories and posting destinations. No balances or journal entries are created in this stage.</p></div>
              </div>
              <form className="product-form account-form" onSubmit={(event) => {
                event.preventDefault()
                setSavingAccount(true)
                setError('')
                void api.saveAccount({
                  ...(accountForm.id ? { id: accountForm.id } : {}),
                  code: accountForm.code,
                  name: accountForm.name,
                  ...(!accountForm.id ? { accountType: accountForm.accountType } : {}),
                  parentId: accountForm.parentId || null,
                  description: accountForm.description,
                  isPostable: accountForm.isPostable,
                }).then(async () => {
                  setAccounts(await api.getAccounts())
                  setAccountForm({ id: '', code: '', name: '', accountType: 'asset', parentId: '', description: '', isPostable: true })
                  setNotice('Chart of Accounts saved.')
                }).catch((accountError) => {
                  setError(accountError instanceof Error ? accountError.message : 'Unable to save this account.')
                }).finally(() => setSavingAccount(false))
              }}>
                <label>Account code<input required maxLength={20} disabled={Boolean(accountForm.id)} value={accountForm.code} onChange={(event) => setAccountForm({ ...accountForm, code: event.target.value })} placeholder="e.g. 1150" /></label>
                <label>Account name<input required maxLength={120} value={accountForm.name} onChange={(event) => setAccountForm({ ...accountForm, name: event.target.value })} placeholder="e.g. Inventory" /></label>
                <label>Account type<select disabled={Boolean(accountForm.id)} value={accountForm.accountType} onChange={(event) => setAccountForm({ ...accountForm, accountType: event.target.value as AccountType, parentId: '' })}>
                  <option value="asset">Asset</option><option value="liability">Liability</option><option value="equity">Equity</option><option value="income">Income</option><option value="contra_income">Contra-income</option><option value="cogs">Cost of goods sold</option><option value="expense">Expense</option><option value="contra_asset">Contra-asset</option><option value="contra_equity">Contra-equity</option>
                </select></label>
                <label>Parent account<select value={accountForm.parentId} onChange={(event) => setAccountForm({ ...accountForm, parentId: event.target.value })}>
                  <option value="">No parent</option>{accounts.filter((account) => account.isActive && !account.isPostable && account.id !== accountForm.id && account.accountType === accountForm.accountType).map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
                </select></label>
                <label className="account-description-field">Description<input maxLength={300} value={accountForm.description} onChange={(event) => setAccountForm({ ...accountForm, description: event.target.value })} placeholder="Optional notes" /></label>
                <label className="checkbox-field account-postable-field"><input type="checkbox" checked={accountForm.isPostable} onChange={(event) => setAccountForm({ ...accountForm, isPostable: event.target.checked })} /> Transactions may be posted directly to this account</label>
                <div className="form-actions"><button type="button" className="button secondary" onClick={() => setAccountForm({ id: '', code: '', name: '', accountType: 'asset', parentId: '', description: '', isPostable: true })}>Clear form</button><button className="button primary" disabled={savingAccount}>{savingAccount ? 'Saving…' : accountForm.id ? 'Save changes' : 'Add account'}</button></div>
              </form>
            </section>
            <section className="panel">
              <div className="panel-heading"><div><h2>Chart of Accounts</h2><p className="muted">Default supermarket accounts are system-protected. Custom account changes are audited.</p></div></div>
              <div className="table-wrap"><table><thead><tr><th>Code</th><th>Account</th><th>Type</th><th>Normal balance</th><th>Parent</th><th>Status</th><th>Actions</th></tr></thead><tbody>
                {accounts.map((account) => <tr key={account.id} className={account.isActive ? '' : 'inactive-row'}>
                  <td><strong>{account.code}</strong></td><td>{account.name}{account.isSystem && <small className="account-system-label">System</small>}</td><td>{account.accountType.replace(/_/g, ' ')}</td><td>{account.normalBalance}</td><td>{account.parentCode || '—'}</td><td>{account.isActive ? 'Active' : 'Inactive'}{account.isPostable ? ' · Postable' : ' · Group'}</td>
                  <td>{!account.isSystem && <><button type="button" className="text-button" onClick={() => setAccountForm({ id: account.id, code: account.code, name: account.name, accountType: account.accountType, parentId: account.parentId || '', description: account.description, isPostable: account.isPostable })}>Edit</button><button type="button" className={`text-button${account.isActive ? ' danger-text' : ''}`} onClick={() => {
                    setError('')
                    void api.setAccountActive(account.id, !account.isActive).then(async () => setAccounts(await api.getAccounts())).catch((accountError) => setError(accountError instanceof Error ? accountError.message : 'Unable to update account status.'))
                  }}>{account.isActive ? 'Deactivate' : 'Activate'}</button></>}</td>
                </tr>)}
              </tbody></table></div>
              <p className="account-stage-note">Account balances and financial statements will remain unavailable until the balanced journal and posting stage is implemented.</p>
            </section>
          </section>
        )}

        {screen === 'backup' && user.role === 'owner' && (
          <section className="panel backup-panel">
            <h2>Protect your shop data</h2><p className="muted">Create a database backup file or restore from a previous ABBAH SHOP backup. Restoring signs you out and creates a safety copy first.</p>
            <div className="backup-actions"><button className="button primary" onClick={() => void runBackup(false)}>Save backup</button><button className="button secondary" onClick={() => void runBackup(true)}>Restore backup</button></div>
            <div className="alert info">Keep backup files somewhere separate from this computer. Daraja credentials are stored outside the database in this device’s encrypted credential store and are not included in the backup; re-enter them on a replacement computer.</div>
          </section>
        )}
        {familyProduct && (
          <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setFamilyProduct(null) }}>
            <form className="product-family-dialog panel" role="dialog" aria-modal="true" aria-labelledby="product-family-title" onSubmit={(event) => void saveProductFamilyAssignment(event)}>
              <div className="panel-heading"><div><p className="eyebrow">PRODUCT VARIANTS</p><h2 id="product-family-title">Group {familyProduct.name}</h2><p className="muted">Only products you explicitly assign to this family are grouped. Each variant keeps its own ID, barcode, price and stock.</p></div><button type="button" className="button ghost" onClick={() => setFamilyProduct(null)}>Close</button></div>
              <label>Existing family<select value={familyAssignmentId} onChange={(event) => setFamilyAssignmentId(event.target.value)}><option value="">No family</option>{productFamilies.map((family) => <option key={family.id} value={family.id}>{family.name} · {family.productCount} product{family.productCount === 1 ? '' : 's'}</option>)}</select></label>
              <label>Create or rename into a family<input maxLength={120} value={newFamilyName} onChange={(event) => setNewFamilyName(event.target.value)} placeholder="e.g. Brown Bread" /><small>Entering a name creates a family; it takes precedence over the existing-family selection.</small></label>
              <div className="form-actions"><button type="button" className="button ghost" onClick={() => setFamilyProduct(null)}>Cancel</button><button className="button primary" type="submit">Save family assignment</button></div>
            </form>
          </div>
        )}
        {selectedProduct && (
          <div className="modal-backdrop product-detail-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedProduct(null) }}>
            <section className="product-detail-panel panel" role="dialog" aria-modal="true" aria-labelledby="product-detail-title">
              <div className="panel-heading"><div><p className="eyebrow">PRODUCT INFORMATION</p><h2 id="product-detail-title">{selectedProduct.name}</h2><p className="muted">{selectedProduct.familyName || selectedProduct.brand || selectedProduct.category || 'Product details'}</p></div><button type="button" className="button ghost" onClick={() => setSelectedProduct(null)}>Close</button></div>
              <div className="product-detail-hero">
                <button type="button" className="product-detail-image" onClick={() => setProductImagePreview(selectedProduct)} aria-label={`Preview image for ${selectedProduct.name}`}>
                  {selectedProduct.imageUrl ? <img src={selectedProduct.imageUrl} alt={selectedProduct.name} /> : <span aria-hidden="true">{selectedProduct.name.slice(0, 1).toUpperCase()}</span>}
                </button>
                <div><span className={`stock-pill ${selectedProduct.stock <= 0 ? 'empty' : selectedProduct.stock <= selectedProduct.minimumStock ? 'low' : 'available'}`}>{selectedProduct.stock <= 0 ? 'Out of stock' : selectedProduct.stock <= selectedProduct.minimumStock ? 'Low stock' : 'In stock'}</span><p><strong>{formatQuantity(selectedProduct.stock)} {selectedProduct.sellingUnit || selectedProduct.unit}</strong> available</p><p className="selling-price-cell">{formatMoney(selectedProduct.sellingPriceCents)} / {selectedProduct.sellingUnit || selectedProduct.unit}</p></div>
              </div>
              {user.role === 'owner' && <div className="product-detail-pricing">
                <div><small>Buying price</small><strong>{formatMoney(selectedProduct.purchasePriceCents)} / {selectedProduct.purchaseUnit}</strong></div>
                <div><small>Gross margin</small><strong>{selectedProduct.sellingPriceCents ? `${(((selectedProduct.sellingPriceCents - selectedProduct.purchasePriceCents) / selectedProduct.sellingPriceCents) * 100).toFixed(1)}%` : '—'}</strong></div>
                {selectedProduct.wholesalePriceCents > 0 && <div><small>Wholesale</small><strong>{formatMoney(selectedProduct.wholesalePriceCents)}</strong></div>}
                {selectedProduct.discountPriceCents > 0 && <div><small>Discount price</small><strong>{formatMoney(selectedProduct.discountPriceCents)}</strong></div>}
              </div>}
              <dl className="product-detail-fields">
                <div><dt>Description / variant</dt><dd>{selectedProduct.description || productVariantLabel(selectedProduct, selectedProduct.familyName || '') || '—'}</dd></div>
                <div><dt>Department / category</dt><dd>{selectedProduct.department || '—'} / {selectedProduct.category || '—'}</dd></div>
                <div><dt>Brand / manufacturer</dt><dd>{selectedProduct.brand || '—'} / {selectedProduct.manufacturer || '—'}</dd></div>
                <div><dt>SKU</dt><dd>{selectedProduct.sku || '—'}</dd></div>
                <div><dt>Barcodes</dt><dd>{Array.from(new Set([selectedProduct.barcode, selectedProduct.alternativeBarcode, ...(selectedProduct.barcodes || [])].filter(Boolean))).join(', ') || '—'}</dd></div>
                {(selectedProduct.modelNumber || selectedProduct.imei || selectedProduct.serialNumber) && <div><dt>Model / IMEI / serial</dt><dd>{[selectedProduct.modelNumber, selectedProduct.imei, selectedProduct.serialNumber].filter(Boolean).join(' / ')}</dd></div>}
                {(selectedProduct.storageCapacity || selectedProduct.ramCapacity || selectedProduct.screenSize || selectedProduct.deviceCondition) && <div><dt>Device details</dt><dd>{[selectedProduct.storageCapacity, selectedProduct.ramCapacity, selectedProduct.screenSize, selectedProduct.deviceCondition].filter(Boolean).join(' / ')}</dd></div>}
                {(selectedProduct.warranty || selectedProduct.warrantyMonths > 0 || selectedProduct.networkCompatibility) && <div><dt>Warranty / network</dt><dd>{[selectedProduct.warranty, selectedProduct.warrantyMonths > 0 ? `${selectedProduct.warrantyMonths} months` : '', selectedProduct.networkCompatibility].filter(Boolean).join(' / ')}</dd></div>}
                {(selectedProduct.colour || selectedProduct.material) && <div><dt>Colour / material</dt><dd>{[selectedProduct.colour, selectedProduct.material].filter(Boolean).join(' / ')}</dd></div>}
                {selectedProduct.productSpecifications && <div><dt>Specifications</dt><dd>{selectedProduct.productSpecifications}</dd></div>}
                <div><dt>Reorder level / quantity</dt><dd>{formatQuantity(selectedProduct.reorderLevel || selectedProduct.minimumStock)} / {formatQuantity(selectedProduct.reorderQuantity)} {selectedProduct.sellingUnit || selectedProduct.unit}</dd></div>
                <div><dt>Storage / origin</dt><dd>{selectedProduct.storageLocation || 'Main store'} / {selectedProduct.countryOfOrigin || '—'}</dd></div>
                <div><dt>Unit / package</dt><dd>{selectedProduct.sellingUnit || selectedProduct.unit} / {selectedProduct.packagingType || '—'}</dd></div>
                {selectedProduct.storageInstructions && <div><dt>Storage instructions</dt><dd>{selectedProduct.storageInstructions}</dd></div>}
                {selectedProduct.ingredients && <div><dt>Ingredients</dt><dd>{selectedProduct.ingredients}</dd></div>}
                {selectedProduct.notes && <div><dt>Notes</dt><dd>{selectedProduct.notes}</dd></div>}
                {selectedProduct.expiryDate && <div><dt>Expiry</dt><dd>{selectedProduct.expiryDate}{selectedProduct.batchNumber ? ` · Batch ${selectedProduct.batchNumber}` : ''}</dd></div>}
              </dl>
              {selectedProduct.familyId && <section className="product-detail-variants"><h3>{selectedProduct.familyName} variants</h3>{products.filter((product) => product.familyId === selectedProduct.familyId).map((variant) => <button type="button" key={variant.id} className={variant.id === selectedProduct.id ? 'selected' : ''} onClick={() => setSelectedProduct(variant)}><span>{productVariantLabel(variant, selectedProduct.familyName || '')}</span><strong>{formatMoney(variant.sellingPriceCents)}</strong><small>{formatQuantity(variant.stock)} {variant.sellingUnit || variant.unit} · {variant.active ? 'Active' : 'Inactive'}</small></button>)}</section>}
              <section className="product-detail-history"><h3>Recent stock movements</h3>{movements.filter((movement) => movement.productId === selectedProduct.id).slice(0, 6).map((movement) => <div key={movement.id}><span>{formatDate(movement.createdAt)} · {movement.reason || movement.movementType}</span><strong>{movement.delta > 0 ? '+' : ''}{formatQuantity(movement.delta)} · {formatQuantity(movement.newQuantity)} on hand</strong></div>)}{movements.every((movement) => movement.productId !== selectedProduct.id) && <p className="small muted">No recent movements are available for this product.</p>}</section>
              <div className="form-actions product-detail-actions">
                {user.role === 'owner' && <><button type="button" className="button secondary" onClick={() => void selectProductImage(selectedProduct)}>{selectedProduct.imageUrl ? 'Replace image' : 'Upload image'}</button><button type="button" className="button secondary" onClick={() => { openProductFamilyEditor(selectedProduct); setSelectedProduct(null) }}>Manage variants</button><button type="button" className="button secondary" onClick={() => { void openProductBarcodes(selectedProduct); setSelectedProduct(null) }}>Manage barcodes</button><button type="button" className="button secondary" onClick={() => { setStockProduct(selectedProduct); setStockDelta(''); setStockReason(''); setSelectedProduct(null) }}>Adjust stock</button><button type="button" className="button primary" disabled={!selectedProduct.active} onClick={() => { startProductEdit(selectedProduct); setSelectedProduct(null); setScreen('products') }}>Edit product</button></>}
              </div>
            </section>
          </div>
        )}
        {productImagePreview && (
          <div className="modal-backdrop product-image-preview-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setProductImagePreview(null) }}>
            <section className="product-image-preview panel" role="dialog" aria-modal="true" aria-labelledby="product-image-preview-title">
              <div className="panel-heading"><div><p className="eyebrow">PRODUCT IMAGE</p><h2 id="product-image-preview-title">{productImagePreview.name}</h2></div><button type="button" className="button ghost" onClick={() => setProductImagePreview(null)}>Close</button></div>
              {productImagePreview.imageUrl ? <img src={productImagePreview.imageUrl} alt={productImagePreview.name} /> : <div className="product-image-preview-fallback">{productImagePreview.name.slice(0, 1).toUpperCase()}</div>}
              {user.role === 'owner' && <button type="button" className="button primary" onClick={() => void selectProductImage(productImagePreview)}>{productImagePreview.imageUrl ? 'Replace image' : 'Upload image'}</button>}
            </section>
          </div>
        )}
        {printingShelfLabels && (
          <section className="shelf-label-print" aria-label="Printable shelf labels">
            {shelfLabelProducts.map((product) => {
              const code = product.barcode || product.alternativeBarcode || product.sku
              return <article className="shelf-label" key={product.id}>
                <strong>{product.name}</strong>
                <BarcodeSymbol value={code} />
                <b>{formatMoney(product.sellingPriceCents)}</b>
                {product.category && <small>{product.category}</small>}
              </article>
            })}
          </section>
        )}
      </main>
    </div>
  )
}

function screenTitle(screen: Screen): string {
  const titles: Record<Screen, string> = {
    dashboard: 'Overview',
    pos: 'Point of Sale',
    receipts: 'Receipt History',
    smartPurchases: 'Smart Purchase Scanner',
    products: 'Products & stock',
    seedCatalogue: 'Electronics Sample Catalogue',
    catalogue: 'Product Catalogue',
    departments: 'Categories & Departments',
    inventory: 'Inventory',
    movements: 'Stock Movements',
    suppliers: 'Suppliers',
    creditors: 'Creditors',
    purchases: 'Purchases',
    procurement: 'Procurement workflow',
    receiving: 'Goods Receiving',
    expiry: 'Expiry Management',
    import: 'Bulk Import',
    reports: 'Financial Reports',
    accounts: 'Chart of Accounts',
    customers: 'Customers',
    credit: 'Customer Credit',
    loyalty: 'Customer Loyalty',
    promotions: 'Promotions',
    expenses: 'Expenses',
    payments: 'Payments',
    shifts: 'Cashier Shifts',
    refunds: 'Refunds',
    staff: 'Staff and Permissions',
    branches: 'Branches',
    settings: 'System Settings',
    backup: 'Backups',
    repairs: 'Repair Centre',
    serviceJobs: 'Technical Service Jobs',
    quickServices: 'Quick Services',
    serviceCatalog: 'Service Catalogue',
    jobReports: 'Repair and Service Reports',
    customerHistory: 'Customer Service History',
  }
  return titles[screen]
}

function Metric({ title, value }: { title: string; value: string }) {
  return <article className="metric-card"><p>{title}</p><strong>{value}</strong></article>
}

function comparisonSummary(current: number, previous: number): { label: string; direction: 'up' | 'down' | 'flat' } {
  if (previous === 0) return current === 0
    ? { label: 'No change vs previous period', direction: 'flat' }
    : { label: 'New vs previous period', direction: 'up' }
  const difference = ((current - previous) / Math.abs(previous)) * 100
  if (difference === 0) return { label: 'No change vs previous period', direction: 'flat' }
  const arrow = difference > 0 ? '↑' : '↓'
  return { label: `${arrow} ${Math.abs(difference).toFixed(1)}% vs previous period`, direction: difference > 0 ? 'up' : 'down' }
}

function OverviewMetric({ title, value, current, previous }: { title: string; value: string; current: number; previous: number }) {
  const comparison = comparisonSummary(current, previous)
  return <article className="metric-card overview-metric">
    <p>{title}</p>
    <strong>{value}</strong>
    <small className={`overview-comparison ${comparison.direction}`}>{comparison.label}</small>
  </article>
}

function OverviewTrendChart({ analytics }: { analytics: OverviewAnalytics }) {
  const width = 760
  const height = 235
  const left = 44
  const right = 18
  const top = 18
  const bottom = 34
  const plotWidth = width - left - right
  const plotHeight = height - top - bottom
  const values = analytics.salesSeries.flatMap((item) => [item.totalCents, item.netSalesCents])
  const maximum = Math.max(...values, 1)
  const pointFor = (value: number, index: number) => ({
    x: left + (analytics.salesSeries.length <= 1 ? plotWidth / 2 : index / (analytics.salesSeries.length - 1) * plotWidth),
    y: top + plotHeight - value / maximum * plotHeight,
  })
  const grossPoints = analytics.salesSeries.map((item, index) => pointFor(item.totalCents, index))
  const netPoints = analytics.salesSeries.map((item, index) => pointFor(item.netSalesCents, index))
  const labelIndexes = Array.from(new Set([0, Math.floor((analytics.salesSeries.length - 1) / 4), Math.floor((analytics.salesSeries.length - 1) / 2), Math.floor((analytics.salesSeries.length - 1) * 3 / 4), analytics.salesSeries.length - 1])).filter((index) => index >= 0)
  const pointsAttribute = (points: Array<{ x: number; y: number }>) => points.map((point) => `${point.x},${point.y}`).join(' ')
  return <section className="overview-chart-panel">
    <div className="overview-chart-heading"><div><h3>Sales trend</h3><p className="muted">Sales before refunds and net sales after refunds</p></div><div className="overview-chart-legend"><span><i className="gross" />Before refunds</span><span><i className="net" />Net</span></div></div>
    {analytics.salesSeries.length === 0 ? <EmptyState text="No sales were recorded in this period." /> : (
      <svg className="overview-trend-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Sales trend from ${analytics.startDate} through ${analytics.endDate}`}>
        {[0, 1, 2, 3].map((step) => {
          const y = top + plotHeight * step / 3
          return <line key={step} x1={left} x2={width - right} y1={y} y2={y} className="overview-grid-line" />
        })}
        <polyline points={pointsAttribute(grossPoints)} className="overview-line gross" />
        <polyline points={pointsAttribute(netPoints)} className="overview-line net" />
        {analytics.salesSeries.map((item, index) => {
          const point = netPoints[index]
          return <circle key={item.period} cx={point.x} cy={point.y} r="3.5" className="overview-point" tabIndex={0}>
            <title>{`${item.period}: gross ${formatMoney(item.totalCents)}, net ${formatMoney(item.netSalesCents)}, ${item.count} sale(s)`}</title>
          </circle>
        })}
        {labelIndexes.map((index) => <text key={analytics.salesSeries[index]?.period} x={pointFor(0, index).x} y={height - 8} textAnchor="middle" className="overview-axis-label">
          {analytics.salesSeries[index]?.period.slice(analytics.granularity === 'month' ? 2 : 5)}
        </text>)}
      </svg>
    )}
  </section>
}

function OverviewBarList({ title, subtitle, items }: { title: string; subtitle: string; items: Array<{ label: string; value: number; detail: string }> }) {
  const maximum = Math.max(...items.map((item) => item.value), 1)
  return <section className="overview-chart-panel overview-list-panel">
    <div className="overview-chart-heading"><div><h3>{title}</h3><p className="muted">{subtitle}</p></div></div>
    {items.length === 0 ? <EmptyState text="No records for this period." /> : (
      <div className="overview-bar-list">{items.map((item) => <div className="overview-bar-item" key={item.label}>
        <div className="overview-bar-heading"><span>{item.label}<small>{item.detail}</small></span><strong>{formatMoney(item.value)}</strong></div>
        <div className="overview-bar-track"><div className="overview-bar-fill" style={{ width: `${Math.max(2, item.value / maximum * 100)}%` }} /></div>
      </div>)}</div>
    )}
  </section>
}

function VerticalBarChart({ title, data }: { title: string; data: Array<{ period: string; count: number; totalCents: number }> }) {
  const maximum = Math.max(...data.map((item) => item.totalCents), 1)
  return <section className="report-chart-panel">
    <div className="report-chart-heading"><div><h3>{title}</h3><p className="muted">{data.length > 0 ? `${data.length} reporting intervals` : 'No sales recorded for this period'}</p></div></div>
    {data.length === 0 ? <EmptyState text="No sales were recorded for the selected dates." /> : (
      <div className="report-bar-chart" role="img" aria-label={`${title}: ${data.map((item) => `${item.period} ${formatMoney(item.totalCents)}`).join('; ')}`}>
        {data.map((item) => <div className="report-bar-column" key={item.period} title={`${item.period}: ${formatMoney(item.totalCents)} · ${item.count} sale${item.count === 1 ? '' : 's'}`}>
          <strong>{formatMoney(item.totalCents)}</strong>
          <div className="report-column-track"><div className="report-column-fill" style={{ height: `${Math.max(3, item.totalCents / maximum * 100)}%` }} /></div>
          <small>{item.period}</small><span>{item.count} sale{item.count === 1 ? '' : 's'}</span>
        </div>)}
      </div>
    )}
  </section>
}

function EmptyState({ text }: { text: string }) {
  return <div className="empty-state">{text}</div>
}

export default App

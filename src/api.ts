export interface User {
  id: string
  name: string
  phone: string
  role: 'owner' | 'cashier' | 'manager' | 'technician' | 'inventory_requester' | 'purchasing_manager' | 'warehouse_officer' | 'accounts_payable'
}

export type RepairStatus = 'RECEIVED' | 'UNDER_DIAGNOSIS' | 'AWAITING_CUSTOMER_APPROVAL' | 'AWAITING_PARTS' | 'IN_REPAIR' | 'COMPLETED' | 'READY_FOR_COLLECTION' | 'COLLECTED' | 'CANCELLED'
export type ServiceJobStatus = 'RECEIVED' | 'UNDER_DIAGNOSIS' | 'AWAITING_CUSTOMER_APPROVAL' | 'IN_PROGRESS' | 'COMPLETED' | 'READY_FOR_COLLECTION' | 'COLLECTED' | 'CANCELLED'

export interface ServiceCategory {
  id: string
  name: string
  description: string
  active: boolean
}

export interface ServiceRecord {
  id: string
  categoryId: string | null
  categoryName: string | null
  name: string
  description: string
  defaultPriceCents: number
  labourCostCents: number
  available: boolean
}

export interface JobPayment {
  id: string
  jobId: string
  method: 'cash' | 'mpesa' | 'bank' | 'card'
  amountCents: number
  reference: string | null
  status: 'pending' | 'completed' | 'failed'
  createdAt: string
  completedAt: string | null
  reversals?: Array<{ id: string; amountCents: number; refundMethod: JobPayment['method']; reason: string; status: string; completedAt: string | null }>
}

export interface RepairJobRecord {
  id: string
  jobNumber: string
  customerId: string
  customerName: string
  customerPhone: string | null
  deviceType: string
  brand: string
  model: string
  physicalCondition: string
  accessoriesReceived: string
  reportedProblem: string
  diagnosis: string
  status: RepairStatus
  assignedTechnicianId: string | null
  technicianName: string | null
  estimatedRepairCostCents: number
  labourChargeCents: number
  totalCents: number
  paidCents: number
  balanceCents: number
  pendingCents: number
  customerApproved: boolean
  warrantyDays: number
  warrantyUntil: string | null
  parts: Array<{ id: string; productId: string; productName: string; quantity: number; unitPriceCents: number; status: string }>
  payments: JobPayment[]
  statusHistory: Array<{ previousStatus: string | null; newStatus: string; notes: string; createdAt: string; changedBy: string }>
}

export interface ServiceJobRecord {
  id: string
  jobNumber: string
  serviceId: string | null
  customerId: string | null
  customerName: string | null
  customerPhone: string | null
  serviceName: string
  description: string
  status: ServiceJobStatus
  assignedTechnicianId: string | null
  technicianName: string | null
  amountCents: number
  balanceCents: number
  paidCents: number
  pendingCents: number
  completedAt: string | null
  payments: JobPayment[]
  statusHistory: Array<{ previousStatus: string | null; newStatus: string; notes: string; createdAt: string; changedBy: string }>
}

export interface CustomerHistory {
  customer: { id: string; name: string; phone: string | null; email: string | null; address: string | null; retailCreditBalanceCents: number }
  sales: Array<{ id: number; receiptNumber: string; totalCents: number; createdAt: string }>
  repairJobs: Array<{ id: string; jobNumber: string; deviceType: string; brand: string; model: string; status: RepairStatus; totalCents: number; paidCents: number; balanceCents: number; warrantyUntil: string | null }>
  serviceJobs: Array<{ id: string; jobNumber: string; serviceName: string; status: ServiceJobStatus; totalCents: number; paidCents: number; balanceCents: number }>
  payments: Array<{ id: string; method: string; amountCents: number; status: string; reference: string | null; createdAt: string; documentReference: string | null }>
  outstandingBalanceCents: number
  activeWarranties: Array<{ jobNumber: string; warrantyUntil: string }>
}

export interface RepairServiceReport {
  startDate: string
  endDate: string
  repair: {
    completedJobs: number
    completedRevenueCents: number
    partsCostCents: number
    jobs: Array<{ jobNumber: string; customerName: string; deviceType: string; brand: string; model: string; completedAt: string; totalCents: number; partsCostCents: number }>
  }
  service: {
    completedJobs: number
    completedRevenueCents: number
    labourCostCents: number
    jobs: Array<{ jobNumber: string; customerName: string | null; serviceName: string; completedAt: string; totalCents: number; labourCostCents: number }>
  }
  grossProfitCents: number
  collectedCents: number
  outstandingBalanceCents: number
  paymentEntries: Array<{ id: string; jobNumber: string; customerName: string; method: string; amountCents: number; status: string; reference: string | null; createdAt: string; entryType: 'collection' | 'reversal' }>
  stockMovements: Array<{ createdAt: string; reason: string; movementType: string; delta: number; referenceNumber: string; productName: string }>
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'contra_income' | 'cogs' | 'expense' | 'contra_asset' | 'contra_equity'

export interface AccountRecord {
  id: string
  code: string
  name: string
  accountType: AccountType
  normalBalance: 'debit' | 'credit'
  parentId: string | null
  parentCode?: string | null
  description: string
  isPostable: boolean
  isActive: boolean
  isSystem: boolean
  activeChildren?: number
}

export type ProcurementRole = 'inventory_requester' | 'purchasing_manager' | 'warehouse_officer' | 'accounts_payable'

export interface PurchaseRequestLine {
  id: string
  product_id: string
  product_name: string
  sku: string | null
  quantity: number
  unit: string
  stock: number
  stock_unit: string
}

export interface PurchaseRequestRecord {
  id: string
  request_number: string
  department: string
  status: 'pending' | 'ordered' | 'rejected' | 'cancelled'
  requesterName: string
  notes: string
  created_at: string
  items: PurchaseRequestLine[]
}

export interface PurchaseOrderLine {
  id: string
  productId: string
  productName: string
  quantity: number
  receivedQuantity: number
  unitCostCents: number
  unit: string
  conversion: number
}

export interface PurchaseOrderRecord {
  id: string
  order_number: string
  status: 'submitted' | 'partial' | 'received' | 'cancelled' | 'closed'
  supplier_id: string
  supplierName: string
  requestNumber: string
  expected_delivery_date: string | null
  total_cents: number
  items: PurchaseOrderLine[]
}

export interface SupplierInvoiceRecord {
  id: string
  supplier_id: string
  purchase_order_id: string
  invoice_number: string
  invoice_date: string
  due_date: string | null
  amount_cents: number
  paid_cents: number
  status: 'unpaid' | 'partially_paid' | 'paid'
  supplierName: string
  orderNumber: string
  balanceCents: number
}

export interface PurchaseWorkflow {
  role: 'owner' | ProcurementRole
  products: Array<{
    id: string
    name: string
    sku: string | null
    stock: number
    unit: string
    stockUnit?: string
    purchaseUnit: string
    quantityPrecision: 0 | 3
    purchaseToSellingQuantity: number
    units: Product['units']
  }>
  suppliers: Supplier[]
  requests: PurchaseRequestRecord[]
  orders: PurchaseOrderRecord[]
  invoiceOrders: PurchaseOrderRecord[]
  invoices: SupplierInvoiceRecord[]
  receipts: Array<{ id: string; receiptNumber: string; purchaseOrderId: string; deliveryNote: string; createdAt: string; receivedBy: string }>
}

export interface Product {
  id: string
  name: string
  barcode: string
  category: string
  smallItem: boolean
  sku: string
  alternativeBarcode: string
  barcodes?: string[]
  familyId?: string
  familyName?: string
  department: string
  subcategory: string
  productType: string
  brand: string
  manufacturer: string
  description: string
  imageUrl: string
  purchasePriceCents: number
  sellingPriceCents: number
  wholesalePriceCents: number
  retailPriceCents: number
  previousSellingPriceCents: number
  discountPriceCents: number
  minimumSellingPriceCents: number
  taxCategory: string
  vatRateBasisPoints: number
  taxInclusive: boolean
  stock: number
  minimumStock: number
  maximumStock: number
  reorderLevel: number
  reorderQuantity: number
  reservedStock: number
  damagedStock: number
  expiryDate: string
  batchNumber: string
  storageLocation: string
  stockUnit: string
  purchaseUnit: string
  sellingUnit: string
  purchaseToSellingQuantity: number
  units: Array<{
    unitCode: string
    unitName: string
    unitType: 'count' | 'packaging' | 'weight' | 'liquid' | 'length' | 'custom'
    conversionToBase: number
    isBase: boolean
    isPurchase: boolean
    isSelling: boolean
    purchasePriceCents: number
    sellingPriceCents: number
  }>
  quantityPrecision: 0 | 3
  size: string
  weight: string
  volume: string
  colour: string
  material: string
  packagingType: string
  countryOfOrigin: string
  ingredients: string
  storageInstructions: string
  warranty: string
  modelNumber: string
  imei: string
  serialNumber: string
  storageCapacity: string
  ramCapacity: string
  screenSize: string
  deviceCondition: string
  networkCompatibility: string
  productSpecifications: string
  warrantyMonths: number
  notes: string
  isSample: boolean
  unit: string
  active: boolean
  createdAt: string
  updatedAt: string
}

export interface ProductFamily {
  id: string
  name: string
  createdAt: string
  productCount: number
  activeProductCount: number
}

export interface ProductInput {
  name: string
  barcode: string
  category: string
  smallItem?: boolean
  purchasePriceCents: number
  sellingPriceCents: number
  stock: number
  minimumStock: number
  unit: string
  sku?: string
  alternativeBarcode?: string
  department?: string
  subcategory?: string
  productType?: string
  brand?: string
  manufacturer?: string
  description?: string
  size?: string
  weight?: string
  volume?: string
  colour?: string
  material?: string
  packagingType?: string
  countryOfOrigin?: string
  storageInstructions?: string
  ingredients?: string
  warranty?: string
  modelNumber?: string
  imei?: string
  serialNumber?: string
  storageCapacity?: string
  ramCapacity?: string
  screenSize?: string
  deviceCondition?: string
  networkCompatibility?: string
  productSpecifications?: string
  warrantyMonths?: number
  notes?: string
  imageUrl?: string
  wholesalePriceCents?: number
  retailPriceCents?: number
  maximumStock?: number
  reorderLevel?: number
  reorderQuantity?: number
  stockUnit?: string
  purchaseUnit?: string
  sellingUnit?: string
  purchaseToSellingQuantity?: number
  baseUnitType?: 'count' | 'packaging' | 'weight' | 'liquid' | 'length' | 'custom'
  units?: Array<{
    unitCode: string
    unitName: string
    unitType: 'count' | 'packaging' | 'weight' | 'liquid' | 'length' | 'custom'
    conversionToBase: number
    isPurchase: boolean
    isSelling: boolean
    purchasePriceCents: number
    sellingPriceCents: number
  }>
  quantityPrecision?: 0 | 3
  taxCategory?: string
  vatRateBasisPoints?: number
  taxInclusive?: boolean
}

export interface Sale {
  id: number
  receiptNumber: string
  totalCents: number
  amountPaidCents?: number
  balanceCents?: number
  paymentStatus?: 'paid' | 'partially_paid' | 'unpaid_credit' | 'credit' | 'fully_paid'
  dueDate?: string | null
  paymentMethod: 'cash' | 'mpesa' | 'bank' | 'card' | 'credit' | 'split'
  customerId?: string
  customerName?: string
  customerPhone?: string
  receiptNote?: string
  cashReceivedCents?: number
  changeCents?: number
  discountCents?: number
  createdAt: string
  items: Array<{
    saleItemId?: string
    productId: string
    productName: string
    quantity: number
    unit?: string
    unitName?: string
    unitQuantity?: number
    conversionFactor?: number
    baseQuantity?: number
    unitPriceCents: number
    totalCents: number
    refundedQuantity?: number
  }>
}

export interface ReceiptHistoryItem extends Sale {
  cashierName: string
  refundedCents: number
  voided: boolean
}

export interface SmartPurchaseLine {
  description: string
  quantity: number | null
  purchaseUnit: string
  unitCostCents: number | null
  lineTotalCents: number | null
  unitCostSource: 'printed' | 'calculated'
  productId?: string
  matchStatus?: 'exact' | 'possible' | 'new'
  candidates?: Array<Product & { matchScore?: number }>
  sellingUnitsPerPurchaseUnit?: number | null
  newProductSellingPriceCents?: number | null
  newProductCategory?: string
  newProductDepartment?: string
  sellingUnit?: string
  quantityPrecision?: 0 | 3
}

export interface SmartPurchaseExtraction {
  supplierName: string
  supplierPhone: string
  supplierEmail: string
  invoiceNumber: string
  purchaseDate: string | null
  subtotalCents: number | null
  discountCents: number
  taxCents: number
  receiptTotalCents: number | null
  lines: SmartPurchaseLine[]
  unparsedLines: string[]
  rawText: string
  ocrConfidence?: number
  pageCount?: number
}

export interface SmartPurchaseDraft {
  id: string
  fileName: string
  mimeType: string
  status: 'draft' | 'posted'
  ocrStatus: 'pending' | 'ready' | 'failed'
  purchaseId: string | null
  createdAt: string
  updatedAt: string
  postedAt: string | null
  supplierName?: string | null
  invoiceNumber?: string | null
  receiptTotalCents?: number | null
  extractedData?: SmartPurchaseExtraction
  imageData?: Uint8Array
}

export interface CashierShift {
  id: string
  cashierId: string
  branchId: string
  registerId: string
  openingBalanceCents: number
  openedAt: string
  status: 'open'
}

export interface CashierOverview {
  cashierName: string
  date: string
  today: {
    transactionCount: number
    salesCents: number
    discountsCents: number
    creditBalanceCents: number
    itemsSold: number
    refundsCents: number
    netSalesCents: number
    averageSaleCents: number
  }
  yesterday: {
    transactionCount: number
    salesCents: number
    discountsCents: number
    creditBalanceCents: number
    itemsSold: number
    refundsCents: number
    netSalesCents: number
    averageSaleCents: number
  }
  shift: null | {
    id: string
    registerId: string
    openedAt: string
    openingBalanceCents: number
    salesCents: number
    transactionCount: number
    itemsSold: number
    cashSalesCents: number
    depositsCents: number
    withdrawalsCents: number
    refundsCents: number
    expectedCashCents: number
    payments: Array<{ method: string; amountCents: number; count: number }>
  }
  paymentMix: Array<{ method: string; amountCents: number; count: number }>
  customerCollections: { amountCents: number; count: number }
  heldTransactions: number
  lowStockProducts: number
  recentSales: Array<{
    id: number
    receiptNumber: string
    totalCents: number
    balanceCents: number
    paymentMethod: string
    createdAt: string
    customerName: string
    refundedCents: number
  }>
}

export interface Register {
  id: string
  name: string
  branchId: string
  active: boolean
  configuration: string | null
  updatedAt: string | null
}

export interface PosConfiguration {
  terminalId: string
  scannerSuffix: 'Enter' | 'Tab'
  duplicateScanWindowMs: number
}

export interface ReceiptPrinterInfo {
  name: string
  displayName: string
}

export interface ReceiptPrinterSettings {
  printerName: string
  rollWidthMm: 58 | 80
  cutGapMm: 0 | 2 | 4 | 6
}

export interface ReceiptPrinterSettingsState {
  settings: ReceiptPrinterSettings
  printers: ReceiptPrinterInfo[]
}

export interface DashboardData {
  todaySalesCents: number
  todayProfitCents: number
  transactionCount: number
  totalInventoryValueCents: number
  lowStockProducts: number
  recentTransactions: Array<{
    id: number
    receiptNumber: string
    totalCents: number
    paymentMethod: string
    createdAt: string
  }>
}

export interface OverviewPeriodSummary {
  transactionCount: number
  salesBeforeRefundsCents: number
  refundCents: number
  netSalesCents: number
  discountsCents: number
  customerCollectionsCents: number
  averageOrderCents: number
  costOfGoodsSoldCents: number
  returnedCostCents: number
  grossProfitCents: number
  operatingExpensesCents: number
  estimatedNetProfitCents: number
  costedSaleLines: number
  totalSaleLines: number
}

export interface OverviewAnalytics {
  startDate: string
  endDate: string
  comparisonStartDate: string
  comparisonEndDate: string
  granularity: 'day' | 'week' | 'month'
  current: OverviewPeriodSummary
  previous: OverviewPeriodSummary
  salesSeries: Array<{
    period: string
    count: number
    totalCents: number
    refundCents: number
    netSalesCents: number
  }>
  paymentMix: Array<{ method: string; amountCents: number; count: number }>
  categoryPerformance: Array<{ category: string; salesCents: number; quantity: number }>
  topProducts: Array<{ productId: string; name: string; salesCents: number; quantity: number }>
  expenses: Array<{ category: string; amountCents: number; count: number }>
  inventory: {
    productCount: number
    activeProducts: number
    outOfStockProducts: number
    lowStockProducts: number
    costValueCents: number
    retailValueCents: number
    expiredBatches: number
    expiringSoonBatches: number
  }
  credit: {
    outstandingCents: number
    customersOwing: number
    overdueCents: number
  }
  purchases: {
    count: number
    totalCents: number
    paidCents: number
    supplierOutstandingCents: number
  }
  recentSales: Array<{
    id: number
    receiptNumber: string
    totalCents: number
    paymentMethod: string
    createdAt: string
    customerName: string
    refundedCents: number
  }>
}

export interface SmallItemDashboard {
  startDate: string
  endDate: string
  productCount: number
  unitsInStock: number
  unitsSold: number
  revenueCents: number
  grossProfitCents: number
  lowStockProducts: number
  outOfStockProducts: number
  damagedUnits: number
  expiredProducts: number
  fastestSelling: Array<{ id: string; name: string; category: string; unitsSold: number; revenueCents: number }>
  slowestMoving: Array<{ id: string; name: string; category: string; stock: number; unitsSold: number }>
}

export interface StockCountItem {
  id: string
  productId: string
  productName: string
  category: string
  sellingUnit: string
  expectedQuantity: number
  countedQuantity: number
  variance: number
  unitCostCents: number
  varianceValueCents: number
}

export interface StockCountSummary {
  id: string
  countNumber: string
  status: 'pending_approval' | 'approved' | 'rejected'
  reason: string
  countedBy: string
  approvedBy: string
  createdAt: string
  approvedAt: string | null
}

export interface StockCountDetail extends StockCountSummary {
  approvalReason: string
  items: StockCountItem[]
}

export interface SupermarketDashboard {
  totalProducts: number
  activeProducts: number
  outOfStockProducts: number
  lowStockProducts: number
  inventoryCostCents: number
  inventorySellingCents: number
  estimatedGrossProfitCents: number
  expiredBatches: number
  expiring7: number
  expiring30: number
  expiring60: number
  supplierCount: number
  supplierBalancesCents: number
}

export interface Department { id: string; name: string; description: string; categoryCount?: number }
export interface Category { id: string; departmentId: string | null; name: string; description: string; departmentName?: string }
export interface Supplier {
  id: string
  name: string
  business_name: string
  phone: string
  email: string
  address: string
  kra_pin: string
  contact_person: string
  payment_terms: string
  notes: string
  outstanding_balance_cents: number
}
export interface StockMovement {
  id: string
  productId: string
  productName: string
  userName: string
  delta: number
  reason: string
  createdAt: string
  movementType: string
  previousQuantity: number
  newQuantity: number
  referenceNumber: string
  notes: string
  unitName?: string
  unitQuantity?: number
  conversionFactor?: number
}
export interface Batch {
  id: string
  productId: string
  productName: string
  productStock?: number
  batchNumber: string
  expiryDate: string
  quantity: number
  buyingPriceCents: number
  supplierName: string
  expiryStatus: 'expired' | '7_days' | '30_days' | '60_days' | 'valid' | 'not_applicable'
}
export interface SampleProduct {
  id: string
  source_sku: string
  name: string
  department: string
  category: string
  subcategory: string
  imageData: string
  imageKind: 'generated_illustration' | 'wikimedia'
  sourceUrl?: string
  licenseName?: string
  licenseUrl?: string
  attribution?: string
}

export interface ProductImportPreview {
  row: number
  record: Record<string, string | number | boolean>
  errors: string[]
  warnings: string[]
}

interface SetupStatus {
  setupRequired: boolean
}

export interface OfflineLicenseStatus {
  status: 'trial_available' | 'trial_active' | 'expired' | 'clock_rollback' | 'licensed' | 'invalid_license'
  installationId: string
  licensingReady: boolean
  recoveryRequired: boolean
  trialStartedAt: string | null
  trialEndsAt: string | null
  daysRemaining: number | null
  merchantName: string | null
  updatesPolicy: 'minor' | null
}

interface AccountPasswordResetResult {
  id: string
  name: string
  phone: string
  role: string
}

interface BackupResult {
  canceled: boolean
  filePath?: string
  signedOut?: boolean
}

declare global {
  interface Window {
    api: {
      getSetupStatus: () => Promise<SetupStatus>
      getOfflineLicenseStatus: () => Promise<OfflineLicenseStatus>
      getDemoMode: () => Promise<boolean>
      startDemo: (role: 'owner' | 'cashier') => Promise<{ user: User; demo: true }>
      importOfflineLicense: () => Promise<{ canceled: boolean; status?: OfflineLicenseStatus }>
      activateOnlineLicense: (activationCode: string) => Promise<OfflineLicenseStatus>
      setupOwner: (input: { name: string; phone: string; password: string }) => Promise<{ user: User; recoveryKey: string; licenseStatus: OfflineLicenseStatus }>
      login: (input: { phone: string; password: string }) => Promise<User>
      activateOwnerDashboard: (input: { phone: string; activationCode: string; password: string }) => Promise<{ activated: true }>
      resetAccountPasswordWithRecoveryKey: (input: { phone: string; recoveryKey: string; password: string }) => Promise<AccountPasswordResetResult>
      resetOwnerPasswordLocally: (input: { phone: string; password: string }) => Promise<{ canceled: boolean; backupPath?: string; user?: User }>
      getRememberedLogin: () => Promise<{ phone: string; password: string } | null>
      saveRememberedLogin: (credentials: { phone: string; password: string }) => Promise<{ saved: true }>
      clearRememberedLogin: () => Promise<{ cleared: true }>
      logout: () => Promise<{ success: true }>
      getCurrentUser: () => Promise<User | null>
      getStaff: () => Promise<Array<User & { createdAt: string }>>
      getOwnerRecoveryStatus: () => Promise<{ configured: boolean }>
      createOwnerRecoveryKey: (currentPassword: string) => Promise<{ recoveryKey: string }>
      createCashier: (input: { name: string; phone: string; password: string; jobRole?: 'cashier' | 'manager' | 'technician' | ProcurementRole }) => Promise<User>
      getPurchaseWorkflow: () => Promise<PurchaseWorkflow>
      createPurchaseRequest: (input: { department: string; notes?: string; items: Array<{ productId: string; quantity: number; unit?: string }> }) => Promise<PurchaseRequestRecord>
      createPurchaseOrder: (input: { purchaseRequestId: string; supplierId: string; expectedDeliveryDate?: string; notes?: string; items: Array<{ productId: string; unitCostCents: number }> }) => Promise<PurchaseOrderRecord>
      receivePurchaseOrder: (input: { purchaseOrderId: string; deliveryNote?: string; items: Array<{ purchaseOrderItemId: string; quantity: number; batchNumber?: string; expiryDate?: string }> }) => Promise<{ id: string; receiptNumber: string; purchaseOrderId: string; status: 'partial' | 'received'; items: Array<{ productId: string; productName: string; quantity: number }> }>
      recordSupplierInvoice: (input: { purchaseOrderId: string; invoiceNumber: string; invoiceDate?: string; dueDate?: string; amountCents: number; notes?: string }) => Promise<SupplierInvoiceRecord>
      recordSupplierInvoicePayment: (input: { invoiceId: string; amountCents: number; paymentMethod: 'cash' | 'mpesa' | 'bank' | 'card'; reference?: string; notes?: string }) => Promise<{ id: string; invoiceId: string; amountCents: number; paidCents: number; balanceCents: number; status: 'partially_paid' | 'paid' }>
      resetStaffPassword: (input: { staffId: string; password: string }) => Promise<{ id: string; name: string }>
      getAppVersion: () => Promise<string>
      getProducts: () => Promise<Product[]>
      getProductFamilies: () => Promise<ProductFamily[]>
      createProductFamily: (name: string) => Promise<ProductFamily>
      assignProductFamily: (productId: string, familyId: string | null) => Promise<Product>
      getSeedCatalogue: (search?: string, limit?: number, offset?: number) => Promise<{ items: SampleProduct[]; total: number; limit: number; offset: number }>
      addSeedProduct: (seedId: string, input: { name: string; sku?: string; barcode?: string; purchasePriceCents: number; sellingPriceCents: number; stock: number }) => Promise<Product>
      refreshSeedCatalogueImages: (limit?: number) => Promise<{ uniqueNames: number; searched: number; matchedUniqueNames: number; updatedTemplates: number; createdTemplates: number }>
      addProduct: (input: ProductInput) => Promise<Product>
      updateProduct: (id: string, input: ProductInput) => Promise<Product>
      setProductActive: (id: string, active: boolean) => Promise<Product>
      deleteProduct: (id: string) => Promise<{ id: string; deleted: true }>
      addProductBarcode: (input: { productId: string; barcode: string; barcodeType: 'primary' | 'alternate' | 'supplier' | 'internal' }) => Promise<{ productId: string; barcode: string; barcodeType: string; isPrimary: boolean }>
      getProductBarcodes: (productId: string) => Promise<Array<{ id: string; barcode: string; barcodeType: string; isPrimary: number; createdAt: string }>>
      saveUnitConversion: (input: { fromUnit: string; toUnit: string; factor: number }) => Promise<{ fromUnit: string; toUnit: string; factor: number }>
      convertQuantity: (input: { fromUnit: string; toUnit: string; quantity: number }) => Promise<number>
      adjustStock: (productId: string, delta: number, reason: string) => Promise<Product>
      getSmallItemDashboard: (startDate?: string, endDate?: string) => Promise<SmallItemDashboard>
      createStockCount: (input: { reason: string; items: Array<{ productId: string; countedQuantity: number }> }) => Promise<StockCountDetail>
      listStockCounts: () => Promise<StockCountSummary[]>
      getStockCount: (id: string) => Promise<StockCountDetail | null>
      approveStockCount: (id: string, approvalReason?: string) => Promise<StockCountDetail>
      rejectStockCount: (id: string, rejectionReason: string) => Promise<StockCountDetail>
      checkout: (items: Array<{ productId: string; quantity: number; unit?: string }>) => Promise<Sale>
      completePosSale: (items: Array<{ productId: string; quantity: number; unit?: string }>, payment: {
        method: Sale['paymentMethod']
        reference?: string
        cashReceivedCents?: number
        transactionId: string
        priceOverrides?: Array<{ productId: string; unitPriceCents: number; reason: string }>
        supervisorPhone?: string
        supervisorPassword?: string
        customerId?: string
        transactionDiscountCents?: number
        discountReason?: string
      }) => Promise<Sale>
      printReceipt: () => Promise<{ success: boolean; error?: string }>
      getReceiptPrinterSettings: () => Promise<ReceiptPrinterSettingsState>
      saveReceiptPrinterSettings: (input: ReceiptPrinterSettings) => Promise<ReceiptPrinterSettings>
      advancedCheckout: (input: Record<string, unknown>) => Promise<Sale>
      openShift: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      getOpenShift: () => Promise<CashierShift | null>
      getRegisters: () => Promise<Register[]>
      getPosConfiguration: () => Promise<PosConfiguration>
      savePosConfiguration: (input: PosConfiguration) => Promise<PosConfiguration>
      cancelCurrentTransaction: (input: { reason: string; approverPhone: string; approverPassword: string }) => Promise<{ canceled: true }>
      closeShift: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      recordShiftMovement: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      holdTransaction: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      getHeldTransactions: () => Promise<Array<Record<string, unknown>>>
      resumeHeldTransaction: (transactionId: string) => Promise<Record<string, unknown>>
      cancelHeldTransaction: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      createRefund: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      getRefundRecords: () => Promise<Array<Record<string, unknown>>>
      getPaymentRecords: () => Promise<Array<Record<string, unknown>>>
      getSalesHistory: (search?: string) => Promise<ReceiptHistoryItem[]>
      updateReceiptDetails: (saleId: number, input: { customerName: string; customerPhone: string; receiptNote: string }) => Promise<ReceiptHistoryItem>
      voidSale: (input: { saleId: number; method: 'cash' | 'mpesa' | 'bank' | 'card'; reason: string }) => Promise<Record<string, unknown>>
      getCustomers: (search?: string) => Promise<Array<Record<string, unknown>>>
      saveCustomer: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      recordCustomerPayment: (input: { customerId: string; amountCents: number; paymentMethod: 'cash' | 'mpesa' | 'bank' | 'card'; reference?: string; transactionDate?: string }) => Promise<Record<string, unknown>>
      recordCustomerPayments: (input: {
        customerId: string
        payments: Array<{ method: 'cash' | 'mpesa' | 'bank' | 'card'; amountCents: number; reference?: string }>
        saleIds?: number[]
        idempotencyKey?: string
        transactionDate?: string
      }) => Promise<Record<string, unknown>>
      getCreditDashboard: () => Promise<Record<string, unknown>>
      getCreditors: () => Promise<Array<{ id: string; name: string; phone: string; email: string; notes: string; balance_cents: number }>>
      saveCreditor: (input: { name: string; phone?: string; email?: string; notes?: string; openingBalanceCents?: number; transactionDate?: string }) => Promise<Record<string, unknown>>
      getBranches: () => Promise<Array<{ id: string; name: string; address: string; phone: string; active: number | boolean; createdAt: string; registerCount: number }>>
      createBranch: (input: { name: string; address?: string; phone?: string }) => Promise<{ id: string; name: string; address: string; phone: string; active: number | boolean; createdAt: string }>
      writeOffExpiredBatch: (batchId: string, reason: string) => Promise<{ batchId: string; batchNumber: string; productId: string; productName: string; quantity: number; unit: string; newProductStock: number }>
      recordCreditorTransaction: (input: { creditorId: string; transactionType: 'debt' | 'payment'; amountCents: number; paymentMethod?: 'cash' | 'mpesa' | 'bank' | 'card'; reference?: string; description?: string; transactionDate?: string }) => Promise<Record<string, unknown>>
      getCreditorTransactions: (creditorId: string) => Promise<Array<Record<string, unknown>>>
      getFinancialReport: (startDate: string, endDate: string) => Promise<Record<string, any>>
      getOverviewAnalytics: (startDate: string, endDate: string) => Promise<OverviewAnalytics>
      saveFinancialReportPdf: (input: { startDate: string; endDate: string }) => Promise<{ canceled: boolean; filePath?: string }>
      getMpesaConfiguration: () => Promise<{ configured: boolean; environment?: 'sandbox' | 'production'; shortCode?: string; callbackUrl?: string; accountReference?: string; transactionType?: string }>
      testMpesaCredentials: (input: { environment: 'sandbox' | 'production'; consumerKey: string; consumerSecret: string }) => Promise<{ success: true; environment: 'sandbox' | 'production' }>
      saveMpesaConfiguration: (input: { environment: 'sandbox' | 'production'; consumerKey: string; consumerSecret: string; shortCode: string; passkey: string; callbackUrl: string; accountReference: string; transactionType: 'CustomerPayBillOnline' | 'CustomerBuyGoodsOnline' }) => Promise<{ configured: boolean; environment: 'sandbox' | 'production'; shortCode: string; callbackUrl: string; accountReference: string; transactionType: string }>
      initiateMpesaStk: (input: { phone: string; amountCents: number; description?: string }) => Promise<{ CheckoutRequestID: string; MerchantRequestID: string; ResponseDescription?: string }>
      queryMpesaStk: (checkoutRequestId: string) => Promise<{ status: 'pending' | 'successful' | 'failed'; resultCode: string | null; resultDescription: string; checkoutRequestId: string }>
      getCustomerCreditProfile: (customerId: string) => Promise<Record<string, unknown>>
      getServiceCategories: (includeInactive?: boolean) => Promise<ServiceCategory[]>
      getServices: (includeUnavailable?: boolean) => Promise<ServiceRecord[]>
      saveServiceCategory: (input: { id?: string; name: string; description?: string }) => Promise<ServiceCategory>
      setServiceCategoryActive: (id: string, active: boolean) => Promise<{ id: string; active: boolean }>
      saveService: (input: { id?: string; categoryId?: string | null; name: string; description?: string; defaultPriceCents: number; labourCostCents?: number }) => Promise<ServiceRecord>
      setServiceAvailable: (id: string, available: boolean) => Promise<{ id: string; available: boolean }>
      getRepairTechnicians: () => Promise<Array<{ id: string; name: string; phone: string }>>
      getRepairJobs: (search?: string) => Promise<RepairJobRecord[]>
      getRepairJob: (jobId: string) => Promise<RepairJobRecord | null>
      createRepairJob: (input: { customerId: string; deviceType: string; brand?: string; model?: string; imei?: string; serialNumber?: string; reportedProblem: string; physicalCondition?: string; accessoriesReceived?: string; estimatedRepairCostCents?: number; labourChargeCents?: number }) => Promise<RepairJobRecord>
      assignRepairTechnician: (input: { jobId: string; technicianId: string }) => Promise<RepairJobRecord>
      updateRepairDiagnosis: (input: { jobId: string; diagnosis: string; estimatedRepairCostCents?: number; labourChargeCents?: number }) => Promise<RepairJobRecord>
      transitionRepairJob: (input: { jobId: string; status: RepairStatus; customerApproved?: boolean; approvalNotes?: string; completionNotes?: string; collectionName?: string; collectionNotes?: string; warrantyDays?: number; notes?: string }) => Promise<RepairJobRecord>
      addRepairPart: (input: { jobId: string; productId: string; quantity: number; unitCostCents?: number; unitPriceCents?: number }) => Promise<{ id: string; repairJobId: string; productId: string; quantity: number; unitCostCents: number; unitPriceCents: number; status: string }>
      updateRepairPartStatus: (input: { partId: string; status: 'issued' | 'consumed' | 'returned' }) => Promise<{ id: string; status: string }>
      getServiceJobs: (search?: string) => Promise<ServiceJobRecord[]>
      getServiceJob: (jobId: string) => Promise<ServiceJobRecord | null>
      createServiceJob: (input: { serviceId: string; customerId?: string; amountCents?: number; description?: string }) => Promise<ServiceJobRecord>
      createQuickService: (input: { serviceId: string; customerId?: string; amountCents?: number }) => Promise<ServiceJobRecord>
      assignServiceTechnician: (input: { jobId: string; technicianId: string }) => Promise<ServiceJobRecord>
      transitionServiceJob: (input: { jobId: string; status: ServiceJobStatus; customerApproved?: boolean; completionNotes?: string; notes?: string }) => Promise<ServiceJobRecord>
      recordJobPayment: (input: { repairJobId?: string; serviceJobId?: string; method?: JobPayment['method']; amountCents?: number; reference?: string; payments?: Array<{ method: JobPayment['method']; amountCents: number; reference?: string }> }) => Promise<JobPayment[]>
      reverseJobPayment: (input: { paymentId: string; amountCents: number; refundMethod: JobPayment['method']; reason: string }) => Promise<{ id: string; amount_cents: number }>
      completeJobPaymentReversal: (reversalId: string) => Promise<{ id: string; status: string }>
      initiateJobMpesa: (input: { paymentId: string; amountCents: number; phone: string }) => Promise<{ paymentId: string; checkoutRequestId: string; customerMessage: string }>
      queryJobMpesa: (paymentId: string) => Promise<{ status: string; paymentStatus: string; resultDescription: string }>
      getCustomerHistory: (customerId: string) => Promise<CustomerHistory>
      getRepairServiceReport: (startDate: string, endDate: string) => Promise<RepairServiceReport>
      saveRepairServiceReportPdf: (input: { startDate: string; endDate: string }) => Promise<{ canceled: boolean; filePath?: string }>
      getPromotions: () => Promise<Array<Record<string, unknown>>>
      savePromotion: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      getExpenses: () => Promise<Array<Record<string, unknown>>>
      recordExpense: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      getFinancialSummary: () => Promise<Record<string, number>>
      getAccounts: () => Promise<AccountRecord[]>
      saveAccount: (input: { id?: string; code: string; name: string; accountType?: AccountType; parentId?: string | null; description?: string; isPostable?: boolean }) => Promise<AccountRecord>
      setAccountActive: (id: string, active: boolean) => Promise<{ id: string; isActive: boolean }>
      getPermissions: (role: string) => Promise<Array<Record<string, unknown>>>
      setPermission: (input: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>
      getAuditLog: () => Promise<Array<Record<string, unknown>>>
      getHardwareDevices: () => Promise<Array<Record<string, unknown>>>
      saveHardwareDevice: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      queueSync: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
      getSyncOutbox: () => Promise<Array<Record<string, unknown>>>
      getCloudSyncStatus: () => Promise<{ configured: boolean; apiBaseUrl: string; tenantId: string | null; businessCode: string | null; businessName: string | null; initialSnapshotComplete: boolean; lastSyncAt: string | null; lastError: string | null; pending: number; synced: number }>
      createOwnerActivationCode: () => Promise<{ activationCode: string; expiresAt: string }>
      saveCloudSyncConfig: (input: { apiBaseUrl: string; token?: string }) => Promise<{ configured: boolean; apiBaseUrl: string; tenantId: string | null; businessCode: string | null; businessName: string | null; initialSnapshotComplete: boolean; lastSyncAt: string | null; lastError: string | null; pending: number; synced: number }>
      pairCloudTenant: (input: { apiBaseUrl: string; setupCode: string }) => Promise<{ configured: boolean; apiBaseUrl: string; tenantId: string | null; businessCode: string | null; businessName: string | null; initialSnapshotComplete: boolean; lastSyncAt: string | null; lastError: string | null; pending: number; synced: number }>
      testCloudSync: () => Promise<{ ready: boolean; records: number; changes: number; lastSyncedAt: string | null }>
      runCloudSync: () => Promise<{ snapshotRecords: number; uploadedChanges: number; pending: number; synced: number; lastSyncAt: string; initialSnapshotComplete: boolean }>
      getDashboardData: () => Promise<DashboardData>
      getCashierOverview: () => Promise<CashierOverview>
      getSupermarketDashboard: () => Promise<SupermarketDashboard>
      getDepartments: () => Promise<Department[]>
      saveDepartment: (input: { id?: string; name: string; description?: string }) => Promise<Department>
      getCategories: (departmentId?: string | null) => Promise<Category[]>
      saveCategory: (input: { id?: string; departmentId?: string | null; name: string; description?: string }) => Promise<Category>
      getSuppliers: () => Promise<Supplier[]>
      saveSupplier: (input: Record<string, string | undefined>) => Promise<Supplier>
      getPurchases: (supplierId?: string | null) => Promise<Array<Record<string, string | number>>>
      receivePurchase: (input: Record<string, unknown>) => Promise<Record<string, string | number | boolean>>
      getSmartPurchaseDrafts: () => Promise<SmartPurchaseDraft[]>
      getSmartPurchaseDraft: (receiptId: string) => Promise<SmartPurchaseDraft>
      readSmartPurchaseReceipt: (receiptId: string) => Promise<{ fileName: string; mimeType: string; imageData: Uint8Array }>
      saveSmartPurchaseDraft: (input: { fileName: string; mimeType: string; imageData: Uint8Array }) => Promise<SmartPurchaseDraft>
      saveSmartPurchaseExtraction: (input: { receiptId: string; extractedData: SmartPurchaseExtraction; ocrStatus: 'ready' | 'failed' }) => Promise<SmartPurchaseDraft>
      extractSmartPurchaseReceipt: (text: string) => Promise<SmartPurchaseExtraction>
      matchSmartPurchaseProducts: (descriptions: string[]) => Promise<Array<{ description: string; status: 'exact' | 'possible' | 'new'; productId: string; candidates: Array<Product & { matchScore?: number }> }>>
      recognizeSmartPurchasePage: (input: { receiptId: string; pageNumber: number; imageData: Uint8Array }) => Promise<{ text: string; confidence: number }>
      onSmartPurchaseOcrProgress: (callback: (progress: { receiptId: string; pageNumber: number; status: string; progress: number }) => void) => () => void
      getStockMovements: () => Promise<StockMovement[]>
      getBatches: () => Promise<Batch[]>
      previewProductImport: (records: Array<Record<string, string>>) => Promise<ProductImportPreview[]>
      importProducts: (records: Array<Record<string, string>>) => Promise<{ successful: string[]; failed: Array<{ row: number; error: string }> }>
      downloadImportTemplate: () => Promise<{ canceled: boolean; filePath?: string }>
      selectImportFile: () => Promise<{ canceled: boolean; filePath?: string; records?: Array<Record<string, string>> }>
      selectProductImage: (productId: string) => Promise<{ canceled: boolean; filePath?: string }>
      createBackup: () => Promise<BackupResult>
      restoreBackup: () => Promise<BackupResult>
      resetBusinessData: (confirmation: string) => Promise<{ canceled: boolean; signedOut?: boolean; backupPath?: string }>
    }
  }
}

export const isBrowser = typeof window !== 'undefined' && !window.api

async function browserRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
      ? body.error
      : `The web request failed with status ${response.status}.`
    throw new Error(message)
  }
  return body as T
}

function createBrowserApi(): Window['api'] {
  const browserMethods = {
    getSetupStatus: async () => ({ setupRequired: false }),
    getOfflineLicenseStatus: async (): Promise<OfflineLicenseStatus> => {
      throw new Error('Offline activation is managed by the ABBAH SHOP desktop installation.')
    },
    getDemoMode: async () => false,
    startDemo: async (_role: 'owner' | 'cashier'): Promise<{ user: User; demo: true }> => {
      throw new Error('Demo access is available only in the ABBAH SHOP desktop app.')
    },
    importOfflineLicense: async () => {
      throw new Error('Import lifetime activation from the ABBAH SHOP desktop installation.')
    },
    setupOwner: async () => {
      throw new Error('Cloud owner access must be configured by the service administrator.')
    },
    activateOwnerDashboard: async (input: { phone: string; activationCode: string; password: string }) => {
      return browserRequest<{ activated: true }>('/api/owner/activate', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    login: async (input: { phone: string; password: string }) => {
      const result = await browserRequest<{ user: User }>('/api/owner/login', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      return result.user
    },
    logout: async () => browserRequest<{ success: true }>('/api/owner/logout', { method: 'POST' }),
    getCurrentUser: async () => browserRequest<User | null>('/api/owner/session'),
    createOwnerActivationCode: async () => {
      throw new Error('Generate an owner activation code from the desktop app after the first cloud sync.')
    },
    getAppVersion: async () => 'Web',
    getRememberedLogin: async () => null,
    saveRememberedLogin: async () => ({ saved: true as const }),
    clearRememberedLogin: async () => {
      window.localStorage.removeItem('abbah-shop-remembered-phone')
      return { cleared: true as const }
    },
    resetAccountPasswordWithRecoveryKey: async () => {
      throw new Error('Cloud password recovery must be handled by the service administrator.')
    },
    resetOwnerPasswordLocally: async () => {
      throw new Error('Local password recovery is available only in the desktop app.')
    },
    printReceipt: async () => {
      window.print()
      return { success: true }
    },
    getReceiptPrinterSettings: async () => ({
      settings: { printerName: '', rollWidthMm: 80, cutGapMm: 2 },
      printers: [],
    }),
    saveReceiptPrinterSettings: async () => {
      throw new Error('Receipt printer settings can only be saved in the desktop app.')
    },
    saveFinancialReportPdf: async () => {
      window.print()
      return { canceled: false }
    },
    saveRepairServiceReportPdf: async () => {
      window.print()
      return { canceled: false }
    },
    onSmartPurchaseOcrProgress: () => () => undefined,
  }

  return new Proxy(browserMethods as unknown as Window['api'], {
    get(target, property, receiver) {
      if (typeof property !== 'string') return Reflect.get(target, property, receiver)
      const browserMethod = Reflect.get(target, property, receiver)
      if (typeof browserMethod === 'function') return browserMethod
      return (...args: unknown[]) => browserRequest<unknown>(`/api/business/${encodeURIComponent(property)}`, {
        method: 'POST',
        body: JSON.stringify({ args, requestId: crypto.randomUUID() }),
      })
    },
  })
}

export const api = isBrowser ? createBrowserApi() : window.api

const operations = {
  getProducts: (store) => store.listProducts(true),
  getProductFamilies: (store) => store.listProductFamilies(),
  createProductFamily: (store, user, [name]) => store.createProductFamily(name, user.id),
  assignProductFamily: (store, user, [productId, familyId]) => store.assignProductFamily(productId, familyId, user.id),
  addProduct: (store, user, [input]) => store.createProduct(input, user.id),
  updateProduct: (store, _user, [id, input]) => store.updateProduct(id, input),
  setProductActive: (store, _user, [id, active]) => store.setProductActive(id, active),
  addProductBarcode: (store, user, [input]) => store.addProductBarcode(
    input.productId,
    input.barcode,
    input.barcodeType,
    user.id,
  ),
  getProductBarcodes: (store, _user, [productId]) => store.listProductBarcodes(productId),
  saveUnitConversion: (store, user, [input]) => store.saveUnitConversion(
    user.id,
    input.fromUnit,
    input.toUnit,
    input.factor,
  ),
  convertQuantity: (store, _user, [input]) => store.convertQuantity(input.fromUnit, input.toUnit, input.quantity),
  adjustStock: (store, user, [productId, delta, reason]) => store.adjustStock(productId, delta, reason, user.id),
  checkout: (store, user, [items]) => store.checkout(user.id, items),
  completePosSale: (store, user, [items, payment]) => store.completePosSale(user.id, items, payment),
  advancedCheckout: (store, user, [input]) => store.advancedCheckout(
    user.id,
    input.transactionId,
    input.items,
    input.payments,
    input.customerId,
    input.options,
  ),
  openShift: (store, user, [input]) => store.openShift(
    user.id,
    input.openingBalanceCents,
    input.branchId,
    input.registerId,
  ),
  getOpenShift: (store, user) => store.getOpenShift(user.id),
  getRegisters: (store) => store.listRegisters(),
  getPosConfiguration: (store) => store.getPosConfiguration(),
  savePosConfiguration: (store, user, [input]) => store.savePosConfiguration(user.id, input),
  closeShift: (store, user, [input]) => store.closeShift(user.id, input.actualCashCents, input.notes),
  recordShiftMovement: (store, user, [input]) => store.recordShiftMovement(
    user.id,
    input.type,
    input.amountCents,
    input.reason,
    input.paymentMethod,
    input.reference,
  ),
  holdTransaction: (store, user, [input]) => store.holdTransaction(
    user.id,
    input.transactionId,
    input.cartPayload,
    input.customerId,
  ),
  getHeldTransactions: (store, user) => store.listHeldTransactions(user.id),
  resumeHeldTransaction: (store, user, [transactionId]) => store.resumeHeldTransaction(user.id, transactionId),
  cancelHeldTransaction: (store, user, [input]) => store.cancelHeldTransaction(
    user.id,
    input.transactionId,
    input.reason,
  ),
  createRefund: (store, user, [input]) => store.createRefund(
    user.id,
    input.saleId,
    input.items,
    input.amountCents,
    input.method,
    input.reason,
    input.authorizedBy,
  ),
  getRefundRecords: (store) => store.listRefunds(),
  getPaymentRecords: (store) => store.listPaymentRecords(),
  getSalesHistory: (store, _user, [search]) => store.listSalesHistory(search),
  updateReceiptDetails: (store, user, [saleId, input]) => store.updateReceiptDetails(user.id, saleId, input),
  voidSale: (store, user, [input]) => store.voidSale(user.id, input.saleId, input.method, input.reason),
  getCustomers: (store, _user, [search]) => store.listCustomers(search),
  saveCustomer: (store, user, [input]) => store.saveCustomer(input, user.id),
  recordCustomerPayment: (store, user, [input]) => store.recordCustomerPayment(
    user.id,
    input.customerId,
    input.amountCents,
    input.paymentMethod,
    input.reference,
  ),
  recordCustomerPayments: (store, user, [input]) => store.recordCustomerPayments(
    user.id,
    input.customerId,
    input.payments,
    input.saleIds,
    input.idempotencyKey,
  ),
  getCreditDashboard: (store) => store.getCreditDashboard(),
  getCreditors: (store) => store.listCreditors(),
  saveCreditor: (store, user, [input]) => store.saveCreditor(input, user.id),
  getBranches: (store) => store.listBranches(),
  createBranch: (store, user, [input]) => store.createBranch(user.id, input),
  writeOffExpiredBatch: (store, user, [batchId, reason]) => store.writeOffExpiredBatch(user.id, batchId, reason),
  recordCreditorTransaction: (store, user, [input]) => store.recordCreditorTransaction(user.id, input),
  getCreditorTransactions: (store, _user, [creditorId]) => store.listCreditorTransactions(creditorId),
  getFinancialReport: (store, _user, [startDate, endDate]) => store.getFinancialReport(startDate, endDate),
  getOverviewAnalytics: (store, _user, [startDate, endDate]) => store.getOverviewAnalytics(startDate, endDate),
  getCustomerCreditProfile: (store, _user, [customerId]) => store.getCustomerCreditProfile(customerId),
  getServiceCategories: (store, _user, [includeInactive]) => store.listServiceCategories(includeInactive === true),
  getServices: (store, _user, [includeUnavailable]) => store.listServices(includeUnavailable === true),
  saveServiceCategory: (store, user, [input]) => store.saveServiceCategory(input, user.id),
  setServiceCategoryActive: (store, user, [id, active]) => store.setServiceCategoryActive(id, active, user.id),
  saveService: (store, user, [input]) => store.saveService(input, user.id),
  setServiceAvailable: (store, user, [id, available]) => store.setServiceAvailable(id, available, user.id),
  getRepairTechnicians: (store, user) => store.listRepairTechnicians(user.id),
  getRepairJobs: (store, user, [search]) => store.listRepairJobs(search, user.id),
  getRepairJob: (store, user, [jobId]) => store.getRepairJob(jobId, user.id),
  createRepairJob: (store, user, [input]) => store.createRepairJob(user.id, input),
  assignRepairTechnician: (store, user, [input]) => store.assignRepairTechnician(user.id, input.jobId, input.technicianId),
  updateRepairDiagnosis: (store, user, [input]) => store.updateRepairDiagnosis(user.id, input.jobId, input),
  transitionRepairJob: (store, user, [input]) => store.transitionRepairJob(user.id, input.jobId, input.status, input),
  addRepairPart: (store, user, [input]) => store.addRepairPart(user.id, input.jobId, input),
  updateRepairPartStatus: (store, user, [input]) => store.updateRepairPartStatus(user.id, input.partId, input.status),
  getServiceJobs: (store, user, [search]) => store.listServiceJobs(search, user.id),
  getServiceJob: (store, user, [jobId]) => store.getServiceJob(jobId, user.id),
  createServiceJob: (store, user, [input]) => store.createServiceJob(user.id, input),
  createQuickService: (store, user, [input]) => store.createQuickService(user.id, input),
  assignServiceTechnician: (store, user, [input]) => store.assignServiceTechnician(user.id, input.jobId, input.technicianId),
  transitionServiceJob: (store, user, [input]) => store.transitionServiceJob(user.id, input.jobId, input.status, input),
  recordJobPayment: (store, user, [input]) => store.recordJobPayment(user.id, input),
  reverseJobPayment: (store, user, [input]) => store.reverseJobPayment(user.id, input),
  completeJobPaymentReversal: (store, user, [reversalId]) => store.completeJobPaymentReversal(user.id, reversalId),
  getCustomerHistory: (store, user, [customerId]) => store.getCustomerHistory(customerId, user.id),
  getRepairServiceReport: (store, user, [startDate, endDate]) => store.getRepairServiceReport(startDate, endDate, user.id),
  getPromotions: (store) => store.listPromotions(),
  savePromotion: (store, user, [input]) => store.savePromotion(input, user.id),
  getExpenses: (store) => store.listExpenses(),
  recordExpense: (store, user, [input]) => store.recordExpense(user.id, input),
  getFinancialSummary: (store) => store.getFinancialSummary(),
  getAccounts: (store) => store.listAccounts(),
  saveAccount: (store, user, [input]) => store.saveAccount(input, user.id),
  setAccountActive: (store, user, [id, active]) => store.setAccountActive(id, active, user.id),
  getPermissions: (store, _user, [role]) => store.listPermissions(role),
  setPermission: (store, _user, [input]) => store.setPermission(input.role, input.permission, input.allowed),
  getAuditLog: (store) => store.listAuditLog(),
  getDashboardData: (store) => store.getDashboard(),
  getSupermarketDashboard: (store) => store.getSupermarketDashboard(),
  getDepartments: (store) => store.listDepartments(),
  saveDepartment: (store, _user, [input]) => store.saveDepartment(input),
  getCategories: (store, _user, [departmentId]) => store.listCategories(departmentId),
  saveCategory: (store, _user, [input]) => store.saveCategory(input),
  getSuppliers: (store) => store.listSuppliers(),
  saveSupplier: (store, _user, [input]) => store.saveSupplier(input),
  getPurchases: (store, _user, [supplierId]) => store.listPurchases(supplierId),
  receivePurchase: (store, user, [input]) => store.receivePurchase(input, user.id),
  getStockMovements: (store) => store.listStockMovements(),
  getBatches: (store) => store.listBatches(),
  getPurchaseWorkflow: (store, user) => store.getPurchaseWorkflow(user.id),
  createPurchaseRequest: (store, user, [input]) => store.createPurchaseRequest(user.id, input),
  createPurchaseOrder: (store, user, [input]) => store.createPurchaseOrder(user.id, input),
  receivePurchaseOrder: (store, user, [input]) => store.receivePurchaseOrder(user.id, input),
  recordSupplierInvoice: (store, user, [input]) => store.recordSupplierInvoice(user.id, input),
  recordSupplierInvoicePayment: (store, user, [input]) => store.recordSupplierInvoicePayment(user.id, input),
  importProducts: (store, user, [records]) => store.importProducts(records, user.id),
}

const MUTATING_OPERATIONS = new Set([
  'createProductFamily', 'assignProductFamily', 'addProduct', 'updateProduct', 'setProductActive',
  'addProductBarcode', 'saveUnitConversion', 'adjustStock', 'checkout', 'completePosSale',
  'advancedCheckout', 'openShift', 'savePosConfiguration', 'closeShift', 'recordShiftMovement',
  'holdTransaction', 'resumeHeldTransaction', 'cancelHeldTransaction', 'createRefund',
  'updateReceiptDetails', 'voidSale', 'saveCustomer', 'recordCustomerPayment',
  'recordCustomerPayments', 'saveCreditor', 'createBranch', 'writeOffExpiredBatch',
  'recordCreditorTransaction', 'saveServiceCategory', 'setServiceCategoryActive', 'saveService',
  'setServiceAvailable', 'createRepairJob', 'assignRepairTechnician', 'updateRepairDiagnosis',
  'transitionRepairJob', 'addRepairPart', 'updateRepairPartStatus', 'createServiceJob',
  'createQuickService', 'assignServiceTechnician', 'transitionServiceJob', 'recordJobPayment',
  'reverseJobPayment', 'completeJobPaymentReversal', 'savePromotion', 'recordExpense',
  'saveAccount', 'setAccountActive', 'setPermission', 'saveDepartment', 'saveCategory',
  'saveSupplier', 'receivePurchase', 'createPurchaseRequest', 'createPurchaseOrder',
  'receivePurchaseOrder', 'recordSupplierInvoice', 'recordSupplierInvoicePayment', 'importProducts',
])

const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function runBusinessOperation(runtime, operationName, args, requestId) {
  if (!runtime || typeof runtime.withBusinessStore !== 'function') {
    throw new Error('Cloud business store is unavailable.')
  }
  if (typeof operationName !== 'string' || !Object.hasOwn(operations, operationName)) {
    const error = new Error('This business operation is not available in the web app yet.')
    error.code = 'UNSUPPORTED_BUSINESS_OPERATION'
    throw error
  }
  if (!Array.isArray(args) || args.length > 16) {
    throw new Error('Business operation arguments are invalid.')
  }
  const requestMetadata = MUTATING_OPERATIONS.has(operationName)
    ? { operation: operationName, args, requestId }
    : null
  if (requestMetadata && (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId))) {
    const error = new Error('A unique request identifier is required for changes made in the web app.')
    error.code = 'INVALID_BUSINESS_REQUEST_ID'
    throw error
  }
  return runtime.withBusinessStore(
    ({ store, user }) => operations[operationName](store, user, args),
    requestMetadata,
  )
}

module.exports = { runBusinessOperation }

const { contextBridge, ipcRenderer } = require('electron')

// Expose protected methods for renderer process
contextBridge.exposeInMainWorld('api, {
  // Dashboard data
  getDashboardData: () => ipcRenderer.invoke('get-dashboard-data'),
  
  // Product management
  getProducts: () => ipcRenderer.invoke('get-products'),
  addProduct: (product: any) => ipcRenderer.invoke('add-product', product),
  updateProduct: (id: string, product: any) => ipcRenderer.invoke('update-product', id, product),
  deleteProduct: (id: string) => ipcRenderer.invoke('delete-product', id),
  
  // POS operations
  getProductsForPOS: () => ipcRenderer.invoke('get-products-for-pos'),
  addToCart: (productId: string, quantity: number) => ipcRenderer.invoke('add-to-cart', productId, quantity),
  removeFromCart: (itemId: string) => ipcRenderer.invoke('remove-from-cart', itemId),
  checkout: (paymentMethod: string, phoneNumber?: string) => ipcRenderer.invoke('checkout', paymentMethod, phoneNumber),
  
  // M-PESA
  initiateMPesaSTKPush: (phone: string, amount: number) => ipcRenderer.invoke('initiate-mpesa', phone, amount),
  getMPesaStatus: (transactionId: string) => ipcRenderer.invoke('get-mpesa-status', transactionId),
  
  // User authentication
  login: (credentials: { phone: string; password: string }) => ipcRenderer.invoke('login', credentials),
  logout: () => ipcRenderer.invoke('logout'),
  changePassword: (oldPassword: string, newPassword: string) => ipcRenderer.invoke('change-password', oldPassword, newPassword),
  
  // Inventory
  receiveStock: (productId: string, quantity: number, supplier: string) => ipcRenderer.invoke('receive-stock', productId, quantity, supplier),
  adjustStock: (productId: string, quantity: number, type: string) => ipcRenderer.invoke('adjust-stock', productId, quantity, type),
  
  // Reports
  getReports: (type: string, dateRange: string) => ipcRenderer.invoke('get-reports', type, dateRange),
  
  // Customers
  getCustomers: () => ipcRenderer.invoke('get-customers'),
  addCustomer: (customer: any) => ipcRenderer.invoke('add-customer', customer),
  
  // Suppliers
  getSuppliers: () => ipcRenderer.invoke('get-suppliers'),
  addSupplier: (supplier: any) => ipcRenderer.invoke('add-supplier', supplier),
  
  // Expenses
  addExpense: (expense: any) => ipcRenderer.invoke('add-expense', expense),
  getExpenses: () => ipcRenderer.invoke('get-expenses'),
  
  // Settings
  getSettings: () => ipcRenderer.invoke('get-settings'),
  updateSettings: (settings: any) => ipcRenderer.invoke('update-settings', settings),
  
  // Backup
  createBackup: () => ipcRenderer.invoke('create-backup'),
  restoreBackup: (backupPath: string) => ipcRenderer.invoke('restore-backup', backupPath),
  
  // Marketing
  createCampaign: (campaign: any) => ipcRenderer.invoke('create-campaign', campaign),
  getCampaigns: () => ipcRenderer.invoke('get-campaigns'),
})
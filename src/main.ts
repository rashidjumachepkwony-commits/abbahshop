import { app, BrowserWindow, ipcMain } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import bcrypt from 'bcrypt'

let mainWindow: BrowserWindow | null

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    show: false,
  })

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
    .then(() => {
      mainWindow?.show()
    })
    .catch(err => {
      console.error('Failed to load app:', err)
    })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

app.whenReady().then(() => {
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

ipcMain.handle('get-app-version', async () => {
  return app.getVersion()
})

ipcMain.handle('minimize-window', async () => {
  if (mainWindow) {
    mainWindow.minimize()
  }
})

ipcMain.handle('maximize-window', async () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.restore()
    } else {
      mainWindow.maximize()
    }
  }
})

ipcMain.handle('close-window', async () => {
  if (mainWindow) {
    mainWindow.close()
  }
})

// Authentication handlers
ipcMain.handle('login', async (_, credentials: { phone: string; password: string }) => {
  // Try to find user in database first
  try {
    const user = await prisma?.user.findUnique({
      where: { phone: credentials.phone },
    })

    if (!user) {
      // Fallback to hardcoded users for initial setup
      const saltRounds = 10
      const defaultUsers = [
        { phone: '254700100000', password: await bcrypt.hash('owner123', saltRounds), role: 'owner' },
        { phone: '254700100001', password: await bcrypt.hash('cashier123', saltRounds), role: 'cashier' },
        { phone: '254700100002', password: await bcrypt.hash('storekeeper123', saltRounds), role: 'storekeeper' },
      ]

      const defaultUser = defaultUsers.find(u => u.phone === credentials.phone)
      if (!defaultUser) {
        return { success: false, error: 'Invalid phone number or password' }
      }

      const validPassword = await bcrypt.compare(credentials.password, defaultUser.password)
      if (!validPassword) {
        return { success: false, error: 'Invalid phone number or password' }
      }

      return { success: true, user: { id: defaultUser.role, name: defaultUser.role, phone: defaultUser.phone, role: defaultUser.role } }
    }

    // Verify password against hashed password in database
    const validPassword = await bcrypt.compare(credentials.password, user.password)
    if (!validPassword) {
      return { success: false, error: 'Invalid phone number or password' }
    }

    return { success: true, user: { id: user.id, name: user.name, phone: user.phone, role: user.role } }
  } catch (error) {
    console.error('Login error:', error)
    return { success: false, error: 'Authentication system error' }
  }
})

ipcMain.handle('logout', async () => {
  return { success: true }
})

ipcMain.handle('get-current-user', async () => {
  return null
})

// Dashboard data handler
ipcMain.handle('get-dashboard-data', async () => {
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)

  // Mock dashboard data
  return {
    todaySales: 150000,
    todayProfit: 45000,
    transactionCount: 245,
    cashReceived: 85000,
    mpesaReceived: 65000,
    outstandingCredit: 12000,
    totalInventoryValue: 250000,
    lowStockProducts: 8,
    bestSellingProducts: [
      { id: '1', name: 'Maize Flour 2kg', sellingPrice: 850 },
      { id: '2', name: 'Sugar 1kg', sellingPrice: 420 },
      { id: '3', name: 'Cooking Oil 1L', sellingPrice: 1200 },
      { id: '4', name: 'Rice 1kg', sellingPrice: 180 },
      { id: '5', name: 'Bread Loaf', sellingPrice: 100 },
    ],
    recentTransactions: [
      { id: '1', product: 'Maize Flour 2kg', total: 850, date: 'Today', paymentMethod: 'Cash' },
      { id: '2', product: 'Sugar 1kg', total: 420, date: 'Today', paymentMethod: 'M-PESA' },
      { id: '3', product: 'Cooking Oil 1L', total: 1200, date: 'Today', paymentMethod: 'Cash' },
    ],
  }
})
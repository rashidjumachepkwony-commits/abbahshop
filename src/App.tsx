import React, { useEffect, useState } from 'react'
import { api } from './preload'
import Dashboard from './Pages/Dashboard'
import LandingScreen from './Components/LoginScreen'

const App: React.FC = () => {
  const [showLogin, setShowLogin] = useState(true)
  const [user, setUser] = useState<any>(null)

  useEffect(() => {
    // Check if there's a cached user session
    const cachedUser = localStorage.getItem('abbah-shop-user')
    if (cachedUser) {
      setUser(JSON.parse(cachedUser))
      setShowLogin(false)
    }
  }, [])

  const handleLogin = async (credentials: { phone: string; password: string }) => {
    const result = await api.login(credentials)
    if (result.success && result.user) {
      setUser(result.user)
      localStorage.setItem('abbah-shop-user', JSON.stringify(result.user))
      setShowLogin(false)
    } else {
      alert(result.error || 'Login failed')
    }
  }

  const handleLogout = () => {
    setUser(null)
    localStorage.removeItem('abbah-shop-user')
    setShowLogin(true)
  }

  if (showLogin) {
    return React.createElement(LandingPage, { onLogin: handleLogin })
  }

  // Dashboard view - show based on user role
  if (!user) {
    return React.createElement('div', null)
  }

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900">
      <nav className="bg-green-900 text-white">
        <div className="max-w-7xl mx-auto px-6 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 bg-green-600 rounded flex items-center justify-center">
                <span className="text-white font-bold">A</span>
              </div>
              <div>
                <h1 className="text-xl font-bold">ABBAH SHOP</h1>
                <p className="text-green-200 text-sm">Retail Management System</p>
              </div>
            </div>
            <div className="flex items-center space-x-2">
              <span className="text-green-200 text-sm">Welcome, {user.name}</span>
              <img
                src="/placeholder-avatar.png"
                alt="User"
                className="w-8 h-8 rounded-full"
              />
            </div>
          </div>
        </div>
      </nav>

      <main className="max-w-7xl mx-auto p-6">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 mb-8">
          {/* Dashboard cards will be rendered here based on role */}
          <div className="bg-white rounded-lg p-6 shadow-sm">
            <h3 className="text-lg font-bold text-gray-800 mb-4">Dashboard</h3>
            <p className="text-gray-600">Logged in as: {user.role}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          <Dashboard />
        </div>
      </main>
    </div>
  )
}

export default App
import React, { useState } from 'react'
import type { LoginResult } from '../api'

interface LoginScreenProps {
  onLogin: (credentials: { phone: string; password: string }) => Promise<LoginResult>
}

const LoginScreen: React.FC<LoginScreenProps> = ({ onLogin }) => {
  const [phone, setPhone] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)

  const handleLogin = async () => {
    setError(null)
    if (phone.length < 8) {
      setError('Please enter a valid phone number')
      return
    }
    if (password.length < 6) {
      setError('Please enter a valid password')
      return
    }

    try {
      const result = await onLogin({ phone, password })
      if (!result.success) setError(result.error || 'Login failed')
    } catch (loginError) {
      console.error('Login failed:', loginError)
      setError('Unable to sign in')
    }
  }

  return (
    <div className="min-h-screen bg-green-900 text-white flex items-center justify-center p-4">
      <div className="max-w-md w-full space-y-6 p-8 bg-white/10 rounded-lg backdrop-blur-sm">
        <div>
          <h2 className="text-2xl font-bold text-gold mb-2">ABBAH SHOP</h2>
          <p className="text-opacity-75">Retail Management System</p>
        </div>

        {error && (
          <div className="bg-red-100/20 text-red-300 rounded p-3 mb-6">
            {error}
          </div>
        )}

        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-2">Phone Number</label>
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              type="tel"
              placeholder="+2547XXXXXXXX"
              className="w-full bg-white/5 border border-white/10 rounded px-4 py-3 text-white placeholder-white/30 focus:outline-none focus:border-green-300"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-2">Password</label>
            <input
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              type="password"
              className="w-full bg-white/5 border border-white/10 rounded px-4 py-3 text-white placeholder-white/30 focus:outline-none focus:border-green-300"
            />
          </div>

          <button
            onClick={handleLogin}
            className="w-full bg-green-600 text-white px-6 py-3 rounded-md font-medium hover:bg-green-700 transition-colors"
          >
            Login
          </button>
        </div>

        <div className="mt-8 text-opacity-60 text-sm">
          <p>Forgot password?</p>
        </div>
      </div>
    </div>
  )
}

export default LoginScreen
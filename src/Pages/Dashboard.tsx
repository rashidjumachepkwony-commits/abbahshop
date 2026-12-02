import React from 'react'
import DashboardCards from '../Components/DashboardCards'
import RecentTransactions from '../Components/RecentTransactions'
import SalesChart from '../Components/SalesChart'

const Dashboard: React.FC = () => {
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
              <span className="text-green-200 text-sm">Welcome, Owner</span>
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
          <DashboardCards />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          <SalesChart />
          <RecentTransactions />
        </div>
      </main>
    </div>
  )
}

export default Dashboard
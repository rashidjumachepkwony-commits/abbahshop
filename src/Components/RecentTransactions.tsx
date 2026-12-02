import React from 'react'

interface Transaction {
  id: string
  product: string
  quantity: number
  total: number
  date: string
  paymentMethod: string
}

const RecentTransactions: React.FC = () => {
  const transactions: Transaction[] = [
    { id: '1', product: 'Maize Flour 2kg', quantity: 5, total: 850, date: 'Today', paymentMethod: 'Cash' },
    { id: '2', product: 'Sugar 1kg', quantity: 3, total: 420, date: 'Today', paymentMethod: 'M-PESA' },
    { id: '3', product: 'Cooking Oil 1L', quantity: 2, total: 1,200, date: 'Today', paymentMethod: 'Cash' },
    { id: '4', product: 'Rice 1kg', quantity: 10, total: 1,800, date: 'Yesterday', paymentMethod: 'Credit' },
    { id: '5', product: 'Bread Loaf', quantity: 6, total: 600, date: 'Yesterday', paymentMethod: 'Cash' },
  ]

  return (
    <div className="bg-white rounded-lg p-6 shadow-sm">
      <h3 className="text-lg font-bold text-gray-800 mb-4">Recent Transactions</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-full bg-white rounded-lg shadow-sm">
          <thead>
            <tr className="border-b text-gray-600">
              <th className="p-4 text-left text-sm font-medium">Product</th>
              <th className="p-4 text-left text-sm font-medium">Qty</th>
              <th className="p-4 text-left text-sm font-medium">Total</th>
              <th className="p-4 text-left text-sm font-medium">Date</th>
              <th className="p-4 text-left text-sm font-medium">Payment</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map((tx) => (
              <tr key={tx.id} className="border-b">
                <td className="p-4 text-gray-700">{tx.product}</td>
                <td className="p-4 text-gray-600">{tx.quantity}</td>
                <td className="p-4 text-gray-700">Ksh {tx.total}</td>
                <td className="p-4 text-gray-500 text-xs">{tx.date}</td>
                <td className="p-4 text-gray-500 text-xs">{tx.paymentMethod}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export default RecentTransactions
import React from 'react'

interface CardProps {
  title: string
  value: string | number
  subtitle: string
  icon: string
  color: string
}

const DashboardCards: React.FC = () => {
  const cards: CardProps[] = [
    { title: 'Today\'s Sales', value: '0', subtitle: 'Total revenue', icon: '💰', color: 'green-500' },
    { title: 'Today\'s Profit', value: '0', subtitle: 'Net profit', icon: '📈', color: 'green-400' },
    { title: 'Transactions', value: '0', subtitle: 'Number of sales', icon: '🛒', color: 'green-300' },
    { title: 'Cash Received', value: '0', subtitle: 'Cash payments', icon: '💵', color: 'green-200' },
    { title: 'M-PESA Received', value: '0', subtitle: 'Mobile payments', icon: '📱', color: 'green-100' },
    { title: 'Outstanding Credit', value: '0', subtitle: 'Credit sales', icon: '📋', color: 'amber-500' },
  ]

  return (
    <div className="space-y-4">
      {cards.map((card, index) => (
        <div
          key={index}
          className={`bg-white rounded-lg p-6 shadow-sm ${card.color}/10 border border-${card.color}/20`}
        >
          <div className="flex items-baseline justify-between mb-2">
            <span className="text-sm text-gray-400">{card.title}</span>
            <span className="text-xs text-gray-400 capitalize">{card.subtitle}</span>
          </div>
          <h3 className="text-3xl font-bold text-{card.color}-600">{card.value}</h3>
          <div className="mt-2 text-sm text-gray-400">
            <span className="mr-2">{card.icon}</span>
            Available
          </div>
        </div>
      ))}
    </div>
  )
}

export default DashboardCards
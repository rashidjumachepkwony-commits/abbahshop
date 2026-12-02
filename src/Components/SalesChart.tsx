import React from 'react'
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts'

interface SalesChartProps {
  data: { name: string; uv: number; pay: number }[]
}

const SalesChart: React.FC<SalesChartProps> = ({ data }) => {
  return (
    <div className="bg-white rounded-lg p-6 shadow-sm">
      <h3 className="text-lg font-bold text-gray-800 mb-6">Daily Sales</h3>
      <ResponsiveContainer width="100%" height={300}>
        <BarChart data={data} margin={{ top: 20, right: 30, left: 0, bottom: 5 }}>
          <XAxis dataKey="name" stroke="#8884" />
          <YAxis />
          <Tooltip />
          <Bar dataKey="uv" fill="#84cc16" />
          <Bar dataKey="pay" fill="#84cc16" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

export default SalesChart
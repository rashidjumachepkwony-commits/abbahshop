import React, { useEffect, useState } from 'react'
import { api } from '../preload'

interface Product {
  id: string
  barcode: string
  name: string
  category: string
  description: string
  buyingPrice: number
  sellingPrice: number
  currentStock: number
  minimumStockLevel: number
  unitOfMeasurement: string
  supplier: string | null
  imageUrl: string | null
  isActive: boolean
  dateCreated: string
  lastUpdated: string
}

interface Category {
  id: string
  name: string
  description: string | null
}

const ProductList: React.FC = () => {
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<'' | null>(null)

  useEffect(() => {
    loadProducts()
  }, [])

  const loadProducts = async () => {
    try {
      setLoading(true)
      const result = await api.getProducts()
      if (result.success && result.products) {
        setProducts(result.products as Product[])
      }
      if (result.error) setError(result.error)
    } catch (err) {
      setError('Failed to load products')
      console.error(err)
    } finally {
      setLoading(false)
    }
  }

  if (products.length === 0 && !loading) {
    return <div className="p-8 text-center text-gray-500">No products found. Add your first product to get started.</div>
  }

  return (
    <div className="bg-white rounded-lg shadow-sm p-4">
      <h3 className="text-lg font-bold text-green-900 mb-4">
        <span className="text-gold">Product Management</span>
      </h3>
      <p className="text-gray-600">Products: {products.length}</p>
      <table className="w-full min-w-full">
        <thead>
          <tr className="border-b text-gray-600">
            <th className="p-4 text-left text-sm font-medium">Barcode</th>
            <th className="p-4 text-left text-sm font-medium">Product Name</th>
            <th className="p-4 text-left text-sm font-medium">Category</th>
            <th className="p-4 text-left text-sm font-medium">Stock</th>
            <th className="p-4 text-left text-sm font-medium">Unit</th>
            <th className="p-4 text-left text-sm font-medium">Buy Price</th>
            <th className="p-4 text-left text-sm font-medium">Sell Price</th>
            <th className="p-4 text-left text-sm font-medium">Actions</th>
          </tr>
        </thead>
        <tbody>
          {products.map((product: Product) => (
            <tr key={product.id} className="border-b">
              <td className="p-4 text-gray-600 text-sm">{product.barcode}</td>
              <td className="p-4 text-gray-700 text-sm">{product.name}</td>
              <td className="p-4 text-gray-600 text-sm">{product.category || 'Uncategorized'}</td>
              <td className="p-4 text-gray-600 text-sm">{product.currentStock}</td>
              <td className="p-4 text-gray-600 text-sm">{product.unitOfMeasurement}</td>
              <td className="p-4 text-gray-600 text-sm">Ksh {product.buyingPrice}</td>
              <td className="p-4 text-gray-600 text-sm">Ksh {product.sellingPrice}</td>
              <td className="p-4 text-gray-600 text-sm">
                <button className="text-green-600 text-sm hover:underline">Edit</button>
                <button className="text-red-600 text-sm hover:underline" style={{marginLeft:'8px'}}>Deactivate</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default ProductList
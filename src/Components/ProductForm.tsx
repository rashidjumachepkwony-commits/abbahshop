import React from 'react'
import { api } from '../preload'

interface ProductFormProps {
  product?: {
    id: string
    name: string
    barcode: string
    sellingPrice: number
    currentStock: number
  }
  onSave: (product: any) => void
  onClose: () => void
  mode: 'add' | 'edit'
}

const ProductForm: React.FC<ProductFormProps> = ({ product, onSave, onClose, mode }) => {
  const [formData, setFormData] = React.useState({
    name: product?.name || '',
    barcode: product?.barcode || '',
    sellingPrice: product?.sellingPrice || 0,
    currentStock: product?.currentStock || 0,
  })

  const [error, setError] = React.useState<string | null>(null)

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFormData(prev => ({
      ...prev,
      [e.target.name]: e.target.valueAsNumber || e.target.value,
    }))
  }

  const handleSubmit = async () => {
    setError('')

    if (!formData.name.trim()) {
      setError('Product name is required')
      return
    }
    if (formData.sellingPrice <= 0) {
      setError('Selling price must be greater than 0')
      return
    }

    try {
      const result = await api.updateProduct(formData.id || '', {
        name: formData.name,
        barcode: formData.barcode,
        sellingPrice: formData.sellingPrice,
        currentStock: formData.currentStock,
      })
      if (result.success) {
        onSave(result.product || formData)
      } else {
        setError(result.error || 'Failed to save product')
      }
    } catch (err) {
      setError('Failed to save product')
      console.error(err)
    }
  }

  return (
    <div className="bg-white rounded-lg shadow-sm p-4">
      <h3 className="text-bold text-green-900 mb-4">
        {mode === 'add' ? 'Add Product' : 'Edit Product'}
      </h3>
      {error && <p className="text-red-500">{error}</p>}
      <form onSubmit={handleSubmit} className="space-y-3">
        <div>
          <label>Product Name</label>
          <input
            type="text"
            name="name"
            value={formData.name}
            onChange={handleChange}
            required
            className="w-full bg-white/5 border border-gray-300 rounded px-3 py-2"
          />
        </div>
        <div>
          <label>Barcode</label>
          <input
            type="text"
            name="barcode"
            value={formData.barcode}
            onChange={handleChange}
            className="w-full bg-white/5 border border-gray-300 rounded px-3 py-2"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label>Selling Price (Ksh)</label>
            <input
              type="number"
              name="sellingPrice"
              value={formData.sellingPrice}
              onChange={handleChange}
              required
              className="w-full bg-white/5 border border-gray-300 rounded px-3 py-2"
            />
          </div>
          <div>
            <label>Stock</label>
            <input
              type="number"
              name="currentStock"
              value={formData.currentStock}
              onChange={handleChange}
              required
              className="w-full bg-white/5 border border-gray-300 rounded px-3 py-2"
            />
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="px-4 py-2 bg-green-600 text-white rounded-md hover:bg-green-700"
            disabled={!formData.name.trim()}
          >
            {mode === 'add' ? 'Add' : 'Update'}
          </button>
        </div>
      </form>
    </div>
  )
}

export default ProductForm
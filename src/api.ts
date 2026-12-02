export interface LoginResult {
  success: boolean
  user?: {
    id: string
    name: string
    phone: string
    role: string
  }
  error?: string
}

export const api = window.api

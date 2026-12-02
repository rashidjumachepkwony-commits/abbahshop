import type { LoginResult } from './api'

declare global {
  interface Window {
    api: {
      getAppVersion: () => Promise<string>
      login: (credentials: { phone: string; password: string }) => Promise<LoginResult>
    }
  }
}

export {}

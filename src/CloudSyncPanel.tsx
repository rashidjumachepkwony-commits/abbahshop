import React, { useEffect, useState } from 'react'
import { api } from './api'

const DEFAULT_CLOUD_API_URL = 'https://abbah-shop-online.rashidjumachepkwony.workers.dev'

type CloudSyncStatus = Awaited<ReturnType<typeof api.getCloudSyncStatus>>

export default function CloudSyncPanel() {
  const [status, setStatus] = useState<CloudSyncStatus | null>(null)
  const [apiBaseUrl, setApiBaseUrl] = useState(DEFAULT_CLOUD_API_URL)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState<'loading' | 'saving' | 'testing' | 'syncing' | 'activating' | 'pairing' | ''>('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [activation, setActivation] = useState<{ activationCode: string; expiresAt: string } | null>(null)
  const [setupCode, setSetupCode] = useState('')

  async function refreshStatus() {
    const result = await api.getCloudSyncStatus()
    setStatus(result)
    setApiBaseUrl(result.apiBaseUrl || DEFAULT_CLOUD_API_URL)
  }

  useEffect(() => {
    setBusy('loading')
    void refreshStatus().catch((loadError: unknown) => {
      setError(loadError instanceof Error ? loadError.message : 'Unable to load cloud sync status.')
    }).finally(() => setBusy(''))
  }, [])

  async function saveSettings(event: React.FormEvent) {
    event.preventDefault()
    setBusy('saving')
    setMessage('')
    setError('')
    try {
      const saved = await api.saveCloudSyncConfig({ apiBaseUrl, token: token || undefined })
      setStatus(saved)
      setToken('')
      setActivation(null)
      setMessage('Cloud connection saved securely on this computer.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save cloud sync settings.')
    } finally {
      setBusy('')
    }
  }

  async function pairBusinessCloud(event: React.FormEvent) {
    event.preventDefault()
    setBusy('pairing')
    setMessage('')
    setError('')
    try {
      const result = await api.pairCloudTenant({ apiBaseUrl, setupCode: setupCode.trim() })
      setStatus(result)
      setSetupCode('')
      setToken('')
      setMessage(`This desktop is securely paired with ${result.businessName || 'the business'} (${result.businessCode || 'business cloud'}).`)
    } catch (pairError) {
      setError(pairError instanceof Error ? pairError.message : 'Unable to pair this business with cloud sync.')
    } finally {
      setBusy('')
    }
  }

  async function testConnection() {
    setBusy('testing')
    setMessage('')
    setError('')
    try {
      const result = await api.testCloudSync()
      setMessage(`Connection verified. ${result.records.toLocaleString()} cloud records and ${result.changes.toLocaleString()} activity changes are stored.`)
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : 'Cloud connection test failed.')
    } finally {
      setBusy('')
    }
  }

  async function syncNow() {
    setBusy('syncing')
    setMessage('')
    setError('')
    try {
      const result = await api.runCloudSync()
      await refreshStatus()
      setMessage(`Sync complete: ${result.snapshotRecords.toLocaleString()} records in the initial snapshot and ${result.uploadedChanges.toLocaleString()} queued changes uploaded.`)
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : 'Cloud sync failed.')
    } finally {
      setBusy('')
    }
  }

  async function createActivationCode() {
    if (!window.confirm('Create a one-time owner admin activation code? Anyone with the code and the owner phone number can set a new dashboard password until it expires.')) return
    setBusy('activating')
    setMessage('')
    setError('')
    setActivation(null)
    try {
      const result = await api.createOwnerActivationCode()
      setActivation(result)
      setMessage('One-time activation code created. It expires in 15 minutes and is invalidated after use.')
    } catch (activationError) {
      setError(activationError instanceof Error ? activationError.message : 'Unable to create the owner activation code.')
    } finally {
      setBusy('')
    }
  }

  const onlineAddress = status?.apiBaseUrl ? `${status.apiBaseUrl}/online` : ''

  return (
    <section className="panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">OFFLINE-FIRST · OWNER-ONLY CLOUD VIEW</p>
          <h3>Online access and business activity sync</h3>
          <p className="muted">ABBAH SHOP keeps working locally when the internet is unavailable. Changes are queued on this PC and retried when it reconnects.</p>
        </div>
      </div>
      <div className="alert info">
        The first sync uploads existing business records, including customer contact details, sales, payments, stock, purchases, repairs, and audit history. Password hashes, licence/recovery material, device configuration, and local receipt images/files are excluded. This does not monitor general PC activity. Free hosting may pause or reach limits and is not a guaranteed backup.
      </div>
      <form className="product-form" onSubmit={(event) => void pairBusinessCloud(event)}>
        <label>Cloud API URL
          <input required type="url" placeholder="https://your-cloud-service.example" value={apiBaseUrl} onChange={(event) => setApiBaseUrl(event.target.value)} />
        </label>
        <label>One-time business setup code
          <input required autoComplete="off" value={setupCode} onChange={(event) => setSetupCode(event.target.value.trim())} placeholder="Provided with the ABBAH SHOP license" />
        </label>
        <div className="form-actions">
          <button className="button primary" type="submit" disabled={Boolean(busy) || !setupCode.trim()}>{busy === 'pairing' ? 'Pairing securely…' : status?.tenantId ? 'Pair another business' : 'Pair this business'}</button>
          {status?.configured && <button className="button secondary" type="button" disabled={Boolean(busy)} onClick={() => void testConnection()}>{busy === 'testing' ? 'Testing…' : 'Test connection'}</button>}
          {status?.configured && <button className="button secondary" type="button" disabled={Boolean(busy)} onClick={() => void syncNow()}>{busy === 'syncing' ? 'Syncing…' : status?.initialSnapshotComplete ? 'Sync now' : 'Start first sync'}</button>}
        </div>
      </form>
      {status?.configured && !status.tenantId && (
        <details className="nested-panel">
          <summary>Existing shared-token connection settings</summary>
          <p className="small muted">For legacy installations only. New customer setups should use the one-time business setup code above.</p>
          <form className="product-form" onSubmit={(event) => void saveSettings(event)}>
            <label>Cloud sync token
              <input
                type="password"
                autoComplete="new-password"
                placeholder="Leave blank to keep the saved token"
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
            <div className="form-actions">
              <button className="button secondary" type="submit" disabled={Boolean(busy)}>{busy === 'saving' ? 'Saving…' : 'Save legacy connection'}</button>
            </div>
          </form>
        </details>
      )}
      {message && <div className="alert success" role="status">{message}</div>}
      {error && <div className="alert error" role="alert">{error}</div>}
      {status?.configured && (
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h4>Online owner admin access</h4>
              <p className="muted">After the first sync, create a one-time code to activate the owner dashboard password{status.tenantId ? ` for ${status.businessCode || 'this business'}` : ''}.</p>
            </div>
          </div>
          <button
            className="button secondary"
            type="button"
            disabled={!status.initialSnapshotComplete || Boolean(busy)}
            onClick={() => void createActivationCode()}
          >
            {busy === 'activating' ? 'Creating code…' : 'Create one-time activation code'}
          </button>
          {!status.initialSnapshotComplete && <p className="small muted">Complete the first business-data sync before activating online admin access.</p>}
          {status.tenantId && <p className="small muted">Enter the business code <strong>{status.businessCode || status.tenantId}</strong> on the online dashboard to access only this business’s data.</p>}
          {activation && (
            <div className="alert info" role="status">
              <p>Open the online dashboard, choose <strong>Activate owner admin access</strong>, and enter this code with the owner phone number.</p>
              <p><code>{activation.activationCode}</code></p>
              <p className="small">Expires: {new Date(activation.expiresAt).toLocaleString()}</p>
              <p className="small">Treat this code like a password. Do not send it in chat.</p>
            </div>
          )}
        </section>
      )}
      {status?.tenantId && (
        <div className="alert info">
          Business cloud data and owner-dashboard access are isolated under <strong>{status.businessCode || status.tenantId}</strong>.
        </div>
      )}
      {status?.configured && (
        <div className="small muted">
          <p>Cloud dashboard address: <strong>{onlineAddress}</strong></p>
          <p>{status.initialSnapshotComplete ? 'Initial business history snapshot completed.' : 'Initial history snapshot has not completed yet.'}</p>
          <p>Queued changes: {status.pending.toLocaleString()} · Synced changes: {status.synced.toLocaleString()}</p>
          {status.lastSyncAt && <p>Last successful sync: {new Date(status.lastSyncAt).toLocaleString()}</p>}
          {status.lastError && <p className="error-text">Last sync error: {status.lastError}</p>}
        </div>
      )}
    </section>
  )
}

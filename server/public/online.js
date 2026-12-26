import {
  createOwnerPasswordSalt,
  deriveOwnerPasswordVerifier,
} from './owner-password.mjs'

const message = document.getElementById('message')
const loginPanel = document.getElementById('login-panel')
const activationPanel = document.getElementById('activation-panel')
const dashboard = document.getElementById('dashboard')
const loginForm = document.getElementById('login-form')
const activationForm = document.getElementById('activation-form')
const businessCodeInput = document.getElementById('business-code')
const phoneInput = document.getElementById('phone')
const passwordInput = document.getElementById('password')
const logoutButton = document.getElementById('logout')
const tableName = document.getElementById('table-name')
const recordsHead = document.getElementById('records-head')
const recordsBody = document.getElementById('records-body')
const activityList = document.getElementById('activity')
const pageLabel = document.getElementById('page-label')

let page = 0
const pageSize = 50
const requestedBusinessCode = new URLSearchParams(location.search).get('businessCode')
  || sessionStorage.getItem('abbah-business-code')
  || ''
businessCodeInput.value = requestedBusinessCode

function getBusinessCode() {
  const value = businessCodeInput.value.trim().toUpperCase()
  if (value) sessionStorage.setItem('abbah-business-code', value)
  else sessionStorage.removeItem('abbah-business-code')
  return value
}

function showMessage(text, isError = false) {
  message.textContent = text
  message.className = isError ? 'message error' : 'message'
}

async function request(path, options = {}) {
  const { headers, ...requestOptions } = options
  const businessCode = getBusinessCode()
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...requestOptions,
    headers: {
      'Content-Type': 'application/json',
      ...(businessCode ? { 'X-Abbah-Business-Code': businessCode } : {}),
      ...(headers || {}),
    },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status}).`)
    error.status = response.status
    throw error
  }
  return body
}

function formatValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function renderTable(records) {
  recordsHead.replaceChildren()
  recordsBody.replaceChildren()
  const columns = [...new Set(records.flatMap((record) => Object.keys(record)))]
    .filter((key) => !['id'].includes(key))
    .slice(0, 10)
  if (columns.length === 0) {
    recordsBody.textContent = 'No records have synced for this selection.'
    pageLabel.textContent = 'No records'
    return
  }

  const heading = document.createElement('tr')
  for (const column of columns) {
    const cell = document.createElement('th')
    cell.textContent = column.replaceAll('_', ' ')
    heading.append(cell)
  }
  recordsHead.append(heading)

  for (const record of records) {
    const row = document.createElement('tr')
    for (const column of columns) {
      const cell = document.createElement('td')
      cell.textContent = formatValue(record[column])
      row.append(cell)
    }
    recordsBody.append(row)
  }
  pageLabel.textContent = `Page ${page + 1} · ${records.length} record${records.length === 1 ? '' : 's'}`
}

function renderActivity(items) {
  activityList.replaceChildren()
  if (items.length === 0) {
    activityList.textContent = 'No activity records have synced yet.'
    return
  }
  for (const item of items) {
    const entry = document.createElement('div')
    entry.className = 'activity'
    const description = document.createElement('div')
    const title = document.createElement('strong')
    title.textContent = item.action || `${item.operation || 'changed'} · ${item.table_name || item.entity_type || 'record'}`
    const details = document.createElement('span')
    details.className = 'muted'
    details.textContent = item.details || item.reason || item.record_id || ''
    description.append(title, details)
    const time = document.createElement('time')
    const dateValue = item.created_at || item.occurred_at
    time.textContent = dateValue ? new Date(dateValue).toLocaleString() : ''
    entry.append(description, time)
    activityList.append(entry)
  }
}

async function loadRecords() {
  const response = await request(`/api/owner/records?table=${encodeURIComponent(tableName.value)}&limit=${pageSize}&offset=${page * pageSize}`)
  renderTable(response.records)
}

async function loadDashboard() {
  const data = await request('/api/owner/overview')
  const selectedTable = tableName.value
  const availableTables = Object.keys(data.counts)
    .filter((name) => name !== 'cloud_change_events')
    .sort()
  tableName.replaceChildren()
  for (const name of availableTables) {
    const option = document.createElement('option')
    option.value = name
    option.textContent = name.replaceAll('_', ' ')
    tableName.append(option)
  }
  if (availableTables.includes(selectedTable)) tableName.value = selectedTable
  const metricNames = [
    ['Sales', 'sales'],
    ['Products', 'products'],
    ['Customers', 'customers'],
    ['Repairs', 'repair_jobs'],
    ['Service jobs', 'service_jobs'],
    ['Audit history', 'audit_log'],
    ['Row changes', 'cloud_change_events'],
  ]
  const metrics = document.getElementById('metrics')
  metrics.replaceChildren()
  for (const [label, key] of metricNames) {
    const item = document.createElement('div')
    item.className = 'metric'
    const title = document.createElement('span')
    title.textContent = label
    const value = document.createElement('strong')
    value.textContent = Number(data.counts[key] || 0).toLocaleString()
    item.append(title, value)
    metrics.append(item)
  }
  document.getElementById('last-sync').textContent = data.lastSyncedAt
    ? `Last successful sync: ${new Date(data.lastSyncedAt).toLocaleString()}`
    : 'Waiting for the first successful sync from the shop computer.'
  renderActivity(data.recentChanges.length ? data.recentChanges : data.recentAudit)
  await loadRecords()
}

function showDashboard() {
  loginPanel.classList.add('hidden')
  dashboard.classList.remove('hidden')
  logoutButton.classList.remove('hidden')
}

function showLogin() {
  dashboard.classList.add('hidden')
  activationPanel.classList.add('hidden')
  loginPanel.classList.remove('hidden')
  logoutButton.classList.add('hidden')
}

function showActivation() {
  loginPanel.classList.add('hidden')
  activationPanel.classList.remove('hidden')
  dashboard.classList.add('hidden')
  logoutButton.classList.add('hidden')
  document.getElementById('activation-phone').value = phoneInput.value
  showMessage('')
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  showMessage('Signing in…')
  try {
    const businessCode = getBusinessCode()
    const challenge = await request('/api/owner/login-challenge')
    const credentials = challenge.algorithm === 'pbkdf2-sha256'
      ? {
          passwordVerifier: await deriveOwnerPasswordVerifier(
            passwordInput.value,
            challenge.salt,
            challenge.iterations,
          ),
        }
      : { password: passwordInput.value }
    await request('/api/owner/login', {
      method: 'POST',
      body: JSON.stringify({ phone: phoneInput.value, ...(businessCode ? { businessCode } : {}), ...credentials }),
    })
    passwordInput.value = ''
    showDashboard()
    await loadDashboard()
    showMessage('')
  } catch (error) {
    showMessage(error.message, true)
  }
})

document.getElementById('activate-owner').addEventListener('click', showActivation)
document.getElementById('back-to-login').addEventListener('click', () => {
  activationPanel.classList.add('hidden')
  loginPanel.classList.remove('hidden')
  showMessage('')
})

activationForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const phone = document.getElementById('activation-phone').value
  const activationCode = document.getElementById('activation-code').value.trim()
  const password = document.getElementById('new-password').value
  const confirmPassword = document.getElementById('confirm-password').value
  if (password !== confirmPassword) {
    showMessage('The new passwords do not match.', true)
    return
  }
  showMessage('Activating owner admin access…')
  try {
    const businessCode = getBusinessCode()
    const passwordSalt = createOwnerPasswordSalt()
    const activationPasswordVerifier = await deriveOwnerPasswordVerifier(password, passwordSalt)
    await request('/api/owner/activate', {
      method: 'POST',
      body: JSON.stringify({
        phone,
        activationCode,
        ...(businessCode ? { businessCode } : {}),
        passwordLength: password.length,
        passwordSalt,
        passwordVerifier: activationPasswordVerifier,
      }),
    })
    const challenge = await request('/api/owner/login-challenge')
    const passwordVerifier = await deriveOwnerPasswordVerifier(
      password,
      challenge.salt,
      challenge.iterations,
    )
    await request('/api/owner/login', {
      method: 'POST',
      body: JSON.stringify({
        phone,
        ...(businessCode ? { businessCode } : {}),
        passwordVerifier,
      }),
    })
    activationForm.reset()
    passwordInput.value = ''
    showDashboard()
    await loadDashboard()
    showMessage('Owner admin access is active.')
  } catch (error) {
    showMessage(error.message, true)
  }
})

document.getElementById('refresh').addEventListener('click', async () => {
  showMessage('Refreshing cloud data…')
  try {
    await loadDashboard()
    showMessage('Dashboard refreshed.')
  } catch (error) {
    showMessage(error.message, true)
  }
})

document.getElementById('previous').addEventListener('click', async () => {
  if (page === 0) return
  page -= 1
  try { await loadRecords() } catch (error) { showMessage(error.message, true) }
})

document.getElementById('next').addEventListener('click', async () => {
  page += 1
  try {
    await loadRecords()
    if (recordsBody.children.length === 0) page = Math.max(0, page - 1)
  } catch (error) {
    page = Math.max(0, page - 1)
    showMessage(error.message, true)
  }
})

tableName.addEventListener('change', async () => {
  page = 0
  try { await loadRecords() } catch (error) { showMessage(error.message, true) }
})

logoutButton.addEventListener('click', async () => {
  try {
    await request('/api/owner/logout', { method: 'POST', body: '{}' })
    showLogin()
    showMessage('You have signed out.')
  } catch (error) {
    showMessage(error.message, true)
  }
})

request('/api/owner/overview')
  .then(async () => {
    showDashboard()
    await loadDashboard()
  })
  .catch((error) => {
    if (error.status !== 401) showMessage(error.message, true)
  })

const crypto = require('node:crypto')

function baseUrl(environment) {
  return environment === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke'
}

function formatTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}${values.month}${values.day}${values.hour}${values.minute}${values.second}`
}

function createPassword(shortCode, passkey, timestamp) {
  return Buffer.from(`${shortCode}${passkey}${timestamp}`).toString('base64')
}

async function getAccessToken(config, fetchImpl = fetch) {
  if (!config || !['sandbox', 'production'].includes(config.environment)) {
    throw new Error('Select the Daraja sandbox or production environment.')
  }
  if (typeof config.consumerKey !== 'string' || !config.consumerKey.trim()
    || typeof config.consumerSecret !== 'string' || !config.consumerSecret.trim()) {
    throw new Error('Enter the Daraja consumer key and consumer secret.')
  }
  const credentials = `${config.consumerKey}:${config.consumerSecret}`
  const authorization = Buffer.from(credentials).toString('base64')
  let response
  try {
    response = await fetchImpl(`${baseUrl(config.environment)}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${authorization}` },
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('Daraja authentication timed out after 15 seconds. Check your internet connection and try again.')
    }
    throw new Error(`Could not connect to Daraja: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw new Error(`Daraja authentication failed (${response.status}).`)
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error('Daraja authentication returned an invalid response.')
  }
  if (!body.access_token) throw new Error('Daraja authentication did not return an access token.')
  return body.access_token
}

function validateCredentials(config) {
  if (!config.consumerKey || !config.consumerSecret || !config.shortCode || !config.passkey) {
    throw new Error('Daraja credentials are not configured.')
  }
  if (typeof config.callbackUrl !== 'string' || new URL(config.callbackUrl).protocol !== 'https:') {
    throw new Error('Configure a public HTTPS Daraja callback URL before sending STK prompts.')
  }
}

async function initiateStkPush(config, input, fetchImpl = fetch) {
  validateCredentials(config)
  const amountCents = Number(input.amountCents)
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents % 100 !== 0) {
    throw new Error('M-Pesa STK payments must be a positive whole-KES amount.')
  }
  const phone = String(input.phone || '').replace(/\D/g, '')
  if (!/^254\d{9}$/.test(phone)) throw new Error('M-Pesa phone number must use 254XXXXXXXXX format.')

  const timestamp = formatTimestamp()
  const accessToken = await getAccessToken(config, fetchImpl)
  const response = await fetchImpl(`${baseUrl(config.environment)}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: config.shortCode,
      Password: createPassword(config.shortCode, config.passkey, timestamp),
      Timestamp: timestamp,
      TransactionType: config.transactionType,
      Amount: amountCents / 100,
      PartyA: phone,
      PartyB: config.shortCode,
      PhoneNumber: phone,
      CallBackURL: config.callbackUrl,
      AccountReference: config.accountReference || 'ABBAH SHOP',
      TransactionDesc: input.description || 'ABBAH SHOP purchase',
    }),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.errorMessage || `Daraja STK Push failed (${response.status}).`)
  if (body.ResponseCode !== '0') throw new Error(body.ResponseDescription || 'Daraja rejected the STK Push request.')
  if (!body.CheckoutRequestID) throw new Error('Daraja did not return a checkout request ID.')
  return body
}

async function queryStkStatus(config, checkoutRequestId, fetchImpl = fetch) {
  validateCredentials(config)
  if (typeof checkoutRequestId !== 'string' || !checkoutRequestId.trim()) {
    throw new Error('A checkout request ID is required to verify the STK payment.')
  }
  const timestamp = formatTimestamp()
  const accessToken = await getAccessToken(config, fetchImpl)
  const response = await fetchImpl(`${baseUrl(config.environment)}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: config.shortCode,
      Password: createPassword(config.shortCode, config.passkey, timestamp),
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId.trim(),
    }),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.errorMessage || `Daraja payment verification failed (${response.status}).`)
  if (body.ResponseCode !== '0') throw new Error(body.ResponseDescription || 'Daraja rejected the payment status query.')
  const resultCode = body.ResultCode == null ? null : String(body.ResultCode)
  return {
    status: resultCode == null ? 'pending' : resultCode === '0' ? 'successful' : 'failed',
    resultCode,
    resultDescription: String(body.ResultDesc || body.ResponseDescription || ''),
    checkoutRequestId: checkoutRequestId.trim(),
  }
}

function parseCallback(callback) {
  const metadata = callback?.Body?.stkCallback?.CallbackMetadata?.Item || []
  const values = Object.fromEntries(metadata.map((item) => [item.Name, item.Value]))
  return {
    merchantRequestId: callback?.Body?.stkCallback?.MerchantRequestID || null,
    checkoutRequestId: callback?.Body?.stkCallback?.CheckoutRequestID || null,
    resultCode: String(callback?.Body?.stkCallback?.ResultCode ?? ''),
    resultDescription: callback?.Body?.stkCallback?.ResultDesc || '',
    mpesaReceipt: values.MpesaReceiptNumber ? String(values.MpesaReceiptNumber) : null,
    phoneNumber: values.PhoneNumber ? String(values.PhoneNumber) : null,
    amountCents: values.Amount == null ? null : Math.round(Number(values.Amount) * 100),
  }
}

module.exports = { createPassword, getAccessToken, initiateStkPush, parseCallback, queryStkStatus }

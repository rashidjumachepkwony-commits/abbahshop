const test = require('node:test')
const assert = require('node:assert/strict')
const { createPassword, getAccessToken, parseCallback, initiateStkPush, queryStkStatus } = require('../src/daraja.cjs')

const config = {
  environment: 'sandbox',
  consumerKey: 'consumer-key',
  consumerSecret: 'consumer-secret',
  shortCode: '174379',
  passkey: 'test-passkey',
  callbackUrl: 'https://shop.example.test/api/payments/mpesa/callback',
  transactionType: 'CustomerPayBillOnline',
}

function jsonResponse(body) {
  return { ok: true, json: async () => body }
}

test('Daraja callback parsing preserves receipt and amount', () => {
  const parsed = parseCallback({
    Body: {
      stkCallback: {
        MerchantRequestID: 'mr-1',
        CheckoutRequestID: 'cr-1',
        ResultCode: 0,
        ResultDesc: 'Success',
        CallbackMetadata: {
          Item: [
            { Name: 'Amount', Value: 1500 },
            { Name: 'MpesaReceiptNumber', Value: 'QWE123XYZ' },
            { Name: 'PhoneNumber', Value: 254712345678 },
          ],
        },
      },
    },
  })
  assert.equal(parsed.checkoutRequestId, 'cr-1')
  assert.equal(parsed.resultCode, '0')
  assert.equal(parsed.mpesaReceipt, 'QWE123XYZ')
  assert.equal(parsed.amountCents, 150000)
})

test('Daraja callback parsing marks failed payments', () => {
  const parsed = parseCallback({
    Body: {
      stkCallback: {
        CheckoutRequestID: 'cr-2',
        ResultCode: 1032,
        ResultDesc: 'Request cancelled',
      },
    },
  })
  assert.equal(parsed.resultCode, '1032')
  assert.equal(parsed.mpesaReceipt, null)
})

test('STK Push rejects unconfigured credentials', async () => {
  await assert.rejects(
    initiateStkPush({
      environment: 'sandbox',
      consumerKey: '',
      consumerSecret: '',
      shortCode: '',
      passkey: '',
      callbackUrl: 'https://example.test/callback',
    }, { phone: '254712345678', amountCents: 1000 }),
    /credentials are not configured/,
  )
})

test('Daraja STK password uses the documented base64 credential concatenation', () => {
  assert.equal(createPassword('123456', 'passkey', '20260101120000'), Buffer.from('123456passkey20260101120000').toString('base64'))
})

test('sandbox credential check requests an OAuth token without initiating a payment', async () => {
  let request
  const token = await getAccessToken({
    environment: 'sandbox',
    consumerKey: 'sandbox-key',
    consumerSecret: 'sandbox-secret',
  }, async (url, options) => {
    request = { url, options }
    return jsonResponse({ access_token: 'oauth-test-token' })
  })

  assert.equal(token, 'oauth-test-token')
  assert.equal(request.url, 'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials')
  assert.equal(request.options.headers.Authorization, `Basic ${Buffer.from('sandbox-key:sandbox-secret').toString('base64')}`)
  assert.ok(request.options.signal)
})

test('sandbox credential check surfaces rejected credentials without exposing response bodies', async () => {
  await assert.rejects(getAccessToken({
    environment: 'sandbox',
    consumerKey: 'invalid-key',
    consumerSecret: 'invalid-secret',
  }, async () => ({ ok: false, status: 401 })), /Daraja authentication failed \(401\)/)
  await assert.rejects(getAccessToken({
    environment: 'sandbox',
    consumerKey: '',
    consumerSecret: 'sandbox-secret',
  }, async () => jsonResponse({ access_token: 'unused' })), /consumer key and consumer secret/)
})

test('STK Push requires whole KES and submits the configured phone and callback', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return calls.length === 1
      ? jsonResponse({ access_token: 'access-token' })
      : jsonResponse({ ResponseCode: '0', CheckoutRequestID: 'checkout-1', MerchantRequestID: 'merchant-1' })
  }
  await assert.rejects(initiateStkPush(config, { phone: '254712345678', amountCents: 15050 }, fetchImpl), /whole-KES/)
  assert.equal(calls.length, 0)
  const response = await initiateStkPush(config, { phone: '254712345678', amountCents: 150000 }, fetchImpl)
  assert.equal(response.CheckoutRequestID, 'checkout-1')
  const request = JSON.parse(calls[1].options.body)
  assert.equal(request.Amount, 1500)
  assert.equal(request.PhoneNumber, '254712345678')
  assert.equal(request.CallBackURL, config.callbackUrl)
  assert.equal(request.Password, createPassword(config.shortCode, config.passkey, request.Timestamp))
})

test('STK query distinguishes pending, successful, and rejected payments', async () => {
  const useResults = async (result) => {
    const calls = [jsonResponse({ access_token: 'access-token' }), jsonResponse(result)]
    return queryStkStatus(config, 'checkout-2', async () => calls.shift())
  }
  assert.equal((await useResults({ ResponseCode: '0' })).status, 'pending')
  assert.equal((await useResults({ ResponseCode: '0', ResultCode: 0, ResultDesc: 'paid' })).status, 'successful')
  assert.equal((await useResults({ ResponseCode: '0', ResultCode: 1032, ResultDesc: 'cancelled' })).status, 'failed')
})

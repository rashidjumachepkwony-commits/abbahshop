const assert = require('node:assert/strict')
const test = require('node:test')
const { runBusinessOperation } = require('../src/business-api.cjs')

test('exposes owner-authorized product reads through the cloud Store contract', async () => {
  const calls = []
  const runtime = {
    withBusinessStore: (callback) => callback({
      store: { listProducts: (...args) => { calls.push(args); return [{ id: 'product-1' }] } },
      user: { id: 'owner-1', role: 'owner' },
    }),
  }

  const result = await runBusinessOperation(runtime, 'getProducts', [])

  assert.deepEqual(result, [{ id: 'product-1' }])
  assert.deepEqual(calls, [[true]])
})

test('rejects operations outside the explicit web business API allowlist', async () => {
  const runtime = { withBusinessStore: () => { throw new Error('must not run') } }

  await assert.rejects(
    runBusinessOperation(runtime, 'closeDatabase', []),
    (error) => error.code === 'UNSUPPORTED_BUSINESS_OPERATION',
  )
})

test('rejects malformed business arguments before entering the cloud Store', async () => {
  const runtime = { withBusinessStore: () => { throw new Error('must not run') } }

  await assert.rejects(runBusinessOperation(runtime, 'getProducts', {}), /arguments are invalid/)
})

test('requires a UUID request identifier for cloud business writes', async () => {
  const runtime = { withBusinessStore: () => { throw new Error('must not run') } }

  await assert.rejects(
    runBusinessOperation(runtime, 'completePosSale', [[], {}]),
    (error) => error.code === 'INVALID_BUSINESS_REQUEST_ID',
  )
})

test('passes write idempotency metadata into the cloud Store transaction', async () => {
  const requestId = 'c0d7b086-d9b1-42b0-8d66-a2944a9e3ea8'
  let metadata
  const runtime = {
    withBusinessStore: (callback, request) => {
      metadata = request
      return callback({
        store: { completePosSale: () => ({ id: 'sale-1' }) },
        user: { id: 'owner-1', role: 'owner' },
      })
    },
  }

  const result = await runBusinessOperation(runtime, 'completePosSale', [[], {}], requestId)

  assert.deepEqual(result, { id: 'sale-1' })
  assert.deepEqual(metadata, { operation: 'completePosSale', args: [[], {}], requestId })
})

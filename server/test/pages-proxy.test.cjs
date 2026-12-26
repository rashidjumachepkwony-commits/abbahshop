const assert = require('node:assert/strict')
const test = require('node:test')

const proxyModule = import('../src/pages-proxy.mjs')

test('requires a plain HTTPS Abbah API origin', async () => {
  const { proxyToApi } = await proxyModule
  const request = new Request('https://abbah-shop.pages.dev/api/sync/status')

  const missing = await proxyToApi(request, {})
  assert.equal(missing.status, 503)
  assert.equal((await missing.json()).error, 'The ABBAH SHOP API origin is not configured.')

  const insecure = await proxyToApi(request, { ABBAH_API_ORIGIN: 'http://api.example.test' })
  assert.equal(insecure.status, 503)
  assert.equal((await insecure.json()).error, 'The ABBAH SHOP API origin must be a plain HTTPS origin.')

  const withPath = await proxyToApi(request, { ABBAH_API_ORIGIN: 'https://api.example.test/private' })
  assert.equal(withPath.status, 503)
})

test('forwards sync requests to the configured Abbah API and maps health to its API route', async (t) => {
  const { proxyToApi } = await proxyModule
  const originalFetch = global.fetch
  const observed = []
  global.fetch = async (request) => {
    observed.push(request)
    return new Response(JSON.stringify({ status: 'ok' }), {
      headers: { 'Content-Type': 'application/json' },
    })
  }
  t.after(() => { global.fetch = originalFetch })

  const request = new Request('https://abbah-shop.pages.dev/api/sync/changes?batch=1', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes: [] }),
  })
  const response = await proxyToApi(request, { ABBAH_API_ORIGIN: 'https://abbah-api.vercel.app' })
  assert.equal(response.status, 200)
  assert.equal(observed[0].url, 'https://abbah-api.vercel.app/api/sync/changes?batch=1')
  assert.equal(observed[0].method, 'POST')
  assert.equal(observed[0].headers.get('authorization'), 'Bearer test-token')
  assert.deepEqual(await observed[0].json(), { changes: [] })

  const healthRequest = new Request('https://abbah-shop.pages.dev/health')
  await proxyToApi(healthRequest, { ABBAH_API_ORIGIN: 'https://abbah-api.vercel.app' }, '/api/health')
  assert.equal(observed[1].url, 'https://abbah-api.vercel.app/api/health')
})

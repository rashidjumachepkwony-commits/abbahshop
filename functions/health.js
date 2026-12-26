import { proxyToApi } from '../server/src/pages-proxy.mjs'

export async function onRequest({ request, env }) {
  return proxyToApi(request, env, '/api/health')
}

function errorResponse(message) {
  return new Response(JSON.stringify({ error: message }), {
    status: 503,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

export async function proxyToApi(request, env, route = new URL(request.url).pathname) {
  const configuredOrigin = env?.ABBAH_API_ORIGIN
  if (typeof configuredOrigin !== 'string' || configuredOrigin.trim() === '') {
    return errorResponse('The ABBAH SHOP API origin is not configured.')
  }

  let origin
  try {
    origin = new URL(configuredOrigin)
  } catch {
    return errorResponse('The ABBAH SHOP API origin is invalid.')
  }
  if (origin.protocol !== 'https:' || origin.username || origin.password
    || origin.pathname !== '/' || origin.search || origin.hash) {
    return errorResponse('The ABBAH SHOP API origin must be a plain HTTPS origin.')
  }

  const sourceUrl = new URL(request.url)
  const targetUrl = new URL(`${route}${sourceUrl.search}`, origin)
  return fetch(new Request(targetUrl, request))
}

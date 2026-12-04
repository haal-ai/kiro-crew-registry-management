export const BASE = '/api/apps/registry-management'

export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message)
    this.status = status
  }
}

export function createClient(fetcher = (...args) => fetch(...args)) {
  async function request(path, options = {}) {
    let response
    try {
      response = await fetcher(path, options)
    } catch {
      throw new ApiError('Connection lost. Check the gateway, then retry.')
    }
    let body
    try {
      body = await response.json()
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
    } catch {
      throw new ApiError('The gateway returned an unreadable response.', response.status)
    }
    return { ok: response.ok && body.ok !== false, status: response.status, body }
  }
  return {
    request,
    api: (path, options = {}) =>
      request(BASE + path, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...options.headers },
      }),
    host: (path, payload = {}) =>
      request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Key': 'dashboard:ui' },
        body: JSON.stringify(payload),
      }),
  }
}

export function requireReply(reply) {
  if (!reply.ok) {
    throw new ApiError(
      reply.body.message || reply.body.error || `Request failed (HTTP ${reply.status}).`,
      reply.status,
    )
  }
  return reply.body
}

export const client = createClient()

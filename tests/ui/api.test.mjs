import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient, requireReply } from '../../ui/api.mjs'

test('API rejects transport loss, malformed JSON and non-object payloads', async () => {
  for (const fetcher of [
    async () => {
      throw new Error('offline')
    },
    async () => ({
      status: 502,
      json: async () => {
        throw new Error()
      },
    }),
    async () => ({ status: 200, json: async () => [] }),
  ]) {
    await assert.rejects(createClient(fetcher).api('/apps'))
  }
})

test('HTTP errors and application failure are not successful replies', async () => {
  for (const response of [
    { ok: false, status: 400, json: async () => ({ error: 'repo required' }) },
    { ok: true, status: 200, json: async () => ({ ok: false, message: 'setup failed' }) },
  ]) {
    const reply = await createClient(async () => response).api('/prepare')
    assert.throws(() => requireReply(reply), /required|failed/)
  }
})

test('host mutation retains the dashboard session-key contract', async () => {
  let options
  const client = createClient(async (_path, opts) => {
    options = opts
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  })
  await client.host('/api/apps/install', { source: '/fixture' })
  assert.equal(options.headers['X-Session-Key'], 'dashboard:ui')
  assert.deepEqual(JSON.parse(options.body), { source: '/fixture' })
})

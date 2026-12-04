import test from 'node:test'
import assert from 'node:assert/strict'
import {
  eligibleUpdates,
  updateApp,
  updateBatch,
  retryAfterRecovery,
} from '../../ui/operations.mjs'

const ok = (body = {}) => ({ ok: true, status: 200, body })
function fixture(overrides = {}) {
  const calls = []
  return {
    calls,
    async api(path) {
      calls.push(path)
      if (overrides[path]) return overrides[path]()
      return path === '/prepare'
        ? ok({ source: '/fixture', sha: 'a'.repeat(40), installed: false, details: [] })
        : ok({ ok: true, details: [] })
    },
    async host(path) {
      calls.push(path)
      if (overrides[path]) return overrides[path]()
      return ok()
    },
  }
}

test('fresh install reports success only after host files, setup, and enable', async () => {
  const client = fixture()
  const phases = []
  const result = await updateApp('alpha', { client, progress: (p) => phases.push(p) })
  assert.equal(result.status, 'success')
  assert.deepEqual(phases, ['prepare', 'files', 'setup', 'enable'])
  assert.deepEqual(client.calls, [
    '/prepare',
    '/api/apps/install',
    '/finish',
    '/api/apps/alpha/enable',
  ])
})

test('setup and enable failures retain partial-completion semantics', async () => {
  for (const path of ['/finish', '/api/apps/alpha/enable']) {
    const result = await updateApp('alpha', {
      client: fixture({
        [path]: () => ({ ok: false, status: 409, body: { error: 'fixture failure' } }),
      }),
    })
    assert.equal(result.status, 'partial')
    assert.equal(result.filesChanged, true)
    assert.equal(result.ok, false)
  }
})

test('lost file-step response is uncertain, not safe to repeat automatically', async () => {
  const result = await updateApp('alpha', {
    client: fixture({
      '/api/apps/install': () => {
        throw new Error('offline')
      },
    }),
  })
  assert.equal(result.status, 'uncertain')
  assert.match(result.message, /Reconcile/)
})

test('eligibility excludes uninstalled/current apps and puts this app last', () => {
  const apps = [
    { name: 'registry-management', state: 'Update available' },
    { name: 'fresh', state: 'Not installed' },
    { name: 'current', state: 'Up to date' },
    { name: 'alpha', state: 'Local changes' },
  ]
  assert.deepEqual(
    eligibleUpdates(apps).map((a) => a.name),
    ['alpha', 'registry-management'],
  )
})

test('batch continues after an isolated preparation failure', async () => {
  let count = 0
  const client = fixture({
    '/prepare': () =>
      ++count === 1
        ? { ok: false, status: 409, body: { error: 'pin mismatch' } }
        : ok({ source: '/fixture', sha: 'a'.repeat(40), installed: true }),
  })
  const batch = await updateBatch(
    [
      { name: 'a', state: 'Update available' },
      { name: 'b', state: 'Update available' },
    ],
    { client },
  )
  assert.equal(batch.failed, 1)
  assert.equal(batch.success, 1)
  assert.equal(batch.notStarted, 0)
})

test('batch pauses on session denial and reports not-started count', async () => {
  const client = fixture({
    '/prepare': () => ({ ok: false, status: 401, body: { error: 'Session expired' } }),
  })
  const batch = await updateBatch(
    [
      { name: 'a', state: 'Update available' },
      { name: 'b', state: 'Update available' },
    ],
    { client },
  )
  assert.equal(batch.notStarted, 1)
})

test('a partial run retries only after the backend verifies the installed state', async () => {
  const recorded = {
    name: 'alpha',
    sha: 'a'.repeat(40),
    phase: 'setup',
    action: 'update',
    status: 'partial',
  }
  const refused = await retryAfterRecovery(recorded, {
    client: fixture({
      '/recovery': () => ({ ok: false, status: 409, body: { error: 'files moved' } }),
    }),
  })
  // The recorded partial run survives a refused check, so the retry stays available.
  assert.equal(refused.recoveryRefused, true)
  assert.equal(refused.status, 'partial')
  assert.equal(refused.phase, 'setup')
  assert.equal(refused.message, 'files moved')

  const lost = await retryAfterRecovery(recorded, {
    client: fixture({
      '/recovery': () => {
        throw new Error('offline')
      },
    }),
  })
  assert.equal(lost.recoveryRefused, true)
  assert.equal(lost.status, 'partial')

  const client = fixture()
  const done = await retryAfterRecovery(
    { name: 'alpha', sha: 'a'.repeat(40), phase: 'setup', action: 'update' },
    { client },
  )
  assert.equal(done.status, 'success')
  assert.deepEqual(client.calls, ['/recovery', '/finish'])
  assert.equal(client.calls.includes('/prepare'), false)
})

test('a fresh install that failed at setup is enabled before it counts as done', async () => {
  const client = fixture()
  const done = await retryAfterRecovery(
    { name: 'alpha', sha: 'c'.repeat(40), phase: 'setup', action: 'install', status: 'partial' },
    { client },
  )
  assert.deepEqual(client.calls, ['/recovery', '/finish', '/api/apps/alpha/enable'])
  assert.equal(done.status, 'success')
  assert.equal(done.message, 'Enabled on retry.')

  const blocked = await retryAfterRecovery(
    { name: 'alpha', sha: 'c'.repeat(40), phase: 'setup', action: 'install', status: 'partial' },
    {
      client: fixture({
        '/api/apps/alpha/enable': () => ({ ok: false, status: 500, body: { error: 'no tools' } }),
      }),
    },
  )
  assert.equal(blocked.status, 'partial')
  assert.equal(blocked.phase, 'enable')
})

test('a failed preparation keeps the action the caller already knows', async () => {
  const result = await updateApp('alpha', {
    installed: true,
    client: fixture({ '/prepare': () => ({ ok: false, status: 409, body: { error: 'no' } }) }),
  })
  assert.equal(result.action, 'update')
  assert.equal(result.status, 'failed')
})

test('each phase is recorded before its step runs', async () => {
  const order = []
  const client = fixture()
  const api = client.api.bind(client)
  const host = client.host.bind(client)
  client.api = async (path, options) => (order.push(`call ${path}`), api(path, options))
  client.host = async (path, body) => (order.push(`call ${path}`), host(path, body))
  await updateApp('alpha', {
    client,
    progress: async (phase) => {
      // A slow record must still finish before the step it describes starts.
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push(`recorded ${phase}`)
    },
  })
  assert.deepEqual(order, [
    'recorded prepare',
    'call /prepare',
    'recorded files',
    'call /api/apps/install',
    'recorded setup',
    'call /finish',
    'recorded enable',
    'call /api/apps/alpha/enable',
  ])
})

test('an enable failure keeps the setup details', async () => {
  const result = await updateApp('alpha', {
    client: fixture({
      '/finish': () => ok({ ok: true, details: ['setup: tools verified'] }),
      '/api/apps/alpha/enable': () => ({ ok: false, status: 403, body: { error: 'not trusted' } }),
    }),
  })
  assert.equal(result.status, 'partial')
  assert.equal(result.phase, 'enable')
  assert.deepEqual(result.details, ['setup: tools verified'])
})

test('an enable retry repeats only the enable step', async () => {
  const client = fixture()
  const done = await retryAfterRecovery(
    { name: 'alpha', sha: 'b'.repeat(40), phase: 'enable', action: 'install' },
    { client },
  )
  assert.equal(done.status, 'success')
  assert.deepEqual(client.calls, ['/recovery', '/api/apps/alpha/enable'])
})

test('a run tied to a reviewed plan stops before the files when the source moved', async () => {
  const client = fixture()
  const result = await updateApp('alpha', { client, expectSha: 'b'.repeat(40) })
  assert.equal(result.status, 'failed')
  assert.equal(result.phase, 'prepare')
  assert.equal(result.filesChanged, false)
  assert.deepEqual(client.calls, ['/prepare'])
  const same = await updateApp('alpha', { client: fixture(), expectSha: 'a'.repeat(40) })
  assert.equal(same.status, 'success')
})

import { test, expect } from '@playwright/test'
import { startHost } from '../../scripts/ui-test-host.mjs'

let host
test.beforeAll(async () => {
  host = await startHost()
})
test.afterAll(async () => {
  await host?.close()
})

const BASE = '/api/apps/registry-management'

function app(overrides = {}) {
  return {
    name: 'alpha',
    description: 'first app',
    registry: 'team',
    registryBranch: 'latest',
    branch: 'latest',
    requestedBranch: 'latest',
    pinned: 'unpinned',
    installedVersion: '1.0.0',
    state: 'Update available',
    notes: [],
    repo: 'example/alpha',
    channelSource: 'all',
    ...overrides,
  }
}

// One place decides every reply, so a test states only what it changes and any
// call it did not expect is visible as an unrouted request.
async function serve(
  page,
  { apps = [], registries = [], outcomes = {}, registryStatuses = [], handlers = {} } = {},
) {
  const seen = []
  let seq = Math.max(0, ...Object.values(outcomes).map((o) => o?.seq || 0))
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== host.url) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const key = `${request.method()} ${url.pathname.replace(BASE, '')}`
    seen.push(key)
    if (handlers[key]) return handlers[key](route, request)
    if (key === 'GET /registries') return route.fulfill({ json: { registries, channel: 'latest' } })
    if (key === 'GET /apps' || key === 'POST /refresh' || key === 'POST /channel')
      return route.fulfill({
        json: { apps, notes: [], checkedAt: '', registryStatuses, outcomes },
      })
    if (key === 'GET /logs') return route.fulfill({ json: { logs: [] } })
    // Outcomes are kept like the backend keeps them, so a reload shows what was saved
    // and a test can read every record the page wrote.
    if (key === 'POST /outcome') {
      const body = request.postDataJSON()
      const saved = {
        ...body,
        ok: body.status === 'success',
        details: body.details || [],
        seq: ++seq,
      }
      outcomes[body.name] = saved
      return route.fulfill({ json: { ok: true, outcome: saved } })
    }
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto(host.url)
  return seen
}

test('a rejected registry explains itself and keeps what was typed', async ({ page }) => {
  await serve(page, {
    handlers: {
      'POST /registries': (route) =>
        route.fulfill({ status: 400, json: { error: 'repo must be a GitHub URL or local path' } }),
    },
  })
  await page.getByLabel('Registry repo URL or local path').fill('not a repo')
  await page.getByRole('button', { name: 'Add registry' }).click()
  await expect(page.getByRole('alert')).toHaveText(/repo must be a GitHub URL or local path/)
  await expect(page.getByLabel('Registry repo URL or local path')).toHaveValue('not a repo')
})

test('an empty repo is refused before any request is sent', async ({ page }) => {
  const seen = await serve(page)
  await page.getByRole('button', { name: 'Add registry' }).click()
  await expect(page.getByRole('alert')).toHaveText(/Enter a repo URL or a local folder path/)
  expect(seen.filter((k) => k === 'POST /registries')).toEqual([])
})

test('search narrows the list, counts matches and reports no matches apart from no apps', async ({
  page,
}) => {
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app(), app({ name: 'beta', description: 'second app', repo: 'example/beta' })],
  })
  await expect(page.getByText('2 apps')).toBeVisible()
  await page.getByLabel('Search apps').fill('beta')
  await expect(page.getByText('1 of 2 apps')).toBeVisible()
  await expect(page.getByRole('cell', { name: 'alpha', exact: true })).toHaveCount(0)
  await page.getByLabel('Search apps').fill('zzz')
  await expect(page.getByText('No apps match')).toBeVisible()
  await page.getByRole('button', { name: 'Clear search' }).click()
  await expect(page.getByText('2 apps')).toBeVisible()
})

test('a branch fallback names both the asked and the used branch', async ({ page }) => {
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [
      app({ requestedBranch: 'next', branch: 'latest', notes: ['no next branch — using latest'] }),
    ],
  })
  await expect(page.getByText('Requested: next · Effective: latest')).toBeVisible()
})

test('a dry run shows the plan it would install and changes nothing', async ({ page }) => {
  const seen = await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app()],
    handlers: {
      'POST /dry-run': (route) =>
        route.fulfill({
          json: {
            ok: true,
            name: 'alpha',
            repo: 'example/alpha',
            version: '1.1.0',
            sha: 'abcdef1234567890',
            message: 'would update',
            details: ['setup: scripts/install.sh'],
          },
        }),
    },
  })
  await page.getByRole('button', { name: 'Dry run', exact: true }).click()
  const plan = page.getByRole('dialog', { name: 'Plan for alpha' })
  await expect(plan).toContainText('example/alpha')
  await expect(plan).toContainText('1.1.0')
  await expect(plan).toContainText('abcdef123456')
  await expect(plan).toContainText('scripts/install.sh')
  expect(seen.filter((k) => k.startsWith('POST /prepare'))).toEqual([])
  await expect(
    page.getByRole('status').filter({ hasText: 'OK — alpha: would update' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(plan).toBeHidden()
})

test('replacing local edits is confirmed first and cancelling mutates nothing', async ({
  page,
}) => {
  const seen = await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app({ state: 'Local changes', notes: ['2 file(s) changed locally'] })],
  })
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  const plan = page.getByRole('dialog', { name: /Update alpha over local changes/ })
  await expect(plan).toContainText('Updating replaces those files')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(plan).toBeHidden()
  expect(seen.filter((k) => k === 'POST /prepare')).toEqual([])
})

test('a failed enable is reported as unfinished, not as updated', async ({ page }) => {
  const posted = []
  const outcomes = {}
  await serve(page, {
    outcomes,
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app({ state: 'Not installed', installedVersion: '' })],
    handlers: {
      'POST /prepare': (route) =>
        route.fulfill({
          json: {
            ok: true,
            source: '/sources/alpha',
            sha: 'a'.repeat(40),
            installed: false,
            details: [],
          },
        }),
      'POST /outcome': async (route, request) => {
        const body = request.postDataJSON()
        posted.push(`${body.status}:${body.phase}`)
        outcomes[body.name] = { ...body, ok: body.status === 'success' }
        return route.fulfill({ json: { ok: true, outcome: outcomes[body.name] } })
      },
      'POST /finish': (route) =>
        route.fulfill({ json: { ok: true, details: ['setup: tools verified'] } }),
      'POST /api/apps/install': (route) => route.fulfill({ json: { ok: true } }),
      'POST /api/apps/alpha/enable': (route) =>
        route.fulfill({ status: 500, json: { ok: false, error: 'tool check failed' } }),
    },
  })
  await page.getByRole('button', { name: 'Install', exact: true }).click()
  const status = page.getByRole('status').filter({ hasText: 'alpha' })
  await expect(status).toContainText('partial')
  await expect(status).toContainText('enable failed')
  await expect(status).not.toContainText('Updated —')
  expect(posted).toEqual([
    'running:prepare',
    'running:files',
    'running:setup',
    'running:enable',
    'partial:enable',
  ])
  // The saved run, setup details included, survives a reload and opens from the keyboard.
  await page.reload()
  await expect(page.getByText('partial at enable')).toBeVisible()
  const details = page.getByRole('button', { name: 'Show details for alpha' })
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  await details.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Hide details for alpha' })).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  await expect(page.getByText('setup: tools verified')).toBeVisible()
})

test('an unfinished step retries only after the backend verifies the installed copy', async ({
  page,
}) => {
  const seen = await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app({ state: 'Up to date' })],
    outcomes: {
      alpha: {
        name: 'alpha',
        status: 'partial',
        phase: 'enable',
        sha: 'a'.repeat(40),
        message: 'Installed, but enable failed',
        ok: false,
      },
    },
    handlers: {
      'POST /recovery': (route) => route.fulfill({ status: 409, json: { error: 'files moved' } }),
    },
  })
  await expect(page.getByText('partial at enable')).toBeVisible()
  // Current files with an unfinished last run must not read as "nothing to do".
  await expect(page.getByRole('cell', { name: /Files current, last run unfinished/ })).toBeVisible()
  await expect(page.getByRole('cell', { name: /Nothing to do/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'files moved' })).toBeVisible()
  expect(seen).toContain('POST /recovery')
  expect(seen.filter((k) => k === 'POST /prepare')).toEqual([])
  // A refused check leaves the recorded run alone and withdraws the step retry.
  expect(seen.filter((k) => k === 'POST /outcome')).toEqual([])
  await expect(page.getByText('The recovery check was refused')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry the unfinished step' })).toHaveCount(0)
})

test('an interrupted run is shown as unfinished with a reconcile warning', async ({ page }) => {
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app()],
    outcomes: {
      alpha: {
        name: 'alpha',
        status: 'uncertain',
        phase: 'files',
        message: 'A previous operation has no final receipt.',
        ok: false,
      },
    },
  })
  await expect(page.getByText('uncertain at files')).toBeVisible()
  await expect(page.getByText('Check the app before running it again.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry the unfinished step' })).toHaveCount(0)
})

test('a lost connection on refresh is reported and the page stays usable', async ({ page }) => {
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app()],
    handlers: { 'POST /refresh': (route) => route.abort() },
  })
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Connection lost' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled()
})

// One app's own problem is not the other app's problem, so the run goes on and the
// summary says which app did not finish.
test('update all previews the work and continues past one app that cannot start', async ({
  page,
}) => {
  const posted = []
  const prepared = []
  const seen = await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app(), app({ name: 'beta', repo: 'example/beta' })],
    handlers: {
      'POST /prepare': (route, request) => {
        const { name } = request.postDataJSON()
        prepared.push(name)
        return name === 'beta'
          ? route.fulfill({ status: 409, json: { error: 'nothing to install' } })
          : route.fulfill({
              json: {
                ok: true,
                source: '/sources/alpha',
                sha: 'b'.repeat(40),
                installed: true,
                details: [],
              },
            })
      },
      'POST /outcome': async (route, request) => {
        const body = request.postDataJSON()
        posted.push(`${body.name}:${body.status}:${body.phase}:${body.action}`)
        return route.fulfill({ json: { ok: true, outcome: body } })
      },
    },
  })
  await page.getByRole('button', { name: 'Update all' }).click()
  const preview = page.getByRole('dialog', { name: /Update 2 apps/ })
  await expect(preview).toContainText('alpha')
  await expect(preview).toContainText('beta')
  await page.getByRole('button', { name: 'Start update all' }).click()
  // A last app that failed on its own is not a pause.
  const status = page.getByRole('status').filter({ hasText: 'Update all finished' })
  await expect(status).toContainText('1 succeeded, 1 failed')
  await expect(status).not.toContainText('not started')
  expect(posted).toEqual([
    'alpha:running:prepare:update',
    'alpha:running:files:update',
    'alpha:running:setup:update',
    'alpha:success:complete:update',
    'beta:running:prepare:update',
    'beta:failed:prepare:update',
  ])
  // Nothing was left unstarted, so only the failed-only retry is offered.
  await expect(page.getByRole('button', { name: /unfinished/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Retry failed (1)' }).click()
  const retry = page.getByRole('dialog', { name: 'Retry 1 failed app' })
  await expect(retry).toContainText('beta')
  await expect(retry).toContainText('full install or update')
  await expect(retry).not.toContainText('alpha')
  prepared.length = 0
  await page.getByRole('button', { name: 'Start retry' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Retry finished' })).toContainText(
    '0 succeeded, 1 failed',
  )
  expect(prepared).toEqual(['beta'])
  expect(seen.filter((k) => k === 'POST /recovery')).toEqual([])
})

// A denied session will deny every app, so the run stops and says what it left alone.
test('update all pauses on a session denial and counts what did not start', async ({ page }) => {
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app(), app({ name: 'beta', repo: 'example/beta' })],
    outcomes: {
      beta: {
        name: 'beta',
        status: 'partial',
        phase: 'setup',
        sha: 'b'.repeat(40),
        message: 'older run',
        ok: false,
      },
    },
    handlers: {
      'POST /prepare': (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }),
      'POST /outcome': async (route, request) =>
        route.fulfill({ json: { ok: true, outcome: request.postDataJSON() } }),
    },
  })
  await page.getByRole('button', { name: 'Update all' }).click()
  await page.getByRole('button', { name: 'Start update all' }).click()
  const status = page.getByRole('status').filter({ hasText: 'Update all paused' })
  await expect(status).toContainText('1 failed, 1 not started')
  await expect(status).toContainText('left untouched')
  await expect(page.getByRole('button', { name: 'Retry failed (1)' })).toBeVisible()
  // The unstarted app gets a full run even though an older record says partial setup.
  await page.getByRole('button', { name: 'Retry 2 unfinished' }).click()
  const retry = page.getByRole('dialog', { name: 'Retry 2 unfinished apps' })
  await expect(retry).toContainText('alpha')
  await expect(retry).toContainText('beta')
  await expect(retry).not.toContainText('only the')
  await page.getByRole('button', { name: 'Cancel' }).click()
})

test('every control is locked while one operation runs', async ({ page }) => {
  let release
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app()],
    handlers: {
      'POST /prepare': (route) =>
        new Promise((resolve) => {
          release = () => resolve(route.fulfill({ status: 409, json: { error: 'stopped' } }))
        }),
    },
  })
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(
    page.getByRole('status').filter({ hasText: 'reading the registry checkout' }),
  ).toBeVisible()
  // Refresh reads "Checking…" while it is locked, so the label itself reports the state.
  for (const name of ['Checking…', 'Dry run all', 'Update all', 'Add registry', 'Remove']) {
    await expect(page.getByRole('button', { name, exact: true })).toBeDisabled()
  }
  await expect(page.getByLabel('Branch for alpha')).toBeDisabled()
  release()
  await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled()
})

// A setup failure still stamps the files, so the unfinished app reads as up to date.
// The retry list must come from the recorded runs, and must not repeat a file step whose
// result was never seen.
test('retrying the unfinished works from the recorded runs and leaves uncertain apps out', async ({
  page,
}) => {
  const seen = await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [
      app({ state: 'Up to date' }),
      app({ name: 'beta', repo: 'example/beta', state: 'Up to date' }),
    ],
    outcomes: {
      alpha: {
        name: 'alpha',
        status: 'partial',
        phase: 'setup',
        sha: 'a'.repeat(40),
        action: 'update',
        message: 'setup failed',
        ok: false,
      },
      beta: {
        name: 'beta',
        status: 'uncertain',
        phase: 'files',
        message: 'no final receipt',
        ok: false,
      },
    },
    handlers: {
      'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
      'POST /finish': (route) => route.fulfill({ json: { ok: true, details: ['setup ok'] } }),
      'POST /outcome': async (route, request) =>
        route.fulfill({ json: { ok: true, outcome: request.postDataJSON() } }),
    },
  })
  // Update all has nothing to do, because both apps' files are current.
  await expect(page.getByRole('button', { name: 'Update all' })).toBeDisabled()

  await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
  await expect(
    page.getByRole('status').filter({ hasText: 'Setup completed on retry' }),
  ).toBeVisible()
  expect(seen).toContain('POST /recovery')
  expect(seen.filter((k) => k === 'POST /prepare')).toEqual([])
  expect(seen.filter((k) => k === 'POST /api/apps/alpha/update')).toEqual([])
})

test('first use offers no update until something applies', async ({ page }) => {
  await serve(page)
  await expect(page.getByText('No registries yet — add one above')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Update all' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Add registry' })).toBeEnabled()
})

test('a readable empty catalog reads apart from an unreadable registry', async ({ page }) => {
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    registryStatuses: [
      { repo: 'example/registry', branch: 'latest', label: 'team', status: 'empty' },
    ],
  })
  await expect(
    page.getByText('Empty catalog: the registries were read and list no apps'),
  ).toBeVisible()
  await expect(page.getByText(/team \(latest\): readable, empty catalog/)).toBeVisible()
})

test('a broken registry is not reported as an empty catalog', async ({ page }) => {
  await serve(page, {
    registries: [
      { repo: 'example/empty', branch: 'latest', label: 'empty' },
      { repo: 'example/broken', branch: 'latest', label: 'broken' },
    ],
    registryStatuses: [
      { repo: 'example/empty', branch: 'latest', label: 'empty', status: 'empty' },
      {
        repo: 'example/broken',
        branch: 'latest',
        label: 'broken',
        status: 'failed',
        message: 'bad index',
      },
    ],
  })
  await expect(page.getByText('No readable apps in these registries')).toBeVisible()
  await expect(page.getByText(/broken \(latest\): unreadable/)).toBeVisible()
})

// A move or remove sends a position, so a second click must wait for the re-read list.
test('registry controls stay locked until the list is re-read', async ({ page }) => {
  let reads = 0
  let release
  await serve(page, {
    registries: [],
    handlers: {
      'GET /registries': (route) => {
        reads++
        const registries = [
          { repo: 'example/one', branch: 'latest', label: 'one' },
          { repo: 'example/two', branch: 'latest', label: 'two' },
        ]
        if (reads === 1) return route.fulfill({ json: { registries, channel: 'latest' } })
        return new Promise((resolve) => {
          release = () =>
            resolve(route.fulfill({ json: { registries: registries.slice(1), channel: 'latest' } }))
        })
      },
      'POST /registries': (route) => route.fulfill({ json: { ok: true } }),
    },
  })
  const removes = page.getByRole('button', { name: 'Remove' })
  await expect(removes).toHaveCount(2)
  await removes.first().click()
  await expect.poll(() => typeof release).toBe('function')
  await expect(removes.first()).toBeDisabled()
  await expect(removes.last()).toBeDisabled()
  release()
  await expect(removes).toHaveCount(1)
  await expect(removes.first()).toBeEnabled()
})

test('a single update that fails to prepare is recorded as an update', async ({ page }) => {
  const outcomes = {}
  await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app()],
    outcomes,
    handlers: {
      'POST /prepare': (route) => route.fulfill({ status: 409, json: { error: 'pin mismatch' } }),
    },
  })
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'pin mismatch' })).toBeVisible()
  expect(outcomes.alpha).toMatchObject({ status: 'failed', phase: 'prepare', action: 'update' })
})

// A retry list is a snapshot: once the app has run again on its own, Retry failed must
// not repeat it, whether that run succeeded or left an uncertain file step.
for (const mode of ['success', 'uncertain']) {
  test(`retry failed forgets an app that later ran on its own (${mode})`, async ({ page }) => {
    let runMode = 'failed'
    const prepared = []
    const outcomes = {}
    await serve(page, {
      apps: [app()],
      registries: [{ repo: 'example/registry', branch: 'latest' }],
      outcomes,
      handlers: {
        'POST /prepare': (route, request) => {
          prepared.push(request.postDataJSON().name)
          return runMode === 'failed'
            ? route.fulfill({ status: 409, json: { error: 'initial failure' } })
            : route.fulfill({
                json: { ok: true, source: '/sources/alpha', sha: 'a'.repeat(40), installed: true },
              })
        },
        'POST /api/apps/alpha/update': (route) =>
          runMode === 'uncertain' ? route.abort() : route.fulfill({ json: { ok: true } }),
      },
    })
    await page.getByRole('button', { name: 'Update all', exact: true }).click()
    await page.getByRole('button', { name: 'Start update all' }).click()
    await expect(page.getByRole('button', { name: 'Retry failed (1)' })).toBeVisible()
    runMode = mode
    await page.getByRole('button', { name: 'Update', exact: true }).click()
    await expect(
      page.getByText(`${mode} at ${mode === 'success' ? 'complete' : 'files'}`, { exact: true }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
    expect(outcomes.alpha.status).toBe(mode)
    await expect(page.getByRole('button', { name: /^Retry failed/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /unfinished$/ })).toHaveCount(0)
    expect(prepared).toEqual(['alpha', 'alpha'])
  })
}

test('a registry change uses the saved list even when the re-read fails', async ({ page }) => {
  let reads = 0
  const removed = []
  const registries = ['one', 'two', 'three'].map((label) => ({
    repo: 'example/' + label,
    branch: 'latest',
    label,
  }))
  await serve(page, {
    handlers: {
      'GET /registries': (route) =>
        ++reads === 1
          ? route.fulfill({ json: { registries, channel: 'latest' } })
          : route.fulfill({ status: 503, json: { error: 'reload failed' } }),
      'POST /registries': (route, request) => {
        const index = request.postDataJSON().index
        removed.push(registries[index].label)
        registries.splice(index, 1)
        return route.fulfill({ json: { registries } })
      },
    },
  })
  const removes = page.getByRole('button', { name: 'Remove', exact: true })
  await expect(removes).toHaveCount(3)
  await removes.first().click()
  await expect(page.getByRole('status').filter({ hasText: 'reload failed' })).toBeVisible()
  await expect(removes).toHaveCount(2)
  await expect(removes.first()).toBeEnabled()
  // The row now shown first is "two", and that is the registry removed.
  await removes.first().click()
  await expect.poll(() => removed.length).toBe(2)
  expect(removed).toEqual(['one', 'two'])
})

test('without a saved list and a re-read, positions stay locked', async ({ page }) => {
  let reads = 0
  const posted = []
  await serve(page, {
    handlers: {
      'GET /registries': (route) =>
        ++reads === 1
          ? route.fulfill({
              json: {
                registries: ['one', 'two'].map((label) => ({
                  repo: 'example/' + label,
                  branch: 'latest',
                  label,
                })),
                channel: 'latest',
              },
            })
          : route.fulfill({ status: 503, json: { error: 'reload failed' } }),
      'POST /registries': (route, request) => {
        posted.push(request.postDataJSON())
        return route.fulfill({ json: { ok: true } })
      },
    },
  })
  const removes = page.getByRole('button', { name: 'Remove', exact: true })
  await removes.first().click()
  await expect(page.getByText('moving and removing are locked')).toBeVisible()
  for (const name of ['Remove', '↑', '↓']) {
    for (const button of await page.getByRole('button', { name, exact: true }).all())
      await expect(button).toBeDisabled()
  }
  await expect(page.getByRole('button', { name: 'Add registry' })).toBeEnabled()
  expect(posted).toHaveLength(1)
})

// The batch retry must route a partial setup through the recovery check, not a full run.
test('retry failed repeats only the unfinished setup step of a batch app', async ({ page }) => {
  let finishes = 0
  const prepared = []
  const seen = await serve(page, {
    registries: [{ repo: 'example/registry', branch: 'latest', label: 'team' }],
    apps: [app()],
    handlers: {
      'POST /prepare': (route) => {
        prepared.push('alpha')
        return route.fulfill({
          json: { ok: true, source: '/sources/alpha', sha: 'a'.repeat(40), installed: true },
        })
      },
      'POST /finish': (route) =>
        ++finishes === 1
          ? route.fulfill({ status: 500, json: { error: 'setup script failed' } })
          : route.fulfill({ json: { ok: true, details: ['setup ok'] } }),
      'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
    },
  })
  await page.getByRole('button', { name: 'Update all' }).click()
  await page.getByRole('button', { name: 'Start update all' }).click()
  await page.getByRole('button', { name: 'Retry failed (1)' }).click()
  await expect(page.getByRole('dialog', { name: 'Retry 1 failed app' })).toContainText(
    'only the setup step, after a check',
  )
  await page.getByRole('button', { name: 'Start retry' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Retry finished' })).toContainText(
    '1 succeeded, 0 failed',
  )
  expect(seen.filter((k) => k === 'POST /recovery')).toHaveLength(1)
  expect(seen.filter((k) => k === 'POST /api/apps/alpha/update')).toHaveLength(1)
  expect(prepared).toEqual(['alpha'])
  expect(finishes).toBe(2)
})

test('a refused recovery on current files still offers a reviewed fresh run', async ({ page }) => {
  const seen = await serve(page, {
    apps: [app({ state: 'Up to date' })],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes: {
      alpha: {
        name: 'alpha',
        status: 'partial',
        phase: 'enable',
        action: 'install',
        sha: 'a'.repeat(40),
        ok: false,
      },
    },
    handlers: {
      'POST /recovery': (route) =>
        route.fulfill({ status: 409, json: { error: 'review a new plan' } }),
      'POST /dry-run': (route) =>
        route.fulfill({
          json: { ok: true, name: 'alpha', sha: 'b'.repeat(40), message: 'dry run ok' },
        }),
      'POST /prepare': (route) => route.fulfill({ status: 409, json: { error: 'stop here' } }),
    },
  })
  await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
  await expect(page.getByText('The recovery check was refused')).toBeVisible()
  expect(seen.filter((k) => k === 'POST /prepare')).toEqual([])
  await page.getByRole('button', { name: 'Dry run', exact: true }).click()
  const plan = page.getByRole('dialog', { name: 'Plan for alpha' })
  await expect(plan).toContainText('bbbbbbbbbbbb')
  await page.getByRole('button', { name: 'Run a fresh update' }).click()
  await expect.poll(() => seen.filter((k) => k === 'POST /prepare').length).toBe(1)
})

for (const selection of ['failed', 'unfinished']) {
  test(`mixed batch ${selection} retry routes steps and preserves repeated bookkeeping`, async ({
    page,
  }) => {
    const prepared = []
    const finished = []
    const recovered = []
    let retrying = false
    const seen = await serve(page, {
      registries: [{ repo: 'example/registry', branch: 'latest' }],
      apps: ['alpha', 'beta', 'gamma', 'delta'].map((name) => app({ name })),
      outcomes: {
        delta: { name: 'delta', status: 'partial', phase: 'setup', ok: false, sha: 'd'.repeat(40) },
      },
      handlers: {
        'POST /prepare': (route, request) => {
          const { name } = request.postDataJSON()
          prepared.push(name)
          return name === 'beta' && !retrying
            ? route.fulfill({ status: 409, json: { error: 'initial preparation failed' } })
            : route.fulfill({
                json: {
                  ok: true,
                  source: '/sources/' + name,
                  sha: 'a'.repeat(40),
                  installed: true,
                },
              })
        },
        'POST /api/apps/gamma/update': (route) => route.abort(),
        'POST /finish': (route, request) => {
          const { name } = request.postDataJSON()
          finished.push(name)
          return name === 'alpha'
            ? route.fulfill({ status: 500, json: { error: 'setup still failed' } })
            : route.fulfill({ json: { ok: true } })
        },
        'POST /recovery': (route, request) => {
          recovered.push(request.postDataJSON())
          return recovered.length === 1
            ? route.fulfill({ json: { ok: true } })
            : route.fulfill({ status: 409, json: { error: 'review a new plan' } })
        },
      },
    })
    await page.getByRole('button', { name: 'Update all', exact: true }).click()
    await page.getByRole('button', { name: 'Start update all' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Update all paused' })).toContainText(
      '2 failed, 1 uncertain, 1 not started',
    )
    retrying = true
    const label = selection === 'failed' ? 'Retry failed (2)' : 'Retry 3 unfinished'
    await page.getByRole('button', { name: label, exact: true }).click()
    const plan = page.getByRole('dialog')
    await expect(plan).toContainText('only the setup step, after a check')
    await expect(plan).not.toContainText('gamma')
    if (selection === 'failed') await expect(plan).not.toContainText('delta')
    else await expect(plan).toContainText('delta')
    await page.getByRole('button', { name: 'Start retry' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Retry finished' })).toContainText(
      `${selection === 'failed' ? 1 : 2} succeeded, 1 failed`,
    )
    expect(prepared).toEqual(
      selection === 'failed'
        ? ['alpha', 'beta', 'gamma', 'beta']
        : ['alpha', 'beta', 'gamma', 'beta', 'delta'],
    )
    expect(recovered).toEqual([{ name: 'alpha', sha: 'a'.repeat(40), phase: 'setup' }])
    expect(finished.filter((name) => name === 'alpha')).toHaveLength(2)
    expect(seen.filter((key) => key === 'POST /api/apps/alpha/update')).toHaveLength(1)
    // The failed step remains retryable, but a refused second check must not run it.
    await page.getByRole('button', { name: 'Retry failed (1)' }).click()
    await page.getByRole('button', { name: 'Start retry' }).click()
    await expect(page.getByText('The recovery check was refused')).toBeVisible()
    expect(recovered).toHaveLength(2)
    expect(finished.filter((name) => name === 'alpha')).toHaveLength(2)
    await expect(page.getByRole('button', { name: /^Retry failed/ })).toHaveCount(0)
    if (selection === 'failed') {
      await page.getByRole('button', { name: 'Retry 1 unfinished' }).click()
      await expect(page.getByRole('dialog')).toContainText('delta')
      await expect(page.getByRole('dialog')).not.toContainText('only the')
      await page.getByRole('button', { name: 'Start retry' }).click()
      await expect(page.getByRole('status').filter({ hasText: 'Retry finished' })).toContainText(
        '1 succeeded, 0 failed',
      )
      expect(prepared).toEqual(['alpha', 'beta', 'gamma', 'beta', 'delta'])
    }
    await expect(page.getByRole('button', { name: /^Retry \d+ unfinished$/ })).toHaveCount(0)
    expect(prepared.filter((name) => name === 'gamma')).toHaveLength(1)
    expect(recovered.every(({ name }) => name === 'alpha')).toBe(true)
  })
}

test('an uncertain current app gets a plan but no automatic retry', async ({ page }) => {
  const seen = await serve(page, {
    apps: [app({ state: 'Up to date' })],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes: {
      alpha: { name: 'alpha', status: 'uncertain', phase: 'files', ok: false, message: 'lost' },
    },
  })
  await expect(page.getByRole('button', { name: 'Retry the unfinished step' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Retry/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Dry run', exact: true })).toBeVisible()
  expect(seen.filter((k) => k === 'POST /prepare')).toEqual([])
})

// A confirmation acts on the page as it is when it is pressed, not as it was shown.
for (const mode of ['success', 'uncertain']) {
  test(`an open retry plan does not rerun an app that later ran on its own (${mode})`, async ({
    page,
  }) => {
    const prepared = []
    let alphaCalls = 0
    const outcomes = {
      beta: {
        name: 'beta',
        status: 'partial',
        phase: 'setup',
        action: 'update',
        sha: 'b'.repeat(40),
        ok: false,
      },
    }
    const seen = await serve(page, {
      apps: [app(), app({ name: 'beta' })],
      registries: [{ repo: 'example/registry', branch: 'latest' }],
      outcomes,
      handlers: {
        'POST /prepare': (route, request) => {
          const { name } = request.postDataJSON()
          prepared.push(name)
          if (name === 'alpha')
            return route.fulfill({
              status: ++alphaCalls === 1 ? 401 : 409,
              json: { error: 'denied alpha' },
            })
          return route.fulfill({
            json: { ok: true, source: '/sources/beta', sha: 'b'.repeat(40), installed: true },
          })
        },
        'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
        'POST /finish': (route) =>
          mode === 'uncertain' ? route.abort() : route.fulfill({ json: { ok: true } }),
      },
    })
    await page.getByRole('button', { name: 'Update all', exact: true }).click()
    await page.getByRole('button', { name: 'Start update all' }).click()
    await page.getByRole('button', { name: 'Retry 2 unfinished' }).click()
    await expect(page.getByRole('dialog')).toContainText('beta')
    await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
    expect(outcomes.beta.status).toBe(mode)
    await page.getByRole('button', { name: 'Start retry' }).click()
    const plan = page.getByRole('dialog')
    await expect(plan).toContainText('changed after it was shown, so nothing was started')
    await expect(plan).not.toContainText('beta')
    expect(prepared).toEqual(['alpha'])
    await page.getByRole('button', { name: 'Start retry' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Retry finished' })).toBeVisible()
    expect(prepared).toEqual(['alpha', 'alpha'])
    expect(seen.filter((key) => key === 'POST /api/apps/beta/update')).toEqual([])
  })
}

test('an unsaved uncertain result is not replaced by the older saved record', async ({ page }) => {
  let finishes = 0
  let failSave = false
  const outcomes = {}
  const seen = await serve(page, {
    apps: [app()],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes,
    handlers: {
      'POST /prepare': (route) =>
        route.fulfill({
          json: { ok: true, source: '/sources/alpha', sha: 'a'.repeat(40), installed: true },
        }),
      'POST /finish': (route) =>
        ++finishes === 1
          ? route.fulfill({ status: 500, json: { error: 'setup failed' } })
          : route.abort(),
      'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
      'POST /outcome': (route, request) => {
        const body = request.postDataJSON()
        if (failSave) return route.fulfill({ status: 503, json: { error: 'journal unavailable' } })
        outcomes[body.name] = { ...body, ok: body.status === 'success' }
        return route.fulfill({ json: { ok: true, outcome: outcomes[body.name] } })
      },
    },
  })
  await page.getByRole('button', { name: 'Update all', exact: true }).click()
  await page.getByRole('button', { name: 'Start update all' }).click()
  await expect(page.getByRole('button', { name: 'Retry failed (1)' })).toBeVisible()
  failSave = true
  await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  expect(outcomes.alpha.status).toBe('partial')
  await expect(page.getByText('uncertain at setup', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Retry/ })).toHaveCount(0)
  expect(finishes).toBe(2)
  expect(seen.filter((key) => key === 'POST /recovery')).toHaveLength(1)
})

test('a fresh update asks about local edits that a refresh found after the plan', async ({
  page,
}) => {
  const apps = [app({ state: 'Up to date' })]
  const saved = {
    alpha: {
      name: 'alpha',
      status: 'partial',
      phase: 'enable',
      action: 'install',
      sha: 'a'.repeat(40),
      ok: false,
    },
  }
  const seen = await serve(page, {
    apps,
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes: saved,
    handlers: {
      'POST /dry-run': (route) =>
        route.fulfill({ json: { ok: true, name: 'alpha', sha: 'a'.repeat(40) } }),
      'POST /refresh': (route) => {
        apps[0] = app({ state: 'Local changes', notes: ['2 file(s) edited since install'] })
        return route.fulfill({ json: { apps, outcomes: saved } })
      },
      'POST /prepare': (route) => route.fulfill({ status: 409, json: { error: 'stop here' } }),
    },
  })
  await page.getByRole('button', { name: 'Dry run', exact: true }).click()
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByText('Local changes', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Run a fresh update' }).click()
  await expect(page.getByRole('dialog', { name: 'Update alpha over local changes?' })).toBeVisible()
  expect(seen.filter((key) => key === 'POST /prepare')).toEqual([])
  await page.getByRole('button', { name: 'Replace and update' }).click()
  await expect.poll(() => seen.filter((key) => key === 'POST /prepare').length).toBe(1)
})

test('an update all preview is shown again when a refresh changed the apps', async ({ page }) => {
  const apps = [app()]
  const seen = await serve(page, {
    apps,
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    handlers: {
      'POST /refresh': (route) => {
        apps[0] = app({ state: 'Local changes' })
        return route.fulfill({ json: { apps, outcomes: {} } })
      },
    },
  })
  await page.getByRole('button', { name: 'Update all', exact: true }).click()
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByText('Local changes', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Start update all' }).click()
  const plan = page.getByRole('dialog')
  await expect(plan).toContainText('nothing was started')
  await expect(plan).toContainText('local edits will be replaced')
  expect(seen.filter((key) => key === 'POST /prepare')).toEqual([])
})

// A fresh run was agreed on for the last run as it stood; once that run changed, the
// plan no longer describes what pressing it would do.
for (const mode of ['success', 'uncertain', 'unsaved']) {
  test(`a fresh-run plan is withdrawn when the last run changed after it (${mode})`, async ({
    page,
  }) => {
    const outcomes = {
      alpha: {
        name: 'alpha',
        status: 'partial',
        phase: 'setup',
        action: 'update',
        sha: 'a'.repeat(40),
        ok: false,
      },
    }
    const seen = await serve(page, {
      apps: [app({ state: 'Up to date' })],
      registries: [{ repo: 'example/registry', branch: 'latest' }],
      outcomes,
      handlers: {
        'POST /dry-run': (route) =>
          route.fulfill({ json: { ok: true, name: 'alpha', sha: 'a'.repeat(40), message: 'ok' } }),
        'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
        'POST /finish': (route) =>
          mode === 'success' ? route.fulfill({ json: { ok: true } }) : route.abort(),
        'POST /outcome': (route, request) => {
          const body = request.postDataJSON()
          if (mode === 'unsaved')
            return route.fulfill({ status: 503, json: { error: 'journal unavailable' } })
          outcomes[body.name] = { ...body, ok: body.status === 'success' }
          return route.fulfill({ json: { ok: true, outcome: outcomes[body.name] } })
        },
      },
    })
    await page.getByRole('button', { name: 'Dry run', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Plan for alpha' })).toBeVisible()
    await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
    await expect(
      page.getByText(mode === 'success' ? 'success at complete' : 'uncertain at setup', {
        exact: true,
      }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: 'Run a fresh update' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'nothing was started' })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(seen.filter((key) => key === 'POST /prepare')).toEqual([])
    expect(outcomes.alpha.status).toBe(mode === 'unsaved' ? 'partial' : mode)
  })
}

test('an update all preview is shown again when a last run changed after it', async ({ page }) => {
  const outcomes = {
    alpha: {
      name: 'alpha',
      status: 'partial',
      phase: 'setup',
      action: 'update',
      sha: 'a'.repeat(40),
      ok: false,
    },
  }
  const seen = await serve(page, {
    apps: [app()],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes,
    handlers: {
      'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
      'POST /finish': (route) => route.fulfill({ json: { ok: true } }),
      'POST /prepare': (route) => route.fulfill({ status: 409, json: { error: 'stop here' } }),
    },
  })
  await page.getByRole('button', { name: 'Update all', exact: true }).click()
  await expect(page.getByRole('dialog', { name: /Update 1 app/ })).toBeVisible()
  await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
  await expect(page.getByText('success at complete', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Start update all' }).click()
  await expect(page.getByRole('dialog')).toContainText('nothing was started')
  expect(seen.filter((key) => key === 'POST /prepare')).toEqual([])
  await page.getByRole('button', { name: 'Start update all' }).click()
  await expect.poll(() => seen.filter((key) => key === 'POST /prepare').length).toBe(1)
})

// The steps a retry runs depend on the recorded action: a setup retry of a fresh install
// also enables the app, so a changed action needs a new review.
test('a retry plan is shown again when the recorded action changed after it', async ({ page }) => {
  const outcomes = {}
  let finishes = 0
  const seen = await serve(page, {
    apps: [app()],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes,
    handlers: {
      'POST /prepare': (route) =>
        route.fulfill({
          json: { ok: true, source: '/sources/alpha', sha: 'a'.repeat(40), installed: true },
        }),
      'POST /finish': (route) =>
        ++finishes === 1
          ? route.fulfill({ status: 500, json: { error: 'setup failed' } })
          : route.fulfill({ json: { ok: true } }),
      'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
      'POST /refresh': (route) => {
        outcomes.alpha = { ...outcomes.alpha, action: 'install' }
        return route.fulfill({ json: { apps: [app()], outcomes } })
      },
    },
  })
  await page.getByRole('button', { name: 'Update all', exact: true }).click()
  await page.getByRole('button', { name: 'Start update all' }).click()
  await page.getByRole('button', { name: 'Retry failed (1)' }).click()
  await expect(page.getByRole('dialog')).toContainText('only the setup step, after a check')
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Start retry' }).click()
  const plan = page.getByRole('dialog')
  await expect(plan).toContainText('nothing was started')
  await expect(plan).toContainText('only the setup and enable steps, after a check')
  expect(seen.filter((key) => key === 'POST /recovery')).toEqual([])
  expect(seen.filter((key) => key === 'POST /api/apps/alpha/enable')).toEqual([])
  await page.getByRole('button', { name: 'Start retry' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Retry finished' })).toBeVisible()
  expect(seen.filter((key) => key === 'POST /api/apps/alpha/enable')).toHaveLength(1)
})

test('a fresh run refuses a source that moved after its plan was shown', async ({ page }) => {
  const outcomes = {
    alpha: {
      name: 'alpha',
      status: 'partial',
      phase: 'enable',
      action: 'install',
      sha: 'a'.repeat(40),
      ok: false,
    },
  }
  const seen = await serve(page, {
    apps: [app({ state: 'Up to date' })],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes,
    handlers: {
      'POST /dry-run': (route) =>
        route.fulfill({ json: { ok: true, name: 'alpha', sha: 'b'.repeat(40), message: 'ok' } }),
      'POST /prepare': (route) =>
        route.fulfill({
          json: { ok: true, source: '/sources/alpha', sha: 'c'.repeat(40), installed: true },
        }),
    },
  })
  await page.getByRole('button', { name: 'Dry run', exact: true }).click()
  await page.getByRole('button', { name: 'Run a fresh update' }).click()
  await expect(
    page.getByRole('status').filter({ hasText: 'source changed after the plan was shown' }),
  ).toBeVisible()
  expect(seen.filter((key) => key.startsWith('POST /api/apps/'))).toEqual([])
  expect(outcomes.alpha).toMatchObject({ status: 'failed', phase: 'prepare' })
})

test('replacing local edits asks again when the edits changed after it was shown', async ({
  page,
}) => {
  const apps = [app({ state: 'Local changes', notes: ['1 file(s) changed locally'] })]
  const seen = await serve(page, {
    apps,
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    handlers: {
      'POST /refresh': (route) => {
        apps[0] = app({ state: 'Local changes', notes: ['3 file(s) changed locally'] })
        return route.fulfill({ json: { apps, outcomes: {} } })
      },
      'POST /prepare': (route) => route.fulfill({ status: 409, json: { error: 'stop here' } }),
    },
  })
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('1 file(s)')
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Replace and update' }).click()
  const plan = page.getByRole('dialog', { name: 'Update alpha over local changes?' })
  await expect(plan).toContainText('3 file(s)')
  expect(seen.filter((key) => key === 'POST /prepare')).toEqual([])
  await page.getByRole('button', { name: 'Replace and update' }).click()
  await expect.poll(() => seen.filter((key) => key === 'POST /prepare').length).toBe(1)
})

// The journal numbers every saved record, so a list read before a later save cannot
// bring back the older run it replaced, through any re-read of the list.
for (const mode of ['success', 'uncertain']) {
  test(`an older list does not bring back a retry after a newer saved ${mode}`, async ({
    page,
  }) => {
    const outcomes = {}
    let stale = null
    let finishes = 0
    const list = (route) =>
      route.fulfill({ json: { apps: [app()], outcomes: stale || outcomes, channel: 'next' } })
    const seen = await serve(page, {
      apps: [app()],
      registries: [{ repo: 'example/registry', branch: 'latest' }],
      outcomes,
      handlers: {
        'POST /prepare': (route) =>
          route.fulfill({
            json: { ok: true, source: '/sources/alpha', sha: 'a'.repeat(40), installed: true },
          }),
        'POST /finish': (route) =>
          ++finishes === 1
            ? route.fulfill({ status: 500, json: { error: 'setup failed' } })
            : mode === 'success'
              ? route.fulfill({ json: { ok: true } })
              : route.abort(),
        'POST /recovery': (route) => route.fulfill({ json: { ok: true } }),
        'GET /apps': list,
        'POST /refresh': list,
        'POST /channel': list,
      },
    })
    await page.getByRole('button', { name: 'Update all', exact: true }).click()
    await page.getByRole('button', { name: 'Start update all' }).click()
    await expect(page.getByRole('button', { name: 'Retry failed (1)' })).toBeVisible()
    stale = structuredClone(outcomes)
    expect(stale.alpha.status).toBe('partial')
    await page.getByRole('button', { name: 'Retry the unfinished step' }).click()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
    expect(outcomes.alpha.status).toBe(mode)
    const label = mode === 'success' ? 'success at complete' : 'uncertain at setup'
    const unchanged = async () => {
      await expect(page.getByText(label, { exact: true })).toBeVisible()
      await expect(page.getByText('partial at setup', { exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^Retry/ })).toHaveCount(0)
    }
    // The re-read after the action, then Refresh, then a channel switch all list the old run.
    await unchanged()
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
    await unchanged()
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
    await unchanged()
    expect(seen.filter((key) => key === 'POST /channel')).toHaveLength(1)
    expect(seen.filter((key) => key === 'POST /recovery')).toHaveLength(1)
    expect(finishes).toBe(2)
  })
}

test('a newer saved record still reconciles, and one without an order does not', async ({
  page,
}) => {
  const outcomes = {}
  let listed = null
  const list = (route) =>
    route.fulfill({ json: { apps: [app({ state: 'Up to date' })], outcomes: listed || outcomes } })
  await serve(page, {
    apps: [app()],
    registries: [{ repo: 'example/registry', branch: 'latest' }],
    outcomes,
    handlers: {
      'POST /prepare': (route) =>
        route.fulfill({
          json: { ok: true, source: '/sources/alpha', sha: 'a'.repeat(40), installed: true },
        }),
      'POST /refresh': list,
    },
  })
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(page.getByText('success at complete', { exact: true })).toBeVisible()
  const partial = {
    name: 'alpha',
    status: 'partial',
    phase: 'setup',
    action: 'update',
    sha: 'a'.repeat(40),
    ok: false,
  }
  const refresh = async () => {
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  }
  for (const unordered of [{ alpha: partial }, { alpha: { ...partial, seq: '99' } }, {}]) {
    listed = unordered
    await refresh()
    await expect(page.getByText('success at complete', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry the unfinished step' })).toHaveCount(0)
  }
  listed = { alpha: { ...partial, seq: outcomes.alpha.seq + 1 } }
  await refresh()
  await expect(page.getByText('partial at setup', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry the unfinished step' })).toBeVisible()
})

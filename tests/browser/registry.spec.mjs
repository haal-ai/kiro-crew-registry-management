import { test, expect } from '@playwright/test'
import { startHost } from '../../scripts/ui-test-host.mjs'

let host
test.beforeAll(async () => {
  host = await startHost()
})
test.afterAll(async () => {
  await host?.close()
})

test('empty baseline renders through the default app export without a real gateway', async ({
  page,
}) => {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== host.url) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const json = url.pathname.endsWith('/registries')
      ? { registries: [], channel: 'latest' }
      : url.pathname.endsWith('/apps')
        ? { apps: [], notes: [] }
        : { logs: [] }
    return route.fulfill({ json })
  })
  await page.goto(host.url)
  await expect(
    page.getByRole('heading', { name: 'Registry Management', exact: true }),
  ).toBeVisible()
  await expect(page.getByText('No registries yet — add one below.')).toBeVisible()
})

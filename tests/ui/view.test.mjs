import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  filterApps,
  listMessage,
  branchSummary,
  planLines,
  outcomeView,
  batchSummaryText,
  needsLocalEditWarning,
  branchText,
  registryStatusText,
  retryPlans,
  retryStepText,
  stoppedEarly,
  unfinishedFrom,
  countResults,
  reconcileUnfinished,
  afterRun,
  mergeOutcomes,
} from '../../ui/view.mjs'

const apps = [
  { name: 'alpha', description: 'first', registry: 'team', repo: 'org/alpha' },
  { name: 'beta', description: 'notes app', registry: 'shared (next)', repo: 'org/beta' },
]

test('search matches name, description, registry and repo', () => {
  assert.deepEqual(
    filterApps(apps, ' NOTES ').map((a) => a.name),
    ['beta'],
  )
  assert.deepEqual(filterApps(apps, 'org/').length, 2)
  assert.equal(filterApps(apps, '').length, 2)
})

test('each empty reason reads differently', () => {
  assert.match(listMessage({ registries: 0, apps: 0 }), /add one above/)
  assert.match(listMessage({ registries: 1, apps: 0 }), /registry report/)
  assert.match(listMessage({ registries: 1, apps: 2, matches: 0, query: 'zz' }), /No apps match/)
  assert.equal(listMessage({ registries: 1, apps: 2, matches: 2, query: 'a' }), '')
  assert.equal(listMessage({ registries: 1, apps: 0, busy: true }), 'Checking…')
  const empty = listMessage({ registries: 1, apps: 0, report: [{ status: 'empty' }] })
  assert.match(empty, /Empty catalog/)
  const broken = listMessage({
    registries: 2,
    apps: 0,
    report: [{ status: 'empty' }, { status: 'failed' }],
  })
  assert.doesNotMatch(broken, /Empty catalog/)
  assert.match(registryStatusText('empty'), /readable, empty catalog/)
  assert.equal(registryStatusText('failed'), 'unreadable')
})

test('a fallback shows both the requested and the effective branch', () => {
  assert.deepEqual(branchSummary({ branch: 'latest', requestedBranch: 'next' }), {
    effective: 'latest',
    requested: 'next',
    overridden: false,
    fellBack: true,
  })
  const own = branchSummary({ branch: 'next', requestedBranch: 'next', channelSource: 'app' })
  assert.equal(own.overridden, true)
  assert.equal(own.fellBack, false)
  assert.equal(
    branchText({ branch: 'latest', requestedBranch: 'next' }),
    'Requested: next · Effective: latest',
  )
  assert.equal(
    branchText({ branch: 'next', requestedBranch: 'next', channelSource: 'app' }),
    'Requested: next · Effective: next (this app only)',
  )
})

test('a plan names the source, version and commit it would install', () => {
  const lines = planLines({
    name: 'alpha',
    repo: 'org/alpha',
    sha: 'abcdef1234567890',
    details: ['x'],
  })
  assert.deepEqual(
    lines.map((l) => l.value),
    ['alpha', 'org/alpha', 'unknown', 'abcdef123456', 'x'],
  )
  assert.equal(needsLocalEditWarning({ state: 'Local changes' }), true)
  assert.equal(needsLocalEditWarning({ state: 'Update available' }), false)
})

test('outcomes separate readiness from currency and gate retries', () => {
  assert.equal(outcomeView(null), null)
  const partial = outcomeView({ status: 'partial', phase: 'enable', message: 'enable failed' })
  assert.equal(partial.canRetry, true)
  assert.equal(partial.tone, 'warn')
  assert.equal(outcomeView({ status: 'partial', phase: 'files' }).canRetry, false)
  const uncertain = outcomeView({ status: 'uncertain', phase: 'files' })
  assert.equal(uncertain.needsReconcile, true)
  assert.equal(uncertain.canRetry, false)
  assert.equal(outcomeView({ status: 'success', phase: 'complete' }).tone, 'ok')
  assert.deepEqual(
    outcomeView({ status: 'partial', phase: 'enable', details: ['setup ok'] }).details,
    ['setup ok'],
  )
})

test('only a shared cause stops a run early', () => {
  assert.equal(stoppedEarly({ httpStatus: 401, status: 'failed' }), true)
  assert.equal(stoppedEarly({ httpStatus: 403, status: 'failed' }), true)
  assert.equal(stoppedEarly({ httpStatus: 0, status: 'uncertain' }), true)
  assert.equal(stoppedEarly({ httpStatus: 409, status: 'failed' }), false)
  assert.equal(stoppedEarly(undefined), false)
})

test('the unfinished list comes from this run, and never-started apps are marked so', () => {
  const results = [
    { name: 'a', ok: true, status: 'success' },
    { name: 'b', ok: false, status: 'failed', httpStatus: 401 },
  ]
  const todo = [{ name: 'a' }, { name: 'b' }, { name: 'c' }]
  assert.deepEqual(
    unfinishedFrom(results, todo).map((e) => `${e.name}:${e.status}`),
    ['b:failed', 'c:not-started'],
  )
})

test('retry routing repeats only what is safe', () => {
  const unfinished = [
    { name: 'f', status: 'failed', phase: 'prepare' },
    { name: 'p', status: 'partial', phase: 'setup', action: 'install' },
    { name: 'e', status: 'partial', phase: 'enable' },
    { name: 'u', status: 'uncertain', phase: 'files' },
    { name: 'n', status: 'not-started' },
  ]
  const failed = retryPlans(unfinished, { only: 'failed' })
  assert.deepEqual(
    failed.plans.map(({ entry, step }) => `${entry.name}:${step}`),
    ['f:full', 'p:setup', 'e:enable'],
  )
  assert.equal(failed.skipped, 0)
  const all = retryPlans(unfinished)
  assert.deepEqual(
    all.plans.map(({ entry, step }) => `${entry.name}:${step}`),
    ['f:full', 'p:setup', 'e:enable', 'n:full'],
  )
  assert.equal(all.skipped, 1)
  const afterRefusal = retryPlans(unfinished, { only: 'failed', refused: ['e'] })
  assert.deepEqual(
    afterRefusal.plans.map(({ entry }) => entry.name),
    ['f', 'p'],
  )
  assert.equal(afterRefusal.skipped, 1)
  assert.equal(retryStepText('setup', 'install'), 'only the setup and enable steps, after a check')
  assert.equal(retryStepText('enable', 'install'), 'only the enable step, after a check')
  assert.equal(retryStepText('full'), 'full install or update')
})

test('batch counts report what was left alone', () => {
  assert.equal(
    batchSummaryText({ success: 1, failed: 1, notStarted: 2, paused: true }),
    'Update all paused. 1 succeeded, 1 failed, 2 not started.',
  )
  assert.equal(batchSummaryText({ success: 2 }), 'Update all finished. 2 succeeded, 0 failed.')
  assert.equal(
    batchSummaryText({ success: 0, failed: 1, uncertain: 1, label: 'Retry', paused: true }),
    'Retry paused. 0 succeeded, 1 failed, 1 uncertain.',
  )
  assert.deepEqual(
    countResults([
      { ok: true, status: 'success' },
      { ok: false, status: 'partial' },
      { ok: false, status: 'uncertain' },
    ]),
    { success: 1, failed: 1, uncertain: 1 },
  )
})

test('a retry snapshot follows the latest saved run', () => {
  const unfinished = [
    { name: 'done', status: 'failed', phase: 'prepare' },
    { name: 'lost', status: 'failed', phase: 'prepare' },
    { name: 'cut', status: 'failed', phase: 'prepare' },
    { name: 'later', status: 'partial', phase: 'setup' },
    { name: 'wait', status: 'not-started' },
  ]
  const outcomes = {
    done: { name: 'done', status: 'success', phase: 'complete' },
    lost: { name: 'lost', status: 'uncertain', phase: 'files' },
    cut: { name: 'cut', status: 'running', phase: 'files' },
    later: { name: 'later', status: 'partial', phase: 'enable', sha: 'x' },
    wait: { name: 'wait', status: 'partial', phase: 'setup' },
  }
  assert.deepEqual(
    reconcileUnfinished(unfinished, outcomes).map((e) => `${e.name}:${e.status}:${e.phase || ''}`),
    ['lost:uncertain:files', 'cut:uncertain:files', 'later:partial:enable', 'wait:not-started:'],
  )
  assert.deepEqual(
    retryPlans(reconcileUnfinished(unfinished, outcomes), { only: 'failed' }).plans.map(
      (p) => p.entry.name,
    ),
    ['later'],
  )
})

test('a run outside a batch replaces or clears its retry entry', () => {
  const list = [
    { name: 'a', status: 'failed' },
    { name: 'b', status: 'not-started' },
  ]
  assert.deepEqual(afterRun(list, { name: 'a', ok: true, status: 'success' }), [list[1]])
  assert.deepEqual(
    afterRun(list, { name: 'b', ok: false, status: 'uncertain', phase: 'files' }).map(
      (e) => e.status,
    ),
    ['failed', 'uncertain'],
  )
  assert.equal(
    afterRun(list, { name: 'a', ok: false, status: 'partial', recoveryRefused: true }),
    list,
  )
  assert.equal(afterRun(list, { name: 'z', ok: true }), list)
})

test('a saved record is replaced only by one the journal saved at or after it', () => {
  const held = { alpha: { status: 'success', seq: 5 }, beta: { status: 'partial' } }
  const merged = mergeOutcomes(held, {
    alpha: { status: 'partial', seq: 4 },
    beta: { status: 'failed' },
  })
  assert.equal(merged.alpha.status, 'success')
  assert.equal(merged.beta.status, 'failed')
  assert.equal(mergeOutcomes(held, { alpha: { status: 'partial' } }).alpha.status, 'success')
  assert.equal(mergeOutcomes(held, { alpha: { status: 'partial', seq: '9' } }).alpha.seq, 5)
  assert.equal(
    mergeOutcomes(held, { alpha: { status: 'uncertain', seq: 5 } }).alpha.status,
    'uncertain',
  )
  assert.equal(
    mergeOutcomes(held, { alpha: { status: 'partial', seq: 6 } }).alpha.status,
    'partial',
  )
  assert.deepEqual(Object.keys(mergeOutcomes(held, {})), ['alpha', 'beta'])
  assert.deepEqual(mergeOutcomes({}, { gamma: { status: 'failed' } }), {
    gamma: { status: 'failed' },
  })
})

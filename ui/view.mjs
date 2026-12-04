// Pure view helpers: what the page shows for discovery, plans and outcomes.
// Kept separate from the page so each rule is testable without a browser.

export function filterApps(apps, query) {
  const q = (query || '').trim().toLowerCase()
  if (!q) return apps
  return apps.filter((app) =>
    [app.name, app.description, app.registry, app.repo].some((value) =>
      (value || '').toLowerCase().includes(q),
    ),
  )
}

// Each reason an empty table can be empty reads differently, because the action
// that fixes it differs: no registries, an empty catalog, no readable apps, or a
// search with no hits.
export function listMessage({ registries, apps, matches, query = '', busy = false, report = [] }) {
  const q = query.trim()
  if (busy) return 'Checking…'
  if (!registries) return 'No registries yet — add one above, then the apps it lists appear here.'
  if (!apps) {
    if (report.length && report.every((r) => r.status === 'empty'))
      return 'Empty catalog: the registries were read and list no apps yet.'
    return 'No readable apps in these registries. Check the registry report below and your git access.'
  }
  if (q && !matches) return `No apps match “${q}”. Clear the search to see all ${apps} apps.`
  return ''
}

const REGISTRY_STATUS_TEXT = {
  ready: 'readable',
  empty: 'readable, empty catalog (no apps listed)',
  'no-apps': 'readable, but none of its apps are shown',
  failed: 'unreadable',
}

export function registryStatusText(status) {
  return REGISTRY_STATUS_TEXT[status] || status || 'unknown'
}

export function branchSummary(app) {
  const effective = app.branch || ''
  const requested = app.requestedBranch || effective
  return {
    effective,
    requested,
    overridden: app.channelSource === 'app',
    fellBack: requested !== effective,
  }
}

export function branchText(app) {
  const b = branchSummary(app)
  return (
    `Requested: ${b.requested} · Effective: ${b.effective}` +
    (b.overridden ? ' (this app only)' : '')
  )
}

export function planLines(plan) {
  const lines = [
    { label: 'App', value: plan.name || '' },
    { label: 'Repo', value: plan.repo || 'unknown' },
    { label: 'Version', value: plan.version || 'unknown' },
    { label: 'Commit', value: plan.sha ? plan.sha.slice(0, 12) : 'unknown' },
  ]
  return lines.concat((plan.details || []).map((value) => ({ label: 'Detail', value })))
}

export function needsLocalEditWarning(app) {
  return app.state === 'Local changes'
}

const TONES = { success: 'ok', partial: 'warn', failed: 'bad', uncertain: 'bad', running: 'muted' }
const STEP_PHASES = ['setup', 'enable']

export function outcomeView(outcome) {
  if (!outcome || !outcome.status) return null
  const phase = outcome.phase || ''
  return {
    ok: outcome.status === 'success',
    tone: TONES[outcome.status] || 'muted',
    label: `${outcome.status} at ${phase || 'start'}`,
    message: outcome.message || '',
    details: outcome.details || [],
    // Files are in place but setup or enable did not confirm, so the app can run old
    // code: readiness is reported apart from file currency, and a retry is offered.
    canRetry: outcome.status === 'partial' && STEP_PHASES.includes(phase),
    needsReconcile: outcome.status === 'uncertain',
  }
}

// A run that stops on a cause shared by every app: a denied session, or a lost reply
// whose effect is unknown. An app that simply failed is not a reason to stop.
export function stoppedEarly(result) {
  return !!result && ([401, 403].includes(result.httpStatus) || result.status === 'uncertain')
}

// What a batch left unfinished, from this run's own results: apps that never started
// are recorded as such, so an older outcome for them cannot change how they are retried.
export function unfinishedFrom(results, todo) {
  const attempted = new Set(results.map((r) => r.name))
  return [
    ...results.filter((r) => !r.ok),
    ...todo
      .filter((app) => !attempted.has(app.name))
      .map((app) => ({
        name: app.name,
        status: 'not-started',
      })),
  ]
}

// A retry list is a snapshot, so it is checked against the latest saved run before use:
// an app that has since succeeded is dropped, and a run left without a final record
// counts as uncertain. Never-started entries keep their meaning until the app runs.
export function reconcileUnfinished(unfinished, outcomes = {}) {
  return unfinished.flatMap((entry) => {
    const latest = entry.status === 'not-started' ? null : outcomes[entry.name]
    if (!latest) return [entry]
    if (latest.status === 'success') return []
    if (latest.status === 'running') return [{ ...entry, ...latest, status: 'uncertain' }]
    return [{ ...entry, ...latest }]
  })
}

// Every saved record carries the order the journal acknowledged it in, so a list read
// before a later save cannot replace that save with an older run. A record that cannot be
// placed in that order (missing, legacy or malformed) never replaces one that can; a
// record the snapshot leaves out is kept rather than silently forgotten.
export function mergeOutcomes(current = {}, incoming = {}) {
  const merged = { ...current }
  for (const [name, record] of Object.entries(incoming || {})) {
    const held = current[name]
    if (
      !held ||
      !Number.isInteger(held.seq) ||
      (Number.isInteger(record?.seq) && record.seq >= held.seq)
    )
      merged[name] = record
  }
  return merged
}
// After any run of one app outside a batch, its retry entry is replaced by that run's
// result, or dropped when it succeeded. A refused recovery check changed nothing.
export function afterRun(unfinished, result) {
  if (result.recoveryRefused || !unfinished.some((entry) => entry.name === result.name))
    return unfinished
  const rest = unfinished.filter((entry) => entry.name !== result.name)
  return result.ok ? rest : [...rest, result]
}

// "failed" retries only apps that ran and did not finish; "unfinished" adds the apps
// that never started. Uncertain runs are never repeated automatically, and a step whose
// recovery check was refused needs a new plan rather than another step retry.
export function retryPlans(unfinished, { only = 'unfinished', refused = [] } = {}) {
  const wanted = unfinished.filter(
    (entry) => only === 'unfinished' || ['failed', 'partial'].includes(entry.status),
  )
  const plans = []
  let skipped = 0
  for (const entry of wanted) {
    if (entry.status === 'uncertain') {
      skipped++
      continue
    }
    const step =
      entry.status === 'partial' && STEP_PHASES.includes(entry.phase) ? entry.phase : 'full'
    if (step !== 'full' && refused.includes(entry.name)) {
      skipped++
      continue
    }
    plans.push({ entry, step })
  }
  return { plans, skipped }
}

export function retryStepText(step, action) {
  if (step === 'full') return 'full install or update'
  if (step === 'setup' && action === 'install')
    return 'only the setup and enable steps, after a check'
  return `only the ${step} step, after a check`
}

export function countResults(results) {
  return {
    success: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok && r.status !== 'uncertain').length,
    uncertain: results.filter((r) => r.status === 'uncertain').length,
  }
}

export function batchSummaryText({
  success = 0,
  failed = 0,
  uncertain = 0,
  notStarted = 0,
  paused = false,
  label = 'Update all',
}) {
  const parts = [`${success} succeeded`, `${failed} failed`]
  if (uncertain) parts.push(`${uncertain} uncertain`)
  if (notStarted) parts.push(`${notStarted} not started`)
  return `${label} ${paused ? 'paused' : 'finished'}. ` + parts.join(', ') + '.'
}

// Registry Management — app page.
// AppHost renders the module's DEFAULT EXPORT as a React component (it ignores
// app.json mountFunction/entryPoint). So this file default-exports a React
// function component and uses the jsx-runtime directly (no JSX build step).
import { useState, useEffect, useCallback, useRef } from 'react'
import { jsx as _jsx, jsxs as _jsxs } from 'react/jsx-runtime'
import { useChatLauncher } from '@kirocrew/app-sdk'
import { client } from './api.mjs'
import { eligibleUpdates, updateApp, updateBatch, retryAfterRecovery } from './operations.mjs'
import {
  filterApps,
  listMessage,
  registryStatusText,
  branchSummary,
  branchText,
  planLines,
  outcomeView,
  batchSummaryText,
  countResults,
  needsLocalEditWarning,
  retryPlans,
  retryStepText,
  stoppedEarly,
  unfinishedFrom,
  reconcileUnfinished,
  afterRun,
  mergeOutcomes,
} from './view.mjs'

const C = {
  accent: 'var(--accent)',
  accentFg: 'var(--accent-fg)',
  bg: 'var(--bg)',
  card: 'var(--card)',
  border: 'var(--border)',
  text: 'var(--text)',
  textStrong: 'var(--text-strong)',
  muted: 'var(--muted)',
  ok: 'var(--status-ok, #22c55e)',
  warn: 'var(--status-warn, #f59e0b)',
  bad: 'var(--status-bad, #ef4444)',
}

// Each step the page can be in, named so a long run says what it is doing.
const PHASE_TEXT = {
  prepare: 'reading the registry checkout',
  files: 'replacing the installed files',
  setup: 'running the app setup and tool checks',
  enable: 'enabling the app',
  complete: 'finished',
}

const STATE_COLOR = {
  'Not installed': C.muted,
  'Up to date': C.ok,
  'Update available': C.warn,
  'Local changes': C.bad,
  'Differs from branch': C.warn,
}

// Every call to this app's own backend goes through ui/api.mjs, which turns a lost
// connection or an unreadable reply into a message instead of an unhandled rejection.
// The chat-session calls below are the dashboard's own API, not this app's.
async function call(path, options) {
  try {
    return await client.api(path, options)
  } catch (error) {
    return { ok: false, status: error.status || 0, body: { error: error.message } }
  }
}

const post = (path, payload) => call(path, { method: 'POST', body: JSON.stringify(payload || {}) })

// A confirmation is answered later than it was shown, so it acts only if what it would
// run is still what it showed.
const CHANGED = 'This changed after it was shown, so nothing was started. Review it again.'

const resultText = (r) =>
  `${r.status} — ${r.name}: ${r.message}` + (r.details || []).map((d) => `\n  ${d}`).join('')

function Badge({ text, color }) {
  return _jsx('span', {
    style: {
      display: 'inline-block',
      padding: '2px 8px',
      borderRadius: 10,
      fontSize: 12,
      color: '#0b0b0f',
      background: color,
      fontWeight: 600,
    },
    children: text,
  })
}

function Btn({ label, onClick, disabled, kind }) {
  const bg = kind === 'primary' ? C.accent : 'transparent'
  const col = kind === 'primary' ? C.accentFg : C.text
  return _jsx('button', {
    onClick,
    disabled,
    style: {
      padding: '4px 10px',
      marginRight: 6,
      borderRadius: 6,
      border: `1px solid ${C.border}`,
      background: disabled ? C.border : bg,
      color: col,
      cursor: disabled ? 'default' : 'pointer',
      fontSize: 13,
    },
    children: label,
  })
}

export default function RegistryManagement() {
  const [registries, setRegistries] = useState([])
  const [apps, setApps] = useState([])
  const [notes, setNotes] = useState([])
  const [logs, setLogs] = useState([])
  const { openChat } = useChatLauncher()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [newReg, setNewReg] = useState({ repo: '', branch: 'main', label: '' })
  const [regError, setRegError] = useState('')
  const [checkedAt, setCheckedAt] = useState('')
  const [channel, setChannel] = useState('latest')
  const [registryReport, setRegistryReport] = useState([])
  const [outcomes, setOutcomes] = useState({})
  const [query, setQuery] = useState('')
  const [plan, setPlan] = useState(null)
  const [progress, setProgress] = useState(null)
  const [unfinished, setUnfinished] = useState([])
  const [refused, setRefused] = useState([])
  const [openDetails, setOpenDetails] = useState(null)
  const [registriesStale, setRegistriesStale] = useState(false)
  const [unsaved, setUnsaved] = useState({})
  // A final result that could not be saved is newer than the saved record, so it is
  // shown and used in its place until a later record for that app is saved.
  const known = { ...outcomes, ...unsaved }
  const latest = useRef({})
  latest.current = { apps, known, unfinished, refused }
  // Everything a confirmation was agreed on for these apps: what the files are, what the
  // last run left, and whether its step check was refused. Any difference when it is
  // pressed means the steps it would run, or the edits it would replace, may differ.
  const consentKey = (names) => {
    const { apps: list, known: saved, unfinished: open, refused: skip } = latest.current
    const run = (o) => o && [o.status, o.phase || '', o.action || '', o.sha || '']
    return JSON.stringify(
      names.map((name) => {
        const a = list.find((x) => x.name === name)
        return [
          name,
          a && [a.state, a.installedVersion || '', a.repo || '', a.branch || '', a.notes || []],
          run(saved[name]),
          run(open.find((entry) => entry.name === name)),
          skip.includes(name),
        ]
      }),
    )
  }

  const loadRegistries = useCallback(async () => {
    const { ok, body } = await call('/registries')
    if (!ok) {
      setMsg(body.error || 'The registry list could not be read.')
      return false
    }
    setRegistries(body.registries || [])
    setRegistriesStale(false)
    setChannel(body.channel || 'latest')
    return true
  }, [])

  const showApps = (body) => {
    setApps(body.apps || [])
    setNotes(body.notes || [])
    setCheckedAt(body.checkedAt || '')
    setRegistryReport(body.registryStatuses || [])
    if (body.outcomes) setOutcomes((prev) => mergeOutcomes(prev, body.outcomes))
  }

  // Opening the page reads the SAVED list (fast). Only Refresh re-checks the registries.
  const loadApps = useCallback(async () => {
    setBusy(true)
    const { ok, body } = await call('/apps')
    if (ok) showApps(body)
    else setMsg(body.error || 'The saved app list could not be read.')
    setBusy(false)
  }, [])

  const refreshApps = async () => {
    setBusy(true)
    setMsg('Checking all registries…')
    await loadRegistries()
    const { ok, body } = await post('/refresh')
    if (ok) {
      showApps(body)
      setMsg('')
    } else {
      setMsg(`Refresh failed: ${body.error || 'unknown error'}`)
    }
    setBusy(false)
    loadLogs()
  }

  const loadLogs = useCallback(async () => {
    const { ok, body } = await call('/logs?limit=15')
    if (ok) setLogs(body.logs || [])
  }, [])

  useEffect(() => {
    loadRegistries()
    loadApps()
    loadLogs()
  }, [loadRegistries, loadApps, loadLogs])

  const regOp = async (payload) => {
    setRegError('')
    // Locked while it runs: a second click must not add twice or act on a stale index.
    setBusy(true)
    const { ok, body } = await post('/registries', payload)
    if (!ok) {
      setBusy(false)
      // The typed values stay in the form so they can be corrected, instead of
      // being discarded with no explanation.
      setRegError(body.error || body.message || 'The registry could not be saved.')
      return false
    }
    // A move or remove sends a position, which must come from the list the backend now
    // holds: the saved list in the reply is used at once, and without it the positional
    // controls stay locked until a re-read succeeds.
    const saved = Array.isArray(body.registries)
    if (saved) {
      setRegistries(body.registries)
      setRegistriesStale(false)
    }
    if (!(await loadRegistries()) && !saved) setRegistriesStale(true)
    await loadApps()
    setBusy(false)
    return true
  }

  const recordOutcome = async (outcome) => {
    const { ok, body } = await post('/outcome', outcome)
    if (ok) setOutcomes((prev) => ({ ...prev, [outcome.name]: body.outcome }))
    if (ok || outcome.status !== 'running')
      setUnsaved((prev) => {
        const rest = Object.fromEntries(
          Object.entries(prev).filter(([name]) => name !== outcome.name),
        )
        return ok
          ? rest
          : { ...rest, [outcome.name]: { ...outcome, ok: outcome.status === 'success' } }
      })
    if (ok && outcome.status !== 'running')
      setRefused((prev) => prev.filter((name) => name !== outcome.name))
    return ok
  }

  // Each step is recorded before it runs, so a run cut short by a closed page or a
  // gateway restart is reported at the step it reached instead of at its start.
  const notePhase = (app, action, index, total) => async (phase) => {
    setProgress({ name: app.name, phase, index, total })
    return recordOutcome({ name: app.name, status: 'running', phase, action })
  }

  const runOne = async (app, index = 0, total = 1, expectSha = '') => {
    const installed = app.state !== 'Not installed'
    const action = installed ? 'update' : 'install'
    const result = await updateApp(app.name, {
      client,
      installed,
      expectSha,
      progress: notePhase(app, action, index, total),
    })
    const saved = await recordOutcome(result)
    setProgress(null)
    return saved
      ? result
      : { ...result, details: [...(result.details || []), 'This outcome could not be saved.'] }
  }

  // latest = stable, next = work in flight. One general choice + one per app.
  const chooseChannel = async (payload, label) => {
    setBusy(true)
    setMsg(`Switching ${label}… re-checking the registries`)
    const { ok, body } = await post('/channel', payload)
    if (ok) {
      showApps(body)
      if (body.channel) setChannel(body.channel)
      setMsg('')
    } else {
      setMsg(`Could not switch: ${body.error || 'unknown error'}`)
    }
    setBusy(false)
  }

  const channelToggle = _jsxs('div', {
    style: { display: 'inline-flex', alignItems: 'center', marginRight: 12 },
    children: [
      _jsx('span', {
        style: { fontSize: 12, color: C.muted, marginRight: 6 },
        children: 'All apps:',
      }),
      ...['latest', 'next'].map((ch) =>
        _jsx(
          'button',
          {
            onClick: () => channel !== ch && chooseChannel({ channel: ch }, `all apps to ${ch}`),
            disabled: busy,
            'aria-pressed': channel === ch,
            title: ch === 'latest' ? 'Stable versions' : 'Work in flight',
            style: {
              padding: '4px 10px',
              fontSize: 13,
              cursor: busy ? 'default' : 'pointer',
              border: `1px solid ${C.border}`,
              borderRadius: ch === 'latest' ? '6px 0 0 6px' : '0 6px 6px 0',
              background: channel === ch ? C.accent : 'transparent',
              color: channel === ch ? C.accentFg : C.text,
            },
            children: ch === 'latest' ? 'Latest' : 'Next',
          },
          ch,
        ),
      ),
    ],
  })

  const appChannelSelect = (a) =>
    _jsxs('select', {
      'aria-label': `Branch for ${a.name}`,
      value: a.channelSource === 'app' ? a.branch : 'default',
      disabled: busy || !['latest', 'next'].includes(a.branch),
      onChange: (e) =>
        chooseChannel({ repo: a.repo, channel: e.target.value }, `${a.name} to ${e.target.value}`),
      style: {
        padding: 3,
        fontSize: 13,
        background: C.bg,
        color: C.text,
        border: `1px solid ${C.border}`,
        borderRadius: 6,
      },
      children: [
        _jsx('option', { value: 'default', children: `Like all (${channel})` }),
        _jsx('option', { value: 'latest', children: 'Latest' }),
        _jsx('option', { value: 'next', children: 'Next' }),
      ],
    })

  // An app whose files are current but whose last run did not finish has no Update
  // button, so its plan is where a fresh run is offered, once the plan was read.
  const doDryRun = async (app) => {
    const name = app.name
    const freshRun = app.state === 'Up to date'
    const shown = consentKey([name])
    setBusy(true)
    setMsg('')
    const { ok, body } = await post('/dry-run', { name })
    setMsg(
      `${ok && body.ok !== false ? 'OK' : 'FAIL'} — ${name}: ${body.message || body.error || ''}` +
        (body.details || []).map((d) => `\n${d}`).join(''),
    )
    setPlan(
      ok
        ? {
            title: `Plan for ${name}`,
            lines: planLines(body),
            ...(freshRun && body.ok !== false
              ? {
                  confirmLabel: 'Run a fresh update',
                  // The reviewed commit is the one run: a source that moved since is refused.
                  confirm: () => confirmCurrent(app, shown, (now) => startUpdate(now, body.sha)),
                }
              : {}),
          }
        : {
            title: `No plan for ${name}`,
            lines: planLines(body),
            warning: body.message || body.error || 'The plan could not be produced.',
          },
    )
    setBusy(false)
    loadLogs()
  }

  const doDryRunAll = async () => {
    setBusy(true)
    setMsg('')
    const { ok, body } = await post('/dry-run', { all: true })
    if (!ok) {
      setMsg(body.error || 'Dry run all could not be produced.')
    } else {
      const results = body.results || []
      setPlan({
        title: results.length ? 'Plan for every app that is not up to date' : 'Nothing to dry run',
        lines: results.length
          ? results.map((r) => ({
              label: r.name,
              value: `${r.ok ? 'ready' : 'blocked'} — ${r.message}`,
            }))
          : [{ label: 'Apps', value: 'Every installed app is already up to date.' }],
      })
    }
    setBusy(false)
    loadLogs()
  }

  const startUpdate = async (app, expectSha = '') => {
    setPlan(null)
    setBusy(true)
    setMsg('')
    const result = await runOne(app, 0, 1, expectSha)
    setUnfinished((prev) => afterRun(prev, result))
    setMsg(resultText(result))
    setBusy(false)
    await loadApps()
    loadLogs()
  }

  const doInstall = (app) => {
    if (needsLocalEditWarning(app)) {
      const shown = consentKey([app.name])
      // Replacing edited files is not reversible from this page, so it is confirmed first.
      setPlan({
        title: `Update ${app.name} over local changes?`,
        warning:
          'The installed copy was edited after this page installed it. Updating replaces those files; the app keeps its data/ folder.',
        lines: [
          { label: 'App', value: app.name },
          { label: 'Installed', value: app.installedVersion || 'unknown' },
          ...(app.notes || []).map((value) => ({ label: 'Note', value })),
        ],
        confirmLabel: 'Replace and update',
        confirm: () => confirmCurrent(app, shown, startUpdate),
      })
      return
    }
    startUpdate(app)
  }

  const runBatch = async (todo) => {
    setPlan(null)
    setBusy(true)
    setMsg('')
    const lines = []
    let unsaved = 0
    const byName = new Map(todo.map((app) => [app.name, app]))
    const summary = await updateBatch(todo, {
      client,
      installedOf: (name) => byName.get(name)?.state !== 'Not installed',
      progress: async (name, phase, index) => {
        const app = byName.get(name) || { name }
        const action = app.state === 'Not installed' ? 'install' : 'update'
        if (!(await notePhase(app, action, index, todo.length)(phase))) unsaved++
      },
      completed: async (result) => {
        if (!(await recordOutcome(result))) unsaved++
        lines.push(`${result.status.toUpperCase()} ${result.name}: ${result.message}`)
      },
    })
    setProgress(null)
    // Paused means the run stopped on a cause that would stop every app, which the
    // last result carries; a last app that simply failed is not a pause.
    const paused = stoppedEarly(summary.results[summary.results.length - 1])
    setUnfinished(unfinishedFrom(summary.results, todo))
    setMsg(
      [
        batchSummaryText({
          ...countResults(summary.results),
          notStarted: summary.notStarted,
          paused,
        }),
        ...lines,
        paused
          ? 'The run stopped early. The apps not started were left untouched; fix the reported cause, then run the remaining apps.'
          : '',
        unsaved
          ? `${unsaved} progress record${unsaved > 1 ? 's' : ''} could not be saved, so the Last run column may be out of date.`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    setBusy(false)
    await loadApps()
    loadLogs()
  }

  // Edits found since the plan was shown get their own warning first; any other change
  // asks for a new review instead of running the old plan.
  const confirmCurrent = (app, shown, run) => {
    const now = latest.current.apps.find((a) => a.name === app.name)
    if (now && consentKey([app.name]) === shown) return run(now)
    if (now && needsLocalEditWarning(now)) return doInstall(now)
    setPlan(null)
    setMsg(`${app.name}: ${CHANGED}`)
  }

  const batchKey = (apps) => consentKey(apps.map((a) => a.name))

  const previewBatch = (todo, note = '') => {
    if (!todo.length) {
      setPlan(null)
      setMsg('All installed apps are up to date.')
      return
    }
    const shown = batchKey(todo)
    setPlan({
      title: `Update ${todo.length} app${todo.length > 1 ? 's' : ''}, this app last`,
      warning: [
        note,
        todo.some(needsLocalEditWarning)
          ? 'Some installed copies were edited after this page installed them. Updating replaces those files.'
          : '',
      ]
        .filter(Boolean)
        .join(' '),
      lines: todo.map((app) => ({
        label: app.name,
        value: app.state + (needsLocalEditWarning(app) ? ' — local edits will be replaced' : ''),
      })),
      confirmLabel: 'Start update all',
      confirm: () => {
        const now = eligibleUpdates(latest.current.apps)
        if (batchKey(now) !== shown) return previewBatch(now, CHANGED)
        runBatch(now)
      },
    })
  }

  const doUpdateAll = () => previewBatch(eligibleUpdates(apps))

  // Retry works from the recorded runs, not from the file states: a setup failure still
  // stamps the files, so an unfinished app can read as up to date. An app whose outcome
  // is uncertain is left out, because repeating its file step is not safe.
  const appOf = (name) =>
    latest.current.apps.find((a) => a.name === name) || { name, state: 'Update available' }

  const currentRetries = (only) => {
    const { unfinished: list, known: saved, refused: skip } = latest.current
    return retryPlans(reconcileUnfinished(list, saved), { only, refused: skip })
  }
  const retryKey = (plans) =>
    JSON.stringify([
      plans.map(({ entry, step }) => [
        entry.name,
        step,
        entry.action || '',
        entry.status,
        entry.phase || '',
        entry.sha || '',
      ]),
      consentKey(plans.map(({ entry }) => entry.name)),
    ])

  const retrySelection = (only, note = '') => {
    const { plans, skipped } = currentRetries(only)
    if (!plans.length) {
      setPlan(null)
      setMsg(
        skipped
          ? 'Nothing can be retried automatically: check the apps with an uncertain last run first.'
          : 'Nothing is waiting to be retried.',
      )
      return
    }
    const shown = retryKey(plans)
    setPlan({
      title: `Retry ${plans.length} ${only === 'failed' ? 'failed' : 'unfinished'} app${plans.length > 1 ? 's' : ''}`,
      warning: [
        note,
        skipped
          ? `${skipped} app${skipped > 1 ? 's are' : ' is'} left out: an uncertain or refused run must be checked by hand before it is repeated.`
          : plans.some(({ entry }) => needsLocalEditWarning(appOf(entry.name)))
            ? 'Some installed copies were edited after this page installed them. Updating replaces those files.'
            : '',
      ]
        .filter(Boolean)
        .join(' '),
      lines: plans.map(({ entry, step }) => ({
        label: entry.name,
        value: retryStepText(step, entry.action),
      })),
      confirmLabel: 'Start retry',
      confirm: () => {
        const now = currentRetries(only).plans
        if (retryKey(now) !== shown) return retrySelection(only, CHANGED)
        runRetry(now)
      },
    })
  }

  const runRetry = async (plans) => {
    setPlan(null)
    setBusy(true)
    setMsg('')
    const lines = []
    const results = []
    for (const [index, { entry, step }] of plans.entries()) {
      const result =
        step === 'full'
          ? await runOne(appOf(entry.name), index, plans.length)
          : await retryOnce(entry, index, plans.length)
      results.push(result)
      lines.push(`${result.status.toUpperCase()} ${entry.name}: ${result.message}`)
      if (stoppedEarly(result)) break
    }
    setProgress(null)
    const attempted = results.length
    const planned = new Set(plans.map(({ entry }) => entry.name))
    setUnfinished((prev) => [
      ...prev.filter((entry) => !planned.has(entry.name)),
      ...results.filter((r) => !r.ok),
      ...plans.slice(attempted).map(({ entry }) => entry),
    ])
    const paused = stoppedEarly(results[attempted - 1])
    setMsg(
      [
        batchSummaryText({
          ...countResults(results),
          notStarted: plans.length - attempted,
          paused,
          label: 'Retry',
        }),
        ...lines,
        paused
          ? 'The retry stopped early. The apps not started were left untouched; fix the reported cause first.'
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    setBusy(false)
    await loadApps()
    loadLogs()
  }

  // Files are already in place: only the step that did not confirm is repeated, and
  // only after the backend re-checks the installed copy against the recorded run.
  const retryOnce = async (outcome, index = 0, total = 1) => {
    setProgress({ name: outcome.name, phase: outcome.phase, index, total })
    const result = await retryAfterRecovery(outcome, { client })
    // A refused or unreachable check leaves the recorded run as it was, so the page
    // does not claim the run failed outright; the step retry is withdrawn because the
    // backend asked for a new plan instead.
    if (result.recoveryRefused) setRefused((prev) => [...prev, outcome.name])
    else await recordOutcome(result)
    setProgress(null)
    return result
  }

  const retryPartial = async (app) => {
    setBusy(true)
    setMsg('')
    const result = await retryOnce(known[app.name])
    setUnfinished((prev) => afterRun(prev, result))
    setMsg(resultText(result))
    setBusy(false)
    await loadApps()
    loadLogs()
  }
  // ----- registries panel -----
  const regRows = registries.map((r, i) =>
    _jsxs(
      'div',
      {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 0',
          borderBottom: `1px solid ${C.border}`,
        },
        children: [
          _jsx('span', { style: { width: 24, color: C.muted }, children: `${i + 1}.` }),
          _jsxs('div', {
            style: { flex: 1 },
            children: [
              _jsx('div', { style: { fontWeight: 600 }, children: r.label || r.repo }),
              _jsx('div', {
                style: { fontSize: 12, color: C.muted },
                children: `${r.repo}  ·  ${r.branch}`,
              }),
            ],
          }),
          _jsx(Btn, {
            label: '↑',
            disabled: busy || registriesStale || i === 0,
            onClick: () => regOp({ op: 'move', index: i, delta: -1 }),
          }),
          _jsx(Btn, {
            label: '↓',
            disabled: busy || registriesStale || i === registries.length - 1,
            onClick: () => regOp({ op: 'move', index: i, delta: 1 }),
          }),
          _jsx(Btn, {
            label: 'Remove',
            disabled: busy || registriesStale,
            onClick: () => regOp({ op: 'remove', index: i }),
          }),
        ],
      },
      i,
    ),
  )

  const addRegForm = _jsxs('div', {
    style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' },
    children: [
      _jsx('input', {
        placeholder: 'repo URL or local path',
        'aria-label': 'Registry repo URL or local path',
        disabled: busy,
        value: newReg.repo,
        onChange: (e) => setNewReg({ ...newReg, repo: e.target.value }),
        style: {
          flex: 2,
          minWidth: 200,
          padding: 6,
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 6,
        },
      }),
      _jsx('input', {
        placeholder: 'branch',
        'aria-label': 'Registry branch',
        disabled: busy,
        value: newReg.branch,
        onChange: (e) => setNewReg({ ...newReg, branch: e.target.value }),
        style: {
          width: 90,
          padding: 6,
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 6,
        },
      }),
      _jsx('input', {
        placeholder: 'label',
        'aria-label': 'Registry label',
        disabled: busy,
        value: newReg.label,
        onChange: (e) => setNewReg({ ...newReg, label: e.target.value }),
        style: {
          width: 140,
          padding: 6,
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 6,
        },
      }),
      _jsx(Btn, {
        label: 'Add registry',
        kind: 'primary',
        disabled: busy,
        onClick: async () => {
          if (!newReg.repo.trim()) {
            setRegError('Enter a repo URL or a local folder path.')
            return
          }
          if (await regOp({ op: 'add', ...newReg })) {
            setNewReg({ repo: '', branch: 'main', label: '' })
          }
        },
      }),
    ],
  })

  const addRegError = regError
    ? _jsx('div', {
        role: 'alert',
        style: { color: C.bad, fontSize: 12, marginTop: 6 },
        children: regError,
      })
    : null

  const registryReportRows = registryReport.length
    ? _jsxs('div', {
        style: { marginTop: 10, fontSize: 12 },
        children: [
          _jsx('div', {
            style: { fontWeight: 600, marginBottom: 2 },
            children: 'Registry report (last check)',
          }),
          ...registryReport.map((r, i) =>
            _jsx(
              'div',
              {
                style: { color: r.status === 'ready' ? C.muted : C.warn },
                children:
                  `• ${r.label || r.repo} (${r.branch || 'unknown branch'}): ${registryStatusText(r.status)}` +
                  ` — ${r.providedCount || 0} of ${r.listedCount || 0} listed apps shown` +
                  (r.message ? ` — ${r.message}` : ''),
              },
              i,
            ),
          ),
        ],
      })
    : null

  // ----- apps table -----
  const shown = filterApps(apps, query)
  const emptyText = listMessage({
    registries: registries.length,
    apps: apps.length,
    matches: shown.length,
    query,
    busy,
    report: registryReport,
  })
  const updatable = eligibleUpdates(apps).length
  const current = reconcileUnfinished(unfinished, known)
  const retryFailedCount = retryPlans(current, { only: 'failed', refused }).plans.length
  const retryUnfinishedCount = retryPlans(current, { refused }).plans.length

  const appRows = shown.map((a, i) => {
    const branch = branchSummary(a)
    const outcome = outcomeView(known[a.name])
    const toneColor = { ok: C.ok, warn: C.warn, bad: C.bad, muted: C.muted }
    return _jsxs(
      'tr',
      {
        style: { borderBottom: `1px solid ${C.border}` },
        children: [
          _jsxs('td', {
            style: { padding: '8px 6px' },
            children: [
              _jsx('div', { style: { fontWeight: 600 }, children: a.name }),
              _jsx('div', { style: { fontSize: 12, color: C.muted }, children: a.description }),
            ],
          }),
          _jsx('td', { style: { padding: '8px 6px', fontSize: 13 }, children: a.registry }),
          _jsxs('td', {
            style: { padding: '8px 6px', fontSize: 13 },
            children: [
              appChannelSelect(a),
              // The branch asked for and the branch actually used are both shown, so a
              // fallback or an app's own override is never silently effective.
              _jsx('div', {
                style: { fontSize: 11, color: branch.fellBack ? C.warn : C.muted, marginTop: 2 },
                children: branchText(a),
              }),
              ...(a.notes || [])
                .filter((n) => n.startsWith('no next'))
                .map((n, j) =>
                  _jsx(
                    'div',
                    { style: { fontSize: 11, color: C.warn, marginTop: 2 }, children: n },
                    j,
                  ),
                ),
            ],
          }),
          _jsx('td', { style: { padding: '8px 6px', fontSize: 13 }, children: a.pinned }),
          _jsx('td', {
            style: { padding: '8px 6px', fontSize: 13 },
            children: a.installedVersion || '-',
          }),
          _jsx('td', {
            style: { padding: '8px 6px' },
            children: _jsxs('div', {
              children: [
                _jsx(Badge, { text: a.state, color: STATE_COLOR[a.state] || C.muted }),
                ...(a.notes || [])
                  .filter((n) => n.includes('file(s)'))
                  .map((n, j) =>
                    _jsx(
                      'div',
                      {
                        style: { fontSize: 11, color: C.muted, marginTop: 2, maxWidth: 260 },
                        children: n,
                      },
                      j,
                    ),
                  ),
              ],
            }),
          }),
          // The state above describes the files; this column describes the last run,
          // because up-to-date files do not mean setup or enable confirmed.
          _jsx('td', {
            style: { padding: '8px 6px', fontSize: 12, maxWidth: 240 },
            children: outcome
              ? _jsxs('div', {
                  children: [
                    _jsx('div', {
                      style: { color: toneColor[outcome.tone], fontWeight: 600 },
                      children: outcome.label,
                    }),
                    _jsx('div', { style: { color: C.muted }, children: outcome.message }),
                    _jsx('button', {
                      type: 'button',
                      'aria-expanded': openDetails === a.name,
                      'aria-label': `${openDetails === a.name ? 'Hide' : 'Show'} details for ${a.name}`,
                      onClick: () => setOpenDetails(openDetails === a.name ? null : a.name),
                      style: {
                        marginTop: 2,
                        padding: 0,
                        background: 'transparent',
                        border: 'none',
                        color: C.accent,
                        fontSize: 12,
                        cursor: 'pointer',
                        textDecoration: 'underline',
                      },
                      children: openDetails === a.name ? 'Hide details' : 'Show details',
                    }),
                    openDetails === a.name
                      ? _jsx('pre', {
                          style: { margin: '4px 0', fontSize: 11, whiteSpace: 'pre-wrap' },
                          children: outcome.details.join('\n') || 'No details recorded.',
                        })
                      : null,
                    outcome.needsReconcile
                      ? _jsx('div', {
                          style: { color: C.bad, marginTop: 2 },
                          children: 'Check the app before running it again.',
                        })
                      : null,
                    outcome.canRetry && refused.includes(a.name)
                      ? _jsx('div', {
                          style: { color: C.bad, marginTop: 2 },
                          children:
                            'The recovery check was refused. Check the app and review a new plan before running it again.',
                        })
                      : null,
                    outcome.canRetry && !refused.includes(a.name)
                      ? _jsx(Btn, {
                          label: 'Retry the unfinished step',
                          disabled: busy,
                          onClick: () => retryPartial(a),
                        })
                      : null,
                  ],
                })
              : _jsx('span', { style: { color: C.muted }, children: 'No run recorded' }),
          }),
          // Current files need no update unless the last run left readiness unfinished.
          _jsxs('td', {
            style: { padding: '8px 6px', whiteSpace: 'nowrap' },
            children:
              a.state === 'Up to date'
                ? [
                    // Current files do not mean the app is ready, so an unfinished last
                    // run is never answered with "nothing to do".
                    _jsx('span', {
                      style: { fontSize: 12, color: outcome && !outcome.ok ? C.warn : C.muted },
                      children:
                        outcome && !outcome.ok
                          ? 'Files current, last run unfinished'
                          : 'Nothing to do',
                    }),
                    outcome && !outcome.ok
                      ? _jsx(Btn, {
                          label: 'Dry run',
                          onClick: () => doDryRun(a),
                          disabled: busy,
                        })
                      : null,
                  ]
                : [
                    _jsx(Btn, {
                      label: 'Dry run',
                      onClick: () => doDryRun(a),
                      disabled: busy,
                    }),
                    _jsx(Btn, {
                      label: a.state === 'Not installed' ? 'Install' : 'Update',
                      kind: 'primary',
                      onClick: () => doInstall(a),
                      disabled: busy,
                    }),
                  ],
          }),
        ],
      },
      a.name || i,
    )
  })

  const searchBox = _jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0' },
    children: [
      _jsx('input', {
        type: 'search',
        'aria-label': 'Search apps',
        placeholder: 'Search apps by name, description, registry or repo',
        value: query,
        onChange: (e) => setQuery(e.target.value),
        style: {
          flex: 1,
          maxWidth: 420,
          padding: 6,
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 6,
        },
      }),
      _jsx('span', {
        style: { fontSize: 12, color: C.muted },
        children: query.trim()
          ? `${shown.length} of ${apps.length} apps`
          : `${apps.length} app${apps.length === 1 ? '' : 's'}`,
      }),
      query.trim() ? _jsx(Btn, { label: 'Clear search', onClick: () => setQuery('') }) : null,
    ],
  })

  // Both announcement regions stay in the page whether or not they have text: a region
  // added at the same moment as its message is not reliably read out.
  const progressPanel = _jsx('div', {
    role: 'status',
    'aria-live': 'polite',
    style: { marginTop: progress ? 12 : 0, fontSize: 13, color: C.text },
    children: progress
      ? `${progress.name}: ${PHASE_TEXT[progress.phase] || progress.phase}` +
        (progress.total > 1 ? ` (${progress.index + 1} of ${progress.total})` : '')
      : '',
  })

  const planPanel = plan
    ? _jsxs('div', {
        role: 'dialog',
        'aria-label': plan.title,
        style: {
          marginTop: 16,
          background: C.card,
          border: `1px solid ${plan.warning ? C.warn : C.border}`,
          borderRadius: 8,
          padding: 12,
        },
        children: [
          _jsx('div', { style: { fontWeight: 600, marginBottom: 6 }, children: plan.title }),
          plan.warning
            ? _jsx('div', {
                style: { color: C.warn, fontSize: 13, marginBottom: 6 },
                children: plan.warning,
              })
            : null,
          ...plan.lines.map((line, i) =>
            _jsxs(
              'div',
              {
                style: { display: 'flex', gap: 8, fontSize: 12 },
                children: [
                  _jsx('span', { style: { color: C.muted, minWidth: 70 }, children: line.label }),
                  _jsx('span', { style: { whiteSpace: 'pre-wrap' }, children: line.value }),
                ],
              },
              i,
            ),
          ),
          _jsxs('div', {
            style: { marginTop: 10 },
            children: [
              plan.confirm
                ? _jsx(Btn, {
                    label: plan.confirmLabel || 'Continue',
                    kind: 'primary',
                    disabled: busy,
                    onClick: plan.confirm,
                  })
                : null,
              _jsx(Btn, {
                label: plan.confirm ? 'Cancel' : 'Close',
                disabled: busy,
                onClick: () => setPlan(null),
              }),
            ],
          }),
        ],
      })
    : null

  const [openLog, setOpenLog] = useState(null)
  const [fixNote, setFixNote] = useState('')

  // A failed run: open a chat session seeded with its details, so the agent
  // can find the cause and finish the setup.
  const askAgentToFix = async (l) => {
    const slot = `registry-management-fix-${l.name}-${l.ts}`
    const message = [
      `The Registry Management app tried to ${l.action} the KiroCrew app "${l.name}" and it did not finish.`,
      `Result: ${l.message}`,
      '',
      'Details:',
      ...(l.details || []).map((d) => `  ${d}`),
      '',
      `Installed copy: ~/.kiro/crew/apps/${l.name}`,
      `Source checkout used: ~/.kiro/crew/app-sources (the folder for this repo and branch)`,
      `Full log: ~/.kiro/crew/apps/registry-management/data/logs/${l.ts}-${l.name}.log`,
      '',
      'Find the cause, finish the setup (for example run the install script again once fixed),',
      'and check the app works. If the fix belongs in the app repo, say what to change.',
    ].join('\n')
    setFixNote(`Opening a session for ${l.name}…`)
    await fetch('/api/chat/slots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: slot, title: `Fix install: ${l.name}` }),
    }).catch(() => {})
    const sent = await fetch('/api/chat?ws=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, slot }),
    })
      .then((r) => r.ok)
      .catch(() => false)
    if (!sent) {
      setFixNote(`Could not open the session for ${l.name}. Try again.`)
      return
    }
    setFixNote(`Session "Fix install: ${l.name}" opened — find it in the Chats sidebar.`)
    try {
      openChat({ slotKey: slot })
    } catch {
      setFixNote(`Session created for ${l.name}. Open it from the Chats sidebar.`)
    }
  }

  const logRows = logs.map((l, i) =>
    _jsxs(
      'div',
      {
        style: { padding: '2px 0', borderBottom: `1px solid ${C.border}` },
        children: [
          _jsxs('div', {
            style: { display: 'flex', alignItems: 'center', gap: 8 },
            children: [
              // A button, not a clickable div: the details must be reachable from the
              // keyboard and announced as expandable.
              _jsxs('button', {
                type: 'button',
                'aria-expanded': openLog === i,
                onClick: () => setOpenLog(openLog === i ? null : i),
                style: {
                  flex: 1,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  textAlign: 'left',
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  fontSize: 12,
                  fontFamily: 'monospace',
                  color: l.ok ? C.text : C.bad,
                  cursor: 'pointer',
                },
                children: [
                  _jsx('span', { children: openLog === i ? '▾' : '▸' }),
                  _jsx('span', {
                    children: `${l.ts}  ${l.ok ? 'OK ' : 'XX '} ${l.action} ${l.name} — ${l.message}`,
                  }),
                ],
              }),
              !l.ok
                ? _jsx(Btn, { label: 'Ask the agent to fix', onClick: () => askAgentToFix(l) })
                : null,
            ],
          }),
          openLog === i
            ? _jsx('pre', {
                style: {
                  margin: '4px 0 6px 18px',
                  fontSize: 12,
                  whiteSpace: 'pre-wrap',
                  color: C.text,
                },
                children: (l.details || []).join('\n') || 'No details recorded.',
              })
            : null,
        ],
      },
      i,
    ),
  )

  return _jsxs('div', {
    style: {
      padding: 20,
      color: C.text,
      maxWidth: 1100,
      margin: '0 auto',
      fontFamily: 'system-ui, sans-serif',
    },
    children: [
      _jsx('h1', {
        style: { marginBottom: 2, color: C.textStrong },
        children: 'Registry Management',
      }),
      _jsx('div', {
        style: { color: C.muted, marginBottom: 4 },
        children:
          'Install approved apps from your registries, in priority order, with your own git login.',
      }),
      _jsx('div', {
        style: { color: C.warn, fontSize: 12, marginBottom: 16 },
        children:
          'v0.3.0 proof of concept — needs more work before it can be deployed and maintained.',
      }),

      // Registries
      _jsx('h2', {
        style: { fontSize: 16, marginBottom: 6 },
        children: 'Registries (priority order)',
      }),
      _jsx('div', {
        style: {
          background: C.card,
          border: `1px solid ${C.border}`,
          borderRadius: 8,
          padding: 12,
        },
        children: registries.length
          ? regRows
          : _jsx('div', {
              style: { color: C.muted },
              children: 'No registries yet — add one below.',
            }),
      }),
      registriesStale
        ? _jsx('div', {
            role: 'alert',
            style: { color: C.warn, fontSize: 12, marginTop: 6 },
            children:
              'The registry list could not be re-read, so moving and removing are locked. Press Refresh to read it again.',
          })
        : null,
      addRegForm,
      addRegError,
      registryReportRows,

      // Apps
      _jsxs('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginTop: 24,
          marginBottom: 6,
        },
        children: [
          _jsx('h2', { style: { fontSize: 16, margin: 0 }, children: 'Apps' }),
          _jsxs('div', {
            children: [
              checkedAt
                ? _jsx('span', {
                    style: { fontSize: 12, color: C.muted, marginRight: 10 },
                    children: `Last checked ${new Date(checkedAt).toLocaleString()}`,
                  })
                : null,
              channelToggle,
              _jsx(Btn, {
                label: busy ? 'Checking…' : 'Refresh',
                onClick: refreshApps,
                disabled: busy,
              }),
              _jsx(Btn, { label: 'Dry run all', onClick: doDryRunAll, disabled: busy }),
              _jsx(Btn, {
                label: 'Update all',
                kind: 'primary',
                onClick: doUpdateAll,
                disabled: busy || !updatable,
              }),
              retryFailedCount
                ? _jsx(Btn, {
                    label: `Retry failed (${retryFailedCount})`,
                    onClick: () => retrySelection('failed'),
                    disabled: busy,
                  })
                : null,
              // Shown only when it does more than "Retry failed": it also runs the apps
              // a paused run never started.
              retryUnfinishedCount > retryFailedCount
                ? _jsx(Btn, {
                    label: `Retry ${retryUnfinishedCount} unfinished`,
                    onClick: () => retrySelection('unfinished'),
                    disabled: busy,
                  })
                : null,
            ],
          }),
        ],
      }),
      _jsx('div', {
        style: {
          background: C.card,
          border: `1px solid ${C.border}`,
          borderRadius: 8,
          overflow: 'hidden',
        },
        children: _jsxs('table', {
          style: { width: '100%', borderCollapse: 'collapse' },
          children: [
            _jsx('thead', {
              children: _jsxs('tr', {
                style: { textAlign: 'left', color: C.muted, fontSize: 12 },
                children: [
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'App' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'Registry' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'Branch' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'Pin' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'Installed' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'State' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'Last run' }),
                  _jsx('th', { style: { padding: '8px 6px' }, children: 'Actions' }),
                ],
              }),
            }),
            _jsx('tbody', {
              children: appRows.length
                ? appRows
                : _jsx('tr', {
                    children: _jsx('td', {
                      colSpan: 8,
                      style: { padding: 16, color: C.muted },
                      children: emptyText,
                    }),
                  }),
            }),
          ],
        }),
      }),

      searchBox,
      progressPanel,
      planPanel,

      // notes
      notes.length
        ? _jsxs('div', {
            style: { marginTop: 12, fontSize: 12, color: C.muted },
            children: [
              _jsx('div', { style: { fontWeight: 600, marginBottom: 2 }, children: 'Notes' }),
              ...notes.map((n, i) => _jsx('div', { children: `• ${n}` }, i)),
            ],
          })
        : null,

      // message / result panel
      _jsx('pre', {
        role: 'status',
        'aria-live': 'polite',
        style: {
          marginTop: msg ? 16 : 0,
          marginBottom: 0,
          background: msg ? C.card : 'transparent',
          border: msg ? `1px solid ${C.border}` : 'none',
          borderRadius: 8,
          padding: msg ? 12 : 0,
          whiteSpace: 'pre-wrap',
          fontSize: 12,
        },
        children: msg,
      }),

      // logs
      _jsx('h2', {
        style: { fontSize: 16, marginTop: 24, marginBottom: 6 },
        children: 'Recent runs',
      }),
      _jsx('div', {
        style: {
          background: C.card,
          border: `1px solid ${C.border}`,
          borderRadius: 8,
          padding: 12,
          maxHeight: 360,
          overflow: 'auto',
        },
        children: logs.length
          ? logRows
          : _jsx('div', { style: { color: C.muted }, children: 'No runs yet.' }),
      }),
      fixNote
        ? _jsx('div', { style: { fontSize: 12, color: C.muted, marginTop: 6 }, children: fixNote })
        : null,
    ],
  })
}

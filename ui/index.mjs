// Registry Management — app page.
// AppHost renders the module's DEFAULT EXPORT as a React component (it ignores
// app.json mountFunction/entryPoint). So this file default-exports a React
// function component and uses the jsx-runtime directly (no JSX build step).
import { useState, useEffect, useCallback } from 'react'
import { jsx as _jsx, jsxs as _jsxs, Fragment as _F } from 'react/jsx-runtime'
import { useChatLauncher } from '@kirocrew/app-sdk'

const BASE = '/api/apps/registry-management'

const C = {
  accent: 'var(--accent)',
  accentFg: 'var(--accent-fg)',
  bg: 'var(--bg)',
  card: 'var(--card)',
  border: 'var(--border)',
  text: 'var(--text)',
  textStrong: 'var(--text-strong)',
  muted: 'var(--muted)',
  ok: 'var(--status-ok, #22c55e)', warn: 'var(--status-warn, #f59e0b)', bad: 'var(--status-bad, #ef4444)',
}

const STATE_COLOR = {
  'Not installed': C.muted,
  'Up to date': C.ok,
  'Update available': C.warn,
  'Local changes': C.bad,
  'Differs from branch': C.warn,
}

async function api(path, opts) {
  const r = await fetch(BASE + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  })
  const body = await r.json().catch(() => ({}))
  return { ok: r.ok, status: r.status, body }
}

// KiroCrew's own app API (install/update/enable). Only the dashboard user may
// call it, which is why the page — not the app backend — makes these calls.
async function kc(path, payload) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Key': 'dashboard:ui' },
    body: JSON.stringify(payload || {}),
  })
  const body = await r.json().catch(() => ({}))
  return { ok: r.ok && body.ok !== false, status: r.status, body }
}

// Update = get the branch the registry names (latest / next / pinned), let
// KiroCrew install or replace the files (data/ is kept), then run the app's
// install script and check its tools. Returns { ok, message, details }.
async function updateApp(name) {
  const prep = await api('/prepare', { method: 'POST', body: JSON.stringify({ name }) })
  if (!prep.ok) return { ok: false, message: prep.body.message || prep.body.error || 'prepare failed', details: prep.body.details || [] }
  const { source, sha, installed } = prep.body
  let step
  if (installed) {
    step = await kc(`/api/apps/${encodeURIComponent(name)}/update`, { source })
  } else {
    step = await kc('/api/apps/install', { source })
  }
  const kcReply = { ok: step.ok, message: step.body.message || '', error: step.body.error || (step.ok ? '' : `HTTP ${step.status}`) }
  const fin = await api('/finish', { method: 'POST', body: JSON.stringify({ name, sha, kirocrew: kcReply }) })
  let res = { ok: fin.body.ok, message: fin.body.message || fin.body.error || '', details: [...(prep.body.details || []), ...(fin.body.details || [])] }
  if (!installed && step.ok && res.ok) {
    // A fresh install starts disabled: enable it so it works (this also checks its tools).
    const en = await kc(`/api/apps/${encodeURIComponent(name)}/enable`, {})
    res.details.push(en.ok ? 'enabled' : `enable failed: ${en.body.error || en.status}`)
    if (!en.ok) res.ok = false
  }
  return res
}

function Badge({ text, color }) {
  return _jsx('span', {
    style: {
      display: 'inline-block', padding: '2px 8px', borderRadius: 10,
      fontSize: 12, color: '#0b0b0f', background: color, fontWeight: 600,
    },
    children: text,
  })
}

function Btn({ label, onClick, disabled, kind }) {
  const bg = kind === 'primary' ? C.accent : 'transparent'
  const col = kind === 'primary' ? C.accentFg : C.text
  return _jsx('button', {
    onClick, disabled,
    style: {
      padding: '4px 10px', marginRight: 6, borderRadius: 6,
      border: `1px solid ${C.border}`, background: disabled ? C.border : bg,
      color: col, cursor: disabled ? 'default' : 'pointer', fontSize: 13,
    },
    children: label,
  })
}

export default function RegistryManagement() {
  const [registries, setRegistries] = useState([])
  const [apps, setApps] = useState([])
  const [notes, setNotes] = useState([])
  const [logs, setLogs] = useState([])
  let openChat = () => { throw new Error('chat launcher unavailable') }
  try { openChat = useChatLauncher().openChat } catch {}
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [newReg, setNewReg] = useState({ repo: '', branch: 'main', label: '' })
  const [checkedAt, setCheckedAt] = useState('')
  const [channel, setChannel] = useState('latest')

  const loadRegistries = useCallback(async () => {
    const { body } = await api('/registries')
    setRegistries(body.registries || [])
    setChannel(body.channel || 'latest')
  }, [])

  const showApps = (body) => {
    setApps(body.apps || [])
    setNotes(body.notes || [])
    setCheckedAt(body.checkedAt || '')
  }

  // Opening the page reads the SAVED list (fast). Only Refresh re-checks the registries.
  const loadApps = useCallback(async () => {
    setBusy(true)
    const { body } = await api('/apps')
    showApps(body)
    setBusy(false)
  }, [])

  const refreshApps = async () => {
    setBusy(true); setMsg('Checking all registries…')
    const { ok, body } = await api('/refresh', { method: 'POST' })
    if (ok) { showApps(body); setMsg('') } else { setMsg(`Refresh failed: ${body.error || 'unknown error'}`) }
    setBusy(false); loadLogs()
  }

  const loadLogs = useCallback(async () => {
    const { body } = await api('/logs?limit=15')
    setLogs(body.logs || [])
  }, [])

  useEffect(() => { loadRegistries(); loadApps(); loadLogs() }, [loadRegistries, loadApps, loadLogs])

  const regOp = async (payload) => {
    await api('/registries', { method: 'POST', body: JSON.stringify(payload) })
    await loadRegistries()
    await loadApps()
  }

  // latest = stable, next = work in flight. One general choice + one per app.
  const chooseChannel = async (payload, label) => {
    setBusy(true); setMsg(`Switching ${label}… re-checking the registries`)
    const { ok, body } = await api('/channel', { method: 'POST', body: JSON.stringify(payload) })
    if (ok) { showApps(body); if (body.channel) setChannel(body.channel); setMsg('') }
    else { setMsg(`Could not switch: ${body.error || 'unknown error'}`) }
    setBusy(false)
  }

  const channelToggle = _jsxs('div', {
    style: { display: 'inline-flex', alignItems: 'center', marginRight: 12 },
    children: [
      _jsx('span', { style: { fontSize: 12, color: C.muted, marginRight: 6 }, children: 'All apps:' }),
      ...['latest', 'next'].map(ch => _jsx('button', {
        onClick: () => channel !== ch && chooseChannel({ channel: ch }, `all apps to ${ch}`),
        disabled: busy,
        'aria-pressed': channel === ch,
        title: ch === 'latest' ? 'Stable versions' : 'Work in flight',
        style: {
          padding: '4px 10px', fontSize: 13, cursor: busy ? 'default' : 'pointer',
          border: `1px solid ${C.border}`, borderRadius: ch === 'latest' ? '6px 0 0 6px' : '0 6px 6px 0',
          background: channel === ch ? C.accent : 'transparent', color: channel === ch ? C.accentFg : C.text,
        },
        children: ch === 'latest' ? 'Latest' : 'Next',
      }, ch)),
    ],
  })

  const appChannelSelect = (a) => _jsxs('select', {
    'aria-label': `Branch for ${a.name}`,
    value: a.channelSource === 'app' ? a.branch : 'default',
    disabled: busy || !['latest', 'next'].includes(a.branch),
    onChange: e => chooseChannel({ repo: a.repo, channel: e.target.value }, `${a.name} to ${e.target.value}`),
    style: { padding: 3, fontSize: 13, background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6 },
    children: [
      _jsx('option', { value: 'default', children: `Like all (${channel})` }),
      _jsx('option', { value: 'latest', children: 'Latest' }),
      _jsx('option', { value: 'next', children: 'Next' }),
    ],
  })

  const doDryRun = async (name) => {
    setBusy(true); setMsg(`Dry run: ${name}…`)
    const { body } = await api('/dry-run', { method: 'POST', body: JSON.stringify({ name }) })
    setMsg(`${body.ok ? 'OK' : 'FAIL'} — ${name}: ${body.message}\n` + (body.details || []).join('\n'))
    setBusy(false); loadLogs()
  }

  const doDryRunAll = async () => {
    setBusy(true); setMsg('Dry run all…')
    const { body } = await api('/dry-run', { method: 'POST', body: JSON.stringify({ all: true }) })
    const lines = (body.results || []).map(r => `${r.ok ? 'OK ' : 'XX '}${r.name}: ${r.message}`)
    setMsg(lines.length ? 'Dry run all:\n' + lines.join('\n') : 'All apps are up to date — nothing to dry run.')
    setBusy(false); loadLogs()
  }

  const doInstall = async (name) => {
    setBusy(true); setMsg(`Updating ${name}… (an install script can take a few minutes)`)
    const r = await updateApp(name)
    setMsg(`${r.ok ? 'Updated' : 'Failed'} — ${name}: ${r.message}\n` + (r.details || []).join('\n'))
    setBusy(false); loadApps(); loadLogs()
  }

  const doUpdateAll = async () => {
    // Installed apps that are not up to date. This app goes last: updating it reloads its own backend.
    const todo = apps.filter(a => a.state !== 'Up to date' && a.state !== 'Not installed')
      .sort((a, b) => (a.name === 'registry-management') - (b.name === 'registry-management'))
    if (!todo.length) { setMsg('All installed apps are up to date.'); return }
    setBusy(true)
    const lines = []
    for (const [i, a] of todo.entries()) {
      setMsg(`Updating ${a.name} (${i + 1}/${todo.length})…\n` + lines.join('\n'))
      const r = await updateApp(a.name)
      lines.push(`${r.ok ? 'OK    ' : 'FAILED'} ${a.name}: ${r.message}`)
    }
    const failed = lines.some(l => l.startsWith('FAILED'))
    setMsg(`Update all finished.\n` + lines.join('\n') + (failed ? '\n\nClick a red line under Recent runs to see why, or press "Ask the agent to fix".' : ''))
    setBusy(false); loadApps(); loadLogs()
  }

  // ----- registries panel -----
  const regRows = registries.map((r, i) => _jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderBottom: `1px solid ${C.border}` },
    children: [
      _jsx('span', { style: { width: 24, color: C.muted }, children: `${i + 1}.` }),
      _jsxs('div', {
        style: { flex: 1 },
        children: [
          _jsx('div', { style: { fontWeight: 600 }, children: r.label || r.repo }),
          _jsx('div', { style: { fontSize: 12, color: C.muted }, children: `${r.repo}  ·  ${r.branch}` }),
        ],
      }),
      _jsx(Btn, { label: '↑', disabled: i === 0, onClick: () => regOp({ op: 'move', index: i, delta: -1 }) }),
      _jsx(Btn, { label: '↓', disabled: i === registries.length - 1, onClick: () => regOp({ op: 'move', index: i, delta: 1 }) }),
      _jsx(Btn, { label: 'Remove', onClick: () => regOp({ op: 'remove', index: i }) }),
    ],
  }, i))

  const addRegForm = _jsxs('div', {
    style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' },
    children: [
      _jsx('input', {
        placeholder: 'repo URL or local path', value: newReg.repo,
        onChange: e => setNewReg({ ...newReg, repo: e.target.value }),
        style: { flex: 2, minWidth: 200, padding: 6, background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6 },
      }),
      _jsx('input', {
        placeholder: 'branch', value: newReg.branch,
        onChange: e => setNewReg({ ...newReg, branch: e.target.value }),
        style: { width: 90, padding: 6, background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6 },
      }),
      _jsx('input', {
        placeholder: 'label', value: newReg.label,
        onChange: e => setNewReg({ ...newReg, label: e.target.value }),
        style: { width: 140, padding: 6, background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6 },
      }),
      _jsx(Btn, {
        label: 'Add registry', kind: 'primary',
        onClick: async () => { if (newReg.repo.trim()) { await regOp({ op: 'add', ...newReg }); setNewReg({ repo: '', branch: 'main', label: '' }) } },
      }),
    ],
  })

  // ----- apps table -----
  const appRows = apps.map((a, i) => _jsxs('tr', {
    style: { borderBottom: `1px solid ${C.border}` },
    children: [
      _jsxs('td', { style: { padding: '8px 6px' }, children: [
        _jsx('div', { style: { fontWeight: 600 }, children: a.name }),
        _jsx('div', { style: { fontSize: 12, color: C.muted }, children: a.description }),
      ] }),
      _jsx('td', { style: { padding: '8px 6px', fontSize: 13 }, children: a.registry }),
      _jsxs('td', { style: { padding: '8px 6px', fontSize: 13 }, children: [
        appChannelSelect(a),
        a.channelSource === 'app' || !['latest', 'next'].includes(a.branch) ? null
          : _jsx('div', { style: { fontSize: 11, color: C.muted, marginTop: 2 }, children: a.branch }),
        ...(a.notes || []).filter(n => n.startsWith('no next')).map((n, j) =>
          _jsx('div', { style: { fontSize: 11, color: C.warn, marginTop: 2 }, children: n }, j)),
      ] }),
      _jsx('td', { style: { padding: '8px 6px', fontSize: 13 }, children: a.pinned }),
      _jsx('td', { style: { padding: '8px 6px', fontSize: 13 }, children: a.installedVersion || '-' }),
      _jsx('td', { style: { padding: '8px 6px' }, children: _jsxs('div', { children: [
        _jsx(Badge, { text: a.state, color: STATE_COLOR[a.state] || C.muted }),
        ...(a.notes || []).filter(n => n.includes('file(s)')).map((n, j) =>
          _jsx('div', { style: { fontSize: 11, color: C.muted, marginTop: 2, maxWidth: 260 }, children: n }, j)),
      ] }) }),
      // Up to date: nothing to do, so no buttons. Changing the branch choice
      // re-checks the apps, and the buttons come back if there is a new version.
      _jsxs('td', { style: { padding: '8px 6px', whiteSpace: 'nowrap' }, children: a.state === 'Up to date'
        ? [_jsx('span', { style: { fontSize: 12, color: C.muted }, children: 'Nothing to do' })]
        : [
        _jsx(Btn, { label: 'Dry run', onClick: () => doDryRun(a.name), disabled: busy }),
        _jsx(Btn, {
          label: a.state === 'Not installed' ? 'Install' : 'Update', kind: 'primary',
          onClick: () => doInstall(a.name), disabled: busy,
        }),
      ] }),
    ],
  }, i))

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
      ...(l.details || []).map(d => `  ${d}`),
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
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: slot, title: `Fix install: ${l.name}` }),
    }).catch(() => {})
    const sent = await fetch('/api/chat?ws=1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, slot }),
    }).then(r => r.ok).catch(() => false)
    if (!sent) { setFixNote(`Could not open the session for ${l.name}. Try again.`); return }
    setFixNote(`Session "Fix install: ${l.name}" opened — find it in the Chats sidebar.`)
    try { openChat({ slotKey: slot }) } catch {}
  }

  const logRows = logs.map((l, i) => _jsxs('div', {
    style: { padding: '2px 0', borderBottom: `1px solid ${C.border}` },
    children: [
      _jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontFamily: 'monospace', color: l.ok ? C.text : C.bad, cursor: 'pointer' },
        onClick: () => setOpenLog(openLog === i ? null : i),
        children: [
          _jsx('span', { children: openLog === i ? '▾' : '▸' }),
          _jsx('span', { style: { flex: 1 }, children: `${l.ts}  ${l.ok ? 'OK ' : 'XX '} ${l.action} ${l.name} — ${l.message}` }),
          !l.ok ? _jsx(Btn, { label: 'Ask the agent to fix', onClick: (e) => { e.stopPropagation(); askAgentToFix(l) } }) : null,
        ],
      }),
      openLog === i ? _jsx('pre', {
        style: { margin: '4px 0 6px 18px', fontSize: 12, whiteSpace: 'pre-wrap', color: C.text },
        children: (l.details || []).join('\n') || 'No details recorded.',
      }) : null,
    ],
  }, i))

  return _jsxs('div', {
    style: { padding: 20, color: C.text, maxWidth: 1100, margin: '0 auto', fontFamily: 'system-ui, sans-serif' },
    children: [
      _jsx('h1', { style: { marginBottom: 2, color: C.textStrong }, children: 'Registry Management' }),
      _jsx('div', { style: { color: C.muted, marginBottom: 4 }, children: 'Install approved apps from your registries, in priority order, with your own git login.' }),
      _jsx('div', { style: { color: C.warn, fontSize: 12, marginBottom: 16 }, children: 'v0.2.5 proof of concept — needs more work before it can be deployed and maintained.' }),

      // Registries
      _jsx('h2', { style: { fontSize: 16, marginBottom: 6 }, children: 'Registries (priority order)' }),
      _jsx('div', { style: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 12 },
        children: registries.length ? regRows : _jsx('div', { style: { color: C.muted }, children: 'No registries yet — add one below.' }) }),
      addRegForm,

      // Apps
      _jsxs('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 24, marginBottom: 6 }, children: [
        _jsx('h2', { style: { fontSize: 16, margin: 0 }, children: 'Apps' }),
        _jsxs('div', { children: [
          checkedAt ? _jsx('span', { style: { fontSize: 12, color: C.muted, marginRight: 10 },
            children: `Last checked ${new Date(checkedAt).toLocaleString()}` }) : null,
          channelToggle,
          _jsx(Btn, { label: busy ? 'Checking…' : 'Refresh', onClick: refreshApps, disabled: busy }),
          _jsx(Btn, { label: 'Dry run all', onClick: doDryRunAll, disabled: busy }),
          _jsx(Btn, { label: 'Update all', kind: 'primary', onClick: doUpdateAll, disabled: busy }),
        ] }),
      ] }),
      _jsx('div', { style: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, overflow: 'hidden' },
        children: _jsxs('table', { style: { width: '100%', borderCollapse: 'collapse' }, children: [
          _jsx('thead', { children: _jsxs('tr', { style: { textAlign: 'left', color: C.muted, fontSize: 12 }, children: [
            _jsx('th', { style: { padding: '8px 6px' }, children: 'App' }),
            _jsx('th', { style: { padding: '8px 6px' }, children: 'Registry' }),
            _jsx('th', { style: { padding: '8px 6px' }, children: 'Branch' }),
            _jsx('th', { style: { padding: '8px 6px' }, children: 'Pin' }),
            _jsx('th', { style: { padding: '8px 6px' }, children: 'Installed' }),
            _jsx('th', { style: { padding: '8px 6px' }, children: 'State' }),
            _jsx('th', { style: { padding: '8px 6px' }, children: 'Actions' }),
          ] }) }),
          _jsx('tbody', { children: apps.length ? appRows : _jsx('tr', { children: _jsx('td', { colSpan: 7, style: { padding: 16, color: C.muted }, children: busy ? 'Loading…' : 'No readable apps. Add a registry or check your git access.' }) }) }),
        ] }) }),

      // notes
      notes.length ? _jsxs('div', { style: { marginTop: 12, fontSize: 12, color: C.muted }, children: [
        _jsx('div', { style: { fontWeight: 600, marginBottom: 2 }, children: 'Notes' }),
        ...notes.map((n, i) => _jsx('div', { children: `• ${n}` }, i)),
      ] }) : null,

      // message / result panel
      msg ? _jsx('pre', {
        style: { marginTop: 16, background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 12, whiteSpace: 'pre-wrap', fontSize: 12 },
        children: msg,
      }) : null,

      // logs
      _jsx('h2', { style: { fontSize: 16, marginTop: 24, marginBottom: 6 }, children: 'Recent runs' }),
      _jsx('div', { style: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 12, maxHeight: 360, overflow: 'auto' },
        children: logs.length ? logRows : _jsx('div', { style: { color: C.muted }, children: 'No runs yet.' }) }),
      fixNote ? _jsx('div', { style: { fontSize: 12, color: C.muted, marginTop: 6 }, children: fixNote }) : null,
    ],
  })
}

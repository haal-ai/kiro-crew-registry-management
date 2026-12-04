import { client as defaultClient, requireReply } from './api.mjs'

export function eligibleUpdates(apps) {
  return apps
    .filter((app) => app.state !== 'Up to date' && app.state !== 'Not installed')
    .sort(
      (a, b) => Number(a.name === 'registry-management') - Number(b.name === 'registry-management'),
    )
}

export async function updateApp(
  name,
  {
    client = defaultClient,
    progress = () => {},
    installed: installedHint = false,
    expectSha = '',
  } = {},
) {
  let phase = 'prepare'
  let filesChanged = false
  // Until /prepare answers, the caller's view of the app is the only thing that can
  // name the action, so a failed preparation is not reported as an install.
  let installed = installedHint
  let sha = ''
  const details = []
  const result = (status, message, httpStatus = 200) => ({
    name,
    action: installed ? 'update' : 'install',
    ok: status === 'success',
    status,
    phase,
    message,
    details,
    sha,
    filesChanged,
    httpStatus,
  })
  try {
    // Awaited: the caller records the phase before the step runs, so an interrupted
    // run is reported at the step it reached.
    await progress(phase)
    const prep = requireReply(
      await client.api('/prepare', { method: 'POST', body: JSON.stringify({ name }) }),
    )
    if (!prep.source || !prep.sha || typeof prep.installed !== 'boolean') {
      return result('failed', 'Preparation returned incomplete information. Refresh and try again.')
    }
    if (expectSha && prep.sha !== expectSha) {
      return result(
        'failed',
        'The source changed after the plan was shown, so nothing was changed. Review a new plan.',
      )
    }
    installed = prep.installed
    sha = prep.sha
    details.push(...(prep.details || []))
    phase = 'files'
    await progress(phase)
    const files = await client.host(
      installed ? `/api/apps/${encodeURIComponent(name)}/update` : '/api/apps/install',
      { source: prep.source },
    )
    if (!files.ok) {
      return result(
        'failed',
        files.body.message || files.body.error || 'The host could not install the files.',
        files.status,
      )
    }
    filesChanged = true
    phase = 'setup'
    await progress(phase)
    const finish = await client.api('/finish', {
      method: 'POST',
      body: JSON.stringify({
        name,
        sha,
        kirocrew: { ok: true, message: files.body.message || '' },
      }),
    })
    details.push(...(finish.body.details || []))
    if (!finish.ok) {
      return result(
        'partial',
        finish.body.message || finish.body.error || 'Files updated, but setup failed.',
        finish.status,
      )
    }
    if (!installed) {
      phase = 'enable'
      await progress(phase)
      const enable = await client.host(`/api/apps/${encodeURIComponent(name)}/enable`)
      if (!enable.ok) {
        return result(
          'partial',
          `Installed, but enable failed: ${enable.body.error || enable.body.message || enable.status}`,
          enable.status,
        )
      }
    }
    phase = 'complete'
    return result('success', installed ? 'Updated and setup verified.' : 'Installed and enabled.')
  } catch (error) {
    const uncertain = phase === 'files' || phase === 'setup' || phase === 'enable'
    return result(
      uncertain ? 'uncertain' : 'failed',
      uncertain
        ? `${error.message} The ${phase} step may have completed. Reconcile before retrying.`
        : error.message,
      error.status || 0,
    )
  }
}

// A partial run already changed the installed copy, so a retry must not repeat the
// file step blindly: the backend verifies the recorded state first and refuses when
// the installed files or the source moved since.
export async function retryAfterRecovery(outcome, { client = defaultClient } = {}) {
  const { name, sha, phase, action } = outcome
  try {
    requireReply(
      await client.api('/recovery', { method: 'POST', body: JSON.stringify({ name, sha, phase }) }),
    )
  } catch (error) {
    // The recorded run still describes what happened, so a refused or unreachable
    // check must not replace it: the caller reports this without saving it.
    return {
      ...outcome,
      recoveryRefused: true,
      message: error.message,
      httpStatus: error.status || 0,
    }
  }
  const base = { name, action, sha, filesChanged: true, details: [] }
  let step = phase
  try {
    if (phase === 'setup') {
      const finish = requireReply(
        await client.api('/finish', {
          method: 'POST',
          body: JSON.stringify({
            name,
            sha,
            kirocrew: { ok: true, message: 'files already in place' },
          }),
        }),
      )
      base.details = finish.details || []
    }
    // A fresh install is only usable once it is enabled, so a setup retry carries on
    // to enabling rather than reporting success for an app that still cannot run.
    if (phase === 'enable' || action === 'install') {
      step = 'enable'
      requireReply(await client.host(`/api/apps/${encodeURIComponent(name)}/enable`))
    }
  } catch (error) {
    return {
      ...base,
      phase: step,
      ok: false,
      status: error.status ? 'partial' : 'uncertain',
      message: error.message,
      httpStatus: error.status || 0,
    }
  }
  return {
    ...base,
    ok: true,
    status: 'success',
    phase: 'complete',
    message: step === 'enable' ? 'Enabled on retry.' : 'Setup completed on retry.',
    httpStatus: 200,
  }
}

export async function updateBatch(apps, options = {}) {
  const results = []
  for (const app of eligibleUpdates(apps)) {
    const result = await updateApp(app.name, {
      ...options,
      installed: options.installedOf ? options.installedOf(app.name) : undefined,
      progress: (phase) => options.progress?.(app.name, phase, results.length),
    })
    results.push(result)
    await options.completed?.(result)
    if ([401, 403].includes(result.httpStatus) || result.status === 'uncertain') break
  }
  return {
    results,
    success: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    notStarted: eligibleUpdates(apps).length - results.length,
  }
}

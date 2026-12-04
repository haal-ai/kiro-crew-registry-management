# Registry Management

**v0.3.0 proof of concept: needs more work before it can be deployed and maintained.**

A Kiro Crew app that installs and updates **approved** Kiro Crew apps from one
or more git registries, in priority order, using your own git login.

- Starts with no registry or organization grant. Add a registry you are authorized to use from the page.
- Choose `latest` (stable) or `next` (work in progress) for all apps, or per app.
  `next` also reads each registry's app list from its `next` branch, so apps newly
  added there show up.
- One click to install or update an app, or **Update all**. Each app keeps its
  settings and history.
- Every run is logged; a failed run can be handed to the agent with one click.
- Each app's last run is reported apart from its file state, so a failed setup or enable
  is not read as "ready", and only the unfinished step is retried, after the installed
  copy is re-checked.

## Documentation

1. [First install](docs/first-install.md) — how to get this app the first time.
2. [Using the page](docs/using-the-page.md) — registries, Latest / Next, states, buttons, logs.
3. [Registries and pins](docs/registries-and-pins.md) — the `app-registry.json` and `pins.json` formats, publishing a version.
4. [Troubleshooting](docs/troubleshooting.md) — common errors and fixes.

## For developers

- `backend/installer.py` — the engine (stdlib only); also a CLI
  (`python3 backend/installer.py --list | --dry-run <app>`).
- `backend/routes.py` — the page's API; `backend/outcomes.py` — the per-app record of the
  last operation (separate from the install stamps, which describe files only).
- `ui/index.mjs` — the page; `ui/api.mjs` — the HTTP boundary; `ui/operations.mjs` — the
  install/update sequence and its outcome rules; `ui/view.mjs` — the display rules.
- Tests: `make check` runs Ruff, pytest with coverage, ESLint, Prettier and the page's
  unit tests. `make browser` runs the Playwright tests in `tests/browser` against a local
  esbuild host with every gateway call intercepted (no real gateway, no network).
- Work on a `feat/*` branch cut from `next`; `next` is moved forward to `latest` to release.

See [Installation on another computer](docs/portability.md) for portable packages, Git access, prerequisites and release checks.

A fresh installation starts on Latest with no configured registry. Existing saved registry and channel choices are preserved when private app data is migrated.

## App identity and private state

The neutral app ID is `registry-management`. Installations with a different app ID
need an explicit migration; a renamed package does not automatically receive their
settings, logs, install stamps, or trust grants. See [State migration](state-migration.md).

Keep deployment-specific registry URLs and organization grants in the app's private
`data/config.json`, not in shared source. The environment overrides are
`KIROCREW_REGISTRY_MANAGEMENT_DATA` and `KIROCREW_REGISTRY_MANAGEMENT_CONFIG`.
A new installation does not contact a default registry or admit a GitHub organization.

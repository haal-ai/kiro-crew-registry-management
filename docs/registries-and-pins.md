# Registries and pins

A registry is a git repo that **lists** app repos. The apps themselves stay in their
own repos. The format is the same one Kiro Crew's App Store reads, so one registry
works in both.

## `app-registry.json`

At the root of the registry repo:

```json
[
  {
    "name": "code-health",
    "gitUrl": "https://github.com/example-org/kiro-crew-code-health.git",
    "branch": "latest"
  }
]
```

- `name` must match the `name` in the app's `app.json`.
- `branch` is normally `latest`. The user's Latest / Next choice then decides which of
  the two branches is installed. Any other branch name is used as written, and the
  user cannot change it from the page.
- Only repos under explicitly admitted GitHub organizations are accepted.
  A fresh installation has no organization grant. Adding a registry admits its
  organization; unrelated organizations remain blocked.

## Which branch the registry list is read from

A registry is itself a git repo with a `latest` and a `next` branch. The **Next** choice
reads the registry's *app list* from `next` too, not just each app's branch:

- **Latest** (default): the app list is read from the registry's configured branch
  (normally `latest`).
- **Next**: when the registry is configured on `latest`, its app list is read from the
  registry's `next` branch if it has one, so an app that was only just added on `next`
  appears. The registry label shows **(next)**. If the registry has no `next` branch, the
  page falls back to `latest` and notes it.
- A registry configured on another branch (for example a local registry on `main`) is
  always read from that branch, whatever the Latest / Next choice.

## `pins.json` (optional)

Next to `app-registry.json`. A pin locks an app to one reviewed version:

```json
{
  "pins": {
    "code-health": { "version": "0.1.0", "sha": "0000000000000000000000000000000000000000" }
  }
}
```

- Before installing, the page checks that the branch tip is that exact commit and that
  the app's `app.json` has that name and version. If not, the install is refused.
- Each registry has its own pins.
- Pins apply only on `latest`. On **Next** — whether an individual app is on `next` or the
  whole registry list is read from the registry's `next` branch — pins are not enforced,
  because they describe the stable version.
- With no pin, the user gets whatever is currently at the branch tip.

## The current registries

| Registry | Repo | Lists |
|---|---|---|
| Shared catalog | `https://github.com/haal-ai/kiro-crew-registry` | Optional approved catalog; add it explicitly |
| A team registry | Any repo (or local folder) the team owns | The team's own apps |

## Publishing a new app version

1. Push the change to the app's `next` branch. Users on Next get it on their next
   Refresh.
2. When it is ready, move `next` forward to `latest`. Users on Latest get it.
3. If the registry pins the app, update its pin to the new `version` and `sha`.

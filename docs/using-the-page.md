# Using the page

## Where things live

| Place | What it is |
|---|---|
| GitHub (`example-org`) | The app source. Each app repo has a `latest` (stable) and a `next` (work in progress) branch. |
| `~/.kiro/crew/app-sources/` | A local copy of each app branch, downloaded with your git login. |
| `~/.kiro/crew/apps/<app>` | The installed app that Kiro Crew runs. Install and Update write here. |

Developers keep their own clones elsewhere (for example
`~/workspace/kiro-crew-apps/<repo>`). The page never touches those.

## Registries

A registry is a git repo that lists apps (see [Registries and pins](registries-and-pins.md)).

- The list is in **priority order**: the first registry that lists an app wins, and
  later copies of the same app are hidden.
- **Add** a registry with its repo URL (or a local folder), its branch and a label,
  for example your team's registry.
- **↑ / ↓** change the order. **Remove** takes a registry out of the list; it does not
  delete anything on GitHub.
- An app or registry you cannot read with your git login is not shown.

## Latest or next

- **All apps: Latest / Next** at the top of the apps table sets the branch for every app.
- Each app also has its own choice: **Like all**, **Latest** or **Next**. An app's own
  choice wins.
- An app with no `next` branch stays on `latest` and says so.
- Pins apply only on `latest`. An app on `next` always shows as unpinned.
- Changing a choice re-checks the apps straight away.

**Next also reads the registry list itself from `next`.** When you choose Next and a
registry is configured on `latest`, the page reads that registry's *app list* from its
`next` branch (if it has one), so apps that were only just added on the registry's `next`
branch appear. The registry's label then shows **(next)**. If the registry has no `next`
branch, the page uses `latest` and adds a note. A registry configured on any other branch
(for example a local registry on `main`) is left on that branch.

## App states and buttons

| State | Meaning | Buttons |
|---|---|---|
| Not installed | Not on this machine yet | Dry run, Install |
| Up to date | Installed copy is the branch's current version | none ("Nothing to do") |
| Update available | The branch has a newer version | Dry run, Update |
| Differs from branch | Installed some other way (not from this page), and not the same as the branch | Dry run, Update |
| Local changes | Someone edited files in the installed copy after this page installed it | Dry run, Update |

- **Dry run** shows what would be installed (repo, branch, version, commit) and
  changes nothing.
- **Install / Update** gets the branch, has Kiro Crew replace the installed app
  (each app keeps its `data/` folder: settings and history), runs the app's own
  setup script, and checks the tools the app needs. Setup can take a few minutes for
  apps with large dependencies (for example Presentation Forge).
- **Update all** updates every installed app that is not up to date, one after the
  other. **Dry run all** does the same as a dry run.
- **Refresh** re-reads all registries. The page also refreshes by itself once a day.

## Recent runs

Every install, update and dry run writes one line under **Recent runs**.

- Click a line to see its details (repo, branch, commit, and the end of the setup
  script's output).
- A failed line has **Ask the agent to fix**. It opens a chat session called
  "Fix install: <app>" with the error details, and asks the agent to find the cause and
  finish the setup.

The full logs are in `~/.kiro/crew/apps/registry-management/data/logs/`.

See also [Troubleshooting](troubleshooting.md).

# Using the page

## Where things live

| Place                       | What it is                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| GitHub (`example-org`)      | The app source. Each app repo has a `latest` (stable) and a `next` (work in progress) branch. |
| `~/.kiro/crew/app-sources/` | A local copy of each app branch, downloaded with your git login.                              |
| `~/.kiro/crew/apps/<app>`   | The installed app that Kiro Crew runs. Install and Update write here.                         |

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
- An app or registry you cannot read with your git login is not shown. The
  **Registry report** under the list says, per registry, whether it was read, how many
  of its listed apps are shown, and why the others are not (no access, a higher-priority
  registry already provides the app, or the list is empty).
- A registry the page refuses to save keeps what you typed and says why, so you can
  correct the URL, branch or label instead of typing it again.
- After a save, the page uses the returned registry list. If neither that list nor a
  re-read is available, moving and removing stay locked until **Refresh** reads it.

## Latest or next

- **All apps: Latest / Next** at the top of the apps table sets the branch for every app.
- Each app also has its own choice: **Like all**, **Latest** or **Next**. An app's own
  choice wins, and the row adds `(this app only)`.
- Every row shows `Requested: <branch> · Effective: <branch>`. An app with no `next`
  branch stays on `latest` and says so, and the row then reads
  `Requested: next · Effective: latest`, so the branch you chose and the branch in use
  are both visible.
- Pins apply only on `latest`. An app on `next` always shows as unpinned.
- Changing a choice re-checks the apps straight away.

**Next also reads the registry list itself from `next`.** When you choose Next and a
registry is configured on `latest`, the page reads that registry's _app list_ from its
`next` branch (if it has one), so apps that were only just added on the registry's `next`
branch appear. The registry's label then shows **(next)**. If the registry has no `next`
branch, the page uses `latest` and adds a note. A registry configured on any other branch
(for example a local registry on `main`) is left on that branch.

## App states and buttons

| State               | Meaning                                                                       | Buttons                                                          |
| ------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Not installed       | Not on this machine yet                                                       | Dry run, Install                                                 |
| Up to date          | Installed copy is the branch's current version                                | none ("Nothing to do"), or Dry run if the last run is unfinished |
| Update available    | The branch has a newer version                                                | Dry run, Update                                                  |
| Differs from branch | Installed some other way (not from this page), and not the same as the branch | Dry run, Update                                                  |
| Local changes       | Someone edited files in the installed copy after this page installed it       | Dry run, Update                                                  |

- **Search** filters the table by app name, description, registry or repo, and shows how
  many of the apps match. **Clear search** puts the whole list back. An empty table says
  which reason applies: no registries, an empty catalog (the registries were read and
  list no apps), no readable apps (see the registry report), or no matches.
- **Dry run** opens a plan panel with what would be installed (repo, version, commit and
  the setup it would run) and changes nothing; the status line reads `OK — <app>: …`
  or `FAIL — <app>: …`. **Close** dismisses it.
- Updating an app with **Local changes** asks first, because the edited files in the
  installed copy are replaced. **Cancel** changes nothing.
- **Install / Update** gets the branch, has Kiro Crew replace the installed app
  (each app keeps its `data/` folder: settings and history), runs the app's own
  setup script, and checks the tools the app needs. Setup can take a few minutes for
  apps with large dependencies (for example Presentation Forge).
- While an app is installing, the page says which step it is on: reading the registry
  checkout, replacing the files, running setup and tool checks, or enabling. The
  registry, branch, refresh, dry run, install, update and retry controls are locked until
  the run finishes; search and the Recent runs list stay usable.
- **Update all** previews what it would update (this app last, because updating it
  reloads its own backend) and asks before it starts. It is disabled when no installed app
  has an update. It keeps going when one app has its own problem, and stops when the
  problem would affect every app (for example a denied session or a lost reply). The
  summary counts what succeeded, failed, was uncertain and was never started.
- **Retry failed (N)** re-runs only the apps of that run that failed: a partial setup or
  enable repeats just that step after a check, anything else gets a full run. **Retry N
  unfinished** appears when a stopped run also left apps unstarted, and runs those too.
  Neither re-runs an app that succeeded or whose run is uncertain; the preview says which
  apps are left out. A later individual run replaces that app's retry entry, so a later
  success or uncertain result cannot be retried from an old batch failure.
- A preview or plan acts on the page as it is when you press its button. If the apps,
  their states or the retry list changed since it was shown (for example after
  **Refresh** or a row retry), nothing starts: the page shows the preview again with the
  current list, and an app found with local edits asks about them first.- **Dry run all** does the same as a dry run for every app that is not up to date.
- **Refresh** re-reads all registries. The page also refreshes by itself once a day.

## Last run

The **State** column describes the installed files. The **Last run** column describes
the last install or update, because up-to-date files do not mean the app is ready to
run: setup or enabling can still have failed.

| Last run                             | Meaning                                                     | What to do                                                                                                                                               |
| ------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| success                              | Files, setup and (for a new install) enabling all confirmed | Nothing                                                                                                                                                  |
| partial at setup / partial at enable | The files are in place but that step did not confirm        | **Retry the unfinished step**: the page re-checks the installed copy against the recorded run first, and repeats only that step                          |
| failed                               | Nothing was changed, or the file step itself was refused    | Read the details, fix the cause, run it again                                                                                                            |
| uncertain                            | The reply was lost, so the page cannot say what happened    | Check the app before running it again; the page offers no retry and leaves it out of **Retry N unfinished**, because repeating the file step is not safe |

**Show details** under a last run opens what that run recorded, including the setup
output when a later step such as enabling failed. An outcome survives a reload, and a run
interrupted by a closed page is reported as uncertain rather than disappearing. When the
backend refuses the check before a step retry, the retry is withdrawn and the row asks
you to check the app and review a new plan. Even with current files, **Dry run** remains
available for an unfinished last run. After checking the app and reading that plan,
**Run a fresh update** explicitly starts a full update, not a step retry. No fresh run
starts merely by opening the plan; **Cancel** leaves the app unchanged.

Every confirmation (**Run a fresh update**, **Replace and update**, **Start update all**
and **Start retry**) acts only on what it showed. If the app's files, local edits, last
run or retry step changed before you press it, nothing starts and the page shows the
current plan to review again. A fresh run also stops before touching any file when the
source commit moved since its plan was shown.

## Recent runs

Every install, update and dry run writes one line under **Recent runs**.

- Click a line to see its details (repo, branch, commit, and the end of the setup
  script's output).
- A failed line has **Ask the agent to fix**. It opens a chat session called
  "Fix install: <app>" with the error details, and asks the agent to find the cause and
  finish the setup.

The full logs are in `~/.kiro/crew/apps/registry-management/data/logs/`.

See also [Troubleshooting](troubleshooting.md).

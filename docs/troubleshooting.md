# Troubleshooting

First click the failed line under **Recent runs** to read its details, or press
**Ask the agent to fix**.

| What you see                                                 | Cause                                                           | What to do                                                                                                                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An app or registry is missing from the list                  | Your git login cannot read it                                   | Check `git ls-remote <repo URL>` works in a Terminal                                                                                                                        |
| "not readable (branch 'X' not found)"                        | The registry names a branch that does not exist                 | Fix the entry's `branch` in the registry                                                                                                                                    |
| "no valid app.json on this branch"                           | The branch has no `app.json` at its root                        | Fix the app repo, or point the registry at the right branch                                                                                                                 |
| "files updated, but the setup step failed"                   | The app's setup script failed                                   | Open the details; the last lines of the script's output are there                                                                                                           |
| "partial at setup" or "partial at enable" under Last run     | The files are in place, but that step did not confirm           | Press **Retry the unfinished step**; it repeats only that step after re-checking the installed copy                                                                         |
| "uncertain" under Last run                                   | The reply was lost (gateway restart, closed page, network)      | Check the app yourself, then start again from a **Dry run**: the page offers no retry for an uncertain run and leaves it out of **Retry failed** and **Retry N unfinished** |
| "Installed files or source changed. Review a new plan"       | The installed copy or the source moved since the unfinished run | Press **Dry run** and start from a fresh plan instead of retrying                                                                                                           |
| "moving and removing are locked"                             | The saved registry list was unavailable and the re-read failed  | Press **Refresh**; positional controls unlock only after the list can be read                                                                                               |
| "Connection lost. Check the gateway, then retry."            | The page could not reach the gateway                            | Check the gateway is running; the page stays usable and nothing was changed                                                                                                 |
| Setup fails with "Permission denied" on `scripts/install.sh` | The script is stored in git without permission to run           | The page now runs it with `bash`; the app repo should still run `git update-index --chmod=+x scripts/install.sh`                                                            |
| Setup fails with "externally-managed-environment"            | pip ran with the Mac's own Python                               | The page now passes the gateway's Python as `PYTHON`; the app's script should use `${PYTHON:-python3}`                                                                      |
| "MISSING required tools: ..."                                | A tool the app needs is not installed                           | Install it (for example `brew install ffmpeg`), then press Update again                                                                                                     |
| An app still behaves like the old version after Update       | Its backend was loaded before the update                        | Restart the gateway (Settings → About → Restart Gateway)                                                                                                                    |
| "pinned sha ... is not HEAD" or "pinned version ..."         | The branch moved past the pinned commit                         | Update the pin in the registry's `pins.json`, or wait for the registry owner                                                                                                |

## The engine on the command line

`backend/installer.py` also runs in a Terminal, which helps when the page does not load:

```sh
cd ~/.kiro/crew/apps/registry-management
python3 backend/installer.py --list
python3 backend/installer.py --dry-run <app>
```

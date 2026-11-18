# Migrate private app state

The app ID is now `registry-management`. This identity change affects its data
directory, API path, sidebar route, cron owner, and trust grant. Installing a renamed
package does not update another app ID or move its private data automatically.

1. Back up the original app, installed metadata, and its complete private data directory.
2. Stop the original app and any replacement instance. Keep the original disabled
   until the new app has been verified. Do not run two refresh jobs over the same data.
3. Before installing the new app, choose an unused destination data directory under
   the new app location. The migration tool refuses an existing destination.
4. Copy the saved settings, logs, install stamps, and cache with the generic tool:

```sh
python3 scripts/migrate_state.py --source /path/to/old-app/data \
  --destination /path/to/new-app/data
```

5. Review the copied private `config.json`. It keeps the original registry URLs,
   organization allowlist, channel, and app-specific choices. No credentials or
   deployment values are written into the source repository.
6. Install the new package through Kiro Crew's app manager. Review and grant only
   the new app's required trust. Confirm that its data directory is the migrated one.
7. Verify the saved settings and install history in the new page. Start with an
   explicit Refresh and a dry-run update. Enable scheduled refresh only after this
   check. Keep the original data and backup available for rollback.

The tool copies files without removing the source, verifies their hashes, and
restricts copied files to owner-only access. It refuses overlapping directories
and symlinks. It does not change app trust, protected host configuration, or
repository permissions. Perform the host-level app migration with its app manager.

A fresh installation starts with no registry or organization access. It uses Latest
unless existing private configuration specifies another channel. To use a private
custom location, set `KIROCREW_REGISTRY_MANAGEMENT_DATA` and optionally
`KIROCREW_REGISTRY_MANAGEMENT_CONFIG` in the gateway's private environment.

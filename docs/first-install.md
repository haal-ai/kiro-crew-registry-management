# First install

Registry Management installs and updates approved Kiro Crew apps from sources you select.

1. In Kiro Crew, open **Apps → Discover → Manage app sources**.
2. Add a registry you are authorized to use. The shared catalog is
   `https://github.com/haal-ai/kiro-crew-registry` on `latest` or `next`.
3. Review credential trust in **Settings → Security**. Private repositories require
   your own authorized GitHub identity; repository visibility is not changed by installation.
4. Install and enable **Registry Management**. Follow Kiro Crew's normal app trust flow.
5. Open **Registry Management** in the sidebar and explicitly add your approved registry.
   A fresh install starts on Latest with an empty registry list.

You can instead clone the management package and install it from a local folder:

```sh
git clone -b latest https://github.com/haal-ai/kiro-crew-registry-management.git ~/projects/kiro-crew-registry-management
kirocrew app install ~/projects/kiro-crew-registry-management
kirocrew app enable registry-management
```

Check the host's app installation and trust prompts before running a third-party backend.
Use [State migration](../state-migration.md) if this replaces an app with another ID.
The original app and its data must remain available until the replacement is verified.

## Prerequisites

- Kiro Crew and Git are installed.
- Your Git identity can read the selected private repositories without an interactive
  prompt from the background service.
- Each app's own prerequisites and approved runtime settings are available.

See [Using the page](using-the-page.md) and [Portability](portability.md).

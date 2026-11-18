# Installation on another computer

Registry Management and the apps it lists are proofs of concept that need more work before deployment and maintenance.

Install Registry Management from the shared registry, enable it, then add your own registry on its page. Explicitly adding a GitHub registry admits that organisation; unrelated organisations remain blocked. Each user uses their own GitHub access. No credentials or personal registry settings are shipped.

The installed source and data folders are resolved under the current user's home. Registry entries can use either `gitUrl` (the App Store format) or `repo`; conflicting values are reported. A shared registry must use remote HTTPS repository URLs. A deliberately local development registry is local to that computer.

Before copying an app, the page checks its runtime configuration and code for hard-coded developer home paths. A failure names the offending package file, without repeating the private path. The publisher must fix and release that package. It does not rewrite user settings or broaden worker file access.

Install/update requests go through the signed-in dashboard owner. Setup uses the gateway Python and requires Bash; a missing Bash produces a setup instruction. Apps can have further prerequisites, such as FFmpeg, a Python environment or a local model. Those prerequisites belong to that user, not the publisher.

Opening an app package successfully does not prove all its features work. The static portability checks run on Linux, macOS and Windows in registry CI; setup and app operation still need verification on those systems. In particular, Bash setup is not native Windows support.

For a failure, open Recent runs and copy its details. A repository access error means the background service cannot read that repository with the current user's Git setup. A package-path error is a publisher fix. A setup error identifies the app's missing dependency or failed script.

Publishing: merge the tested feature changes into `next`, then promote them to `latest` through a reviewed pull request. New users install `latest`; testing only a local or `next` copy does not update what they receive.

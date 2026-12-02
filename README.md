# VDO · Virtual DevOps

VDO is a desktop IDE for local projects on Arch Linux and Omarchy. Open a folder, edit code, run your project, and inspect an agent's changes in a separate Git worktree.

[Download the beta](https://github.com/autcir/vdo/releases/tag/v0.1.5-beta.1) · [First project walkthrough](docs/vdo-beta.md) · [Report a bug](https://github.com/autcir/vdo/issues/new/choose)

![VDO beta start screen with Open project and the agent composer](docs/vdo-beta-start.png)

## Run VDO desktop from source

```sh
git clone https://github.com/autcir/vdo.git
cd vdo
bun install --frozen-lockfile
bun run dev:electron
```

VDO desktop opens the local workspace using your operating-system session. The desktop backend stores its state in the app data directory. The web server requires a workspace account. Herdr and curl must be available on the same machine to hand browser work to a local agent.

The [team pilot guide](docs/vdo-team.md) covers repository onboarding, Herdr execution, browser checks and review. For desktop development use `pnpm dev:electron` or `bun run dev:electron`. The `dev` script starts the web server.

## Edit and run a local workspace

Open **Editor** from Agent Manager. Choose **Open folder** or **Clone GitHub repo**. Use the explorer to open files, **Ctrl+S** to save and **Git diff** to inspect tracked changes and untracked paths. From a Herdr session, **Open worktree** opens the editor with that checkout suggested in the native folder picker. A save with an older revision is rejected if the file changed on disk.

Use **Project tasks and Docker Compose** to run a package's `dev`, `test` or `build` script or to start, inspect and stop its root Compose project. The terminal output panel shows command output and exit codes. Open the reported local port in **Browser**. **Save screenshot for Review** keeps a PNG with the selected mission after browser access is revoked.

In **Brain → Review**, enter the connected GitHub repository, pushed branch and reviewed commit before creating a PR. VDO compares the current GitHub branch with that commit and checks the PR response before marking the plan delivered.

## Omarchy and Arch

Get the x86_64 AppImage or Arch package from [GitHub Releases](https://github.com/autcir/vdo/releases). For the AppImage, make the file executable and run it. The Arch package also adds VDO to the application launcher.

From an x86_64 checkout with dependencies installed, run `scripts/build-vdo-arch.sh`. It builds the AppImage and an Arch package under `dist/arch/`, including the VDO launcher and icon. The Arch package can be installed with `sudo pacman -U dist/arch/vdo-*.pkg.tar.zst`. On Omarchy, open **VDO · Virtual DevOps** from **Super + Space**.

VDO uses its own desktop profile. Builds from the earlier pilot used the upstream profile directory. The workspace key is stored beside the state file and sealed by the system keyring when available. Keep the key and state file together when backing up. A corrupt file is preserved for recovery.

## GitHub and Docker

Open **GitHub & Docker** from Agent Manager. Enter a GitHub repository as `owner/repository` to see pull requests, issues and Actions runs using the account already connected to GitHub CLI. Use **Load containers** to see names, images, status and ports on the local Docker daemon. Container actions include logs, start and stop.

## Browser QA in the Agent Manager

1. Open **Browser** in the top toolbar. Enter an HTTPS URL or the address of a local development server, such as `http://localhost:3000`.
2. Select a running Herdr session. To include an excerpt, highlight text in the page and choose **Attach selection**.
3. For an agent running on the same machine, open a localhost page, choose **Allow local agent**, then choose **Attach browser tools**. Describe the UI behavior you want the agent to check and send the resulting draft from the terminal drawer.
4. Choose **Revoke agent access** when the check is done. Closing the Browser panel also revokes access and clears its temporary site data.

The preview loads one origin per session, including page resources. To switch origins, close and reopen the panel. Local agents can inspect the rendered page, click buttons and links, fill ordinary text fields, and capture a PNG through the generated curl configuration. The temporary configuration belongs to the desktop user and expires when access is revoked. The web edition can open the Agent Manager without an embedded browser.

## Attribution

VDO includes code from yoji by Firecrawl. See [LICENSE](LICENSE), [NOTICE](NOTICE), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

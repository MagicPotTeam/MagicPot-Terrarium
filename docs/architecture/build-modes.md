# Build Modes

## Modes

MagicPot has two build/package modes. The mode is chosen during build and packaging; users cannot switch a packaged app between modes at runtime.

| Mode       | Description                                                                                        | Primary audience                                                       |
| ---------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `pure`     | Does not bundle Python or ComfyUI. Users configure their own Python and ComfyUI paths in settings. | Developers and users who already maintain a local ComfyUI environment. |
| `embedded` | Can bundle Python and ComfyUI and use bundled defaults when paths are not configured.              | Maintainer-produced end-user packages intended to work out of the box. |

The public source candidate's default verifiable path is `pure` mode.

## Mode selection points

Mode affects two stages:

1. **Source build**: `electron-vite build --mode <pure|embedded>`. The app reads build-time environment such as `VITE_BUILD_MODE`, `VITE_PACKAGE_MODE`, and `VITE_BUILD_MODE_NAME`.
2. **Application packaging**: `PACKAGE_MODE=<pure|embedded>` controls `config/electron/electron-builder.config.js` packaging behavior and output layout. If `PACKAGE_MODE` is not set, packaging defaults to `pure`.

## Common scripts

| Operation            | Script(s)                                                                                               | Notes                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Install dependencies | `npm ci`                                                                                                | Recommended for new machines and CI because it follows `package-lock.json`. |
| Default development  | `npm run dev`                                                                                           | README defines this as the default `pure` development path.                 |
| Explicit development | `npm run dev:pure`, `npm run dev:embedded`                                                              | Embedded development sets embedded build/package mode environment values.   |
| Preview built output | `npm run start:pure`, `npm run start:embedded`                                                          | Runs electron-vite preview for the chosen mode.                             |
| Build source         | `npm run build:pure`, `npm run build:embedded`                                                          | Both run type checks before building.                                       |
| Package by platform  | `npm run package:win`, `npm run package:mac`, `npm run package:linux`, `npm run package:all`            | Use `PACKAGE_MODE` to select package mode; default is `pure`.               |
| Release package      | `npm run release:pure`, `npm run release:embedded`, `npm run release:embedded:win`                      | Embedded release is currently Windows-oriented in package scripts.          |
| Quality checks       | `npm run check:text-encoding`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run smoke:startup` | README lists these as common validation commands.                           |

## Embedded preparation scripts

Embedded packaging uses `.staging/embedded` as a staging directory. The public source candidate does not include the required runtime data by default.

| Script                                     | Purpose                                                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `npm run prepare:embedded-sources`         | Prepare embedded ComfyUI sources.                                                              |
| `npm run prepare:embedded-sources:dry-run` | Show source preparation actions without applying them.                                         |
| `npm run prepare:embedded-staging`         | Clone/copy ComfyUI source and custom nodes into `.staging/embedded`.                           |
| `npm run prepare:embedded-python`          | Prepare Windows embedded Python, install dependencies, and run a ComfyUI quick test.           |
| `npm run prepare:embedded-python:dry-run`  | Inspect embedded Python preparation without performing it.                                     |
| `npm run prepare:embedded`                 | Run sources, staging, and Python preparation.                                                  |
| `npm run package:kt:win`                   | Stage the KohakuTerrarium runtime (`kt_python`) and source tree and pack them into `dist/kt/`. |

The README states that public candidates do not include embedded ComfyUI runtime, ComfyUI submodules, local runtime data, or `vendor/windows/VC_redist.x64.exe`. `release:embedded` is for maintainer workspaces or local environments that have prepared the required runtime inputs.

## Runtime path conventions

Windows embedded packages follow the README path convention:

```text
ComfyUI_windows_portable/python_embeded/python.exe
ComfyUI_windows_portable/ComfyUI
```

macOS embedded packaging still expects a Python directory shaped like:

```text
ComfyUI_windows_portable/python_embedded_macos
```

The repository does not currently auto-generate the macOS embedded Python directory.

## Release assets and updates

The private repository's release contract has exactly these three Release assets. The updater uses the first two:

| Asset                                                         | Purpose                                               | Updated by in-app updater |
| ------------------------------------------------------------- | ----------------------------------------------------- | ------------------------- |
| `magicpot-<semver>-<UTC yyyyMMddTHHmmssZ>-win.7z`             | First-time full package with bundled Windows runtime. | No                        |
| `magicpot-<semver>-<UTC yyyyMMddTHHmmssZ>-setup.exe`          | Signed app-body NSIS installer.                       | Yes                       |
| `magicpot-<semver>-<UTC yyyyMMddTHHmmssZ>-kohakuterrarium.7z` | Optional KohakuTerrarium runtime.                     | No                        |

`latest.yml` and `.blockmap` files are not part of this contract. Packaged Windows builds query the GitHub Releases API directly for `MagicPotTeam/MagicPot-Terrarium` by default. A candidate must be a non-draft, non-prerelease `release/<name>` release containing both updater assets with the exact same SemVer and UTC timestamp, canonical HTTPS release URLs, positive sizes, and valid GitHub SHA-256 digests. The updater compares SemVer numerically, never downgrades, and chooses the latest timestamp deterministically for equal versions.

Only the setup executable is downloaded. It is streamed into a unique private `.part` directory with partial-write/backpressure handling, verified by size and SHA-256, and reverified immediately before install. Failed downloads and failed pre-install checks remove the temporary directory. The installer receives `/D=<current executable directory>` as one raw argument (`shell: false`); the suffix is deliberately not quoted, including when the directory contains spaces. The app quits only after asynchronous process spawn succeeds. The installer targets the current app directory and leaves embedded `ComfyUI_windows_portable` and user data untouched.

KohakuTerrarium (the `kohakuterrarium` source tree and the `kt_python` runtime) ships in neither the installer nor `win.7z`. It is the separate `kohakuterrarium.7z` asset, extracted into the MagicPot folder (the one with `magicpot.exe`). In-app updates never install or update it: after an in-app update the app is newer while KohakuTerrarium stays at the version that was extracted. To move to a newer one, close MagicPot, delete the `kohakuterrarium` and `kt_python` folders, and extract the package of the new version.

The launcher distribution (`packages/launcher-dotnet`, not in use) has no way to add KohakuTerrarium yet. Its payload is the embedded build, which no longer carries it, and the launcher closes an application whose folder holds files that are not in its manifest, so the package must not be extracted there. Solve this before the launcher is switched on.

The installer never clears the installation directory during an update (`packages/runtime-assets/build/keep-install-directory.nsh`): it does not start the previous version's uninstaller and extracts over the existing files, so `ComfyUI_windows_portable`, models and any other file in the directory stay. Files that only the previous app version shipped also stay. The guard is in the installer that performs the update, so updating to a guarded version is safe from any installed version; installers built before it cleared the whole directory whenever a previous installation was registered. When an update is installed into another directory, the previous directory stays as it is except for its uninstaller, which the installer deletes because it would remove the directory the registry now names. If the installation record in the registry cannot be changed, the update stops before it changes anything. Uninstalling still removes the whole installation directory.

A private-repository HTTP 404/401/403 is an update-access failure, not an up-to-date result. The UI should tell the user to provide GitHub access or install manually. The updater never embeds or invents access tokens.

## User data location

Default user data is stored outside the app installation directory under the OS app-data location. `MAGICPOT_USER_DATA_DIR` can override this explicitly. This protects settings, chat records, cache, QApps, skills, and target schemes from app-body installer updates.

## Maintainer-only release workflows

GitHub release workflows can require signing, upload, Aliyun OSS publishing, and Discord notification credentials. Public forks and source checkouts can build locally but should not expect those workflows to publish without maintainer-provided secrets and variables.

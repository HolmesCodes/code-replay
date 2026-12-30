# Release checklist

Code Replay uses the stable plugin ID `dev.codereplay.recorder`. Keep that ID and the existing recording paths across updates. The Gradle build, GitHub workflow and local packager produce artifacts only. Publishing is a separate step.

## Verify the candidate

Start from [Contributing](../CONTRIBUTING.md). Use JDK 21, Node.js 22+, Python 3.9+, Chrome, Playwright's matching Firefox and WebKit builds and `ffprobe` for the full check. Keep the Gradle version, recorder metadata, npm manifest and lockfile, demo and [changelog](../CHANGELOG.md) in sync.

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run test:browser
npx --no-install playwright-core install firefox webkit
npm run test:engines
npm run test:large
python3 -m unittest discover -s tools
./gradlew build buildPlugin verifyPluginStructure verifyPlugin
python3 tools/check_upgrade.py
git diff --check
git diff --exit-code -- player.html player/manifest.sha256 THIRD_PARTY_NOTICES.md
```

The [Plugin Verifier](https://plugins.jetbrains.com/docs/intellij/verifying-plugin-compatibility.html) targets CLion 2025.1 and 2026.2.1. You can also run `./gradlew verifyPlugin -PverifyIdePath=/path/to/CLion` separately for each local installation. Record the actual build numbers and any warnings. Recheck new platform builds before claiming support.

Use a disposable local project for a manual pass with the ZIP.

- Cancel start. Start again in edits-only mode. Check typing, deletion, paste, undo, two tabs and a trailing scroll.
- Enable key capture. Test keyboard shortcuts and switch focus to a search box, password field and terminal using fake values. Check the log for unintended input.
- Exclude a file, switch tabs and check the status bar. Stop and reopen the project. Recording must remain off.
- Open an earlier history, record more edits, back up and restore in a fresh project. Check timestamps, content and earlier session bytes.
- Select two clips, cut out the middle, zoom, undo and preview. Check MP4 and WebM, then open a saved HTML offline. The HTML should retain the full input.

## Prepare files

When the UI changes, run `npm run screenshots` using the bundled demo. Review the English and Russian images, generated player and source changes before committing. Packaging uses the exact Git tree at HEAD and rejects uncommitted changes. An existing `dist/` is moved into the ignored `.local-releases/` directory after the new files pass validation.

```sh
python3 tools/package_release.py
(cd dist && shasum -a 256 -c SHA256SUMS)
```

| Path in `dist/` | Purpose |
| --- | --- |
| `code-recorder-2.3.0.zip` | Installable plugin, also used for Marketplace |
| `code-recorder-2.3.0-source.zip` | Source archive with the wrapper and prebuilt player |
| `player.html` | Standalone player with the synthetic example |
| `demo.mp4`, `demo.webm` | Ten-second sample exports |
| `SHA256SUMS` | Checksums for the five release downloads |
| `marketplace/` | Listing text, license, privacy notice and five 1280 × 800 screenshots |

Unpack the source ZIP elsewhere and rebuild with `./gradlew build buildPlugin verifyPluginStructure`. Check the packaged player and compare the resulting plugin ZIP against the candidate. A local build is unsigned. See [plugin signing](https://plugins.jetbrains.com/docs/intellij/plugin-signing.html) for the distribution options.

## GitHub

Review the diff from the last release and keep the [upstream](https://github.com/BYU-CS-Course-Ops/jetbrains-recorder) history and [MIT notice](../LICENSE) intact. Test the candidate on `beta`, then promote it to `main` and run [Build and verify](https://github.com/HolmesCodes/code-replay/actions/workflows/ci.yml). The Linux job produces the release files. The macOS and Windows jobs run JVM tests and check the plugin structure. macOS uses Intel by default. Choose **Run macOS tests on Apple silicon** in a manual run to test the other architecture. Manual and tag builds include both CLion verifier targets.

Update the versioned download links in both READMEs before tagging the tested commit as `vX.Y.Z`. Attach the installable ZIP, player and two example videos from one build to a draft release, plus a copy of `SHA256SUMS` containing just those four downloads. Keep the extra source ZIP locally. GitHub provides source archives for the tag. Put the installable ZIP link first and mark the stable release as latest. While signed out, download the assets, check their hashes and test the installation instructions. Keep private recordings, backups, machine logs and signing material out of all uploads.

## JetBrains Marketplace

Use the [submission guide](https://plugins.jetbrains.com/docs/marketplace/uploading-a-new-plugin.html), [listing recommendations](https://plugins.jetbrains.com/docs/marketplace/best-practices-for-listing.html) and [approval guidelines](https://plugins.jetbrains.com/docs/marketplace/jetbrains-marketplace-approval-guidelines.html). Check the name again before submitting. The owner should review the account details, agreements and applicable declarations.

| Field | Candidate |
| --- | --- |
| Name | Code Replay |
| Plugin ID | `dev.codereplay.recorder` |
| Vendor | [HolmesCodes](https://github.com/HolmesCodes) |
| Support | [codedetective221b@gmail.com](mailto:codedetective221b@gmail.com) |
| Terms | Free and open source under [MIT](../LICENSE). Include the license text and a public source link. |
| Source and documentation | Public fork, tested release tag, README and [Russian guide](RU.md) |
| Privacy | Public URL of [PRIVACY.md](../PRIVACY.md) |
| Getting started | [HTML](marketplace/getting-started.html) |
| Description and change notes | Extracted from the tested ZIP by the packager |
| Media | [Screenshots](marketplace/) made from the bundled demo |
| Compatibility | Review the product list. CLion is the target IDE. The platform dependency is general. |

Use the same installable ZIP as the GitHub release. Check the rendered listing, support address and public links before requesting review. Marketplace approval is decided by JetBrains.

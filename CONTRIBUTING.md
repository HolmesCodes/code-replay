# Contributing to Code Replay

Use a disposable project and synthetic source files for development, reports and screenshots. Please [report privacy or security issues privately](SECURITY.md).

## Branches

Start a feature or fix from [`beta`](https://github.com/HolmesCodes/code-replay/tree/beta) and open a pull request against `HolmesCodes/code-replay:beta`. Keep the change focused and include a regression test when fixing a bug. Describe how to reproduce a UI change with the bundled demo.

We promote tested changes to [`main`](https://github.com/HolmesCodes/code-replay/tree/main) for stable releases. Use the [latest release](https://github.com/HolmesCodes/code-replay/releases/latest) for a regular installation. The two branches can point to the same commit just after a release.

[Architecture](design.md) · [Recording format](RECORDING_FORMAT.md) · [Changelog](CHANGELOG.md) · [Release guide](docs/RELEASE.md)

## IDE plugin

Use JDK 21 and the checked-in Gradle wrapper. On Windows run `gradlew.bat`. The plugin targets Kotlin 2.1 and the 251 IntelliJ Platform API. It uses no language-specific IDE module.

```sh
./gradlew test
./gradlew build buildPlugin verifyPluginStructure
./gradlew runIde
```

The sandbox runs IntelliJ IDEA with the plugin. For CLion testing, install the distribution from `build/distributions/` in a separate test profile. The optional Gradle property `-PlocalJbr=/path/to/jbr/home` selects an existing JetBrains Runtime 21.

The recorder lives in [src/main/kotlin/recorder](src/main/kotlin/recorder/). Add menu commands under [actions](src/main/kotlin/actions/) and register them in [plugin.xml](src/main/resources/META-INF/plugin.xml) with a `RecordEditor.*` ID. Cover platform behavior in [src/test/kotlin](src/test/kotlin/). Keep editor access on the dispatch thread. Serialize immutable event data on the writer thread.

## Offline player

Use Node.js 22 or later. A regular plugin build uses the checked-in HTML and needs no Node installation. For player changes run the following from the repository root.

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run test:browser
```

Edit [player/](player/), then include the regenerated `player.html`, `player/manifest.sha256` and `THIRD_PARTY_NOTICES.md` in your change. Gradle rejects stale bundles. Browser tests use an installed Chrome. Installing `ffprobe` enables independent duration, codec and frame checks. Run `npm run screenshots` when the UI changes and review the resulting PNGs.

For cross-engine export, install the browser builds that match the lockfile. The engine check also needs Chrome and `ffprobe`.

```sh
npx --no-install playwright-core install firefox webkit
npm run test:engines
npm run test:large
```

`test:large` generates 100,003 synthetic events, measures load and seek time, cancels a download and checks every exported row. Set `REPLAY_TEST_DAYS=4` for four sessions loaded in reverse order. Temporary downloads can be several hundred MiB. Compare timings on the same host and browser.

## Compatibility and local data tools

The optional command-line tools use Python 3.9+ and its standard library. The plugin never invokes them. The upgrade test also runs the offline player in Chrome through Node.js.

```sh
python3 -m unittest discover -s tools
./gradlew compatibilitySample
python3 tools/check_upgrade.py
```

The sample combines frozen earlier releases and current writer output. The checks cover archive bytes, restoration in an empty project, final UTF-16 text, event order, inter-key intervals, statistics and training examples. Keep earlier fixtures unchanged and document new fields in [RECORDING_FORMAT.md](RECORDING_FORMAT.md).

From the repository root, the following commands validate the synthetic archive and export an example dataset to a new directory. The destination project must exist and have no history.

```sh
mkdir -p build/example-project
python3 tools/backup.py build/compatibility/upgrade.zip
python3 tools/backup.py build/compatibility/upgrade.zip --restore-to build/example-project
python3 tools/recording.py build/example-project/.code-recordings/sessions/*.gz --dataset build/example-data
```

For real data, work outside the repository. Treat the results and any temporary storage as private. `--compare-root PROJECT` checks reconstructed text against UTF-8 files at the corresponding paths. Do not compare a partial history to a newer checkout.

## Pull requests

Explain the change and how you tested it. Add a regression test for behavior changes. For capture or storage changes, consider focus changes, exclusions, interruption, upgrades and disk failure. For timeline changes, compare preview and exported frames, including a cut in the middle of a day. Update [the privacy notice](PRIVACY.md) for any new captured data.

[Architecture](design.md) · [Release checklist](docs/RELEASE.md)

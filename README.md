# <picture><source media="(prefers-color-scheme: dark)" srcset="src/main/resources/META-INF/pluginIcon_dark.svg"><img src="src/main/resources/META-INF/pluginIcon.svg" width="30" height="30" alt=""></picture> Code Replay

Record edits in CLion and replay them one change at a time. Follow the cursor, catch the moment a bug crept in, or turn a day of coding into a ten-second video.

**[Download for CLion · 2.3.0 (ZIP)](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/code-recorder-2.3.0.zip)** &nbsp; · &nbsp; [Offline demo](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/player.html) &nbsp; · &nbsp; [Sample video](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/demo.mp4) &nbsp; · &nbsp; [По-русски](docs/RU.md)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/marketplace/02-keyboard.png">
  <img src="docs/replay.gif" alt="Code Replay playing back 94 edits in main.cpp with the cursor, keyboard and timeline in sync">
</picture>

**Try it first.** Download [player.html](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/player.html) and open it in a desktop browser. Scrub through two days of C++ edits, switch files or press **T** to trim a clip. The demo runs offline in English and Russian.

## Record in CLion

1. Download [`code-recorder-2.3.0.zip`](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/code-recorder-2.3.0.zip) for CLion 2025.1 or later. Leave it zipped.
2. In CLion, open **Settings → Plugins → ⚙ → Install Plugin from Disk…** and select that file. Restart if prompted.
3. Open a local project. In **Tools → Code Replay**, choose **Start Recording**. The default records edits and editor state. For physical key events, select **Also record keys and timing**. You can remember the choice for this project.
4. Type, undo a change and switch files. Open the **REC** menu in the status bar and choose **Stop Recording**, then **Open Replay Player (Session)**.

Recording always starts manually. **REC + Keys** means key capture is on. **REC · Skipped** means the current tab is excluded or unsupported. Other eligible project files can still be recorded. To leave a file out, stop recording, select its tab and check **Exclude Current File** before the next start.

The plugin runs on the IDE's bundled runtime. Playback and silent video export use your browser. You don't need a Python, Node.js or FFmpeg installation to use the plugin.

[Release notes and checksums](https://github.com/HolmesCodes/code-replay/releases/latest) · [Privacy](PRIVACY.md) · [Build from source](#build)

## Replay and trim

Open **Current File**, **Session** or **All Sessions** from the same menu. Reopen a preview to pick up later edits. To combine specific sessions, choose **Open Offline Player** and drag the corresponding files from `.code-recordings/sessions/` into the page.

Use the bottom rail to scrub. The bars above it show edit activity. Pick a day from the calendar or click the clock to jump to a local time. Click a file tab to inspect it at the current instant.

![Three clips selected on the timeline below a C++ editor](docs/marketplace/05-trim.png)

1. Click **Trim** or press **T**. Drag across the bars to select a range.
2. Choose **Keep** to keep just that range. Select another and choose **Add clip**. To remove part of a recording, select it and choose **Cut out**.
3. Drag an edge to adjust a cut. Use **+** and **−** to zoom, then drag the overview to move along the day. **0** fits the full timeline.
4. Click **Preview**, then **Done**. Choose **Export video** and save MP4 or WebM.

Clips play in chronological order. Each day and **All days** have separate selections. Cuts live in this tab until you reload or open another recording. They only affect playback and video export. **Saved HTML and data downloads cover all loaded days.** A later video frame can still show text written during a skipped interval.

| Goal | Settings |
| --- | --- |
| Preserve pauses and typing rhythm | Real time → Original speed (1×) |
| Shorten long breaks | Shorten pauses, initially capped at 1.5 s |
| Turn one day into a ten-second video | Pick a day → Export video → Typing only → Set in seconds → 10 |
| Show the keyboard | Select the keyboard in the player or under Keys in video |

At 30 fps, a ten-second WebCodecs export contains 300 frames. Available codecs depend on the browser and device. If a browser needs real-time capture, the player warns that duration will be approximate. Try Chrome or Edge if an encoder is unavailable.

<details>
<summary>Keyboard shortcuts</summary>

| Keys | Action |
| --- | --- |
| Space | Play or pause |
| ← / → | Previous or next edit |
| Shift + ← / → | Jump five seconds |
| Home / End | First or last frame |
| K / F | Keyboard or full screen |
| [ / ] | Set the start or end of a clip |
| Shift + drag | Start a selection without opening Trim first |
| Ctrl or ⌘ + Z, add Shift to redo | Undo or redo a trim |
| ← / → on a focused handle | Move by 50 ms, or 1 s with Shift, or 1 ms with Alt |

</details>

## Keep recordings private

Project logs are in `.code-recordings/`. A nested `.gitignore` helps keep them out of Git. They are **unencrypted**. Logs can contain deleted code, pasted secrets, file paths and optional key timings. Password dialogs, terminal input, screen pixels and audio are outside the recorder. A password in a recorded source file is part of the text in either mode.

- **Recording Options…** changes the key preference and exclusions. **Keep only the project log** saves disk space. Single-file replay then scans the project sessions.
- **Back Up Recordings…** writes a checked ZIP outside the project. Make a backup before moving or deleting a project. **Restore Recordings…** requires a project without an existing `.code-recordings/` folder.
- **Data** shows statistics and exports events or per-edit examples for local analysis. Review any export before sharing it.

The player reconstructs document changes. Completion, paste and automatic formatting can apply whole edits at once. Some key events may be consumed by the IDE or OS. Fonts, folding, syntax colors and scrolling may differ. A local recording is editable and cannot independently establish authorship.

[Storage, exclusions and deletion](PRIVACY.md) · [Recording format](RECORDING_FORMAT.md) · [Report a security issue](SECURITY.md)

## Build

[`main`](https://github.com/HolmesCodes/code-replay/tree/main) tracks stable releases. Try upcoming changes on [`beta`](https://github.com/HolmesCodes/code-replay/tree/beta) or [report a bug](https://github.com/HolmesCodes/code-replay/issues/new?template=bug_report.yml) using a small example.

Use JDK 21. The minimum IntelliJ Platform build is 251 (CLion 2025.1). The player is already bundled in this checkout.

```sh
./gradlew build buildPlugin verifyPluginStructure
```

Install the ZIP from `build/distributions/`. On Windows use `gradlew.bat`. The first build downloads the platform and dependencies. See [Contributing](CONTRIBUTING.md) for player development, integration tests and optional Python tools.

[Changelog](CHANGELOG.md) · [Architecture](design.md) · [Release guide](docs/RELEASE.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

Maintained by [HolmesCodes](https://github.com/HolmesCodes). Forked from [BYU CS Code Recorder](https://github.com/BYU-CS-Course-Ops/jetbrains-recorder/tree/fa30f0c4288f9e983de8da5f66b2b840c9445d14). Code Replay has its own plugin ID and leaves your IDE's completion settings alone.

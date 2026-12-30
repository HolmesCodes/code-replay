# <picture><source media="(prefers-color-scheme: dark)" srcset="src/main/resources/META-INF/pluginIcon_dark.svg"><img src="src/main/resources/META-INF/pluginIcon.svg" width="30" height="30" alt=""></picture> Code Replay for CLion

Replay how you wrote your code. Scroll back to any edit, then pick the parts you want to share as a video.

[![Download Code Replay for CLion as a ZIP](docs/download.svg)](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/code-recorder-2.3.0.zip)

[Русская инструкция](docs/RU.md) · [Try the player](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/player.html) · [Watch a 10-second example](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/demo.mp4) · [Releases](https://github.com/HolmesCodes/code-replay/releases)

## Install

1. Click the red button above. Keep [`code-recorder-2.3.0.zip`](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/code-recorder-2.3.0.zip) zipped.
2. In CLion, open **Settings → Plugins**. Click the **⚙** next to the search box and choose **Install Plugin from Disk…**
3. Select the ZIP, click **OK** and restart CLion if prompted.

Works with CLion 2025.1 or later. No additional software is needed.

## Make your first recording

1. Open a project and choose **Tools → Code Replay → Start Recording**.
2. Type a few lines. Click **REC** in the status bar and choose **Stop Recording**.
3. Choose **Tools → Code Replay → Open Replay Player (Session)**. Press **Space** to play or drag the bar at the bottom.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/marketplace/02-keyboard.png">
  <img src="docs/replay.gif" alt="Code Replay playing back 94 edits in main.cpp with the cursor, keyboard and timeline in sync">
</picture>

**Make a short video.** Click **Trim**, drag across the timeline and choose **Keep**. Add more clips if you like, then click **Export video**. For a ten-second time-lapse, choose **Typing only → Set in seconds → 10**.

**Before you share.** Recording starts manually and stays on your computer. Key recording is optional. A replay can include deleted code and secrets typed into source files. Trimming affects the video. A saved HTML replay includes the full history you opened.

[Full guide](docs/GUIDE.md) · [Privacy](PRIVACY.md) · [Report a bug](https://github.com/HolmesCodes/code-replay/issues/new?template=bug_report.yml) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

Maintained by [HolmesCodes](https://github.com/HolmesCodes). Based on [BYU CS Code Recorder](https://github.com/BYU-CS-Course-Ops/jetbrains-recorder/tree/fa30f0c4288f9e983de8da5f66b2b840c9445d14).

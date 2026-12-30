# Changelog

## 2.3.0

- Select, resize, cut and join ranges on the timeline. Preview the result, undo changes and export one video. The project logs stay untouched.
- Limit optional key capture to the focused file editor. Handle shortcuts consumed by the IDE keymap and discard unmatched releases. Add per-project exclusions and show skipped tabs in the status bar.
- Back up and restore sessions from CLion with a verified ZIP. Preserve interrupted histories and offer to open complete gzip blocks after a crash.
- Keep the v2 format. Check old and new recordings together during release builds. Compact completed sessions when the smaller copy verifies, with an option to skip per-file copies.
- Load large recordings and export data in a local worker. Cache statistics, improve text layout for tabs and wide characters, and update the English and Russian player UI.
- Check browser codec support before export, show real-time fallback warnings and bound video memory use.

## 2.2.0

- Choose whether to include key names, characters and timing at first start in each project. Change or forget the choice in Recording Options.
- Switch between Russian and English in the offline player. Use the same timeline and recording when changing language.
- Preserve clip boundaries across playback modes. Respect the selected speed without an artificial end hold at 1×.
- Count only the selected day's changes and step back one edit even after a key release or the end of a session.
- Keep key history separate across files, windows of focus and sessions. Preserve UTF-16 boundaries in training data.
- Use a single-color replay icon, simplify keyboard highlights and make output timing clear when a browser requires real-time export.
- Include documentation, privacy information, release checks and reproducible demo screenshots.

## 2.1.0

- Add a reactive on-screen keyboard to the player and exported videos.
- Add clip markers, smooth scrolling, a statistics panel and training-example downloads.
- Improve H.264 and WebM export with encoder fallback.

## 2.0.0

- Fork BYU CS Code Recorder at `fa30f0c` with a separate plugin ID and action namespace.
- Replace completion restrictions and restart prompts with manual recording.
- Add local file and project histories, replay, and time-lapse export.

[Original project changelog](https://github.com/BYU-CS-Course-Ops/jetbrains-recorder/blob/fa30f0c4288f9e983de8da5f66b2b840c9445d14/CHANGELOG.md)

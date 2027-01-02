# Code Replay recording format v2

The recorder writes UTF-8 JSON Lines. Each append produces a complete RFC 1952 gzip member. Read the entire series of members. A single call to a browser's native gzip stream may reject the second member. The included player uses pako and checks the CRC and length of each member. If a valid prefix exists, it can open that prefix after confirmation. A newer, unknown schema is rejected. Reader errors never trigger a rewrite of the input.

Under the project root, `.code-recordings/` contains the following files.

- `.gitignore` ends in `*`. The idle `.writer.lock` file may remain after the OS lock has been released.
- `files/<relativePath>.recording.jsonl.gz` keeps the full name, including extensions, and can span many sessions.
- `sessions/session-YYYYMMDD-HHMMSS-<uuid>.recording.jsonl.gz` spans a single start/stop interval. The date is UTC.
- In project-only mode the session name ends in `-compact.recording.jsonl.gz`. These files contain the same v2 events and have no per-file copies. A current-file preview derives its rows from matching compact sessions.
- `segments/<relativePath>/session-*.recording.jsonl.gz` holds per-file continuations when the writer cannot verify a previous mirror's final member or when multiple synced IDEs record the same project concurrently. Read the primary file and these continuations together.
- `player/{current,session,history}.replay.html` are generated copies. Opening a view replaces its previous preview. They contain the complete input logs as base64.

## Ordering and coordinates

All events carry `schemaVersion: 2`, `seq`, `sessionId`, `type`, `editor` (`"jetbrains"` or `"vscode"`), `ideName`, `ideVersion`, `recorderVersion`, `timestamp`, `monoNs` and `dtMs`. The time stamp is an ISO 8601 UTC instant. Within a session, order by seq and use differences of monoNs for timing. These nanoseconds are relative to the session start. They have the resolution available on the host. dtMs measures the interval from the preceding event in the **project** stream. File streams can skip sequence numbers. Each file stream also receives the session metadata and end event. Deduplicate by (sessionId, seq) if combining file and session streams.

When multiple IDEs (such as JetBrains CLion and Visual Studio Code) record the same project concurrently in a synchronized session, each IDE writes its own session stream with a unique `sessionId` and sets the same optional `syncGroupId` (UUID string) in its `sessionMeta` event. Readers merge sessions sharing a non-empty `syncGroupId` chronologically by wall/monotonic timestamp while preserving exact `(sessionId, seq)` order within each session and tracking document text per `(sessionId, relativePath)`. Sessions without `syncGroupId` (or with different values) remain isolated and ordered end-to-end. See [Cross-IDE Session Sync Protocol](docs/SYNC_PROTOCOL.md) for coordination details.

Paths in `document` and `relativePath` are slash-separated relative paths. `language` identifies the language or the detected file type. `extension` excludes the dot. File-scoped events carry all four fields. Paths are data. Never use an imported path as an unrestricted local file name.

Offsets and fragment lengths count UTF-16 code units. Line and column indices start at zero. Editor columns can include tab expansion. Edit columns count code units from line start. Ranges use an exclusive end. The IDE normally exposes LF line endings. JavaScript string slicing uses these same offsets. Python tools should index UTF-16LE bytes with twice the offset.

## Events

| Type | Additional fields and meaning |
| --- | --- |
| sessionMeta | project name, os, font, fontSize, lineSpacing, theme, includeKeys (since 2.2), fileCopies (since 2.3), optional syncGroupId (UUID string linking concurrent cross-IDE sessions) |
| edit | offset, oldFragment, newFragment, oldLength, newLength, isSnapshot, line, column, docLength, lineCount, commandName, isUndo, isRedo, editKind, contextBefore and contextAfter. The two contexts contain up to 128 code units excluding the replaced interval. An available editor view also provides caret and viewport fields. A snapshot can specify tabSize (since 2.3). |
| keystroke | phase (down or up), keyCode, keyName, keyChar or null, keyLocation, modifiers (AWT modifiersEx), modifierNames (string list), isAutoRepeat, holdMs, flightMs, interDownMs, caretOffset, caretLine, caretColumn |
| caret | offset, line, column, visualLine, visualColumn, selectionStart, selectionEnd, caretCount and carets. The primary caret is described at the top level. Up to 64 individual carets are included as of 2.3, even when caretCount is larger |
| selection | startOffset, endOffset, startLine, startColumn, endLine, endColumn, selectedLength and selectedText limited to 4096 code units |
| scroll | scrollX, scrollY, viewportWidth, viewportHeight, lineHeight, charWidth, scrollYLines, scrollXChars, firstVisibleLine, lastVisibleLine, totalLines. Fractional positions use editor pixels divided by line height or the width of a monospace glyph. |
| action | actionId for selected IDE and editor commands. An action can be followed by zero or many edits. |
| focusStatus | focused indicates gain or loss of editor focus. |
| fileSwitch | Active file changes. |
| sessionEnd | Final event on an orderly stop. It may be missing in a live preview or after a crash. |

### Applying changes

For a snapshot, replace the whole buffer with newFragment. The recorder writes offset 0 and identical oldFragment and newFragment, preserving the BYU v1 snapshot convention. The first snapshot precedes the first observed change. A recovery snapshot re-establishes the baseline if the tracked document version no longer matches.

For a delta, compare the requested old range to oldFragment. On a match, replace that range with newFragment and check docLength. On a mismatch, mark the buffer as unreliable until the next snapshot. An editKind is a hint inferred from the command, undo manager and fragments. The original edit is authoritative. A completion, paste, refactor or IME commit can produce a single multi-character change. A file rename starts a separate path history.

### Timing data

The 2.3 writer accepts key events only from the focused project editor and skips releases without a matching press. The IDE keymap can route an actual key press through a command before the component listener. The same event is counted only once. Older recordings may have releases without a press.

holdMs on release measures the time since the initial press of this key code and location. A layout returning key code zero additionally uses the character for matching. Repeated downs do not reset it. flightMs on a fresh down measures time since the last observed release. interDownMs measures time since the last fresh down. Unavailable intervals are null. Clear state on focus loss. OS shortcuts, IME processing, editor completion and other plugins can consume key events. A missing up is possible. In Visual Studio Code (`editor: "vscode"`), editor keystrokes emit `phase: "down"` events with `holdMs: null` and `flightMs: null` because the VS Code API does not expose physical key-up timestamps; the player renders these as crisp taps. Use document edits to reproduce text, including deletions, auto-inserted pairs and undo.

The player accepts v1 edit and focus events with timestamps and document identifiers. A v1 log with no known initial state can require a later snapshot. A per-file history and a time-lapse video may omit activity elsewhere. Neither is an attestation of authorship.

## Key capture and training examples

Version 2.2 and later write a boolean `includeKeys` in the session metadata. When false, no editor key listener is installed. Action IDs and actual changes still appear. In older logs the field may be absent.

Training exports include edit metadata, timing, a context window of up to 2048 UTF-16 units before the old fragment and 1024 units after it, and up to 16 preceding key events. A file switch, loss of focus or new recording clears that key history. An export includes all loaded sessions. The video day and clip controls are independent of data exports.

## Playback and backup

Real-time playback uses the monotonic recording clock. The browser maps clip endpoints to source time before changing modes, preventing clipping errors when a long pause is shortened. The HTML and JSONL preserve event timing even when a video cannot show multiple edits in one frame. Cuts apply to playback and video only. They are never written back into schema v2.

The backup ZIP has its own layout, independent of the event schema. It contains `recordings/{sessions,files,segments}/` entries when present, `recordings/.gitignore`, `player.html`, `README.txt` and `SHA256SUMS`. The manifest lists the lowercase SHA-256 of every other entry followed by two spaces and its relative path. The hash covers the exact entry bytes, including gzip headers. Restoring verifies the manifest and recreates only the logs and an ignore rule in a new project history. A backup can preserve an interrupted log exactly, including its damaged tail.

Keep the byte fixtures in [compatibility](src/test/resources/compatibility/) unchanged when extending this format. See [Contributing](CONTRIBUTING.md) for the upgrade test.

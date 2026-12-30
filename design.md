# How Code Replay works

The IntelliJ plugin writes a local event log. The browser rebuilds the document from that log and paints the visible lines. The two sides share a [versioned file format](RECORDING_FORMAT.md). The IDE can record without opening a browser, and a saved replay can run without the IDE.

## Capture

[EditorRecordingManager](src/main/kotlin/recorder/EditorRecordingManager.kt) owns one session per project. **Start Recording** asks for a capture mode unless the user has remembered it for this location in the IDE's application settings. A project file cannot enable recording. The session disposable owns listeners. Stop, project close and plugin unload end capture.

[RecordingSession](src/main/kotlin/recorder/RecordingSession.kt) uses two scopes.

- Document changes are filtered by local project root, relative path, symlink status, file type and size. This includes changes by a refactoring in a background file. The document listener can run outside the UI thread, where it omits Swing and editor-only state.
- Caret, selection, scrolling and optional key events come from eligible file editors. Key events require the selected editor's exact focused component. Shortcuts delivered via the IDE action system pass the same check. Focus loss clears key timing. A toolbar command can supply an action ID without supplying a key.

The first visit captures an immutable baseline. Subsequent edits copy only the changed fragments and bounded context. A document stamp mismatch triggers a fresh baseline. A weak cache keeps UTF-8 size and NUL counts even for rejected buffers. Normal edits update those counts from their deltas. The size limit is 5 MiB. Multi-caret positions are coalesced and capped at 64 details. Scroll samples are deduplicated and throttled to about one per 35 ms with a trailing sample.

## Durability and space

[RecordingStore](src/main/kotlin/recorder/RecordingStore.kt) assigns a sequence number and monotonic time on the producer side. A single worker handles serialization, gzip, disk writes, preview generation and backup. A project file lock prevents competing writers. The first pending event schedules a write after one second. A batch of 256 events or about 512 Ki UTF-16 units schedules an earlier one. There is no periodic flush while idle.

The project session uses a unique file created with exclusive creation. Each batch appends complete gzip members and forces the project stream to disk before updating any file copies. A queue over 8,192 events or 32 Mi units of estimated text and caret data stops capture with a warning. A full disk or missing permission also stops the writer. A crash can lose queued events or leave an incomplete final member. A slow or blocked disk can increase the window beyond a second.

Per-file copies normally reuse the compressed batch. A failed copy reports a warning while the project stream continues. Before appending to an older copy, [HistoryTail](src/main/kotlin/recorder/HistoryTail.kt) checks a bounded suffix for a complete gzip member with a valid CRC and a v2 end marker. On uncertainty, new events go to a separate segment. This is a tail check. Full decoding and edit validation belong to the reader.

After at least 16 batches, [SessionCompression](src/main/kotlin/recorder/SessionCompression.kt) may regroup the just-closed project log into members of roughly 128 KiB ending at line breaks. It skips inputs above 128 MiB compressed or decoded. The original decoded stream and the candidate must match the writer's SHA-256. Replacement requires at least 10% savings, an unchanged source and an atomic move. Failure leaves the previous file available. The process never repacks earlier sessions.

Backups preserve the exact log bytes. Restore verifies a staged copy, rejects unsafe names and existing histories, and never installs a player or script from an archive. HTML previews can be regenerated.

## Offline player

[build.mjs](player/build.mjs) bundles the scripts, worker, font, notices and style into one file. [ReplayPage](src/main/kotlin/recorder/ReplayPage.kt) inserts base64 only. Browser exports start from a fixed template so page modifications by extensions stay out of saved HTML. Recording text goes into text nodes and the canvas. Network connections are disabled by the page's content security policy.

[logs.mjs](player/logs.mjs) and [gzip.mjs](player/gzip.mjs) read UTF-8 across chunk and gzip boundaries. Decode checks precede JSON parsing. Small gzip members are buffered up to 8 MiB. Larger members are checked first and streamed on a second pass. On damage, the user can explicitly accept the verified prefix. Input files remain untouched.

For inputs of at least 256 KiB a local worker builds a compact event index and statistics. It transfers the original buffers back for subsequent export. The player builds checkpoints in short, cancellable steps. It orders by session and sequence, merges overlaps, and uses the monotonic clock within a session. [text.mjs](player/text.mjs) stores document versions as persistent AVL ropes with UTF-16 lengths and line-break counts. [Replay](player/model.mjs) shares unchanged subtrees across checkpoints every 384 events. Seeking starts from the nearest checkpoint or the current cursor. Only visible lines need painting.

[CutList](player/clips.mjs) stores ranges on the original timeline. Each date and the combined view have a separate undo stack. Playback and video use the same ordered ranges, mapped to the chosen pause policy. The encoder reserves at least one frame per included clip. A draft can be previewed before committing. HTML and data exports always use the full loaded input.

WebCodecs feeds MP4 or WebM muxers. Encoded pages go to browser Blobs. A compatible MediaRecorder can capture the canvas in real time if exact encoding is unavailable. The player reports approximate duration in this case. [dataset.mjs](player/dataset.mjs) streams rows in replay order and stages displaced rows in Blob pages. Statistics are computed at load time.

| Limit | Scope |
| --- | --- |
| 96 MiB | Compressed or plain data embedded in a generated HTML replay |
| 256 MiB | Combined selected input files |
| 768 MiB or 1.5 million events | Decoded playback input |
| 250 MiB warning, 512 MiB limit | Encoded video |
| 1 GiB | JSON Lines download |

These limits guard individual operations. Peak process memory depends on the loaded code, checkpoints, browser and encoder. For large projects open only the necessary sessions. The optional [analysis tools](tools/) run separately and are never executed by the plugin.

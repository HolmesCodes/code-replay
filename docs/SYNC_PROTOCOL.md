# Cross-IDE Session Sync Protocol (v1)

Code Replay supports synchronized recording sessions across **JetBrains CLion** (`editor: "jetbrains"`) and **Visual Studio Code** (`editor: "vscode"`) when both IDEs have the same project directory open on the same machine.

## Security & Trust Boundary

- **Never inside the project repository.** A cloned repository must never be able to opt a user into recording.
- Sync coordination files live strictly in a user-private directory outside the project:
  - If environment variable `CODE_REPLAY_SYNC_DIR` is set and non-blank, use that directory (for automated tests).
  - Otherwise use `<userHome>/.code-replay/sync`.
  - Directory permissions on POSIX: `0700` (`rwx------`). File permissions on POSIX: `0600` (`rw-------`). Never follow symlinks when creating or writing.
- Each IDE stores its own consent and `syncSessions` preference locally in application-level settings (`PropertiesComponent` in CLion, `ExtensionContext.globalState` in VS Code).
- **Auto-join rule:** When IDE A starts a session, IDE B automatically joins **only** if IDE B has both:
  1. `syncSessions == true` for this project, AND
  2. a previously remembered capture mode (`consent.current() != null`) for this project.
  Otherwise IDE B shows a status bar indicator and a non-blocking prompt allowing the user to manually join or enable sync for the project.
- **Stop rule:** Stopping a synced session in either IDE sets `active: false` in `state.json`, which stops all peers recording the same `syncGroupId`.

## Canonical Project Key

Both Kotlin and Node.js MUST derive the exact same `<projectHash>` for the same project directory:

1. Resolve real path:
   - Kotlin: `try { root.toRealPath() } catch (_: Exception) { root.toAbsolutePath().normalize() }`
   - Node.js: `try { fs.realpathSync.native(root) } catch { path.resolve(root) }`
2. Convert path separators `\` → `/`.
3. Strip trailing `/` characters, unless the path is `"/"` or a Windows drive root `"X:/"` (length 3 matching `^[A-Za-z]:/$`).
4. On Windows (`os.name` starts with `"Windows"` / `process.platform === "win32"`), lowercase with root locale. On macOS/Linux, preserve canonical case from `realpath`.
5. Compute lowercase hex `SHA-256` of UTF-8 bytes of the normalized string.

Project sync directory: `<syncDir>/<projectHash>/`

## Files

### `<syncDir>/<projectHash>/state.json`

Written atomically via temp file in the same directory + atomic rename (`ATOMIC_MOVE, REPLACE_EXISTING` / `fs.renameSync`).

```json
{
  "version": 1,
  "projectPath": "/canonical/path/to/project",
  "syncGroupId": "550e8400-e29b-41d4-a716-446655440000",
  "active": true,
  "mode": "edits",
  "fileCopies": true,
  "excludedPaths": ["src/secrets.txt"],
  "updatedBy": "jetbrains-12345-a1b2c3d4",
  "updatedByEditor": "jetbrains",
  "updatedByIde": "CLion",
  "startedAt": "2027-01-02T12:30:00.000Z",
  "updatedAt": "2027-01-02T12:30:00.000Z",
  "revision": 1
}
```

Field definitions:
- `version`: integer `1`
- `projectPath`: normalized project path string (informational)
- `syncGroupId`: UUID string identifying the coordinated recording group (kept identical across all IDEs participating in the same Start→Stop session)
- `active`: boolean (`true` while synced session is active, `false` once stopped)
- `mode`: `"edits"` or `"with_keys"`
- `fileCopies`: boolean (`true` for project + per-file copies, `false` for compact project-only)
- `excludedPaths`: sorted list of lowercase portable relative paths (`"dir/file.ext"`)
- `updatedBy`: unique `<editor>-<pid>-<8hex>` instance ID of the writer
- `updatedByEditor`: `"jetbrains"` or `"vscode"`
- `updatedByIde`: human-readable IDE name (e.g. `"CLion"`, `"Visual Studio Code"`)
- `startedAt`: ISO 8601 UTC timestamp when `syncGroupId` started
- `updatedAt`: ISO 8601 UTC timestamp of this revision
- `revision`: positive monotonically increasing integer (`previous.revision + 1`)

### `<syncDir>/<projectHash>/peers/<instanceId>.json`

Each running IDE instance writes its own heartbeat file atomically every 3 seconds while recording (and removes it cleanly on stop/dispose).

```json
{
  "version": 1,
  "instanceId": "vscode-54321-e5f6a7b8",
  "editor": "vscode",
  "ideName": "Visual Studio Code",
  "pid": 54321,
  "recording": true,
  "syncGroupId": "550e8400-e29b-41d4-a716-446655440000",
  "sessionId": "11111111-2222-4333-8444-555555555555",
  "sessionFile": "session-20270102-123000-11111111-2222-4333-8444-555555555555.recording.jsonl.gz",
  "updatedAtMs": 1798893000123
}
```

Peer liveness rules:
- A peer is **live** iff `nowMs - updatedAtMs <= 15000` (15 seconds) AND its OS process `pid` is alive:
  - Kotlin (Java 21): `ProcessHandle.of(pid).map { it.isAlive }.orElse(false)`
  - Node.js: `try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }`
- Stale or dead peer files are ignored and may be unlinked opportunistically.

## Concurrent Multi-IDE Storage Coordination

1. **Session logs (`sessions/`)**: Each IDE always generates its own unique `sessionId` (UUID) and opens `sessions/session-YYYYMMDD-HHMMSS-<sessionId>[-compact].recording.jsonl.gz` with exclusive creation (`CREATE_NEW` / `wx`). Both IDEs include `"syncGroupId": "<uuid>"` in their `sessionMeta` event (schemaVersion 2).
2. **Per-file mirrors (`files/` vs `segments/`)**:
   - When recording **alone** (no other live recording peer), an IDE appends to `files/<relativePath>.recording.jsonl.gz` after bounded `HistoryTail` verification (falling back to `segments/<relativePath>/<sessionFileName>` if unverifiable).
   - When recording **concurrently** with a live peer in the same `syncGroupId`, an IDE writes per-file copies exclusively to `segments/<relativePath>/<sessionFileName>` (`CREATE_NEW` / `wx`). Because `fileHistory(relative)` reads `files/<relativePath>` plus all `segments/<relativePath>/session-*.recording.jsonl.gz`, per-file replays seamlessly include both IDEs with zero write contention.
3. **Conflicting non-synced writers**: If a live peer is recording a *different* `syncGroupId`, starting a standalone recording fails with `RecordingBusy`.
4. **Backup safety**: `RecordingBackup` in both CLion and VS Code refuses to run if any live peer has `recording == true` (in addition to CLion's `.writer.lock` check).
5. **Combined Session Replay**: `Open Replay Player (Session)` inspects line 1 (`sessionMeta`) of the latest session file; if it contains a `syncGroupId`, all session files in `.code-recordings/sessions/` sharing that `syncGroupId` are embedded together into `player/session.replay.html`.

## Player & Tools Interleaving Semantics

- Sessions with the **same non-empty `syncGroupId`** are merged chronologically into one playback stream in `player/logs.mjs`, `player/model.mjs`, `player/dataset.mjs`, and `tools/recording.py`, preserving exact `(sessionId, seq)` ordering and monotonic timing within each IDE stream.
- Inside a `syncGroupId`, document text is tracked per `(sessionId, relativePath)` so disk/VFS reloads when the same file is saved in the other IDE apply cleanly against each IDE's own buffer without causing delta mismatches.
- Sessions without `syncGroupId` (or with different `syncGroupId`s) preserve 100% existing v2 ordering and isolation behavior.

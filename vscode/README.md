# Code Replay for Visual Studio Code

Record local coding sessions in VS Code and replay edits, cursor movement, selections, scrolling, and optional keystrokes offline — 100% format-compatible and live-synced with **JetBrains CLion Code Replay**.

---

## English

### Features

- **Format v2 compatible with CLion**: writes compressed JSON Lines (`.recording.jsonl.gz`) under `.code-recordings/` with LF-normalized UTF-16 coordinates and automatic `.gitignore`.
- **Offline Replay Player**: generates self-contained `.replay.html` views (Current File, Session, All Sessions, or standalone Offline Player) and opens them directly in your browser.
- **Cross-IDE Session Sync (CLion ↔ VS Code)**: start or stop recording in either IDE and have both record into one synchronized timeline (`syncGroupId`) with zero write contention.
- **Verified Backups & Restore**: create and restore SHA-256 verified ZIP backups interoperable with CLion and `tools/backup.py`.
- **Bilingual UI**: automatically adapts to English and Russian (`vscode.env.language`).

### Commands

Open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`) or click the **Code Replay** status bar indicator:

| Command | Description |
| --- | --- |
| `Code Replay: Start Recording` | Start a local recording (or join an active CLion session) |
| `Code Replay: Stop Recording` | Flush pending events and stop recording |
| `Code Replay: Open Replay Player (Current File)` | Replay the active file's history |
| `Code Replay: Open Replay Player (Session)` | Replay the latest session (bundles synced CLion + VS Code logs) |
| `Code Replay: Open Replay Player (All Sessions)` | Replay all recorded sessions in the project |
| `Code Replay: Open Offline Player` | Open the blank offline player to drop log files into |
| `Code Replay: Open Recordings Folder` | Reveal `.code-recordings/` in your file manager |
| `Code Replay: Back Up Recordings…` | Create a SHA-256 verified private backup ZIP |
| `Code Replay: Restore Recordings…` | Restore a verified backup ZIP into a project without an existing history |
| `Code Replay: Recording Options…` | Configure capture mode, compact mode, CLion sync, and excluded files |
| `Code Replay: Exclude Current File` | Toggle exclusion for the active project file |
| `Code Replay: Show Menu` | Quick access menu (bound to the status bar item) |
| `Code Replay: Sync Status` | Show Cross-IDE Sync status and live peers |

### Privacy & Security

- **Manual opt-in, stored locally**: consent, capture mode, sync preference, and excluded paths live strictly in VS Code's application-level `globalState` (keyed by canonical project hash). Nothing is ever written to `.vscode/settings.json` or committed to the repository, and a cloned repository can never opt you into recording.
- **Automatic exclusions**: `.git/`, `node_modules/`, `.code-recordings/`, `.env*`, private keys (`.pem`, `.key`, `id_rsa`, etc.), files matching `*secret*` / `*password*` / `*credential*`, symlinks, binary files, and files over 5 MiB are skipped automatically.
- **Optional keystroke capture**: disabled by default (`Edits and editor state`). When `Also record keys and timing` is enabled, key events are captured only while the VS Code window is focused on an eligible, non-excluded project file.
- **Offline only**: logs are stored unencrypted under `.code-recordings/` and never uploaded. Exclude sensitive files before recording and review exports before sharing.

### CLion ↔ VS Code Sync

When both CLion and VS Code have the same local project folder open:

1. Coordination metadata is stored privately outside the project in `~/.code-replay/sync/<projectHash>/` (`0700` dir / `0600` files; override with `CODE_REPLAY_SYNC_DIR` for testing).
2. **Auto-join**: when CLion starts a session, VS Code automatically joins if **Sync sessions with CLion** is enabled and you have a saved capture mode for this project. Otherwise, the status bar displays `CLion REC` and offers **Join Session** / **Always Sync This Project**.
3. **Status bar indicators**:
   - `Code Replay` — idle
   - `CLion REC` — CLion is recording (click to join)
   - `REC` / `REC + Keys` — recording solo
   - `REC · Synced` / `REC + Keys · Synced` — synced with CLion
   - `REC · Skipped` — active tab is excluded or unsupported (other project files continue recording)
4. **Coordinated stop**: stopping in either IDE stops both IDEs cleanly. Opening **Session** replay combines both IDEs' streams chronologically.

### Build & Test

```bash
node vscode/build.mjs
node --test vscode/test/*.test.mjs
```

---

## Русский

### Возможности

- **Полная совместимость с CLion (формат v2)**: пишет сжатые журналы JSON Lines (`.recording.jsonl.gz`) в `.code-recordings/` с LF-координатами UTF-16 и автоматическим `.gitignore`.
- **Автономный плеер**: создаёт самодостаточные HTML-страницы `.replay.html` (текущий файл, сессия, все сессии или пустой плеер) и открывает их в браузере.
- **Синхронизация сессий CLion ↔ VS Code**: запускайте и останавливайте запись в любой из IDE — обе запишут правки в общую синхронизированную сессию (`syncGroupId`) без конфликтов записи.
- **Резервное копирование и восстановление**: ZIP-архивы с проверкой SHA-256, совместимые с CLion и `tools/backup.py`.

### Приватность и безопасность

- **Локальное согласие**: режим записи, настройки синхронизации и список исключённых файлов хранятся только в локальном `globalState` VS Code. Настройки проекта в репозитории никогда не могут включить запись.
- **Автоматические исключения**: `.git/`, `node_modules/`, `.code-recordings/`, `.env*`, ключи (`.pem`, `.key`, `id_rsa`), файлы с `secret` / `password` / `credential` в имени, символические ссылки, бинарные файлы и файлы больше 5 МБ пропускаются автоматически.
- **Запись клавиш по желанию**: по умолчанию записываются только правки и состояние редактора. При включении записи клавиш ввод фиксируется только когда окно VS Code в фокусе на разрешённом файле проекта.
- **Полностью офлайн**: записи хранятся локально в `.code-recordings/` (без шифрования) и никуда не отправляются.

### Синхронизация с CLion

Если один и тот же проект открыт одновременно в CLion и VS Code:

1. Состояние синхронизации хранится вне репозитория — в `~/.code-replay/sync/<projectHash>/` с правами `0700`/`0600`.
2. Если включена опция **Синхронизировать сессии с CLion** и для проекта сохранён режим записи, VS Code автоматически присоединяется к сессии CLion. Иначе в строке состояния появляется индикатор `CLion REC` с кнопками **Присоединиться** и **Всегда синхронизировать**.
3. Остановка записи в любой из IDE останавливает обе. Команда **Открыть плеер (сессия)** объединяет журналы CLion и VS Code в единую хронологию.

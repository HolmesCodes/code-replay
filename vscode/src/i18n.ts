export interface Messages {
  readonly appName: string;
  readonly recordProjectTitle: string;
  readonly recordingOptionsTitle: string;
  readonly privacyNotice: string;
  readonly modeEditsLabel: string;
  readonly modeEditsDetail: string;
  readonly modeKeysLabel: string;
  readonly modeKeysDetail: string;
  readonly modeEditsShort: string;
  readonly modeKeysShort: string;
  readonly startRecordingAction: string;
  readonly saveOptionsAction: string;
  readonly rememberChoiceLabel: string;
  readonly rememberChoiceOn: string;
  readonly rememberChoiceOff: string;
  readonly fileCopiesLabel: string;
  readonly fileCopiesFull: string;
  readonly fileCopiesCompact: string;
  readonly syncSessionsLabel: string;
  readonly syncSessionsOn: string;
  readonly syncSessionsOff: string;
  readonly manageExcludedLabel: (count: number) => string;
  readonly manageExcludedDetail: string;
  readonly excludedFilesTitle: string;
  readonly excludedFilesPlaceholder: string;
  readonly noExcludedFiles: string;
  readonly enabled: string;
  readonly disabled: string;
  readonly selected: string;
  readonly statusIdleTooltip: string;
  readonly statusRemoteTooltip: (ide: string) => string;
  readonly tooltipRecEdits: string;
  readonly tooltipRecKeys: string;
  readonly tooltipRecSkipped: string;
  readonly tooltipRecSynced: (ide: string, withKeys: boolean) => string;
  readonly menuPlaceholder: string;
  readonly menuStart: string;
  readonly menuStop: string;
  readonly menuJoinPeer: (ide: string) => string;
  readonly menuOpenFile: string;
  readonly menuOpenSession: string;
  readonly menuOpenHistory: string;
  readonly menuOpenPlayer: string;
  readonly menuOpenFolder: string;
  readonly menuBackUp: string;
  readonly menuRestore: string;
  readonly menuOptions: string;
  readonly menuExcludeFile: string;
  readonly menuIncludeFile: string;
  readonly menuSyncStatus: string;
  readonly noWorkspace: string;
  readonly selectEligibleFile: string;
  readonly stopBeforeAction: string;
  readonly transferInProgress: string;
  readonly savingStopped: string;
  readonly startFailed: string;
  readonly openFailed: string;
  readonly openFolderFallback: string;
  readonly backupSaveTitle: string;
  readonly backupSaveLabel: string;
  readonly backupSuccess: (count: number) => string;
  readonly backupFailed: string;
  readonly restoreOpenTitle: string;
  readonly restoreOpenLabel: string;
  readonly restoreSuccess: (count: number) => string;
  readonly restoreFailed: string;
  readonly remoteStarted: (ide: string) => string;
  readonly joinSessionBtn: string;
  readonly alwaysSyncBtn: string;
  readonly joinPeerPrompt: (ide: string) => string;
  readonly syncedAutoStarted: (ide: string) => string;
  readonly syncedAutoStopped: (ide: string) => string;
  readonly fileExcluded: (rel: string) => string;
  readonly fileIncluded: (rel: string) => string;
  readonly syncStatusTitle: string;
  readonly syncStatusEnabled: string;
  readonly syncStatusDisabled: string;
  readonly syncStatusNoPeers: string;
  readonly syncStatusPeers: (names: string) => string;
  readonly syncStatusGroup: (groupId: string) => string;
  readonly syncStatusIdle: string;
  readonly syncStatusRecordingSolo: string;
  readonly syncStatusRecordingSynced: (ide: string) => string;
  readonly syncStatusRemoteRecording: (ide: string) => string;
  readonly syncBusyConflict: string;
}

const EN: Messages = {
  appName: 'Code Replay',
  recordProjectTitle: 'Record This Project',
  recordingOptionsTitle: 'Recording Options',
  privacyNotice:
    'Saves code, deletions, selections, cursor, scrolling and commands in .code-recordings. Passwords in source files are saved in both modes. Nothing is uploaded.',
  modeEditsLabel: 'Edits and editor state',
  modeEditsDetail:
    'Recommended. Records code changes, cursor, selections, scrolling and commands without keystrokes.',
  modeKeysLabel: 'Also record keys and timing',
  modeKeysDetail:
    'Only in the focused project editor. Captures typed keys and inter-key intervals.',
  modeEditsShort: 'Edits only',
  modeKeysShort: 'Edits + Keys',
  startRecordingAction: 'Start Recording',
  saveOptionsAction: 'Save Options',
  rememberChoiceLabel: 'Remember this choice for this project',
  rememberChoiceOn: 'Saved locally for this project (never in workspace files)',
  rememberChoiceOff: 'Ask every time before recording',
  fileCopiesLabel: 'Keep only the project log (compact)',
  fileCopiesFull: 'Project log + per-file copies (faster single-file replay)',
  fileCopiesCompact: 'Uses less disk space. Opening a single file may take longer.',
  syncSessionsLabel: 'Sync sessions with CLion',
  syncSessionsOn: 'Auto-join and coordinate start/stop with JetBrains CLion for this project',
  syncSessionsOff: 'Record independently without auto-joining CLion',
  manageExcludedLabel: (count) => `Excluded files (${count})`,
  manageExcludedDetail:
    'Uncheck files to re-enable recording, or use Exclude Current File before recording.',
  excludedFilesTitle: 'Excluded Files',
  excludedFilesPlaceholder: 'Uncheck files to include them in future recordings',
  noExcludedFiles: 'No excluded files for this project.',
  enabled: 'On',
  disabled: 'Off',
  selected: 'Selected',
  statusIdleTooltip: 'Code Replay — Click to open menu',
  statusRemoteTooltip: (ide) => `${ide} is recording this project. Click to join session or open menu.`,
  tooltipRecEdits: 'Recording edits without keystrokes in this project',
  tooltipRecKeys: 'Recording edits and keys in this project',
  tooltipRecSkipped:
    'This tab is excluded or unsupported. Recording continues for other project files.',
  tooltipRecSynced: (ide, withKeys) =>
    `Synced recording (${withKeys ? 'edits + keys' : 'edits'}) with ${ide}`,
  menuPlaceholder: 'Code Replay actions for this project',
  menuStart: 'Start Recording',
  menuStop: 'Stop Recording',
  menuJoinPeer: (ide) => `Join ${ide} Recording Session`,
  menuOpenFile: 'Open Replay Player (Current File)',
  menuOpenSession: 'Open Replay Player (Session)',
  menuOpenHistory: 'Open Replay Player (All Sessions)',
  menuOpenPlayer: 'Open Offline Player',
  menuOpenFolder: 'Open Recordings Folder',
  menuBackUp: 'Back Up Recordings…',
  menuRestore: 'Restore Recordings…',
  menuOptions: 'Recording Options…',
  menuExcludeFile: 'Exclude Current File',
  menuIncludeFile: 'Include Current File',
  menuSyncStatus: 'Cross-IDE Sync Status',
  noWorkspace: 'Open a local workspace folder to use Code Replay.',
  selectEligibleFile: 'Select an eligible text file in this project.',
  stopBeforeAction: 'Stop recording before changing options, exclusions, or running backup/restore.',
  transferInProgress: 'A backup or restore is already in progress.',
  savingStopped:
    'Saving stopped. Check disk space and permissions. Earlier sessions are still in the recordings folder.',
  startFailed: 'Could not start recording.',
  openFailed: 'Could not open the recording. Check the project folder.',
  openFolderFallback: 'Open .code-recordings in the project folder to view your recordings.',
  backupSaveTitle: 'Back Up Recordings',
  backupSaveLabel: 'Save Backup ZIP',
  backupSuccess: (count) => `Backup saved and verified. Copied ${count} recording files.`,
  backupFailed: 'Backup failed. Original recordings are unchanged. Check disk space and permissions.',
  restoreOpenTitle: 'Restore Code Replay Backup',
  restoreOpenLabel: 'Restore Backup ZIP',
  restoreSuccess: (count) =>
    `Restored ${count} recording files. Choose Open Replay Player (All Sessions) to view them.`,
  restoreFailed: 'Restore failed. Check the backup ZIP, free space and permissions.',
  remoteStarted: (ide) => `${ide} started recording this project. Join the synced session?`,
  joinSessionBtn: 'Join Session',
  alwaysSyncBtn: 'Always Sync This Project',
  joinPeerPrompt: (ide) => `${ide} is already recording this project. Join its synced session?`,
  syncedAutoStarted: (ide) => `Joined synced Code Replay session with ${ide}.`,
  syncedAutoStopped: (ide) => `Stopped synced Code Replay session (${ide} stopped recording).`,
  fileExcluded: (rel) => `Excluded "${rel}" from future recordings.`,
  fileIncluded: (rel) => `Included "${rel}" in future recordings again.`,
  syncStatusTitle: 'Code Replay Sync',
  syncStatusEnabled: 'Sync with CLion: On',
  syncStatusDisabled: 'Sync with CLion: Off',
  syncStatusNoPeers: 'Live peers: none',
  syncStatusPeers: (names) => `Live peers: ${names}`,
  syncStatusGroup: (groupId) => `Sync group: ${groupId}`,
  syncStatusIdle: 'State: Idle',
  syncStatusRecordingSolo: 'State: Recording (solo)',
  syncStatusRecordingSynced: (ide) => `State: Recording (synced with ${ide})`,
  syncStatusRemoteRecording: (ide) => `State: ${ide} is recording`,
  syncBusyConflict: 'Another IDE is already recording this project.',
};

const RU: Messages = {
  appName: 'Code Replay',
  recordProjectTitle: 'Запись проекта',
  recordingOptionsTitle: 'Настройки записи',
  privacyNotice:
    'В .code-recordings сохраняются код, удаления, выделения, курсор, прокрутка и команды. Пароли в коде попадут в запись в обоих режимах. Данные никуда не отправляются.',
  modeEditsLabel: 'Правки и состояние редактора',
  modeEditsDetail:
    'Рекомендуется. Записывает правки кода, курсор, выделения, прокрутку и команды без клавиш.',
  modeKeysLabel: 'Также записывать клавиши и интервалы',
  modeKeysDetail:
    'Только в активном редакторе проекта. Записывает нажатые клавиши и интервалы между ними.',
  modeEditsShort: 'Только правки',
  modeKeysShort: 'Правки + клавиши',
  startRecordingAction: 'Начать запись',
  saveOptionsAction: 'Сохранить настройки',
  rememberChoiceLabel: 'Запомнить выбор для этого проекта',
  rememberChoiceOn: 'Сохраняется локально в VS Code (не в файлах проекта)',
  rememberChoiceOff: 'Спрашивать каждый раз перед записью',
  fileCopiesLabel: 'Хранить только журнал проекта (компактно)',
  fileCopiesFull: 'Журнал проекта + копии по файлам (быстрее просмотр одного файла)',
  fileCopiesCompact: 'Занимает меньше места. Просмотр одного файла может открываться дольше.',
  syncSessionsLabel: 'Синхронизировать сессии с CLion',
  syncSessionsOn: 'Автоматически синхронизировать старт и стоп с JetBrains CLion для этого проекта',
  syncSessionsOff: 'Записывать независимо, без автоприсоединения к CLion',
  manageExcludedLabel: (count) => `Исключённые файлы (${count})`,
  manageExcludedDetail:
    'Снимите отметку, чтобы вернуть файл в запись, или используйте «Исключить текущий файл» до записи.',
  excludedFilesTitle: 'Исключённые файлы',
  excludedFilesPlaceholder: 'Снимите отметку с файлов, чтобы снова записывать их',
  noExcludedFiles: 'Для этого проекта нет исключённых файлов.',
  enabled: 'Вкл',
  disabled: 'Выкл',
  selected: 'Выбрано',
  statusIdleTooltip: 'Code Replay — Нажмите, чтобы открыть меню',
  statusRemoteTooltip: (ide) =>
    `${ide} записывает этот проект. Нажмите, чтобы присоединиться или открыть меню.`,
  tooltipRecEdits: 'Идёт запись правок без клавиш в этом проекте',
  tooltipRecKeys: 'Идёт запись правок и клавиш в этом проекте',
  tooltipRecSkipped:
    'Эта вкладка исключена или не поддерживается. Запись других файлов проекта продолжается.',
  tooltipRecSynced: (ide, withKeys) =>
    `Синхронная запись (${withKeys ? 'правки + клавиши' : 'правки'}) с ${ide}`,
  menuPlaceholder: 'Действия Code Replay для этого проекта',
  menuStart: 'Начать запись',
  menuStop: 'Остановить запись',
  menuJoinPeer: (ide) => `Присоединиться к сессии ${ide}`,
  menuOpenFile: 'Открыть плеер (текущий файл)',
  menuOpenSession: 'Открыть плеер (сессия)',
  menuOpenHistory: 'Открыть плеер (все сессии)',
  menuOpenPlayer: 'Открыть автономный плеер',
  menuOpenFolder: 'Открыть папку записей',
  menuBackUp: 'Создать резервную копию…',
  menuRestore: 'Восстановить из копии…',
  menuOptions: 'Настройки записи…',
  menuExcludeFile: 'Исключить текущий файл',
  menuIncludeFile: 'Включить текущий файл обратно',
  menuSyncStatus: 'Статус синхронизации IDE',
  noWorkspace: 'Откройте локальную папку проекта для использования Code Replay.',
  selectEligibleFile: 'Выберите поддерживаемый текстовый файл в этом проекте.',
  stopBeforeAction:
    'Остановите запись перед изменением настроек, исключений или резервным копированием.',
  transferInProgress: 'Резервное копирование или восстановление уже выполняется.',
  savingStopped:
    'Запись остановлена. Проверьте место на диске и права доступа. Предыдущие сессии сохранены в папке записей.',
  startFailed: 'Не удалось начать запись.',
  openFailed: 'Не удалось открыть запись. Проверьте папку проекта.',
  openFolderFallback: 'Откройте папку .code-recordings в корне проекта для просмотра записей.',
  backupSaveTitle: 'Резервная копия записей',
  backupSaveLabel: 'Сохранить ZIP-архив',
  backupSuccess: (count) => `Резервная копия сохранена и проверена. Скопировано файлов: ${count}.`,
  backupFailed: 'Не удалось создать резервную копию. Исходные записи не изменены.',
  restoreOpenTitle: 'Восстановить резервную копию Code Replay',
  restoreOpenLabel: 'Восстановить ZIP-архив',
  restoreSuccess: (count) =>
    `Восстановлено файлов: ${count}. Выберите «Открыть плеер (все сессии)» для просмотра.`,
  restoreFailed: 'Не удалось восстановить копию. Проверьте ZIP-архив, место на диске и права.',
  remoteStarted: (ide) => `${ide} начал запись этого проекта. Присоединиться к синхронной сессии?`,
  joinSessionBtn: 'Присоединиться',
  alwaysSyncBtn: 'Всегда синхронизировать',
  joinPeerPrompt: (ide) => `${ide} уже записывает этот проект. Присоединиться к его сессии?`,
  syncedAutoStarted: (ide) => `Подключено к синхронной сессии Code Replay с ${ide}.`,
  syncedAutoStopped: (ide) => `Синхронная сессия Code Replay остановлена (${ide} завершил запись).`,
  fileExcluded: (rel) => `Файл «${rel}» исключён из будущих записей.`,
  fileIncluded: (rel) => `Файл «${rel}» снова включён в будущие записи.`,
  syncStatusTitle: 'Синхронизация Code Replay',
  syncStatusEnabled: 'Синхронизация с CLion: Вкл',
  syncStatusDisabled: 'Синхронизация с CLion: Выкл',
  syncStatusNoPeers: 'Активные IDE: нет',
  syncStatusPeers: (names) => `Активные IDE: ${names}`,
  syncStatusGroup: (groupId) => `Группа синхронизации: ${groupId}`,
  syncStatusIdle: 'Статус: ожидание',
  syncStatusRecordingSolo: 'Статус: запись (автономно)',
  syncStatusRecordingSynced: (ide) => `Статус: запись (синхронно с ${ide})`,
  syncStatusRemoteRecording: (ide) => `Статус: ${ide} ведёт запись`,
  syncBusyConflict: 'Другая IDE уже записывает этот проект.',
};

export function isRussian(language?: string | null): boolean {
  return typeof language === 'string' && language.toLowerCase().startsWith('ru');
}

export function getMessages(language?: string | null): Messages {
  return isRussian(language) ? RU : EN;
}

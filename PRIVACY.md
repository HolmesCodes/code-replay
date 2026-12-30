# Code Replay privacy notice

Version 2.3.0 · [HolmesCodes](https://github.com/HolmesCodes) · [Русский](#конфиденциальность)

## Recording controls

Recording starts when you choose **Tools → Code Replay → Start Recording** in a local project. The default is **Edits and editor state**. You can opt into **Also record keys and timing**. Cancel starts no session. The dialog appears at each start unless you remember your choice. Earlier versions may have saved a choice already.

**Stop Recording** ends capture and detaches the listeners. Closing the project also stops capture. Opening a project, restarting the IDE or updating the plugin does not start a session.

While stopped, use **Recording Options…** to review the saved choice, clear **Remember this choice for this project**, change storage mode or remove exclusions. **Exclude Current File** toggles the selected relative path for future recordings. These preferences belong to the IDE's local application settings, keyed by project location. They are separate from recording backups. Check exclusions after moving the project or renaming files.

## Recorded data

| Mode | Data written locally |
| --- | --- |
| Both | Project name, relative paths, file snapshots, inserted and deleted text, edit context and time, selections, caret and scroll positions, file switches, editor focus, selected action IDs and command names, editor appearance, OS name, IDE and recorder versions, a random session ID and timing. |
| With keys | Presses and matching releases delivered to the focused project editor, including characters, key codes, names, locations, modifiers, repeats, hold times and intervals. These patterns can identify a person's typing style. |

Project document changes can include paste, refactoring, code completion and other edits to eligible files, even in a background tab. Both modes save the text. **Passwords or tokens typed or pasted into source code can appear in the recording, even after deletion.** The [file filters](src/main/kotlin/recorder/RecorderMetadata.kt) skip common secret names, build folders, binaries and oversized files. They cannot recognize secrets inside ordinary code.

There is no system-wide keyboard hook. Password fields, search boxes and terminal input are outside the editor capture. The recorder does not read the clipboard, take screenshots or capture audio. It has no ads, analytics or upload service. The offline player processes logs locally. The IDE, browser, operating system, extensions, sync services and backup tools have their own data practices.

## Storage, retention and deletion

The project folder `.code-recordings/` holds **unencrypted** data.

- `sessions/` holds complete project logs. `files/` and `segments/` hold optional per-file copies, including separate continuations of older histories.
- `player/` contains generated previews with embedded logs. **Open Offline Player** uses a temporary copy of the bundled demo without project data.
- A nested `.gitignore` helps prevent accidental commits. Check what is staged. Files on shared or synced drives can be accessible to others.

There is no automatic expiration. Uninstalling the plugin leaves recordings in the project. To remove the project's history, stop recording, wait for pending writes or backups to finish, close previews and delete `.code-recordings/` from the project. A file can appear in several sessions, copies and previews. Removing a single log or changing a preference does not erase those copies. Remove downloads, archives, backups and synchronized copies separately.

## Before sharing

Video exports contain the visible frames from the chosen clips. A later frame can reveal text entered earlier, along with file names, times and optional keys. **HTML and data exports cover every loaded day, including activity outside the cuts.** Training examples include code context and recent recorded keys. A backup ZIP includes all recording logs in the project. Compression and checksums provide no secrecy. Open HTML only from a trusted source.

Contact [codedetective221b@gmail.com](mailto:codedetective221b@gmail.com) for privacy questions. Please use a synthetic example instead of sending a private recording.

## Конфиденциальность

### Управление записью

Запись начинается только по команде **Tools → Code Replay → Start Recording**. По умолчанию сохраняются правки и состояние редактора. Запись клавиш и интервалов включается отдельно. При отмене сеанс не начинается. Если выбор сохранён, в том числе в старой версии, диалог пропускается. Для запуска по-прежнему нужна команда пользователя.

**Stop Recording** или закрытие проекта останавливает запись. При обновлении и перезапуске IDE запись сама не включается. Пока запись остановлена, в **Recording Options…** можно снять галочку «Запомнить выбор для этого проекта», изменить способ хранения и убрать исключения. **Exclude Current File** исключает текущий путь из будущих записей. Эти настройки хранятся в локальных настройках IDE отдельно от резервной копии. Проверьте исключения после переноса проекта или переименования файлов.

### Какие данные сохраняются

Оба режима сохраняют имя проекта, относительные пути, снимки текста, вставки и удаления с контекстом, выделения, положение курсора и прокрутки, переключения файлов и фокуса, некоторые команды IDE, настройки отображения, название ОС, версии IDE и плагина, случайный идентификатор сеанса и время событий. Возможны правки в фоновых вкладках, например при переименовании символа во всём проекте.

В режиме с клавишами дополнительно сохраняются нажатия и соответствующие отпускания в активном редакторе проекта, включая символы, названия, коды и положение клавиш, модификаторы, повторы, время удержания и интервалы. По ритму набора иногда можно узнать человека.

Плагин не перехватывает клавиатуру на уровне системы, не читает буфер обмена, не записывает ввод в полях пароля, поиске или терминале, экран и звук. **Секрет, вставленный или набранный в исходном коде, попадёт в историю даже после удаления.** Фильтр пропускает распространённые имена конфиденциальных файлов, двоичные и слишком большие файлы, а также каталоги сборки. Он не распознаёт секреты внутри текста.

Плагин и плеер работают локально. Рекламы, удалённой аналитики и отправки записей разработчику или сервисам ИИ нет. Синхронизация, резервное копирование, IDE, ОС и браузер могут обрабатывать файлы по своим правилам.

### Хранение и удаление

Журналы сжаты и **не зашифрованы**. В папке проекта `.code-recordings/` лежат сеансы (`sessions/`), дополнительные истории по файлам (`files/` и `segments/`) и страницы со встроенными данными (`player/`). Вложенный `.gitignore` помогает случайно не отправить их в Git. Проверяйте состав коммита.

Автоматической очистки нет. Удаление плагина оставляет историю на месте. Чтобы удалить всю историю проекта, остановите запись, дождитесь конца сохранения, закройте страницы просмотра и удалите папку `.code-recordings/`. Копии в загрузках, архивах и облаке нужно удалить отдельно.

Видео показывает выбранные кадры. В них могут остаться ранее написанный код, имена файлов, время и клавиши. В HTML и выгрузку данных входят все загруженные дни, в том числе вырезанные интервалы. В примерах для обучения есть контекст кода и последние записанные клавиши. Резервный ZIP содержит журналы всего проекта. Открывайте HTML только из доверенных источников.

По вопросам конфиденциальности пишите на [codedetective221b@gmail.com](mailto:codedetective221b@gmail.com). Для примера используйте вымышленные данные.

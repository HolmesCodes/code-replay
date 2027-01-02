# <picture><source media="(prefers-color-scheme: dark)" srcset="../src/main/resources/META-INF/pluginIcon_dark.svg"><img src="../src/main/resources/META-INF/pluginIcon.svg" width="30" height="30" alt=""></picture> Code Replay для CLion

Посмотри, как ты писал код. Можно вернуться к любой правке, выбрать интересные моменты и сохранить их одним видео.

[![Скачать Code Replay для CLion в формате ZIP](download-ru.svg)](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/code-recorder-2.3.0.zip)

[English](../README.md) · [Попробовать плеер](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/player.html) · [Пример видео на 10 секунд](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/demo.mp4) · [Все версии](https://github.com/HolmesCodes/code-replay/releases)

## Как установить

1. Нажми красную кнопку выше. Скачается [`code-recorder-2.3.0.zip`](https://github.com/HolmesCodes/code-replay/releases/download/v2.3.0/code-recorder-2.3.0.zip). **Не распаковывай его.**
2. В CLion открой **Settings → Plugins**. Нажми **⚙** рядом с поиском и выбери **Install Plugin from Disk…**
3. Выбери скачанный ZIP и нажми **OK**. Если CLion попросит, перезапусти его.

Подойдёт CLion 2025.1 или новее. Больше ничего устанавливать не нужно.

## Как записать и посмотреть

1. Открой проект и выбери **Tools → Code Replay → Start Recording**.
2. Напиши несколько строк. Нажми **REC** внизу окна и выбери **Stop Recording**.
3. Открой **Tools → Code Replay → Open Replay Player (Session)**. Нажми **Пробел** или перетащи ползунок внизу плеера.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="player.png">
  <img src="replay-ru.gif" alt="Воспроизведение 94 правок в main.cpp с движением курсора, подсветкой клавиш и перемоткой">
</picture>

**Как сделать короткое видео.** Нажми **Монтаж**, выдели мышью нужное время и выбери **Оставить**. Можно добавить ещё несколько фрагментов. Нажми **Экспорт видео**. Чтобы уместить день работы в десять секунд, выбери **Только набор → Задать в секундах → 10**.

**Перед отправкой.** Запись включается вручную и хранится на твоём компьютере. Если напечатать пароль прямо в файле с кодом, он останется в истории даже после удаления. Обрезка применяется к видео. В HTML попадает вся открытая история.

## Расширение для VS Code и синхронизация с CLion

В папке [`vscode/`](../vscode/README.md) находится аналогичное расширение **Code Replay для VS Code** с тем же локальным форматом `.code-recordings/` v2, оффлайн-плеером и совместимыми бэкапами.

- **Сборка и установка в VS Code:** выполни `npm ci --ignore-scripts && npm run build` в корне репозитория, затем `node vscode/build.mjs --vsix` и установи `vscode/code-replay-2.3.0.vsix` через **Extensions → … → Install from VSIX…**.
- **Синхронизация сессий между VS Code и CLion:** открой один и тот же проект в обеих IDE. Старт, стоп и исключения файлов синхронизируются через личную папку пользователя (`~/.code-replay/sync/`, вне репозитория), а **Open Replay Player (Session)** открывает объединённую сессию из CLion и VS Code на одной шкале времени. Подробности: [`SYNC_PROTOCOL.md`](SYNC_PROTOCOL.md).

[Подробная инструкция](GUIDE.ru.md) · [Гайд для VS Code](../vscode/README.md) · [Протокол синхронизации](SYNC_PROTOCOL.md) · [Конфиденциальность](../PRIVACY.md#конфиденциальность) · [Сообщить об ошибке](https://github.com/HolmesCodes/code-replay/issues/new?template=bug_report.yml)

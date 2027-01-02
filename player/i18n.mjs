// The shipped template is Russian. Only register its own labels, before any user data is inserted.
const en = {
    'Code Replay · История кода': 'Code Replay · Editing history',
    'Демо': 'Demo',
    'Среда разработки': 'IDE',
    'Открываем запись': 'Opening recording',
    'Монтаж': 'Trim',
    'Монтаж (T)': 'Trim (T)',
    'Начало': 'Start',
    'Конец': 'End',
    'Вырезать': 'Cut out',
    'Отдалить шкалу': 'Zoom out',
    'Показать всю шкалу': 'Fit timeline',
    'Приблизить шкалу': 'Zoom in',
    'Видимая часть шкалы': 'Visible time range',
    'Отменить монтаж': 'Undo trim',
    'Повторить монтаж': 'Redo trim',
    'Посмотреть с начала': 'Preview from start',
    'Просмотр': 'Preview',
    'Частичная запись': 'Partial replay',
    'Нет отметки остановки': 'No end marker',
    'Одна из сессий ещё идёт или завершилась без отметки остановки': 'A session is still recording or ended without a stop marker',
    'Запись повреждена': 'Damaged recording',
    'Плеер может открыть целые блоки до первого повреждения в каждом файле. Исходные файлы останутся без изменений.': 'The player can open complete blocks up to the first error in each file. Original files will stay unchanged.',
    'Чтобы сохранить доступные события отдельно, откройте «Данные» и скачайте JSONL. Он может содержать удалённый код и нажатия клавиш.': 'To save the available events separately, open Data and download JSONL. It may include deleted code and keystrokes.',
    'Открыть доступную часть': 'Open available data',
    'Открыть': 'Open',
    'Открыть одну или несколько записей': 'Open one or more recordings',
    'Открыть запись': 'Open recording',
    'Данные': 'Data',
    'Статистика набора и выгрузка данных': 'Typing statistics and dataset export',
    'Экранная клавиатура (K)': 'On-screen keyboard (K)',
    'Экранная клавиатура': 'On-screen keyboard',
    'Настройки плеера': 'Player settings',
    'Настройки': 'Settings',
    'Экспорт видео': 'Export video',
    'Файлы в записи': 'Recorded files',
    'Вернуться к записи': 'Resume following',
    'Число воспроизведённых правок': 'Replayed edits',
    'Запись редактора': 'Recorded editor',
    'Воспроизведение кода': 'Code playback',
    'К записанной позиции': 'Back to recorded position',
    'Начало фрагмента ([)': 'Mark clip start ([)',
    'Конец фрагмента (])': 'Mark clip end (])',
    'Задать начало фрагмента': 'Mark clip start',
    'Задать конец фрагмента': 'Mark clip end',
    'Сбросить фрагмент': 'Clear clip',
    'Перейти к точному времени': 'Jump to exact time',
    'Перемотка записи': 'Seek recording',
    'День записи': 'Recording date',
    'Предыдущая правка (←)': 'Previous edit (←)',
    'Предыдущая правка': 'Previous edit',
    'Воспроизвести (Пробел)': 'Play (Space)',
    'Воспроизвести': 'Play',
    'Следующая правка (→)': 'Next edit (→)',
    'Следующая правка': 'Next edit',
    'Режим времени': 'Playback mode',
    'Реальное время': 'Real time',
    'Без пауз': 'Shorten pauses',
    'Только набор': 'Typing only',
    'Скорость': 'Speed',
    'На весь экран (F)': 'Full screen (F)',
    'На весь экран': 'Full screen',
    'Перетащите сюда записи .jsonl или .jsonl.gz': 'Drop .jsonl or .jsonl.gz recordings here',
    'Перейти ко времени': 'Jump to time',
    'Закрыть': 'Close',
    'Местное время': 'Local time',
    'Перейти': 'Go',
    'Отмена': 'Cancel',
    'Тема': 'Theme',
    'Полночь': 'Midnight',
    'Графит': 'Graphite',
    'Бумага': 'Paper',
    'Шрифт': 'Font',
    'Размер шрифта': 'Font size',
    'Межстрочный интервал': 'Line spacing',
    'Предел паузы, с': 'Maximum pause (s)',
    'Номера строк': 'Line numbers',
    'Полосы прокрутки': 'Scrollbars',
    'Плавная прокрутка': 'Smooth scrolling',
    'Показывать каретку': 'Show caret',
    'Удерживать каретку в кадре': 'Keep caret in view',
    'Отображение клавиш': 'Key display',
    'Выключено': 'Off',
    'Нажатая клавиша': 'Key badge',
    'Позиция клавиатуры': 'Keyboard position',
    'Снизу под кодом': 'Below the code',
    'Поверх кода (по центру)': 'Overlay at bottom',
    'Поверх кода (справа)': 'Overlay on right',
    'Пробел — старт/пауза, ← / → — по правкам, Shift + ← / → — ±5 с, K — клавиатура, [ и ] — границы фрагмента для экспорта.':
        'Space plays or pauses. Use ← / → to step by edit, Shift + ← / → to skip 5 seconds, K for the keyboard and [ or ] to set clip boundaries.',
    'Открыть демо': 'Load demo',
    'Готово': 'Done',
    'Статистика и данные': 'Statistics and data',
    'Статистика по всем загруженным дням. В выгрузку попадут код, удаления и записанные нажатия, даже за пределами выбранного фрагмента.':
        'Statistics cover all loaded days. Exports can include code, deleted text and recorded keys outside the selected clip.',
    'Скачать данные для обучения (.jsonl)': 'Download training data (.jsonl)',
    'Скачать исходные события (.jsonl)': 'Download raw events (.jsonl)',
    'Что показать': 'Playback mode',
    'Длительность': 'Duration',
    'Задать в секундах': 'Set in seconds',
    'Как в плеере': 'Match player speed',
    'Скорость 1×': 'Original speed (1×)',
    'Секунды': 'Seconds',
    'Пауза в конце, с': 'Hold last frame (s)',
    'Формат': 'Format',
    'Разрешение': 'Resolution',
    'Кадров в секунду': 'Frames per second',
    'Имя файла, часы и полоса времени': 'File name, clock and progress',
    'Клавиши в видео': 'Keys in video',
    'Сохранить видео': 'Save video',
    'Сохранить интерактивный HTML': 'Save interactive HTML',
    'HTML содержит полную историю всех загруженных дней, включая удалённый код и нажатия клавиш. Проверьте содержимое перед отправкой.':
        'The HTML contains all loaded days, including deleted code and recorded keys. Check its contents before sharing.',
    'Скачать HTML с записью': 'Download HTML with recording'
};

export let language = 'ru';
export const tr = (ru, english) => language === 'en' ? english : ru;
const bindings = [];

export function registerTemplate() {
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.parentElement.matches('script,style')) continue;
        const key = node.nodeValue.trim();
        if (Object.hasOwn(en, key)) bindings.push(lang => { node.nodeValue = lang === 'en' ? en[key] : key; });
    }
    for (const element of document.querySelectorAll('[title],[aria-label]')) {
        for (const attr of ['title','aria-label']) {
            const key = element.getAttribute(attr);
            if (Object.hasOwn(en, key)) bindings.push(lang => element.setAttribute(attr, lang === 'en' ? en[key] : key));
        }
    }
}

export function setLanguage(value) {
    language = value === 'en' ? 'en' : 'ru';
    if (typeof document === 'undefined') return;
    document.documentElement.lang = language;
    for (const update of bindings) update(language);
    const button = document.getElementById('locale');
    button.textContent = tr('EN', 'RU');
    button.title = tr('Switch to English', 'Переключить на русский');
    button.setAttribute('aria-label', button.title);
}

export const plural = new Intl.PluralRules('ru');
const ruKinds = { typing:'Набор', paste:'Вставка', replace:'Замена', delete:'Удаление', completion:'Дополнение',
    undo:'Отмена', redo:'Повтор', reformat:'Форматирование', insert:'Блок текста', newline:'Новая строка' };
const enKinds = { typing:'Typing', paste:'Paste', replace:'Replace', delete:'Delete', completion:'Completion',
    undo:'Undo', redo:'Redo', reformat:'Reformat', insert:'Insert', newline:'New line' };
export function kindLabel(key) {
    const labels = language === 'en' ? enKinds : ruKinds;
    return Object.hasOwn(labels, key) ? labels[key] : '';
}

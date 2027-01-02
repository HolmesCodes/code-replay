const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Each row spans 15 keyboard units.
export const KEYBOARD_ROWS = [
    [
        { id: 'Backquote', label: '`', w: 1 },
        { id: 'Digit1', label: '1', w: 1 },
        { id: 'Digit2', label: '2', w: 1 },
        { id: 'Digit3', label: '3', w: 1 },
        { id: 'Digit4', label: '4', w: 1 },
        { id: 'Digit5', label: '5', w: 1 },
        { id: 'Digit6', label: '6', w: 1 },
        { id: 'Digit7', label: '7', w: 1 },
        { id: 'Digit8', label: '8', w: 1 },
        { id: 'Digit9', label: '9', w: 1 },
        { id: 'Digit0', label: '0', w: 1 },
        { id: 'Minus', label: '-', w: 1 },
        { id: 'Equal', label: '=', w: 1 },
        { id: 'Backspace', label: '⌫', w: 1.25, mod: true },
        { id: 'Delete', label: 'Del', w: 0.75, mod: true }
    ],
    [
        { id: 'Tab', label: '⇥', w: 1.5, mod: true },
        { id: 'KeyQ', label: 'q', w: 1 },
        { id: 'KeyW', label: 'w', w: 1 },
        { id: 'KeyE', label: 'e', w: 1 },
        { id: 'KeyR', label: 'r', w: 1 },
        { id: 'KeyT', label: 't', w: 1 },
        { id: 'KeyY', label: 'y', w: 1 },
        { id: 'KeyU', label: 'u', w: 1 },
        { id: 'KeyI', label: 'i', w: 1 },
        { id: 'KeyO', label: 'o', w: 1 },
        { id: 'KeyP', label: 'p', w: 1 },
        { id: 'BracketLeft', label: '[', w: 1 },
        { id: 'BracketRight', label: ']', w: 1 },
        { id: 'Backslash', label: '\\', w: 1.5 }
    ],
    [
        { id: 'CapsLock', label: '⇪', w: 1.75, mod: true },
        { id: 'KeyA', label: 'a', w: 1 },
        { id: 'KeyS', label: 's', w: 1 },
        { id: 'KeyD', label: 'd', w: 1 },
        { id: 'KeyF', label: 'f', w: 1, bump: true },
        { id: 'KeyG', label: 'g', w: 1 },
        { id: 'KeyH', label: 'h', w: 1 },
        { id: 'KeyJ', label: 'j', w: 1, bump: true },
        { id: 'KeyK', label: 'k', w: 1 },
        { id: 'KeyL', label: 'l', w: 1 },
        { id: 'Semicolon', label: ';', w: 1 },
        { id: 'Quote', label: '\'', w: 1 },
        { id: 'Enter', label: '⏎', w: 2.25, mod: true }
    ],
    [
        { id: 'ShiftLeft', label: '⇧', w: 2.25, mod: true },
        { id: 'KeyZ', label: 'z', w: 1 },
        { id: 'KeyX', label: 'x', w: 1 },
        { id: 'KeyC', label: 'c', w: 1 },
        { id: 'KeyV', label: 'v', w: 1 },
        { id: 'KeyB', label: 'b', w: 1 },
        { id: 'KeyN', label: 'n', w: 1 },
        { id: 'KeyM', label: 'm', w: 1 },
        { id: 'Comma', label: ',', w: 1 },
        { id: 'Period', label: '.', w: 1 },
        { id: 'Slash', label: '/', w: 1 },
        { id: 'ShiftRight', label: '⇧', w: 1.75, mod: true },
        { id: 'ArrowUp', label: '↑', w: 1, mod: true }
    ],
    [
        { id: 'ControlLeft', label: '⌃', w: 1.25, mod: true },
        { id: 'AltLeft', label: '⌥', w: 1.25, mod: true },
        { id: 'MetaLeft', label: '⌘', w: 1.5, mod: true },
        { id: 'Space', label: '', w: 5.5, space: true },
        { id: 'MetaRight', label: '⌘', w: 1.25, mod: true },
        { id: 'AltRight', label: '⌥', w: 1.25, mod: true },
        { id: 'ArrowLeft', label: '←', w: 1, mod: true },
        { id: 'ArrowDown', label: '↓', w: 1, mod: true },
        { id: 'ArrowRight', label: '→', w: 1, mod: true }
    ]
];

const LEFT_HAND = new Set([
    'Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5',
    'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT',
    'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG',
    'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB'
]);

const CODE_MAP = {
    8: 'Backspace', 9: 'Tab', 10: 'Enter', 13: 'Enter', 20: 'CapsLock', 32: 'Space',
    37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown',
    44: 'Comma', 45: 'Minus', 46: 'Period', 47: 'Slash',
    59: 'Semicolon', 61: 'Equal',
    91: 'BracketLeft', 92: 'Backslash', 93: 'BracketRight',
    127: 'Delete', 192: 'Backquote', 222: 'Quote',
    // Extended AWT keyCodes on some layouts/OSes
    152: 'Quote', 153: 'Comma', 160: 'Period', 161: 'BracketLeft', 162: 'BracketRight',
    513: 'Semicolon', 517: 'Digit1', 519: 'Digit9', 520: 'Digit3', 521: 'Equal', 522: 'Digit0', 523: 'Minus'
};

const CHAR_PLAIN = {
    '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
    '\\': 'Backslash', ';': 'Semicolon', '\'': 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash',
    ' ': 'Space', '\n': 'Enter', '\r': 'Enter', '\t': 'Tab'
};

const CHAR_SHIFTED = {
    '~': 'Backquote', '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5',
    '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0', '_': 'Minus', '+': 'Equal',
    '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash', ':': 'Semicolon', '"': 'Quote',
    '<': 'Comma', '>': 'Period', '?': 'Slash'
};

// Russian ЙЦУКЕН -> physical QWERTY key positions
const RU_MAP = {
    'ё': 'Backquote', 'й': 'KeyQ', 'ц': 'KeyW', 'у': 'KeyE', 'к': 'KeyR', 'е': 'KeyT',
    'н': 'KeyY', 'г': 'KeyU', 'ш': 'KeyI', 'щ': 'KeyO', 'з': 'KeyP', 'х': 'BracketLeft', 'ъ': 'BracketRight',
    'ф': 'KeyA', 'ы': 'KeyS', 'в': 'KeyD', 'а': 'KeyF', 'п': 'KeyG', 'р': 'KeyH',
    'о': 'KeyJ', 'л': 'KeyK', 'д': 'KeyL', 'ж': 'Semicolon', 'э': 'Quote',
    'я': 'KeyZ', 'ч': 'KeyX', 'с': 'KeyC', 'м': 'KeyV', 'и': 'KeyB', 'т': 'KeyN', 'ь': 'KeyM',
    'б': 'Comma', 'ю': 'Period'
};

// Character-only fallback for ЙЦУКЕН. Prefer physical AWT codes whenever present.
const RU_SHIFTED = { '"':'Digit2', '№':'Digit3', ';':'Digit4', ':':'Digit6', '?':'Digit7', ',':'Slash' };
const NAME_MAP = {
    'space': 'Space', '␣': 'Space',
    'enter': 'Enter', 'return': 'Enter', '⏎': 'Enter', '↵': 'Enter',
    'backspace': 'Backspace', 'delete': 'Delete', 'del': 'Delete', '⌦': 'Delete', '⌫': 'Backspace',
    'tab': 'Tab', '⇥': 'Tab',
    'caps lock': 'CapsLock', 'capslock': 'CapsLock', '⇪': 'CapsLock',
    'shift': 'ShiftLeft', '⇧': 'ShiftLeft',
    'ctrl': 'ControlLeft', 'control': 'ControlLeft', '⌃': 'ControlLeft',
    'alt': 'AltLeft', 'option': 'AltLeft', '⌥': 'AltLeft',
    'meta': 'MetaLeft', 'command': 'MetaLeft', 'cmd': 'MetaLeft', '⌘': 'MetaLeft',
    'left': 'ArrowLeft', '←': 'ArrowLeft',
    'up': 'ArrowUp', '↑': 'ArrowUp',
    'right': 'ArrowRight', '→': 'ArrowRight',
    'down': 'ArrowDown', '↓': 'ArrowDown'
};

const ACTION_MAP = {
    EditorBackSpace: ['Backspace'],
    EditorDelete: ['Delete'],
    EditorEnter: ['Enter'],
    EditorStartNewLine: ['ShiftLeft', 'Enter'],
    EditorTab: ['Tab'],
    EditorIndentSelection: ['Tab'],
    EditorUnindentSelection: ['ShiftLeft', 'Tab'],
    EditorPaste: ['MetaLeft', 'KeyV'],
    $Paste: ['MetaLeft', 'KeyV'],
    EditorCopy: ['MetaLeft', 'KeyC'],
    $Copy: ['MetaLeft', 'KeyC'],
    EditorCut: ['MetaLeft', 'KeyX'],
    $Cut: ['MetaLeft', 'KeyX'],
    $Undo: ['MetaLeft', 'KeyZ'],
    $Redo: ['MetaLeft', 'ShiftLeft', 'KeyZ'],
    $SelectAll: ['MetaLeft', 'KeyA'],
    // VS Code action IDs
    deleteLeft: ['Backspace'],
    deleteRight: ['Delete'],
    tab: ['Tab'],
    outdent: ['ShiftLeft', 'Tab'],
    undo: ['MetaLeft', 'KeyZ'],
    redo: ['MetaLeft', 'ShiftLeft', 'KeyZ'],
    'editor.action.clipboardPasteAction': ['MetaLeft', 'KeyV'],
    'editor.action.clipboardCopyAction': ['MetaLeft', 'KeyC'],
    'editor.action.clipboardCutAction': ['MetaLeft', 'KeyX'],
    'editor.action.selectAll': ['MetaLeft', 'KeyA'],
    'workbench.action.files.save': ['MetaLeft', 'KeyS'],
    'editor.action.formatDocument': ['ShiftLeft', 'AltLeft', 'KeyF'],
    'editor.action.commentLine': ['MetaLeft', 'Slash']
};

const oppositeShift = id => LEFT_HAND.has(id) ? 'ShiftRight' : 'ShiftLeft';

/**
 * Resolves a recorded keystroke or IDE action event into canonical physical key IDs.
 */
export function resolveKeyIds(ev) {
    if (!ev) return [];
    if (ev.type === 'action') {
        if (!Object.hasOwn(ACTION_MAP, ev.key)) return [];
        const keys = ACTION_MAP[ev.key];
        return ev.os && !/mac/i.test(ev.os) ? keys.map(k => k === 'MetaLeft' ? 'ControlLeft' : k) : keys;
    }
    const code = ev.keyCode | 0;
    const loc = ev.keyLoc | 0;
    if (code >= 65 && code <= 90) return ['Key' + String.fromCharCode(code)];
    if (code >= 48 && code <= 57) return ['Digit' + String.fromCharCode(code)];
    if (code === 16) return [loc === 3 ? 'ShiftRight' : 'ShiftLeft'];
    if (code === 17) return ['ControlLeft'];
    if (code === 18) return [loc === 3 ? 'AltRight' : 'AltLeft'];
    if (code === 157 || code === 524) return [loc === 3 ? 'MetaRight' : 'MetaLeft'];
    if (CODE_MAP[code]) return [CODE_MAP[code]];

    const ch = ev.keyChar || '';
    if (ch.length === 1) {
        if (ch === '№' || ev.cyrillic) {
            if (ch === '.') return ['Slash'];
            if (RU_SHIFTED[ch]) return [RU_SHIFTED[ch], oppositeShift(RU_SHIFTED[ch])];
        }
        if (CHAR_PLAIN[ch]) return [CHAR_PLAIN[ch]];
        if (CHAR_SHIFTED[ch]) {
            const base = CHAR_SHIFTED[ch];
            return [base, oppositeShift(base)];
        }
        const c = ch.charCodeAt(0);
        if (c >= 97 && c <= 122) return ['Key' + ch.toUpperCase()];
        if (c >= 65 && c <= 90) {
            const base = 'Key' + ch;
            return [base, oppositeShift(base)];
        }
        if (c >= 48 && c <= 57) return ['Digit' + ch];
        const lower = ch.toLowerCase();
        if (RU_MAP[lower]) {
            const base = RU_MAP[lower];
            return ch !== lower ? [base, oppositeShift(base)] : [base];
        }
    }

    const name = (ev.keyName || '').trim().toLowerCase();
    if (Object.hasOwn(NAME_MAP, name)) {
        const id = NAME_MAP[name];
        if (loc === 3) {
            if (id === 'ShiftLeft') return ['ShiftRight'];
            if (id === 'AltLeft') return ['AltRight'];
            if (id === 'MetaLeft') return ['MetaRight'];
        }
        return [id];
    }
    if (name.length === 1) {
        if (CHAR_PLAIN[name]) return [CHAR_PLAIN[name]];
        const c = name.charCodeAt(0);
        if (c >= 97 && c <= 122) return ['Key' + name.toUpperCase()];
        if (c >= 48 && c <= 57) return ['Digit' + name];
    }
    return [];
}

/**
 * Computes keyboard bounding box and editor height budget for dock or overlay placements.
 */
export function keyboardLayout(w, h, pos = 'dock', bottomInset = 0) {
    const portrait = h > w * 1.15;
    const square = !portrait && h > w * 0.9;
    const isOverlay = pos !== 'dock';
    const scaleFactor = pos === 'overlay-right' ? 0.80 : pos === 'overlay-bottom' ? 0.88 : 1;
    const maxCap = (portrait ? 66 : square ? 46 : 35) * scaleFactor;
    const maxByW = ((w - (isOverlay ? 44 : 28)) / 15.3) * (pos === 'overlay-right' ? 0.72 : 1);
    const maxByH = (h * (portrait ? 0.19 : 0.255) / 5) * scaleFactor;
    const unit = clamp(Math.min(maxByW, maxByH), 15, maxCap);
    const gap = clamp(Math.round(unit * 0.13), 2, 6);
    const kbW = unit * 15 - gap;
    const kbH = unit * 5 - gap;
    const padX = Math.round(unit * 0.36);
    const padY = Math.round(unit * 0.30);
    const boxW = kbW + padX * 2;
    const boxH = kbH + padY * 2;

    if (pos === 'dock') {
        const dockH = Math.round(boxH + 6);
        const editorH = Math.max(80, h - dockH - bottomInset);
        return {
            pos, unit, gap, kbW, kbH, padX, padY, boxW, boxH,
            dockY: editorH,
            dockH,
            editorH,
            x: Math.round((w - kbW) / 2),
            y: Math.round(editorH + (dockH - kbH) / 2)
        };
    }

    const margin = Math.round(clamp(unit * 0.55, 10, 22));
    const cardY = Math.round(h - bottomInset - margin - boxH);
    const cardX = pos === 'overlay-right'
        ? Math.round(w - margin - boxW)
        : Math.round((w - boxW) / 2);

    return {
        pos, unit, gap, kbW, kbH, padX, padY, boxW, boxH,
        cardX, cardY,
        editorH: h,
        x: cardX + padX,
        y: cardY + padY
    };
}

function parseHex(hex) {
    const v = hex.replace('#', '');
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

function mixRgb(a, b, t) {
    const r = Math.round(a[0] + (b[0] - a[0]) * t);
    const g = Math.round(a[1] + (b[1] - a[1]) * t);
    const bl = Math.round(a[2] + (b[2] - a[2]) * t);
    return `rgb(${r},${g},${bl})`;
}

const KEYBOARD_PALETTES = {
    midnight: {
        dockBg: '#121822',
        dockBorder: '#242e3d',
        cardBg: 'rgba(17, 23, 33, 0.88)',
        cardBorder: 'rgba(62, 78, 102, 0.65)',
        keyBg: '#1b2331',
        keyModBg: '#161d29',
        keyBorder: '#2a3548',
        keyText: '#7c8da6',
        keyModText: '#62738c',
        fadeText: '#dce8f5',
        activeBg: '#62e4c1',
        activeText: '#0b1c18',
        bump: '#3f4f68'
    },
    graphite: {
        dockBg: '#1c1d21',
        dockBorder: '#313339',
        cardBg: 'rgba(30, 31, 35, 0.90)',
        cardBorder: 'rgba(72, 75, 84, 0.72)',
        keyBg: '#2a2c32',
        keyModBg: '#23252a',
        keyBorder: '#3c3f48',
        keyText: '#8c94a3',
        keyModText: '#727986',
        fadeText: '#ebe7da',
        activeBg: '#f0d47a',
        activeText: '#1a170e',
        bump: '#50545f'
    },
    paper: {
        dockBg: '#f2f5fa',
        dockBorder: '#dce2ec',
        cardBg: 'rgba(246, 248, 252, 0.92)',
        cardBorder: 'rgba(182, 194, 212, 0.8)',
        keyBg: '#ffffff',
        keyModBg: '#e8edf5',
        keyBorder: '#cfd8e6',
        keyText: '#69778c',
        keyModText: '#7a879b',
        fadeText: '#0f2923',
        activeBg: '#05765f',
        activeText: '#ffffff',
        bump: '#b6c2d4'
    }
};

const desktopLabels = {
    ControlLeft:'Ctrl', AltLeft:'Alt', AltRight:'Alt', ShiftLeft:'Shift', ShiftRight:'Shift',
    Tab:'Tab', Enter:'Enter', CapsLock:'Caps', Backspace:'Bksp'
};
export function keyLabel(key, os) {
    if (!os || /mac/i.test(os)) return key.label;
    if (key.id.startsWith('Meta')) return /win/i.test(os) ? 'Win' : 'Super';
    return desktopLabels[key.id] || key.label;
}

/**
 * Draws a reactive keyboard onto a 2D canvas context.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} w Canvas logical width
 * @param {number} h Canvas logical height
 * @param {Map<string, {intensity: number, held: boolean}>|null} activeKeys
 * @param {{theme?: string, pos?: string, bottomInset?: number, os?: string}} options
 */
export function drawKeyboard(ctx, w, h, activeKeys, options = {}) {
    const pos = options.pos || 'dock';
    const themeId = options.theme || 'midnight';
    const p = KEYBOARD_PALETTES[themeId] || KEYBOARD_PALETTES.midnight;
    const layout = keyboardLayout(w, h, pos, options.bottomInset || 0);
    const { unit, gap, x: startX, y: startY } = layout;

    const keyBgRgb = parseHex(p.keyBg);
    const keyModRgb = parseHex(p.keyModBg);
    const keyBorderRgb = parseHex(p.keyBorder);
    const keyTextRgb = parseHex(p.keyText);
    const keyModTextRgb = parseHex(p.keyModText);
    const fadeTextRgb = parseHex(p.fadeText);
    const activeBgRgb = parseHex(p.activeBg);
    const activeTextRgb = parseHex(p.activeText);

    ctx.save();
    if (pos === 'dock') {
        ctx.fillStyle = p.dockBg;
        ctx.fillRect(0, layout.dockY, w, layout.dockH);
        ctx.fillStyle = p.dockBorder;
        ctx.fillRect(0, layout.dockY, w, 1);
    } else {
        ctx.save();
        ctx.fillStyle = p.cardBg;
        ctx.beginPath();
        ctx.roundRect(layout.cardX, layout.cardY, layout.boxW, layout.boxH, 12);
        ctx.fill();
        ctx.restore();
        ctx.strokeStyle = p.cardBorder;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(layout.cardX + 0.5, layout.cardY + 0.5, layout.boxW - 1, layout.boxH - 1, 12);
        ctx.stroke();
    }

    const radius = clamp(Math.round(unit * 0.18), 4, 9);
    const letterFont = `500 ${Math.max(10, Math.round(unit * 0.39))}px "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, monospace`;
    const activeFont = `600 ${Math.max(10, Math.round(unit * 0.39))}px "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, monospace`;
    const modFont = `500 ${Math.max(10, Math.round(unit * 0.36))}px -apple-system, BlinkMacSystemFont, "Segoe UI", "JetBrains Mono", sans-serif`;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let r = 0; r < KEYBOARD_ROWS.length; r++) {
        const row = KEYBOARD_ROWS[r];
        let col = 0;
        const ry = startY + r * unit;
        const kh = unit - gap;
        for (const key of row) {
            const kx = startX + col * unit;
            const kw = key.w * unit - gap;
            col += key.w;

            const info = activeKeys?.get(key.id);
            const rawIntensity = info ? clamp(info.intensity, 0, 1) : 0;
            const held = Boolean(info?.held);
            // Slight ease-out curve for key highlights
            const t = rawIntensity > 0 ? Math.pow(rawIntensity, 0.72) : 0;
            const pressY = held ? 1.2 : t > 0.65 ? 0.7 : 0;

            const baseFill = key.mod ? keyModRgb : keyBgRgb;
            const fill = t > 0.01 ? mixRgb(baseFill, activeBgRgb, t) : (key.mod ? p.keyModBg : p.keyBg);
            const border = t > 0.01 ? mixRgb(keyBorderRgb, activeBgRgb, Math.min(1, t * 1.15)) : p.keyBorder;

            ctx.fillStyle = fill;
            ctx.beginPath();
            ctx.roundRect(kx, ry + pressY, kw, kh, radius);
            ctx.fill();

            ctx.strokeStyle = border;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(kx + 0.5, ry + pressY + 0.5, kw - 1, kh - 1, radius);
            ctx.stroke();

            if (key.label) {
                const baseText = key.mod ? keyModTextRgb : keyTextRgb;
                ctx.fillStyle = t >= 0.58
                    ? p.activeText
                    : t > 0.01
                        ? mixRgb(baseText, fadeTextRgb, Math.min(1, t / 0.58))
                        : (key.mod ? p.keyModText : p.keyText);
                ctx.font = key.mod ? modFont : (t > 0.45 ? activeFont : letterFont);
                ctx.fillText(keyLabel(key, options.os), kx + kw / 2, ry + pressY + kh / 2 + 0.5, Math.max(4, kw - 3));
            } else if (key.space) {
                // Minimal spacebar indicator line
                const barW = Math.round(kw * 0.22);
                ctx.fillStyle = t >= 0.58 ? p.activeText : t > 0.01 ? mixRgb(parseHex(p.bump), fadeTextRgb, t / 0.58) : p.bump;
                ctx.fillRect(Math.round(kx + (kw - barW) / 2), Math.round(ry + pressY + kh / 2 - 1), barW, 2);
            }

            if (key.bump) {
                const bumpW = Math.max(5, Math.round(unit * 0.24));
                ctx.fillStyle = t >= 0.58 ? p.activeText : t > 0.01 ? mixRgb(parseHex(p.bump), fadeTextRgb, t / 0.58) : p.bump;
                ctx.fillRect(Math.round(kx + (kw - bumpW) / 2), Math.round(ry + pressY + kh - Math.max(4, unit * 0.16)), bumpW, 1.5);
            }
        }
    }
    ctx.restore();
    return layout;
}

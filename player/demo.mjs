// A synthetic, reproducible example. No user's source or recorded keystrokes are shipped.
export function demoBytes() {
    const rows = [], files = new Map();
    let t = 0, seq = 0, session = 1, start = new Date(2026, 8, 12, 19, 42).getTime();
    let path, pos;
    function event(type, fields = {}, wait = 0) {
        t += wait;
        const timestamp = new Date(start + t).toISOString();
        rows.push(JSON.stringify({ schemaVersion: 2, sessionId: 'demo-' + session, seq: ++seq, editor: 'jetbrains',
            ideName: 'CLion', ideVersion: '2026.2', recorderVersion: '2.3.0', timestamp, monoNs: t * 1e6,
            dtMs: wait, type, relativePath: path, document: path, language: 'C++', ...fields }));
    }
    function meta() {
        path = undefined;
        event('sessionMeta', { project: 'Range queries', font: 'JetBrains Mono', fontSize: 17, theme: 'dark' });
    }
    function open(name, source, at) {
        path = name;
        files.set(path, source);
        pos = at;
        event('fileSwitch');
        event('edit', { isSnapshot: true, offset: 0, oldFragment: source, newFragment: source, caretOffset: pos });
        event('caret', { offset: pos });
    }
    function edit(old, text, kind) {
        const original = files.get(path);
        if (original.slice(pos, pos + old.length) !== old) throw Error('demo mismatch');
        event('edit', { isSnapshot: false, offset: pos, oldFragment: old, newFragment: text,
            editKind: kind, caretOffset: pos + text.length });
        files.set(path, original.slice(0, pos) + text + original.slice(pos + old.length));
        pos += text.length;
        event('caret', { offset: pos });
    }
    function type(text) {
        let lastUp = null, lastDown = null;
        for (const c of text) {
            const gap = c === '\n' ? 155 : 28 + (seq * 17) % 61;
            const hold = 34 + (seq * 19) % 35;
            const downT = t + gap;
            event('keystroke', {
                phase: 'down', keyChar: c, keyName: c === '\n' ? 'Enter' : c.toUpperCase(),
                flightMs: lastUp != null ? downT - lastUp : null,
                interDownMs: lastDown != null ? downT - lastDown : null
            }, gap);
            lastDown = t;
            edit('', c, 'typing');
            event('keystroke', { phase: 'up', keyChar: c, holdMs: hold }, hold);
            lastUp = t;
        }
    }

    meta();
    const prefix = '#pragma once\n#include <vector>\n\nusing ll = long long;\n\n' +
        'std::vector<ll> prefix(const std::vector<int>& a) {\n' +
        '    std::vector<ll> sums(a.size() + 1);\n    \n    return sums;\n}\n';
    open('prefix.hpp', prefix, prefix.indexOf('    \n') + 4);
    const main = '#include <iostream>\n#include <vector>\n#include "prefix.hpp"\n\nusing namespace std;\n\n' +
        'int main() {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n\n' +
        '    int n, q;\n    cin >> n >> q;\n\n    vector<int> a(n);\n' +
        '    for (int &x : a) cin >> x;\n\n    \n}\n';
    open('main.cpp', main, main.length - 3);
    t += 650;
    type('auto sums = prefix(b');
    event('action', { actionId: 'EditorBackSpace' }, 340);
    pos--;
    edit('b', '', 'delete');
    type('a);\n\n    while (q--) {\n        ');
    event('action', { actionId: 'EditorPaste' }, 380);
    edit('', 'int l, r;\n        cin >> l >> r;\n        ', 'paste');
    type('cout << sums[r] - sums[l] << \'\\n\';\n    }');
    event('scroll', { scrollYLines: 5.3, scrollXChars: 0 }, 250);
    pos = files.get(path).indexOf('sums[l]') + 5;
    event('caret', { offset: pos, selectionStart: pos, selectionEnd: pos + 1 }, 680);
    event('selection', { startOffset: pos, endOffset: pos + 1 }, 100);
    t += 540;
    edit('l', 'l - 1', 'replace');
    event('sessionEnd', {}, 780);

    start = new Date(2026, 8, 13, 10, 5).getTime();
    t = seq = 0;
    session++;
    meta();
    open('prefix.hpp', prefix, prefix.indexOf('    \n') + 4);
    t += 380;
    type('for (size_t i = 0; i < a.size(); ++i) {\n        sums[i + 1] = sums[i] + a[i];\n    }');
    t += 660;
    open('main.cpp', files.get('main.cpp'), files.get('main.cpp').lastIndexOf('}'));
    event('scroll', { scrollYLines: 4, scrollXChars: 0 });
    event('action', { actionId: 'Run' }, 540);
    event('sessionEnd', {}, 680);
    return new TextEncoder().encode(rows.join('\n') + '\n');
}

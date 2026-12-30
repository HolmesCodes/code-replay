import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanLine, stateBefore, syntaxFor } from '../syntax.mjs';
import { displayColumn, lineWindow, drawCells } from '../columns.mjs';
import { caretAlpha } from '../render.mjs';
import { rope, replace, startOf } from '../text.mjs';

function tokens(line, language = 'C++', state = '') {
    const out = [];
    const final = scanLine(line,syntaxFor(language),state,(a,b,kind) => out.push([line.slice(a,b),kind]));
    return {out, final};
}

test('C++ comments respect strings, raw literals, slash overlap and include trailers', () => {
    assert.equal(tokens('std::string path = "src/*";').final,'');
    assert.equal(tokens('std::string q = R"tag("/*)tag";').final,'');
    assert.equal(tokens('/*/').final,'*/');
    const {out,final} = tokens('#include <ios> /* a');
    assert.deepEqual(out,[['#include','macro'],['<ios>','string'],['/* a','comment']]);
    assert.equal(final,'*/');
    assert.deepEqual(tokens('b */ int','C++',final).out,[['b */','comment'],['int','type']]);
    assert.equal(tokens('const char c = \'/\'; // /*').final,'');
});

test('one language cannot leak its keyword and literal rules into another', () => {
    const numeric = "1'000'000 1e9 100ULL 0b1010 .15f 0x7Fu";
    assert.deepEqual(tokens(numeric).out,numeric.split(' ').map(value => [value,'literal']));
    assert.ok(tokens('in val from range match').out.every(([,k]) => k === 'ink'));
    assert.equal(tokens('val n', 'Kotlin').out[0][1],'keyword');
    assert.deepEqual(tokens("'a 'x' match",'Rust').out,[["'a",'type'],["'x'",'string'],['match','keyword']]);
    assert.equal(tokens('echo "it#s" # comment','Shell Script').out.at(-1)[1],'comment');
    const triple = tokens('x = """ text #','Python');
    assert.equal(triple.final,'"""');
    assert.deepEqual(tokens('more """ + 1','Python',triple.final).out,
        [['more """','string'],['+','ink'],['1','literal']]);
});

test('random access to a long comment matches a sequential scan across rope boundaries', () => {
    const lines = ['auto s = "src/*";','/*', ...Array(680).fill('const int count = 0;'), '*/', 'int end;'];
    const source = lines.join('\n');
    const root = rope(source);
    const lang = syntaxFor('C++');
    let state = '';
    for (let i=0; i<lines.length; i++) {
        assert.equal(stateBefore(root,i,lang),state);
        state = scanLine(lines[i],lang,state);
    }
    const changed = replace(root,startOf(root,1),2,'//');
    assert.equal(stateBefore(changed,632,lang),'');
    assert.equal(stateBefore(root,632,lang),'*/');
});

test('tabs stay aligned across deep horizontal scrolling and obey the recorded width', () => {
    const row = '\txy '.repeat(4500) + 'return';
    const text = rope('hello\n' + row + '\nend');
    const start = 6, end = start + row.length;
    const window = lineWindow(text,start,end,4500*4-80,160,4);
    assert.ok(window.raw.length < 1024);
    assert.equal(window.at(end-6),4500*4 + 3);
    assert.equal(displayColumn(text,start,end-6,4),4500*4 + 3);
    assert.equal(displayColumn(text,start,end-6,8),4500*8 + 3);
    assert.equal(displayColumn(rope('a\tb'),0,3,2),3);
});

test('CJK, emoji and combining marks share one coordinate system with the caret', () => {
    const raw = 'A\t界🙂e\u0301👨‍👩‍👧‍👦x';
    const line = lineWindow(rope(raw),0,raw.length,0,120);
    assert.equal(line.at(2),4);
    assert.equal(line.at(3),6);
    assert.equal(line.at(5),8);
    assert.equal(line.at(7),9);
    assert.equal(line.width,12);
    const drawn = [];
    const ctx = {fillText:(text,x) => drawn.push([text,x])};
    scanLine(raw,syntaxFor('C++'),'',(start,end) => drawCells(ctx,line,start,end,0,10,10));
    assert.deepEqual(drawn,[['A',0],['界',40],['🙂',60],['e\u0301',80],['👨‍👩‍👧‍👦',90],['x',110]]);
    assert.equal(caretAlpha(0),1);
    assert.equal(caretAlpha(980),0.2);
});

import { breaks, size, slice, startOf } from './text.mjs';

const words = text => new Set(text.split(/\s+/));
const cpp = words('alignas alignof and and_eq asm bitand bitor break case catch class compl concept const consteval constexpr ' +
    'constinit const_cast continue co_await co_return co_yield decltype default delete do dynamic_cast else enum explicit ' +
    'export extern false final for friend goto if inline mutable namespace new noexcept not not_eq nullptr operator or or_eq ' +
    'override private protected public register reinterpret_cast requires return sizeof static static_assert static_cast ' +
    'struct switch template this thread_local throw true try typedef typeid typename union using virtual void volatile while xor xor_eq');
const cppTypes = words('int long short char char8_t char16_t char32_t wchar_t double float signed unsigned auto bool byte size_t ptrdiff_t ' +
    'int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t vector array map unordered_map set unordered_set ' +
    'deque list stack queue priority_queue pair tuple string string_view span optional variant unique_ptr shared_ptr weak_ptr std cout cin cerr endl');
const python = words('and as assert async await break case class continue def del elif else except False finally for from global if ' +
    'import in is lambda match None nonlocal not or pass raise return True try while with yield');
const rust = words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut ' +
    'pub ref return self Self static struct super trait true type unsafe use where while');
const js = words('abstract as async await break case catch class const continue debugger declare default delete do else enum export ' +
    'extends false finally for from function get if implements import in instanceof interface let new null of private protected ' +
    'public return set static super switch this throw true try typeof var void while with yield');
const jvm = words('abstract as assert break by case catch class companion const continue data default do else enum extends false final finally ' +
    'for fun if implements import in instanceof interface internal is new null object open override package private protected public ' +
    'return sealed static super switch this throw throws true try val var void when while');
const shell = words('case do done elif else esac export fi for function if in local return then until while');
const hashLanguages = words('cmake yaml yml makefile ruby toml ini r dockerfile perl');
const empty = new Set();

export function syntaxFor(language = '') {
    const name = language.toLowerCase();
    if (name.startsWith('python') || name === 'py') return {keys:python, hash:true, python:true};
    if (['shell script','shell','bash','sh','zsh'].includes(name)) return {keys:shell, hash:true};
    if (hashLanguages.has(name)) return {keys:empty, hash:true};
    if (name === 'rust') return {keys:rust, rust:true};
    if (/javascript|typescript|^[jt]sx?$/.test(name)) return {keys:js, templates:true};
    if (/^(kotlin|java)$/.test(name)) return {keys:jvm, types:words('String Integer List Int Long Double Number Boolean')};
    return {keys:cpp, types:cppTypes, cpp:true};
}

const identifier = /[a-zA-Z_]\w*/y;
const number = /(?:0[xX][\da-fA-F'_]+(?:\.[\da-fA-F'_]*)?(?:[pP][+-]?\d+)?|0[bB][01'_]+|0[oO][0-7_]+|(?:\d[\d'_]*(?:\.[\d'_]*)?|\.\d[\d'_]*)(?:[eE][+-]?[\d_]+)?)(?:[uUlLfFzZ]+|[iu](?:8|16|32|64|128|size))?/y;
const directive = /#\s*\w+/y;
const lifetime = /'[a-zA-Z_]\w*/y;
const rawCpp = /R"([^\s()\\]{0,16})\(/y;
const whitespace = /\s+/y;

function match(pattern, line, index) {
    pattern.lastIndex = index;
    return pattern.exec(line)?.[0];
}

function quoteEnd(line, quote, from) {
    for (let i = from; i < line.length; i++) {
        if (line[i] === '\\') i++;
        else if (line.startsWith(quote, i)) return i + quote.length;
    }
    return -1;
}

// A small line lexer for a dependency-free replay. State is the delimiter that must
// close before scanning the next token. Comments are never searched inside a string.
export function scanLine(line, lang, state = '', emit) {
    if (!emit && !state && !line.includes('/*') && !line.includes('R"') &&
            !(lang.python && (line.includes('"""') || line.includes("'''"))) &&
            !(lang.templates && line.includes('\x60'))) return '';
    let i = 0, include = false;
    function put(end, kind) {
        if (emit) emit(i, end, kind);
        i = end;
    }
    while (i < line.length) {
        const c = line[i];
        if (state || (!lang.hash && line.startsWith('/*', i))) {
            const close = state || '*/';
            const comment = close === '*/';
            const pos = comment || close.startsWith(')') ? line.indexOf(close, i + (state ? 0 : 2))
                : quoteEnd(line, close, i) - close.length;
            put(pos < 0 ? line.length : pos + close.length, comment ? 'comment' : 'string');
            if (pos < 0) return close;
            state = '';
            continue;
        }
        if (/\s/.test(c)) {
            i += match(whitespace,line,i).length;
            continue;
        }
        if (lang.hash ? c === '#' : line.startsWith('//',i)) {
            put(line.length,'comment');
            break;
        }
        if (c === '#' && lang.cpp) {
            const macro = match(directive,line,i) || '#';
            include = /include$/.test(macro);
            put(i + macro.length,'macro');
            continue;
        }
        if (include && c === '<') {
            const end = line.indexOf('>',i+1);
            put(end < 0 ? line.length : end+1,'string');
            include = false;
            continue;
        }
        include = false;
        if (lang.cpp && line.startsWith('R"', i)) {
            const open = match(rawCpp,line,i);
            if (open) {
                const close = ')' + open.slice(2,-1) + '"';
                const end = line.indexOf(close,i + open.length);
                put(end < 0 ? line.length : end + close.length,'string');
                if (end < 0) return close;
                continue;
            }
        }
        if (lang.rust && c === "'" && line[i+2] !== "'") {
            const word = match(lifetime,line,i);
            if (word) {
                put(i + word.length,'type');
                continue;
            }
        }
        if (c === '"' || c === "'" || c === '\x60') {
            const quote = lang.python && line.startsWith(c.repeat(3),i) ? c.repeat(3) : c;
            const end = quoteEnd(line,quote,i + quote.length);
            put(end < 0 ? line.length : end,'string');
            if (end < 0 && (quote.length === 3 || (lang.templates && c === '\x60'))) return quote;
            continue;
        }
        if (c === '.' || /[0-9]/.test(c)) {
            const literal = match(number,line,i);
            if (literal) {
                put(i + literal.length,'literal');
                continue;
            }
        }
        const word = match(identifier,line,i);
        if (word) {
            const end = i + word.length;
            put(end, lang.keys.has(word) ? 'keyword' : lang.types?.has(word) ? 'type' : line[end] === '(' ? 'fn' : 'ink');
        } else put(i + (line.codePointAt(i) > 65535 ? 2 : 1),'ink');
    }
    return state;
}

// Cache complete internal lines of unchanged rope nodes. A boundary line spanning
// two children is scanned once at its parent, even when a delimiter crosses a leaf.
const states = new WeakMap();
function inside(node, count, lang, initial) {
    if (count < 2) return initial;
    const full = count === breaks(node);
    const cached = full && states.get(node);
    if (cached && cached.keys === lang.keys && cached.initial === initial) return cached.result;
    let result = initial;
    if (node.text) {
        let start = node.text.indexOf('\n') + 1;
        for (let i = 1; i < count; i++) {
            const end = node.text.indexOf('\n',start);
            result = scanLine(node.text.slice(start,end), lang, result);
            start = end + 1;
        }
    } else {
        const left = breaks(node.left);
        if (count <= left) return inside(node.left,count,lang,initial);
        if (left) {
            result = inside(node.left,left,lang,initial);
            const seam = slice(node.left,startOf(node.left,left)) + slice(node.right,0,startOf(node.right,1)-1);
            result = scanLine(seam,lang,result);
        }
        result = inside(node.right,count-left,lang,result);
    }
    if (full) states.set(node,{keys:lang.keys, initial, result});
    return result;
}

export function stateBefore(text, first, lang) {
    if (first < 1 || !size(text)) return '';
    const line = slice(text,0,startOf(text,1) - 1);
    return inside(text,first,lang,scanLine(line,lang));
}

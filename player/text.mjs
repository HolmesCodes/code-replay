// Persistent AVL rope. Checkpoints share unchanged subtrees. Each node stores UTF-16
// length and line-break count, so a seek need not split a megabyte file into lines.
const CHUNK = 1024;
const height = n => n?.height ?? 0;
export const size = n => n?.size ?? 0;
export const breaks = n => n?.breaks ?? 0;

function count(s, end = s.length) {
    let n = 0;
    for (let i = 0; i < end; i++) if (s.charCodeAt(i) === 10) n++;
    return n;
}

function leaf(text) {
    return text ? { text, size: text.length, breaks: count(text), height: 1 } : null;
}

function branch(left, right) {
    if (!left || !right) return left || right;
    return {
        left, right, size: left.size + right.size, breaks: left.breaks + right.breaks,
        height: 1 + Math.max(left.height, right.height)
    };
}

function rebalance(a, b) {
    if (height(a) > height(b) + 1) {
        const { left: l, right: r } = a;
        if (height(l) >= height(r)) return branch(l, branch(r, b));
        return branch(branch(l, r.left), branch(r.right, b));
    }
    if (height(b) > height(a) + 1) {
        const { left: l, right: r } = b;
        if (height(r) >= height(l)) return branch(branch(a, l), r);
        return branch(branch(a, l.left), branch(l.right, r));
    }
    return branch(a, b);
}

function join(a, b) {
    if (!a || !b) return a || b;
    if (a.text && b.text && a.size + b.size <= CHUNK) return leaf(a.text + b.text);
    if (a.height > b.height + 1) return rebalance(a.left, join(a.right, b));
    if (b.height > a.height + 1) return rebalance(join(a, b.left), b.right);
    return branch(a, b);
}

export function rope(text) {
    if (text.length <= CHUNK) return leaf(text);
    const mid = Math.floor(text.length / 2);
    return branch(rope(text.slice(0, mid)), rope(text.slice(mid)));
}

function split(n, i) {
    if (!n || i <= 0) return [null, n];
    if (i >= n.size) return [n, null];
    if (n.text) return [leaf(n.text.slice(0, i)), leaf(n.text.slice(i))];
    if (i < n.left.size) {
        const [left, right] = split(n.left, i);
        return [left, join(right, n.right)];
    }
    const [left, right] = split(n.right, i - n.left.size);
    return [join(n.left, left), right];
}

export function replace(n, offset, oldLength, text) {
    const [a, tail] = split(n, offset);
    const [, b] = split(tail, oldLength);
    return join(join(a, rope(text)), b);
}

export function slice(n, from = 0, to = size(n)) {
    if (!n || to <= 0 || from >= n.size || to <= from) return '';
    if (n.text) return n.text.slice(Math.max(from, 0), to);
    return slice(n.left, from, to) + slice(n.right, from - n.left.size, to - n.left.size);
}

export function lineAt(n, pos) {
    if (!n || pos <= 0) return 0;
    if (pos >= n.size) return n.breaks;
    if (n.text) return count(n.text, pos);
    if (pos < n.left.size) return lineAt(n.left, pos);
    return n.left.breaks + lineAt(n.right, pos - n.left.size);
}

export function startOf(n, line) {
    if (!n || line <= 0) return 0;
    if (line > n.breaks) return n.size;
    if (!n.text) {
        return line <= n.left.breaks ? startOf(n.left, line)
            : n.left.size + startOf(n.right, line - n.left.breaks);
    }
    let pos = 0;
    for (let i = 0; i < line; i++) pos = n.text.indexOf('\n', pos) + 1;
    return pos;
}

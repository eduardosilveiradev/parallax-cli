/**
 * Changes one value in a JSON text and leaves every other character alone: indentation, key order, and numbers too
 * big for JavaScript.
 */
export type JsonChange = { operation: 'set'; value: unknown } | { operation: 'delete' };

interface Member { key: string; start: number; value: Node }
interface Node { type: 'object' | 'array' | 'other'; start: number; end: number; members: Member[] }

/** `keyPath` is dotted. `keys` is the same as a list, for keys that have a dot in them and for making new parents. */
export function changeJson(text: string, { keyPath, keys }: { keyPath?: string | null; keys?: string[] | null }, change: JsonChange) {
    const bom = text.startsWith('\uFEFF') ? 1 : 0;
    try {
        JSON.parse(text.slice(bom));
    } catch (err: any) {
        throw new Error(`This is not plain JSON (${err.message}). For JSON with comments use ReplaceFileContent. Nothing was changed.`);
    }
    if (!keys?.length && !keyPath) throw new Error('Say which key, with keyPath or keys.');

    let node = parse(text, bom);
    let rest = keys?.length ? keys : keyPath!.split('.');
    const walked: string[] = [];
    while (true) {
        const [member, used] = memberAt(node, rest, !keys?.length);
        if (member && used === rest.length) {
            return change.operation === 'delete' ? remove(text, node, member) : replace(text, member.value, change.value);
        }
        if (!member) break;
        walked.push(...rest.slice(0, used));
        rest = rest.slice(used);
        node = member.value;
    }

    const where = walked.length ? `"${walked.join('.')}"` : 'the file';
    if (change.operation === 'delete') throw new Error(`There is no "${rest.join('.')}" in ${where}. Nothing was changed.`);
    if (node.type === 'other') throw new Error(`${where} is neither an object nor a list, so it can't hold "${rest.join('.')}". Nothing was changed.`);
    if (rest.length > 1 && !keys?.length) {
        throw new Error(`There is no "${rest[0]}" in ${where}. If "${rest.join('.')}" is one key, pass keys: ${JSON.stringify([...walked, rest.join('.')])}. `
            + `If it is nested, pass keys: ${JSON.stringify([...walked, ...rest])}. Nothing was changed.`);
    }
    if (node.type === 'array' && rest[0] !== String(node.members.length)) {
        throw new Error(`${where} is a list with ${node.members.length} items. The next one is number ${node.members.length}. Nothing was changed.`);
    }
    const value = rest.slice(1).reduceRight((inner, key) => ({ [key]: inner }), change.value);
    return insert(text, node, rest[0], value);
}

/** The member a path starts with, and how many parts of the path its key takes. The longest key wins. */
function memberAt(node: Node, path: string[], dotted: boolean): [Member | undefined, number] {
    for (let used = dotted ? path.length : 1; used > 0; used--) {
        const key = path.slice(0, used).join('.');
        // With a key that is there twice, the last one counts, as it does for JSON.parse.
        const member = node.members.findLast(m => m.key === key);
        if (member) return [member, used];
    }
    return [undefined, 0];
}

const lineOf = (text: string, at: number) => text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
const indentOf = (text: string, at: number) => /^[ \t]*/.exec(lineOf(text, at))![0];
const newline = (text: string) => text.includes('\r\n') ? '\r\n' : '\n';

/** One step of indentation as the file does it. */
function step(text: string) {
    return /^[^\S\r\n]+(?=")/m.exec(text)?.[0] ?? '  ';
}

function write(text: string, value: unknown, indent: string) {
    return JSON.stringify(value, null, step(text)).replaceAll('\n', newline(text) + indent);
}

function replace(text: string, node: Node, value: unknown) {
    return text.slice(0, node.start) + write(text, value, indentOf(text, node.start)) + text.slice(node.end);
}

function insert(text: string, node: Node, key: string, value: unknown) {
    const member = (indent: string) => (node.type === 'object' ? `${JSON.stringify(key)}: ` : '') + write(text, value, indent);
    const last = node.members.at(-1);
    if (!last) {
        const outer = indentOf(text, node.start);
        const inner = outer + step(text);
        const [open, close] = [text[node.start], text[node.end - 1]];
        return text.slice(0, node.start) + open + newline(text) + inner + member(inner) + newline(text) + outer + close + text.slice(node.end);
    }
    const ownLine = lineOf(text, last.start).trim() === '';
    const indent = indentOf(text, last.start);
    return text.slice(0, last.value.end) + (ownLine ? `,${newline(text)}${indent}` : ', ') + member(indent) + text.slice(last.value.end);
}

function remove(text: string, node: Node, member: Member) {
    const index = node.members.indexOf(member);
    const [before, after] = [node.members[index - 1], node.members[index + 1]];
    if (after) return text.slice(0, member.start) + text.slice(after.start);
    if (before) return text.slice(0, before.value.end) + text.slice(member.value.end);
    return text.slice(0, node.start + 1) + text.slice(node.end - 1);
}

/** Finds where every value starts and ends. The text has to be valid JSON. */
function parse(text: string, from: number): Node {
    let at = from;
    const skip = (chars: RegExp) => { while (at < text.length && chars.test(text[at])) at++; };
    const string = () => {
        const start = at++;
        while (text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
        return JSON.parse(text.slice(start, ++at)) as string;
    };
    const value = (): Node => {
        skip(/\s/);
        const start = at;
        const members: Member[] = [];
        const open = text[at];
        if (open !== '{' && open !== '[') {
            if (open === '"') string(); else skip(/[^\s,\]}]/);
            return { type: 'other', start, end: at, members };
        }
        at++;
        while (true) {
            skip(/[\s,]/);
            if (text[at] === '}' || text[at] === ']') break;
            const memberStart = at;
            const key = open === '{' ? string() : String(members.length);
            skip(/[\s:]/);
            members.push({ key, start: memberStart, value: value() });
        }
        at++;
        return { type: open === '{' ? 'object' : 'array', start, end: at, members };
    };
    return value();
}

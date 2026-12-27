export interface Change {
    target: string;
    replacement: string;
    allowMultiple?: boolean | null;
    /** Lines of the text as it is before any change, counted from 1. */
    startLine?: number | null;
    endLine?: number | null;
}

/**
 * Makes all changes or none. Each one is looked up in the original text, so what one change writes can't be hit by
 * the next, and line numbers stay right. Returns the new text and how many places changed.
 */
export function applyChanges(text: string, changes: Change[]) {
    const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
    const lineEndings = (s: string) => crlf ? s.replace(/\r?\n/g, '\r\n') : s;
    const starts = lineStarts(text);

    const edits = changes.flatMap((change, index) => {
        const label = changes.length > 1 ? `Chunk ${index}: ` : '';
        const target = lineEndings(change.target);
        const replacement = lineEndings(change.replacement);
        if (!target) throw new Error(`${label}The target text is empty. Nothing was changed.`);
        if (target === replacement) throw new Error(`${label}The target and the replacement are the same. Nothing was changed.`);

        const everywhere = find(text, target);
        if (everywhere.length === 0) throw new Error(`${label}Target text not found in file. Whitespace must match exactly. Nothing was changed.`);

        const { startLine, endLine } = change;
        const from = starts[Math.max(0, (startLine || 1) - 1)] ?? text.length;
        const to = endLine ? starts[endLine] ?? text.length : text.length;
        const places = everywhere.filter(at => at >= from && at + target.replace(/\r?\n$/, '').length <= to);
        const lines = (positions: number[]) => positions.slice(0, 10).map(at => lineAt(starts, at)).join(', ');
        if (places.length === 0) {
            throw new Error(`${label}Target text not found in lines ${startLine || 1} to ${endLine || 'the end'}. It is at line ${lines(everywhere)}. Nothing was changed.`);
        }
        if (places.length > 1 && !change.allowMultiple) {
            throw new Error(`${label}Multiple occurrences found (${places.length}, at lines ${lines(places)}). Add surrounding text, or set AllowMultiple=true to change them all. Nothing was changed.`);
        }
        return places.map(at => ({ at, end: at + target.length, replacement }));
    }).sort((a, b) => a.at - b.at);

    let result = '';
    let done = 0;
    for (const { at, end, replacement } of edits) {
        if (at < done) throw new Error('Two chunks change the same text. Join them into one. Nothing was changed.');
        result += text.slice(done, at) + replacement;
        done = end;
    }
    return { text: result + text.slice(done), count: edits.length };
}

function find(text: string, target: string) {
    const places: number[] = [];
    for (let at = text.indexOf(target); at >= 0; at = text.indexOf(target, at + target.length)) places.push(at);
    return places;
}

function lineStarts(text: string) {
    const starts = [0];
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
    return starts;
}

function lineAt(starts: number[], position: number) {
    let low = 0;
    let high = starts.length;
    while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (starts[middle] <= position) low = middle; else high = middle;
    }
    return low + 1;
}

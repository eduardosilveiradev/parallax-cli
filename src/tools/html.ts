/**
 * Turns a page into plain text with the headings, lists, links and code it had. It goes through the page once and
 * never looks back, because a page may be made to be slow to read.
 */
export function htmlToText(html: string, base: string) {
    const parts: string[] = [];
    let last = '\n';
    let newlines = 2; // How many the text ends with.
    let at = 0;
    let pre = 0;
    let link: { href: string; from: number } | undefined;

    const add = (text: string) => {
        if (!text) return;
        parts.push(text);
        last = text[text.length - 1];
        newlines = last === '\n' ? 1 : 0;
    };
    const addText = (raw: string) => {
        const text = decode(raw);
        if (pre) return add(text);
        const tidy = text.replace(/\s+/g, ' ');
        add(/\s/.test(last) ? tidy.trimStart() : tidy);
    };
    const breakLine = (lines: number) => {
        if (newlines >= lines) return;
        add('\n'.repeat(lines - newlines));
        newlines = lines;
    };

    while (at < html.length) {
        const open = html.indexOf('<', at);
        if (open < 0) { addText(html.slice(at)); break; }
        if (open > at) addText(html.slice(at, open));

        if (html.startsWith('<!--', open)) {
            const end = html.indexOf('-->', open + 4);
            if (end < 0) break;
            at = end + 3;
            continue;
        }
        const name = /^<(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(open, open + 32));
        if (!name && !/[!?/]/.test(html[open + 1] ?? '')) { addText('<'); at = open + 1; continue; } // As in `a < b`.
        const end = tagEnd(html, open);
        if (end < 0) break;
        at = end + 1;
        if (!name) continue;

        const closing = name[1] === '/';
        const tag = name[2].toLowerCase();
        if (!closing && SKIP.has(tag)) {
            const close = new RegExp(`</${tag}`, 'gi');
            close.lastIndex = at;
            const found = close.exec(html);
            if (!found) break;
            at = found.index;
        } else if (tag === 'pre') {
            if (closing) { pre = Math.max(0, pre - 1); add('\n```'); breakLine(2); } else { breakLine(2); add('```\n'); pre++; }
        } else if (tag === 'code' && !pre) add('`');
        else if (tag === 'br') add('\n');
        else if (/^h[1-6]$/.test(tag)) { breakLine(2); if (!closing) add(`${'#'.repeat(Number(tag[1]))} `); }
        else if (tag === 'li') { breakLine(1); if (!closing) add('- '); }
        else if (tag === 'td' || tag === 'th') { if (closing) add(' | '); }
        else if (tag === 'a') {
            if (!closing) link = { href: attribute(html.slice(open, end), 'href'), from: parts.length };
            else if (link) { add(withLink(parts.splice(link.from).join(''), link.href, base)); link = undefined; }
        } else if (PARAGRAPH.has(tag)) breakLine(2);
        else if (LINE.has(tag)) breakLine(1);
    }
    return parts.join('').split('\n').map(line => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'textarea']);
const PARAGRAPH = new Set(['p', 'ul', 'ol', 'table', 'blockquote', 'section', 'article', 'header', 'footer', 'nav', 'main', 'hr', 'title']);
const LINE = new Set(['div', 'tr', 'dt', 'dd', 'figure', 'figcaption', 'form', 'option']);

/** Where a tag ends. A `>` in quotes doesn't count. */
function tagEnd(html: string, from: number) {
    let quote = '';
    for (let i = from + 1; i < html.length; i++) {
        const char = html[i];
        if (quote) { if (char === quote) quote = ''; }
        else if (char === '>') return i;
        else if ((char === '"' || char === '\'') && html[i - 1] === '=') quote = char;
    }
    return -1;
}

function attribute(tag: string, name: string) {
    const found = new RegExp(`\\s${name}\\s{0,9}=\\s{0,9}(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag.slice(0, 5000));
    return decode(found?.[1] ?? found?.[2] ?? found?.[3] ?? '');
}

function withLink(content: string, href: string, base: string) {
    const text = content.trim();
    if (!text || !href || href.startsWith('#') || text.includes('\n')) return content;
    try {
        const url = new URL(href, base);
        return /^https?:$/.test(url.protocol) ? content.replace(text, () => `[${text}](${url.href})`) : content;
    } catch {
        return content;
    }
}

const NAMED: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•', times: '×', euro: '€'
};

function decode(text: string) {
    return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (whole, decimal, hex, name) => {
        if (name) return NAMED[name] ?? NAMED[name.toLowerCase()] ?? whole;
        const code = decimal ? Number(decimal) : parseInt(hex, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

import { search } from 'duck-duck-scrape';
import { defineTool } from './define.js';
import { htmlToText } from './html.js';
import { firstPart } from './text.js';

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;

/** Ends when Stop is pressed, or after a while. */
const limitOf = (signal?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]);

function explain(err: any) {
    if (err?.name === 'TimeoutError') return new Error(`No complete answer within ${TIMEOUT_MS / 1000} seconds.`);
    return new Error(err?.cause?.message ? `${err.message}: ${err.cause.message}` : err?.message || String(err));
}

export const SearchWeb = defineTool({
    description: 'Performs a web search for a given query using DuckDuckGo. Returns titles, URLs and summaries of the first results. The user is asked first.',
    parameters: {
        type: 'object',
        properties: {
            domain: { type: 'string', description: 'Optional domain to restrict the search to' },
            query: { type: 'string' }
        },
        required: ['query']
    },
    run: async ({ domain, query }, { abortSignal }) => {
        const limit = limitOf(abortSignal);
        const ended = new Promise<never>((_, reject) => limit.addEventListener('abort', () => reject(explain(limit.reason)), { once: true }));
        const found = await Promise.race([search(domain ? `site:${domain} ${query}` : query, { safeSearch: -2 }), ended]);
        return { success: true, results: found.results.slice(0, 5).map(({ title, url, description }) => ({ title, url, description })) };
    }
});

export const ReadUrlContent = defineTool({
    description: 'Fetch the text of a URL. HTML is reduced to text, headings, links and code. Other text comes as it is. No JavaScript execution, no authentication. The user is asked first.',
    parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'An http or https address' } },
        required: ['url']
    },
    run: async ({ url }, { abortSignal }) => {
        const signal = limitOf(abortSignal);
        try {
            const { response, address } = await get(url, signal);
            if (!response.ok) {
                void response.body?.cancel();
                return { success: false, error: `HTTP ${response.status} ${response.statusText}` };
            }
            const type = response.headers.get('content-type') ?? '';
            if (/^(image|audio|video|font)\/(?!svg)|octet-stream|\/(pdf|zip|gzip)/i.test(type)) {
                void response.body?.cancel();
                return { success: false, error: `This is ${type}, not text.` };
            }
            const { text, complete } = await read(response, type);
            const content = /html/i.test(type) || (!type && /^\s*<(!doctype|html)/i.test(text)) ? htmlToText(text, address) : text;
            const shown = firstPart(content);
            return { success: true, content: shown, ...((!complete || shown.length < content.length) && { note: 'This is only the start. The rest was left out.' }) };
        } catch (err) {
            throw explain(err);
        }
    }
});

/** The user approved one address. A redirect to another site goes back to the model, so that the user is asked again. */
async function get(url: string, signal: AbortSignal) {
    let address = new URL(url);
    for (let hops = 0; hops < 10; hops++) {
        if (!/^https?:$/.test(address.protocol)) throw new Error('Only http and https addresses can be read.');
        const response = await fetch(address, { signal, redirect: 'manual' });
        const target = response.status >= 300 && response.status < 400 && response.headers.get('location');
        if (!target) return { response, address: address.href };
        void response.body?.cancel();
        const next = new URL(target, address);
        if (site(next) !== site(address)) throw new Error(`${address.href} redirects to another site: ${next.href}. Call ReadUrlContent with that address to read it.`);
        address = next;
    }
    throw new Error('Too many redirects.');
}

/** `http://example.com` and `https://www.example.com` are the same site. A port that isn't the usual one is another. */
const site = ({ hostname, port }: URL) => `${hostname.replace(/^www\./, '')}:${port}`;

async function read(response: Response, type: string) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let complete = true;
    if (response.body) {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            chunks.push(chunk);
            size += chunk.length;
            if (size > MAX_BYTES) { complete = false; break; }
        }
    }
    const charset = /charset="?([\w-]+)/i.exec(type)?.[1] ?? 'utf-8';
    let decoder: TextDecoder;
    try {
        decoder = new TextDecoder(charset);
    } catch {
        decoder = new TextDecoder();
    }
    return { text: decoder.decode(Buffer.concat(chunks)), complete };
}

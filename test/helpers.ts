import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Sessions live in ~/.parallax, so the tests get a home of their own. This has to happen before the server is imported.
export const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parallax-test-'));
process.env.HOME = process.env.USERPROFILE = home;
fs.mkdirSync(path.join(home, '.parallax'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));

/** By default Parallax starts two MCP servers with uvx. The tests replace them, so nothing is downloaded. */
export function configureMcp(servers: Record<string, { command: string; args?: string[] }> = {}) {
    const none = { command: path.join(home, 'no-such-program') };
    fs.writeFileSync(path.join(home, '.parallax', 'mcp-config.json'), JSON.stringify({ mcpServers: { git: none, fetch: none, ...servers } }));
}
configureMcp();

export const MODEL = 'vllm:stand-in';
export const APP = 'app://localhost';
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function until<T>(check: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
        const value = await check();
        if (value) return value;
        await sleep(20);
    }
    throw new Error(`Timed out waiting for ${what}`);
}

/**
 * A stand-in for a real model. It speaks the streaming API that vLLM, OpenAI and others share, and the
 * first word of the prompt decides what it does. No real model is used in these tests.
 */
export async function startModel() {
    const requests: { messages: any[]; tools: string[]; hungUp: boolean }[] = [];
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (req.method !== 'POST') return void res.writeHead(404).end(); // The list of models asks too.
        const { messages, tools = [] } = JSON.parse(body);
        const request = { messages, tools: tools.map((t: any) => t.function.name), hungUp: false };
        requests.push(request);
        res.on('close', () => { request.hungUp = !res.writableFinished; });

        // Real providers refuse a conversation in which a tool call was never answered.
        const open = new Set<string>();
        for (const m of messages) {
            if (m.role === 'tool') open.delete(m.tool_call_id);
            else if (open.size > 0) return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"unanswered tool call"}}');
            for (const call of m.tool_calls ?? []) open.add(call.id);
        }

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (delta: object, finish_reason: string | null = null) =>
            res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        const finish = (reason: string) => { send({}, reason); res.end('data: [DONE]\n\n'); };
        // Some models number their calls from zero in every answer, so the same id turns up in many threads.
        const callAll = (list: [name: string, args: object][]) => {
            list.forEach(([name, args], index) =>
                send({ tool_calls: [{ index, id: `functions.${name}:${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
            finish('tool_calls');
        };
        const call = (name: string, args: object) => callAll([[name, args]]);

        const last = messages.at(-1);
        if (last.role === 'tool') { send({ content: 'After the tool.' }); return finish('stop'); }
        const [word, ...rest] = String(last.content).split(' ');
        const text = rest.join(' ');
        if (word === 'Generate') { await sleep(200); send({ content: '"A Fitting Title."' }); return finish('stop'); }
        if (word === 'run') return call('RunCommand', { CommandLine: text, WaitMsBeforeAsync: 3000 });
        if (word === 'both') return callAll([['RunCommand', { CommandLine: text }], ['CreatePlan', { name: 'A plan' }]]);
        if (word === 'delegate') return call('Subagent', { prompt: text, model: MODEL });
        if (word === 'todos') return call('TodoWrite', { merge: false, todos: ['one', 'two'].map(id => ({ id, content: id, status: 'pending' })) });
        if (word === 'plan') return call('SwitchMode', { target_mode_id: 'plan' });
        if (word === 'call') return callAll(JSON.parse(text));
        if (word === 'mcp') return call('extra_echo', { text });
        if (word === 'ask') return call('AskQuestion', { questions: [{ id: 'q', prompt: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] });
        if (word === 'break') { send({ content: 'Half an ' }); await sleep(20); return void res.destroy(); }
        if (word === 'count') {
            for (let i = 0; i < Number(text) && !res.destroyed; i++) { send({ content: `${i} ` }); await sleep(20); }
            return finish('stop');
        }
        send({ content: '<think>Hm.' });
        send({ content: '</think>' });
        send({ content: 'Hello ' });
        send({ content: 'there' });
        finish('stop');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.VLLM_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    process.env.OPENAI_API_KEY = 'not-a-key';
    return { requests, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Talks to the server the way the desktop app does, Origin header included. */
export function client(url: string) {
    const headers = { origin: APP, 'content-type': 'application/json' };
    const post = (route: string, body: object = {}, signal?: AbortSignal) =>
        fetch(url + route, { method: 'POST', headers, body: JSON.stringify(body), signal });

    /** Reads a stream of events in the background. `hangUp` drops the connection, as Stop does in the app. */
    const stream = (open: (signal: AbortSignal) => Promise<Response>) => {
        const controller = new AbortController();
        const events: any[] = [];
        let status = 0;
        const ended = (async () => {
            try {
                const res = await open(controller.signal);
                status = res.status;
                let buffer = '';
                for await (const chunk of res.body!.pipeThrough(new TextDecoderStream() as any) as any) {
                    const lines = (buffer + chunk).split('\n');
                    buffer = lines.pop()!;
                    for (const line of lines) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
                }
            } catch (err) {
                if (!controller.signal.aborted) throw err;
            }
            return events;
        })();
        return {
            events,
            ended,
            get status() { return status; },
            hangUp: () => controller.abort(),
            next: (type: string) => until(() => events.find(e => e.type === type), `a ${type} event`)
        };
    };

    return {
        post,
        get: (route: string, extra: Record<string, string> = {}) => fetch(url + route, { headers: { origin: APP, ...extra } }),
        json: (route: string) => fetch(url + route, { headers: { origin: APP } }).then(r => r.json() as Promise<any>),
        delete: (route: string) => fetch(url + route, { method: 'DELETE', headers }),
        prompt: (sessionId: string, prompt: string, extra: object = {}) =>
            stream(signal => post('/prompt', { prompt, sessionId, model: MODEL, cwd: home, mode: 'agent', yolo: false, username: '', ...extra }, signal)),
        attach: (sessionId: string) => stream(signal => fetch(`${url}/sessions/${sessionId}/events`, { headers: { origin: APP }, signal }))
    };
}

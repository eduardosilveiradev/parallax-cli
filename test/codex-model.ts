import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for OpenAI's Responses API, for Codex to talk to. The first word of the prompt decides what it
 * does, and `js` hands its text to Codex as the script that current models use to call tools.
 */
export async function startCodexModel() {
    const requests: { model: string; input: any[] }[] = [];
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (!req.url!.endsWith('/responses') || !body) return void res.writeHead(404).end();
        const { model, input } = JSON.parse(body);
        requests.push({ model, input });

        const id = `resp_${requests.length}`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, fields: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
        const done = (item: object) => send('response.output_item.done', { output_index: 0, item });
        const finish = () => {
            send('response.completed', { response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: null, output_tokens_details: null } } });
            res.end();
        };
        const say = (text: string) => {
            const item = { type: 'message', role: 'assistant', id: `msg_${id}` };
            send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
            for (const delta of text.split(/(?<= )/)) send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta });
            done({ ...item, content: [{ type: 'output_text', text }] });
        };
        const js = (code: string) => done({ type: 'custom_tool_call', id: `ct_${id}`, call_id: `call_${id}`, namespace: 'functions', name: 'exec', input: code });

        send('response.created', { response: { id } });
        const agents = (name: string, args: object) => done({ type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, namespace: 'collaboration', name, arguments: JSON.stringify(args) });
        const last = input.at(-1);
        if (input.at(-2)?.name === 'spawn_agent') { agents('wait_agent', { timeout_ms: 10000 }); return finish(); }
        if (!['message', 'agent_message'].includes(last.type)) { say('After the tool.'); return finish(); }
        const prompt = last.content.map((c: any) => c.encrypted_content ?? c.text).join('').replace(/^[\s\S]*Payload:\n/, '');
        const [word, ...rest] = prompt.split(' ');
        const text = rest.join(' ');
        if (word === 'Generate') say('"A Codex Title."');
        else if (word === 'think') {
            const item = { type: 'reasoning', id: `rs_${id}` };
            send('response.output_item.added', { output_index: 0, item: { ...item, summary: [] } });
            send('response.reasoning_summary_part.added', { item_id: item.id, output_index: 0, summary_index: 0 });
            send('response.reasoning_summary_text.delta', { item_id: item.id, output_index: 0, summary_index: 0, delta: 'Hm.' });
            done({ ...item, summary: [{ type: 'summary_text', text: 'Hm.' }] });
            say('Hello there');
        } else if (word === 'js') js(text);
        else if (word === 'run') { say('Let me look.'); js(`text(await tools.exec_command({ cmd: ${JSON.stringify(text)} }))`); }
        else if (word === 'delegate') agents('spawn_agent', { task_name: 'helper', message: text });
        else if (word === 'fail') return void res.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id, error: { code: 'invalid_prompt', message: 'The stand-in failed.' } } })}\n\n`);
        else if (word === 'count') {
            const item = { type: 'message', role: 'assistant', id: `msg_${id}` };
            send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
            for (let i = 0; !res.destroyed && i < 500; i++) {
                send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: `${i} ` });
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        } else say('Hello there');
        finish();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        requests,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        /** Everything that was said in the last request with this text in it, as [role, text]. */
        heard: (marker: string) => requests.findLast(r => JSON.stringify(r.input).includes(marker))!.input
            .filter(i => i.type === 'message')
            .map(i => [i.role, i.content.map((c: any) => c.text).join('')] as [string, string])
            .filter(([, text]) => !text.startsWith('<')), // what Codex adds itself
        close: () => { server.closeAllConnections(); server.close(); }
    };
}

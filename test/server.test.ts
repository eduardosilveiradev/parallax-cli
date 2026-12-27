import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { APP, client, configureMcp, home, MODEL, sleep, startModel, until } from './helpers.js';

let model: Awaited<ReturnType<typeof startModel>>;
let server: http.Server;
let port: number;
let api: ReturnType<typeof client>;
let shutdowns = 0;

const file = (id: string) => path.join(home, '.parallax', `${id}.json`);
const saved = (id: string) => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const types = (events: any[]) => events.map(e => e.type);

before(async () => {
    console.log = console.error = () => {};
    model = await startModel();
    const { createApp } = await import('../src/server/app.js');
    const { app } = createApp({ sessionId: 'default1', defaultModel: MODEL, origins: [APP], onShutdown: () => { shutdowns++; } });
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    api = client(`http://127.0.0.1:${port}`);
});
after(() => {
    server.closeAllConnections();
    server.close();
    model.close();
});

// What the desktop app relies on

test('a prompt streams thinking and text, then the thread gets a title', async () => {
    const events = await api.prompt('hello', 'hello').ended;
    assert.deepEqual(types(events), ['thinking-delta', 'text-delta', 'text-delta', 'finish-step', 'done']);
    assert.equal(events[1].text + events[2].text, 'Hello there');
    assert.equal(events[1].id, events[2].id);
    assert.deepEqual(events.at(-1), { type: 'done', todos: [] });

    const history = await api.json('/history/hello');
    assert.deepEqual(history.blocks.map((b: any) => [b.type, b.text]), [['user', 'hello'], ['thinking', 'Hm.'], ['assistant', 'Hello there']]);
    assert.equal(history.blocks[2].id, events[1].id);
    assert.deepEqual(history.messages.map((m: any) => m.role), ['user', 'model']);
    assert.equal(history.cwd, home);
    assert.equal(history.running, false);

    const session = await until(async () => (await api.json('/sessions')).find((s: any) => s.id === 'hello' && s.threadName), 'a title');
    assert.equal(session.displayName, 'A Fitting Title');
    assert.equal(session.messageCount, 2);
});

test('a title that arrives late does not undo the next message', async () => {
    await api.prompt('late', 'hello').ended;
    await api.prompt('late', 'hello again').ended;
    await until(() => saved('late').threadName, 'a title');
    assert.equal(saved('late').blocks.filter((b: any) => b.type === 'user').length, 2);
    assert.equal(saved('late').messages.length, 4);
});

test('an approved command runs and its result is streamed', async () => {
    const run = api.prompt('approve', `run echo yes > ${home}/approved`);
    const call = await run.next('tool-call');
    assert.deepEqual([call.name, call.awaitConfirm, call.awaitUserInput], ['RunCommand', true, false]);
    assert.equal(fs.existsSync(`${home}/approved`), false);
    assert.equal((await api.post('/confirm', { toolCallId: call.id, approve: true })).status, 200);

    const events = await run.ended;
    assert.deepEqual(types(events), ['tool-call', 'tool-result', 'finish-step', 'text-delta', 'finish-step', 'done']);
    assert.equal(events[1].id, call.id);
    assert.equal(events[1].output.success, true);
    assert.equal(fs.existsSync(`${home}/approved`), true);
    assert.equal((await api.post('/confirm', { toolCallId: call.id, approve: true })).status, 404);
});

test('a refused command does not run', async () => {
    const run = api.prompt('refuse', `run touch ${home}/refused`);
    const call = await run.next('tool-call');
    await api.post('/confirm', { toolCallId: call.id, approve: false });
    const events = await run.ended;
    assert.match(events[1].output.error, /rejected/);
    assert.equal(fs.existsSync(`${home}/refused`), false);
});

test('auto-accept skips the approval', async () => {
    const events = await api.prompt('yolo', 'run echo hi', { yolo: true }).ended;
    assert.equal(events[0].awaitConfirm, false);
    assert.equal(events[1].output.success, true);
});

test("a subagent's command asks for approval too", async () => {
    const run = api.prompt('subagent', `delegate run touch ${home}/delegated`);
    const call = await until(() => run.events.find(e => e.name === 'RunCommand'), "the subagent's call");
    assert.equal(call.awaitConfirm, true);
    await api.post('/confirm', { toolCallId: call.id, approve: true });
    const events = await run.ended;
    assert.equal(events.at(-1).type, 'done');
    assert.equal(events.find(e => e.type === 'tool-result' && e.output.answer).output.answer, 'After the tool.');
    assert.equal(fs.existsSync(`${home}/delegated`), true);
});

test("a subagent's question reaches the app too", async () => {
    const run = api.prompt('subagent-question', 'delegate ask');
    const question = await until(() => run.events.find(e => e.name === 'AskQuestion'), "the subagent's question");
    await api.post('/tool-response', { toolCallId: question.id, payload: { answers: { q: 'b' } } });
    const events = await run.ended;
    assert.deepEqual(events.find(e => e.type === 'tool-result' && e.id === question.id).output.answers, { q: 'b' });
    assert.equal(events.at(-1).type, 'done');
});

test('questions, todos and mode changes reach the app', async () => {
    const asked = api.prompt('ask', 'ask');
    const question = await asked.next('tool-call');
    assert.deepEqual([question.awaitUserInput, question.uiHint], [true, 'askQuestion']);
    assert.equal((await api.post('/tool-response', { toolCallId: question.id, payload: { answers: { q: 'a' } } })).status, 200);
    assert.deepEqual((await asked.ended)[1].output, { success: true, answers: { q: 'a' } });

    const todos = (await api.prompt('todos', 'todos').ended).at(-1).todos;
    assert.deepEqual(todos.map((t: any) => t.id), ['one', 'two']);
    todos[0].status = 'completed';
    await api.post('/sessions/todos/todos', { todos });
    assert.equal((await api.json('/history/todos')).todos[0].status, 'completed');

    const switched = await api.prompt('mode', 'plan').ended;
    assert.deepEqual(switched.find(e => e.type === 'mode-change'), { type: 'mode-change', mode: 'plan' });
    assert.equal((await api.json('/history/mode')).mode, 'plan');
    await api.post('/mode', { sessionId: 'mode', mode: 'debug' });
    assert.equal(saved('mode').mode, 'debug');
});

test('a model that fails halfway is reported, and stays in the history', async () => {
    const run = api.prompt('broken', 'break');
    const events = await run.ended;
    assert.equal(run.status, 200);
    assert.deepEqual(types(events), ['text-delta', 'error']);
    assert.match(saved('broken').blocks.at(-1).text, /^Error: /);
    assert.equal((await api.prompt('broken', 'hello').ended).at(-1).type, 'done');
});

test('an unknown provider setup is reported in the stream', async () => {
    const key = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const events = await api.prompt('nokey', 'hello', { model: 'openai:x' }).ended;
    process.env.OPENAI_API_KEY = key;
    assert.deepEqual(types(events), ['error']);
});

// Several threads at once, which the app does since parallax-desktop #3

test('an approval reaches only its own thread', async () => {
    const one = api.prompt('side-1', `run touch ${home}/side-1`);
    const two = api.prompt('side-2', `run touch ${home}/side-2`);
    const [first, second] = [await one.next('tool-call'), await two.next('tool-call')];
    assert.notEqual(first.id, second.id, 'the model gave both calls the same id');

    await api.post('/confirm', { toolCallId: second.id, approve: true });
    assert.equal((await two.ended).at(-1).type, 'done');
    assert.deepEqual([fs.existsSync(`${home}/side-1`), fs.existsSync(`${home}/side-2`)], [false, true]);
    assert.equal((await api.json('/history/side-1')).running, true);

    await api.post('/confirm', { toolCallId: first.id, approve: false });
    await one.ended;
    assert.equal(fs.existsSync(`${home}/side-1`), false);
});

test('an answer reaches only its own thread', async () => {
    const one = api.prompt('quiz-1', 'ask');
    const two = api.prompt('quiz-2', 'ask');
    const [first, second] = [await one.next('tool-call'), await two.next('tool-call')];
    await api.post('/tool-response', { toolCallId: second.id, payload: { answers: { q: 'b' } } });
    assert.deepEqual((await two.ended)[1].output.answers, { q: 'b' });
    await api.post('/tool-response', { toolCallId: first.id, payload: { answers: { q: 'a' } } });
    assert.deepEqual((await one.ended)[1].output.answers, { q: 'a' });
});

test('stopping one thread leaves the others alone', async () => {
    const stopped = api.prompt('pair-1', 'count 500');
    const counting = api.prompt('pair-2', 'count 30');
    const waiting = api.prompt('pair-3', `run touch ${home}/pair-3`);
    const working = api.prompt('pair-4', `run sleep 0.5; touch ${home}/pair-4`, { yolo: true });
    await Promise.all([stopped.next('text-delta'), counting.next('text-delta'), working.next('tool-call')]);
    const call = await waiting.next('tool-call');
    stopped.hangUp();
    await until(async () => !(await api.json('/history/pair-1')).running, 'the first run to stop');

    assert.equal((await counting.ended).filter(e => e.type === 'text-delta').length, 30);
    assert.equal((await api.post('/confirm', { toolCallId: call.id, approve: true })).status, 200);
    assert.equal((await waiting.ended).at(-1).type, 'done');
    assert.equal((await working.ended).at(-1).type, 'done');
    assert.ok(fs.existsSync(`${home}/pair-3`) && fs.existsSync(`${home}/pair-4`));
});

// Stopping

test('hanging up stops the answer', async () => {
    const run = api.prompt('stop-text', 'count 500');
    await run.next('text-delta');
    run.hangUp();
    await until(async () => !(await api.json('/history/stop-text')).running, 'the run to stop');
    await until(() => model.requests.find(r => r.messages.at(-1).content === 'count 500')!.hungUp, 'the model to be cut off');
    const { blocks, messages } = saved('stop-text');
    await sleep(150);
    assert.deepEqual(saved('stop-text').blocks, blocks);
    assert.equal(messages.at(-1).parts[0].text, blocks.at(-1).text, 'the model still knows what it had said');
});

test('hanging up refuses what waits for approval, and the thread can go on', async () => {
    const run = api.prompt('stop-approval', `run touch ${home}/stopped`);
    const call = await run.next('tool-call');
    run.hangUp();
    await until(async () => !(await api.json('/history/stop-approval')).running, 'the run to stop');
    assert.equal((await api.post('/confirm', { toolCallId: call.id, approve: true })).status, 404);
    assert.equal(saved('stop-approval').blocks.at(-1).call.status, 'done');
    // The stand-in model refuses unanswered tool calls, so this also checks what was saved.
    assert.equal((await api.prompt('stop-approval', 'hello').ended).at(-1).type, 'done');
    assert.equal(fs.existsSync(`${home}/stopped`), false);
});

test('nothing else in the same answer starts after a stop', async () => {
    const plans = path.join(home, '.parallax', 'brain');
    const run = api.prompt('stop-both', 'both echo hi');
    await until(() => run.events.find(e => e.name === 'CreatePlan'), 'the second call');
    run.hangUp();
    await sleep(200);
    assert.equal(fs.existsSync(plans), false);

    const again = api.prompt('stop-both', 'both echo hi');
    await until(() => again.events.find(e => e.name === 'CreatePlan'), 'the second call');
    await api.post('/confirm', { toolCallId: again.events[0].id, approve: true });
    assert.equal((await again.ended).at(-1).type, 'done');
    assert.equal(fs.readdirSync(plans).length, 1);
});

test('hanging up kills a running command', async () => {
    const run = api.prompt('stop-command', `run echo > ${home}/begun; sleep 1; touch ${home}/survived`, { yolo: true });
    await until(() => fs.existsSync(`${home}/begun`), 'the command to begin');
    run.hangUp();
    await sleep(1300);
    assert.equal(fs.existsSync(`${home}/survived`), false);
});

test('a question that was stopped can no longer be answered', async () => {
    const run = api.prompt('stop-question', 'ask');
    const question = await run.next('tool-call');
    run.hangUp();
    await until(async () => !(await api.json('/history/stop-question')).running, 'the run to stop');
    assert.equal((await api.post('/tool-response', { toolCallId: question.id, payload: { answers: {} } })).status, 404);
});

// Runs that outlive the window

test('a detached run goes on without a reader, and a new window catches up', async () => {
    const first = api.prompt('detached', 'count 40', { detach: true });
    await first.next('text-delta');
    first.hangUp();
    await sleep(100);

    const second = api.attach('detached');
    const snapshot = await second.next('snapshot');
    assert.equal(snapshot.running, true);
    const events = await second.ended;
    assert.equal(events.at(-1).type, 'done');

    // Applying the events to the snapshot, as the app does, gives the whole answer with nothing twice.
    const { id, text } = snapshot.blocks.at(-1);
    const rest = events.filter(e => e.type === 'text-delta');
    assert.ok(rest.every(e => e.id === id));
    const whole = Array.from({ length: 40 }, (_, i) => `${i} `).join('');
    assert.equal(text + rest.map(e => e.text).join(''), whole);
    assert.equal(saved('detached').blocks.at(-1).text, whole);
});

test('an approval waits for the window to come back', async () => {
    const first = api.prompt('detached-approval', `run touch ${home}/later`, { detach: true });
    await first.next('tool-call');
    first.hangUp();
    await sleep(100);

    const second = api.attach('detached-approval');
    const block = (await second.next('snapshot')).blocks.at(-1);
    assert.deepEqual([block.awaitConfirm, block.call.status], [true, 'calling']);
    assert.equal((await api.json('/sessions')).find((s: any) => s.id === 'detached-approval').running, true);
    await api.post('/confirm', { toolCallId: block.id, approve: true });
    assert.equal((await second.ended).at(-1).type, 'done');
    assert.equal(fs.existsSync(`${home}/later`), true);
});

test('a detached run stops when told to', async () => {
    const run = api.prompt('detached-stop', 'count 500', { detach: true });
    await run.next('text-delta');
    assert.deepEqual(await (await api.post('/sessions/detached-stop/stop')).json(), { success: true, stopped: true });
    assert.equal((await run.ended).at(-1).stopped, true);
    assert.deepEqual(await (await api.post('/sessions/detached-stop/stop')).json(), { success: true, stopped: false });
});

test('attaching to a finished session gives the snapshot and ends', async () => {
    await api.prompt('finished', 'hello').ended;
    const events = await api.attach('finished').ended;
    assert.deepEqual(types(events), ['snapshot']);
    assert.equal(events[0].running, false);
});

test('a session has one run at a time', async () => {
    const run = api.prompt('busy', 'count 500');
    await run.next('text-delta');
    const second = api.prompt('busy', 'hello');
    await second.ended;
    assert.equal(second.status, 409);
    // Stop followed at once by a new message works.
    run.hangUp();
    void api.post('/sessions/busy/stop');
    await sleep(20);
    assert.equal((await api.prompt('busy', 'hello').ended).at(-1).type, 'done');
});

test('deleting a session ends its run and its file stays gone', async () => {
    const run = api.prompt('deleted', 'count 500', { detach: true });
    await run.next('text-delta');
    assert.equal((await api.delete('/sessions/deleted')).status, 200);
    await run.ended;
    await sleep(100);
    assert.equal(fs.existsSync(file('deleted')), false);
});

test('changes made during a run are kept', async () => {
    const run = api.prompt('edited', 'count 30');
    await run.next('text-delta');
    await api.post('/sessions/edited/todos', { todos: [{ id: 'mine', content: 'mine', status: 'pending' }] });
    assert.equal((await run.ended).at(-1).todos[0].id, 'mine');
    assert.equal(saved('edited').todos[0].id, 'mine');
});

test('the server only hands over its port when nothing is running', async () => {
    const run = api.prompt('handover', 'count 500');
    await run.next('text-delta');
    assert.equal((await api.post('/shutdown')).status, 409);
    assert.equal(shutdowns, 0);
    run.hangUp();
    await until(async () => (await api.post('/shutdown')).status === 200, 'the hand-over');
    await until(() => shutdowns, 'the shutdown');
});

// Keeping websites out

function raw(headers: Record<string, string>, route = '/sessions', method = 'GET') {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, res => {
            res.resume();
            resolve({ status: res.statusCode!, headers: res.headers });
        });
        req.on('error', reject);
        req.end();
    });
}

test("the app's own pages get in", async () => {
    const res = await raw({ origin: APP });
    assert.deepEqual([res.status, res.headers['access-control-allow-origin']], [200, APP]);
    const preflight = await raw({ origin: APP, 'access-control-request-method': 'DELETE' }, '/sessions/x', 'OPTIONS');
    assert.equal(preflight.status, 204);
    assert.match(String(preflight.headers['access-control-allow-methods']), /DELETE/);
    assert.equal((await raw({ host: `localhost:${port}` })).status, 200, 'programs outside a browser, like the Electron shell');
});

test('other pages are refused', async () => {
    const strangers: Record<string, string>[] = [
        { origin: 'https://example.com' },
        { origin: 'null' },
        { origin: 'http://localhost:3000' }, // only for `next dev`, see server.ts
        { origin: 'http://localhost:8080' },
        { origin: 'app://localhost.example.com' },
        { 'sec-fetch-site': 'cross-site' },
        { 'sec-fetch-site': 'same-site' }
    ];
    for (const headers of strangers) {
        for (const method of ['GET', 'OPTIONS', 'POST']) {
            const res = await raw(headers, method === 'GET' ? '/sessions' : '/prompt', method);
            assert.equal(res.status, 403, `${method} ${JSON.stringify(headers)}`);
            assert.equal(res.headers['access-control-allow-origin'], undefined);
        }
    }
});

test('a domain that points at this machine is refused', async () => {
    assert.equal((await raw({ host: `rebound.example.com:${port}` })).status, 403);
    assert.equal((await raw({ host: `rebound.example.com:${port}`, origin: APP })).status, 403);
    assert.equal((await raw({ host: `localhost:${port + 1}` })).status, 403);
});

// Files

test('session ids cannot leave the sessions folder', async () => {
    fs.writeFileSync(path.join(home, 'outside.json'), '{"blocks":[]}');
    const before = fs.readFileSync(path.join(home, '.parallax', 'mcp-config.json'), 'utf8');
    for (const id of ['..%2Foutside', '..%5Coutside', 'a.b', '%00', 'a%2Fb', 'x'.repeat(200), 'mcp-config']) {
        assert.equal((await api.get(`/history/${id}`)).status, 400, id);
        assert.equal((await api.get(`/sessions/${id}/events`)).status, 400, id);
        assert.equal((await api.delete(`/sessions/${id}`)).status, 400, id);
        assert.equal((await api.post(`/sessions/${id}/todos`, { todos: [] })).status, 400, id);
        assert.equal((await api.post('/prompt', { prompt: 'hello', sessionId: decodeURIComponent(id) })).status, 400, id);
        assert.equal((await api.post('/mode', { mode: 'agent', sessionId: decodeURIComponent(id) })).status, 400, id);
    }
    assert.equal(fs.existsSync(path.join(home, 'outside.json')), true);
    assert.equal(fs.readFileSync(path.join(home, '.parallax', 'mcp-config.json'), 'utf8'), before);
    assert.equal((await api.json('/sessions')).some((s: any) => s.id === 'mcp-config'), false, 'settings are not a session');
});

test('files from the terminal app and from the old server still open', async () => {
    // The terminal app saves only these two, and very old files group their calls in one `tool` block.
    fs.writeFileSync(file('terminal'), JSON.stringify({
        blocks: [{ type: 'user', id: '1', text: 'hi' }, { type: 'tool', calls: [{ id: 'c', name: 'ListDir', args: {}, status: 'done' }] }],
        messages: [{ role: 'user', parts: [{ text: 'hi' }] }]
    }));
    const terminal = await api.json('/history/terminal');
    assert.equal(terminal.blocks.length, 2);
    assert.deepEqual([terminal.todos, terminal.mode], [[], 'agent']);

    // The old server could leave a call open for good when it was killed.
    const functionCall = { id: 'open', name: 'RunCommand', args: {} };
    fs.writeFileSync(file('killed'), JSON.stringify({
        blocks: [{ type: 'user', id: '1', text: 'hi' }, { type: 'tool-call', id: 'open', awaitConfirm: true, call: { ...functionCall, status: 'calling' } }],
        messages: [{ role: 'user', parts: [{ text: 'hi' }] }, { role: 'model', parts: [{ functionCall }] }],
        extra: 'kept'
    }));
    const killed = await api.json('/history/killed');
    assert.deepEqual([killed.blocks[1].awaitConfirm, killed.blocks[1].call.status], [undefined, 'done']);
    assert.equal((await api.prompt('killed', 'hello').ended).at(-1).type, 'done');
    assert.equal(saved('killed').extra, 'kept');
});

test('a damaged file is left alone and does not hide the others', async () => {
    fs.writeFileSync(file('damaged'), '{"blocks": [');
    assert.equal((await api.get('/history/damaged')).status, 500);
    const run = api.prompt('damaged', 'hello');
    await run.ended;
    assert.equal(run.status, 500);
    assert.equal(fs.readFileSync(file('damaged'), 'utf8'), '{"blocks": [');
    assert.ok((await api.json('/sessions')).length > 3);
});

test('MCP servers are closed when the run is over', async () => {
    const pids = path.join(home, 'mcp-pids');
    configureMcp({ extra: { command: process.execPath, args: ['--import', 'tsx', path.resolve('test/mcp-server.ts'), pids] } });
    const run = api.prompt('mcp', 'mcp hello');
    const call = await run.next('tool-call');
    configureMcp();
    assert.equal(call.awaitConfirm, true, 'an MCP tool asks first');
    await api.post('/confirm', { toolCallId: call.id, approve: true });
    const events = await run.ended;
    assert.equal(events.find(e => e.type === 'tool-result').output.content[0].text, 'hello');
    const alive = () => { try { return process.kill(Number(fs.readFileSync(pids, 'utf8')), 0); } catch { return false; } };
    await until(() => !alive(), 'the MCP server to exit');
});

test('bad requests get a reason', async () => {
    assert.equal((await api.post('/prompt', { sessionId: 'x' })).status, 400);
    assert.equal((await api.post('/mode', { sessionId: 'x', mode: 'root' })).status, 400);
    assert.equal((await api.post('/confirm', {})).status, 400);
    assert.equal((await api.post('/tool-response', {})).status, 400);
    assert.deepEqual(await api.json('/ping'), { status: 'ok', app: 'parallax', pid: process.pid, sessionId: 'default1' });
});

// Approvals and tools as a whole chat sees them

const project = path.join(home, 'project');
const call = (...calls: [name: string, args: object][]) => `call ${JSON.stringify(calls)}`;

test('a read outside the project asks, one inside does not', async () => {
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'inside'), 'project text');
    fs.writeFileSync(path.join(home, 'outside'), 'private text');
    const run = api.prompt('reads', call(['ViewFile', { AbsolutePath: 'inside' }], ['ViewFile', { AbsolutePath: '../outside' }]), { cwd: project });
    const [inside, outside] = await until(() => run.events.filter(e => e.type === 'tool-call').length === 2 && run.events, 'both calls');
    assert.deepEqual([inside.awaitConfirm, outside.awaitConfirm], [false, true]);
    await api.post('/confirm', { toolCallId: outside.id, approve: false });
    const events = await run.ended;
    const output = (id: string) => events.find(e => e.type === 'tool-result' && e.id === id).output;
    assert.equal(output(inside.id).content, 'project text');
    assert.match(output(outside.id).error, /rejected/);
});

test('a web address is not fetched before the user agrees', async () => {
    let visits = 0;
    const site = http.createServer((_req, res) => { visits++; res.end('hello'); });
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
    const run = api.prompt('web', call(['ReadUrlContent', { url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` }]), { cwd: project });
    const asked = await run.next('tool-call');
    await sleep(100);
    assert.deepEqual([asked.awaitConfirm, visits], [true, 0]);
    await api.post('/confirm', { toolCallId: asked.id, approve: true });
    assert.equal((await run.ended).find(e => e.type === 'tool-result').output.content, 'hello');
    assert.equal(visits, 1);
    site.closeAllConnections();
    site.close();
});

test('a tool that does not exist asks nothing', async () => {
    for (const name of ['Nope', 'constructor']) {
        const events = await api.prompt('no-tool', call([name, {}])).ended;
        assert.equal(events[0].awaitConfirm, false);
        assert.match(events[1].output.error, /not found/);
    }
});

test('a big file does not cost the chat its memory', async () => {
    fs.writeFileSync(path.join(project, 'big'), 'a line of a big file\n'.repeat(100_000));
    await api.prompt('big', 'hello', { cwd: project }).ended;
    assert.equal((await api.prompt('big', call(['ViewFile', { AbsolutePath: 'big' }]), { cwd: project }).ended).at(-1).type, 'done');
    const seen = model.requests.filter(r => r.tools.length > 0).at(-1)!.messages;
    assert.deepEqual(seen.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'tool']);
    assert.equal(saved('big').messages.length, 6);
});

test('a chat that outgrows the window goes on with its last prompt', async () => {
    fs.writeFileSync(path.join(project, 'part'), 'x'.repeat(90_000));
    const reads = call(...Array.from({ length: 8 }, () => ['ViewFile', { AbsolutePath: 'part' }] as [string, object]));
    await api.prompt('long-chat', 'hello', { cwd: project }).ended;
    assert.equal((await api.prompt('long-chat', reads, { cwd: project }).ended).at(-1).type, 'done');
    assert.equal(model.requests.filter(r => r.tools.length > 0).at(-1)!.messages.find(m => m.role === 'user').content, reads);
    assert.equal(saved('long-chat').messages[0].parts[0].text, reads);
});

test('subagents use the model of the chat and start no agents, and a read-only one only reads', async () => {
    model.requests.length = 0;
    const events = await api.prompt('agents', call(['Subagent', { prompt: 'hello' }], ['Task', { description: 'look', prompt: call(['RunCommand', { CommandLine: `touch ${home}/read-only` }]), readonly: true }]), { yolo: true, cwd: project }).ended;
    assert.equal(events.filter(e => e.type === 'tool-result' && e.output.success).length, 2);
    const [free, readonly] = ['hello', 'call '].map(start => model.requests.find(r => r.messages.at(-1).role === 'user' && r.messages.at(-1).content.startsWith(start) && !r.messages.at(-1).content.includes('Subagent') && !r.tools.includes('Task'))!.tools);
    assert.ok(free.includes('RunCommand') && !free.includes('Subagent') && !free.includes('SwitchMode'));
    assert.deepEqual([...readonly].sort(), ['AskQuestion', 'GrepSearch', 'ListDir', 'ReadUrlContent', 'SearchWeb', 'ViewFile']);
    assert.equal(fs.existsSync(`${home}/read-only`), false);
});

test('deleting a chat ends what it left running', { skip: process.platform === 'win32' && 'This uses a POSIX shell' }, async () => {
    await api.prompt('dev-server', call(['RunCommand', { CommandLine: `(sleep 60 & echo $! > ${home}/dev-pid; wait) && echo done`, WaitMsBeforeAsync: 300 }]), { yolo: true, cwd: project }).ended;
    const pid = Number(fs.readFileSync(`${home}/dev-pid`, 'utf8'));
    assert.equal(process.kill(pid, 0), true);
    await api.delete('/sessions/dev-server');
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'it to end');
});

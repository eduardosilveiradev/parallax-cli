import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { APP, client, home, MODEL, sleep, startModel, until } from './helpers.js';
import { startCodexModel } from './codex-model.js';

// These run the real `codex app-server`, with a stand-in for the model behind it. Codex gets a home of its own
// inside the tests' one, so no login is used and no prompt is sent to OpenAI.

const installed = spawnSync('codex', ['--version'], { shell: process.platform === 'win32' }).status === 0;
const real = { skip: !installed && 'Codex is not installed.' };
const CODEX = 'codex:gpt-6.3-astra';
const codexHome = path.join(home, '.codex');
const config = path.join(codexHome, 'config.toml');

let codexModel: Awaited<ReturnType<typeof startCodexModel>>;
let model: Awaited<ReturnType<typeof startModel>>;
let server: http.Server;
let api: ReturnType<typeof client>;

before(async () => {
    console.log = console.error = () => {};
    model = await startModel();
    codexModel = await startCodexModel();
    process.env.CODEX_HOME = codexHome;
    fs.mkdirSync(codexHome);
    fs.writeFileSync(config, [
        'model_provider = "stand-in"',
        '[model_providers.stand-in]',
        'name = "stand-in"',
        `base_url = "${codexModel.url}"`,
        'wire_api = "responses"',
        '[features]',
        'plugins = false', // or it downloads a list of them
        '[mcp_servers.extra]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ["--import", ${JSON.stringify(import.meta.resolve('tsx'))}, ${JSON.stringify(path.resolve('test/mcp-server.ts'))}, ${JSON.stringify(path.join(home, 'codex-mcp-pids'))}]`
    ].join('\n'));
    const { createApp } = await import('../src/server/app.js');
    const { app } = createApp({ sessionId: 'default1', defaultModel: MODEL, origins: [APP], onShutdown: () => {} });
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    api = client(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
after(() => {
    server.closeAllConnections();
    server.close();
    codexModel.close();
    model.close();
});

function folder(name: string) {
    const cwd = path.join(fs.realpathSync(home), 'work', name);
    fs.mkdirSync(cwd, { recursive: true });
    return cwd;
}
const sessionFile = (id: string) => path.join(home, '.parallax', `${id}.json`);
const saved = (id: string) => JSON.parse(fs.readFileSync(sessionFile(id), 'utf8'));
function prompt(id: string, text: string, extra: object = {}) {
    // A name keeps Codex from being asked for one. One test is about that.
    if (id !== 'c-hello' && !fs.existsSync(sessionFile(id))) fs.writeFileSync(sessionFile(id), '{"threadName":"Named"}');
    return api.prompt(id, text, { model: CODEX, cwd: folder(id), ...extra });
}
const calls = (events: any[]) => events.filter(e => e.type === 'tool-call');
const result = (events: any[], id: string) => events.find(e => e.type === 'tool-result' && e.id === id)?.output;
const approve = (id: string, yes = true) => api.post('/confirm', { toolCallId: id, approve: yes });
const call = (run: { events: any[] }, index: number) => until(() => calls(run.events)[index], `call ${index + 1}`);

test('its models are listed in a group of their own', real, async () => {
    const models = (await api.json('/models')).filter((m: any) => m.group === 'Codex');
    assert.ok(models.length > 0);
    assert.ok(models.every((m: any) => m.id.startsWith('codex:') && m.label && m.provider === 'openai'));
});

test('an answer streams with its thinking, and the thread gets a title', real, async () => {
    const events = await prompt('c-hello', 'think').ended;
    assert.deepEqual(events.map(e => e.type), ['thinking-delta', 'text-delta', 'text-delta', 'done']);
    assert.equal(events[1].text + events[2].text, 'Hello there');
    const history = await api.json('/history/c-hello');
    assert.deepEqual(history.blocks.map((b: any) => [b.type, b.text]), [['user', 'think'], ['thinking', 'Hm.'], ['assistant', 'Hello there']]);
    assert.deepEqual(history.messages.map((m: any) => m.role), ['user', 'model']);
    await until(async () => (await api.json('/sessions')).find((s: any) => s.id === 'c-hello' && s.displayName === 'A Codex Title'), 'a title');
});

test('a command waits for approval, then runs', real, async () => {
    const cwd = folder('c-run');
    const run = prompt('c-run', 'run echo yes > made; echo out');
    const command = await run.next('tool-call');
    assert.deepEqual([command.name, command.input, command.awaitConfirm], ['RunCommand', { CommandLine: 'echo yes > made; echo out' }, true]);
    await sleep(200);
    assert.equal(fs.existsSync(`${cwd}/made`), false);
    await approve(command.id);
    const events = await run.ended;
    assert.deepEqual(result(events, command.id), { success: true, output: 'Command exited with code 0.\nOutput:\nout\n' });
    assert.equal(fs.existsSync(`${cwd}/made`), true);
    // What Codex says before and after a command are two answers, not one.
    assert.deepEqual(saved('c-run').blocks.map((b: any) => b.text ?? b.call.name), ['run echo yes > made; echo out', 'Let me look.', 'RunCommand', 'After the tool.']);
});

test('even reading a file asks first', real, async () => {
    fs.writeFileSync(`${folder('c-read')}/notes`, 'secret');
    const run = prompt('c-read', 'run cat notes');
    const command = await run.next('tool-call');
    assert.equal(command.awaitConfirm, true);
    await approve(command.id, false);
    const events = await run.ended;
    assert.match(result(events, command.id).error, /rejected/);
    assert.equal(events.at(-1).type, 'done');
    assert.doesNotMatch(JSON.stringify(codexModel.requests.at(-1)), /secret/);
});

test('leaving the sandbox takes a second approval', real, async () => {
    // Codex may write to the system's temp folder, so this can't be next to the other folders.
    const outside = path.resolve('node_modules', `.parallax-test-${process.pid}`);
    after(() => fs.rmSync(outside, { force: true }));
    const run = prompt('c-outside', `run touch ${outside}`);
    const first = await call(run, 0);
    await approve(first.id);
    const second = await call(run, 1);
    assert.match(second.input.Reason, /sandbox/);
    assert.equal(fs.existsSync(outside), false);
    await approve(second.id);
    const events = await run.ended;
    assert.equal(result(events, second.id).success, true);
    assert.equal(result(events, first.id).success, true);
    assert.equal(fs.existsSync(outside), true);
});

const PATCH = ['*** Begin Patch', '*** Add File: new.txt', '+one', '+two', '*** Update File: old.txt', '@@', ' keep', '-before', '+after', '*** Delete File: gone.txt', '*** End Patch'].join('\n');
function patchFolder(id: string) {
    const cwd = folder(id);
    fs.writeFileSync(`${cwd}/old.txt`, 'keep\nbefore\n');
    fs.writeFileSync(`${cwd}/gone.txt`, 'bye\n');
    return cwd;
}

test('a change shows every file, and happens once all are approved', real, async () => {
    const cwd = patchFolder('c-patch');
    const run = prompt('c-patch', `js text(await tools.apply_patch(${JSON.stringify(PATCH)}))`);
    const cards = [await call(run, 0), await call(run, 1), await call(run, 2)];
    assert.ok(cards.every(c => c.awaitConfirm));
    const byName = Object.fromEntries(cards.map(c => [c.name, c.input]));
    assert.deepEqual(byName, {
        WriteToFile: { TargetFile: `${cwd}/new.txt`, CodeContent: 'one\ntwo\n' },
        ReplaceFileContent: { TargetFile: `${cwd}/old.txt`, TargetContent: '@@ -1,2 +1,2 @@\nkeep\nbefore', ReplacementContent: '@@ -1,2 +1,2 @@\nkeep\nafter' },
        DeleteFile: { TargetFile: `${cwd}/gone.txt` }
    });
    await approve(cards[0].id);
    await approve(cards[1].id);
    await sleep(200);
    assert.equal(fs.existsSync(`${cwd}/new.txt`), false);
    await approve(cards[2].id);
    const events = await run.ended;
    assert.ok(cards.every(c => result(events, c.id).success));
    assert.deepEqual(fs.readdirSync(cwd).sort(), ['new.txt', 'old.txt']);
    assert.equal(fs.readFileSync(`${cwd}/old.txt`, 'utf8'), 'keep\nafter\n');
});

test('refusing one file refuses the whole change', real, async () => {
    const cwd = patchFolder('c-patch-no');
    const run = prompt('c-patch-no', `js text(await tools.apply_patch(${JSON.stringify(PATCH)}))`);
    const cards = [await call(run, 0), await call(run, 1), await call(run, 2)];
    await approve(cards[0].id);
    await approve(cards[1].id, false);
    const events = await run.ended;
    assert.ok(cards.every(c => /rejected/.test(result(events, c.id).error)));
    assert.deepEqual(fs.readdirSync(cwd).sort(), ['gone.txt', 'old.txt']);
});

test('auto-accept asks nothing', real, async () => {
    const cwd = patchFolder('c-yolo');
    const events = await prompt('c-yolo', `js await tools.exec_command({ cmd: 'touch made' }); await tools.apply_patch(${JSON.stringify(PATCH)}); text(await tools.mcp__extra__echo({ text: 'hi' }))`, { yolo: true }).ended;
    assert.deepEqual(calls(events).map(c => [c.name, c.awaitConfirm]), [['RunCommand', false], ['WriteToFile', false], ['ReplaceFileContent', false], ['DeleteFile', false], ['extra_echo', false]]
        .sort((a, b) => calls(events).findIndex(c => c.name === a[0]) - calls(events).findIndex(c => c.name === b[0])));
    assert.ok(calls(events).every(c => result(events, c.id)));
    assert.deepEqual(fs.readdirSync(cwd).sort(), ['made', 'new.txt', 'old.txt']);
});

test("a folder's own rules can't approve commands, and it isn't marked as trusted", real, async () => {
    const cwd = folder('c-rules');
    execFileSync('git', ['init', '-q'], { cwd });
    fs.mkdirSync(`${cwd}/.codex/rules`, { recursive: true });
    fs.writeFileSync(`${cwd}/.codex/rules/default.rules`, 'prefix_rule(pattern=["touch"], decision="allow")\n');
    for (const round of [1, 2]) {
        const run = prompt('c-rules', `run touch made-${round}`);
        const command = await run.next('tool-call');
        assert.equal(command.awaitConfirm, true);
        await approve(command.id, false);
        await run.ended;
        assert.equal(fs.existsSync(`${cwd}/made-${round}`), false);
    }
    assert.doesNotMatch(fs.readFileSync(config, 'utf8'), /trust_level/);
});

test("the user's own Codex rules count, and the card has no buttons then", real, async () => {
    fs.mkdirSync(`${codexHome}/rules`, { recursive: true });
    const rules = `${codexHome}/rules/mine.rules`;
    fs.writeFileSync(rules, 'prefix_rule(pattern=["touch"], decision="allow")\n');
    const events = await prompt('c-mine', 'run touch made').ended;
    fs.rmSync(rules);
    assert.deepEqual(calls(events).map(c => c.awaitConfirm), [false]);
    assert.equal(result(events, calls(events)[0].id).success, true);
});

test('a tool from an MCP server asks too', real, async () => {
    const run = prompt('c-mcp', "js text(await tools.mcp__extra__echo({ text: 'hi' }))");
    const tool = await run.next('tool-call');
    assert.deepEqual([tool.name, tool.input, tool.awaitConfirm], ['extra_echo', { text: 'hi' }, true]);
    await approve(tool.id);
    assert.equal(result(await run.ended, tool.id).content[0].text, 'hi');
});

test('two commands at once get two cards, and two chats run side by side', real, async () => {
    const both = prompt('c-both', "js await Promise.allSettled(['a', 'b'].map(f => tools.exec_command({ cmd: 'touch ' + f })))");
    const other = prompt('c-other', 'run touch c');
    const [first, second, third] = [await call(both, 0), await call(both, 1), await call(other, 0)];
    assert.ok([first, second, third].every(c => c.awaitConfirm));
    await approve(third.id);
    assert.equal((await other.ended).at(-1).type, 'done');
    assert.equal((await api.json('/history/c-both')).running, true);
    await approve(first.id);
    await approve(second.id, false);
    await both.ended;
    const made = (id: string) => ['a', 'b', 'c'].filter(f => fs.existsSync(`${folder(id)}/${f}`));
    assert.deepEqual(made('c-both'), [first.input.CommandLine.split(' ')[1]]);
    assert.deepEqual(made('c-other'), ['c']);
});

test("a Codex subagent's command asks for approval", real, async () => {
    const run = prompt('c-helper', "delegate js await tools.exec_command({ cmd: 'touch made' })");
    const command = await run.next('tool-call');
    assert.deepEqual([command.name, command.input.CommandLine, command.awaitConfirm], ['RunCommand', 'touch made', true]);
    assert.equal(fs.existsSync(`${folder('c-helper')}/made`), false);
    await approve(command.id);
    const events = await run.ended;
    assert.equal(result(events, command.id).success, true);
    assert.equal(fs.existsSync(`${folder('c-helper')}/made`), true);
    assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), 'Hello there', "the helper's own words, `After the tool.`, are left out");
});

test('Stop ends the answer and the command, and the thread goes on', real, async () => {
    const cwd = folder('c-stop');
    const run = prompt('c-stop', 'run touch begun; sleep 1; touch survived', { yolo: true, detach: true });
    await until(() => fs.existsSync(`${cwd}/begun`), 'the command to begin');
    await api.post('/sessions/c-stop/stop');
    assert.equal((await run.ended).at(-1).stopped, true);
    const { id } = saved('c-stop').codex;
    assert.equal((await prompt('c-stop', 'hello again').ended).at(-1).type, 'done');
    assert.equal(saved('c-stop').codex.id, id);
    assert.ok(codexModel.heard('hello again').some(([role, text]) => role === 'user' && text.startsWith('run touch begun')));
    await sleep(1000);
    assert.equal(fs.existsSync(`${cwd}/survived`), false);
});

test('Stop in the middle of a sentence, and while a card waits', real, async () => {
    const counting = prompt('c-count', 'count');
    await counting.next('text-delta');
    counting.hangUp();
    await until(async () => !(await api.json('/history/c-count')).running, 'the run to stop');
    assert.match(saved('c-count').messages.at(-1).parts[0].text, /^0 /);

    const waiting = prompt('c-wait', 'run touch made');
    const command = await waiting.next('tool-call');
    waiting.hangUp();
    await until(async () => !(await api.json('/history/c-wait')).running, 'the run to stop');
    assert.equal((await approve(command.id)).status, 404);
    assert.equal(saved('c-wait').blocks.at(-1).call.status, 'done');
    assert.equal(fs.existsSync(`${folder('c-wait')}/made`), false);
});

const alive = (pidFile: string) => { try { return process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); } catch { return false; } };

test('a command left running stays until the thread is deleted', real, async () => {
    const pid = `${folder('c-server')}/pid`;
    const events = await prompt('c-server', "js text(await tools.exec_command({ cmd: 'echo $$ > pid; exec sleep 60', yield_time_ms: 500 }))", { yolo: true }).ended;
    assert.equal(result(events, calls(events)[0].id).status, 'running_in_background');
    assert.equal(alive(pid), true);
    assert.equal((await prompt('c-server', 'hello').ended).at(-1).type, 'done');
    assert.equal(alive(pid), true);
    await api.delete('/sessions/c-server');
    await until(() => !alive(pid), 'the command to end');
});

test('a thread can change between Codex and other models', real, async () => {
    const cwd = folder('c-switch');
    await api.prompt('c-switch', 'hello from vllm', { cwd }).ended;
    await prompt('c-switch', 'one').ended;
    assert.deepEqual(codexModel.heard('hello from vllm').filter(([role]) => role !== 'developer'), [['user', 'hello from vllm'], ['assistant', 'Hello there'], ['user', 'one']]);

    await api.prompt('c-switch', 'two', { cwd }).ended;
    assert.deepEqual(model.requests.findLast(r => r.messages.at(-1).content === 'two')!.messages.slice(-3).map(m => m.content), ['one', 'Hello there', 'two']);

    await prompt('c-switch', 'three').ended;
    const said = codexModel.heard('three').filter(([role]) => role !== 'developer').map(([, text]) => text);
    assert.deepEqual(said, ['hello from vllm', 'Hello there', 'one', 'Hello there', 'two', 'Hello there', 'three']);
});

test('a thread that Codex no longer has starts again with its history', real, async () => {
    await prompt('c-lost', 'first').ended;
    const { id } = saved('c-lost').codex;
    for (const f of fs.readdirSync(codexHome, { recursive: true, withFileTypes: true })) {
        if (f.isFile() && f.name.includes(id)) fs.rmSync(path.join(f.parentPath, f.name));
    }
    assert.equal((await prompt('c-lost', 'second').ended).at(-1).type, 'done');
    assert.deepEqual(codexModel.heard('second').filter(([role]) => role !== 'developer').map(([, text]) => text), ['first', 'Hello there', 'second']);
});

test('it is told the mode, the name and PARALLAX.md, and again when they change', real, async () => {
    fs.writeFileSync(`${folder('c-mode')}/PARALLAX.md`, 'Use tabs.');
    const told = (marker: string) => codexModel.heard(marker).filter(([role, text]) => role === 'developer' && text.includes('running inside Parallax')).map(([, text]) => text);
    await prompt('c-mode', 'mode-1', { mode: 'plan', username: 'Ada' }).ended;
    assert.equal(told('mode-1').length, 1);
    for (const part of [/Planning Mode/, /name is Ada/, /Use tabs\./]) assert.match(told('mode-1')[0], part);
    await prompt('c-mode', 'mode-2', { mode: 'plan', username: 'Ada' }).ended;
    assert.equal(told('mode-2').length, 1);
    await prompt('c-mode', 'mode-3', { mode: 'agent', username: 'Ada' }).ended;
    assert.equal(told('mode-3').length, 2);
    assert.match(told('mode-3')[1], /normal mode/);
});

test('an answer that fails says why', real, async () => {
    const events = await prompt('c-fail', 'fail').ended;
    assert.deepEqual([events.at(-1).type, events.at(-1).message], ['error', 'The stand-in failed.']);
    assert.equal((await prompt('c-fail', 'hello').ended).at(-1).type, 'done');
});

test('when Codex dies, the answer ends with an error and the thread goes on', { skip: real.skip || (process.platform === 'win32' && 'There is no pkill on Windows.') }, async () => {
    const run = prompt('c-crash', 'count');
    await run.next('text-delta');
    execFileSync('pkill', ['-KILL', '-P', String(process.pid), '-f', 'app-server']);
    assert.match((await run.ended).at(-1).message, /stopped unexpectedly/);
    assert.equal((await prompt('c-crash', 'hello').ended).at(-1).type, 'done');
});

test('without a login it says what to do', real, async () => {
    const other = path.join(home, 'signed-out');
    fs.mkdirSync(other);
    process.env.CODEX_HOME = other;
    const events = await prompt('c-login', 'hello').ended;
    const { length } = (await api.json('/models')).filter((m: any) => m.group === 'Codex');
    process.env.CODEX_HOME = codexHome;
    assert.match(events.at(-1).message, /not signed in.*codex login/);
    assert.ok(length > 0, 'the models are still offered');
});

test('without Codex the list goes on without it, and a chat says what to do', async t => {
    const { PATH } = process.env;
    process.env.PATH = folder('empty');
    try {
        if ((await api.json('/models')).some((m: any) => m.group === 'Codex')) return t.skip('Codex is in one of the usual places on this machine.');
        assert.match((await prompt('c-none', 'hello').ended).at(-1).message, /not found.*codex login/);
    } finally {
        process.env.PATH = PATH;
    }
});

test('a Codex model as a subagent is refused, not sent to another provider', async () => {
    const { ProviderFactory } = await import('../src/agent/provider-factory.js');
    assert.throws(() => ProviderFactory.create(CODEX), /desktop app/);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { home, sleep, until } from './helpers.js';

const POSIX = { skip: process.platform === 'win32' && 'This uses a POSIX shell' };
const project = path.join(home, 'project');
const file = (name: string, content?: string | Buffer) => {
    const full = path.join(project, name);
    if (content !== undefined) {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
    return full;
};
const read = (name: string) => fs.readFileSync(file(name), 'utf8');

let tools: typeof import('../src/tools.js');
let needsApproval: typeof import('../src/agent/approval.js').needsApproval;
const run = (name: string, args: object, context: object = {}) => tools.allTools[name].execute(args, { cwd: project, ...context } as any) as Promise<any>;
const asks = (name: string, args: object, where: object = {}) => needsApproval(tools.allTools[name], args, { cwd: project, ...where });

before(async () => {
    tools = await import('../src/tools.js');
    ({ needsApproval } = await import('../src/agent/approval.js'));
});
beforeEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
    fs.mkdirSync(project);
});
after(() => tools.stopCommands());

// What asks first

test('reading asks outside the project and not inside', () => {
    file('src/a.ts', '');
    for (const [name, key, more] of [['ViewFile', 'AbsolutePath', {}], ['ListDir', 'DirectoryPath', {}], ['GrepSearch', 'SearchPath', { Query: 'x' }]] as const) {
        const at = (target: string, cwd = project) => needsApproval(tools.allTools[name], { [key]: target, ...more }, { cwd });
        for (const inside of ['.', 'src/a.ts', file('src'), 'not-there-yet/x', '..name', 'src/../src']) assert.equal(at(inside), false, `${name} ${inside}`);
        for (const outside of ['..', '../other', home, '~', '~/.ssh/id', '/etc/hosts', `${project}-2/x`, 'src/../../x']) assert.equal(at(outside), true, `${name} ${outside}`);
        // With no folder open, a packaged app sits in `/`.
        for (const cwd of ['/', home, path.dirname(home)]) assert.equal(at('x', cwd), true, `${name} in ${cwd}`);
    }
});

test('a link that leads out of the project asks', POSIX, () => {
    fs.symlinkSync(home, file('out'));
    fs.symlinkSync(path.join(home, 'missing'), file('dangling'));
    file('real', '');
    fs.symlinkSync(file('real'), file('in'));
    assert.equal(asks('ViewFile', { AbsolutePath: 'out/secret' }), true);
    assert.equal(asks('ViewFile', { AbsolutePath: 'in' }), false);
    // Nothing is behind it now. The agent checks again right before the tool runs.
    assert.equal(asks('ViewFile', { AbsolutePath: 'dangling' }), false);
    fs.writeFileSync(path.join(home, 'missing'), '');
    assert.equal(asks('ViewFile', { AbsolutePath: 'dangling' }), true);
});

test('everything that changes something or leaves the machine asks', () => {
    const calls: [string, object][] = [
        ['RunCommand', { CommandLine: 'ls' }], ['SendCommandInput', { CommandId: 'x' }],
        ['WriteToFile', { TargetFile: 'a', CodeContent: '' }], ['ReplaceFileContent', { TargetFile: 'a', TargetContent: 'a', ReplacementContent: 'b' }],
        ['MultiReplaceFileContent', { TargetFile: 'a', ReplacementChunks: [] }], ['EditJson', { path: 'a', operation: 'delete' }],
        ['ReadClipboard', {}], ['WriteClipboard', { text: '' }], ['SearchWeb', { query: 'x' }], ['ReadUrlContent', { url: 'https://example.com' }]
    ];
    for (const [name, args] of calls) assert.equal(asks(name, args), true, name);
    assert.equal(needsApproval({ description: 'a tool that says nothing', parameters: {}, execute: async () => 1 }, {}, { cwd: project }), true);
    assert.equal(needsApproval({ description: 'a check that fails', parameters: {}, execute: async () => 1, asksFirst: () => { throw new Error(); } }, {}, { cwd: project }), true);
    // Together with the reading tools these are all.
    const free = ['AskQuestion', 'CreatePlan', 'TodoWrite', 'SwitchMode', 'CommandStatus', 'Task', 'Subagent', 'ViewFile', 'ListDir', 'GrepSearch'];
    assert.deepEqual(Object.keys(tools.allTools).sort(), [...calls.map(([name]) => name), ...free].sort());
});

test('a subagent asks when it uses another model', () => {
    const where = { model: 'vllm:one' };
    assert.equal(asks('Subagent', { prompt: 'x' }, where), false);
    assert.equal(asks('Subagent', { prompt: 'x', model: 'vllm:one' }, where), false);
    assert.equal(asks('Task', { description: 'x', prompt: 'x', model: 'openrouter:two' }, where), true);
});

test('wrong arguments are named, and nothing runs or asks', async () => {
    file('a.txt', 'keep\nremove\n');
    const missing = { TargetFile: 'a.txt', TargetContent: 'remove\n' };
    assert.equal(asks('ReplaceFileContent', missing), false);
    assert.match((await run('ReplaceFileContent', missing)).error, /ReplacementContent is missing/);
    assert.match((await run('MultiReplaceFileContent', { TargetFile: 'a.txt', ReplacementChunks: [{ TargetContent: 'keep' }] })).error, /ReplacementChunks.0.ReplacementContent is missing/);
    assert.match((await run('RunCommand', { CommandLine: 5 })).error, /CommandLine must be of type string/);
    assert.match((await run('SwitchMode', { target_mode_id: 'root' })).error, /one of: plan/);
    assert.equal(read('a.txt'), 'keep\nremove\n');
});

// Files

test('a replacement is written exactly as it was approved', async () => {
    const tricky = "for f in a b; do echo $$f $& $' $` $1; done";
    file('Makefile', 'all:\n\techo OLD\n');
    const one = await run('ReplaceFileContent', { TargetFile: 'Makefile', TargetContent: 'echo OLD', ReplacementContent: tricky });
    assert.equal(read('Makefile'), `all:\n\t${tricky}\n`);
    assert.match(one.diff, /\+\tfor f in a b/);
    file('two', 'OLD');
    const multi = await run('MultiReplaceFileContent', { TargetFile: 'two', ReplacementChunks: [{ TargetContent: 'OLD', ReplacementContent: tricky }] });
    assert.equal(read('two'), tricky);
    assert.match(multi.diff, /-OLD/);
});

test('chunks look at the file as it was, keep to their lines, and go in together or not at all', async () => {
    const edit = (...ReplacementChunks: object[]) => run('MultiReplaceFileContent', { TargetFile: 'x', ReplacementChunks });
    const chunk = (TargetContent: string, ReplacementContent: string, more = {}) => ({ TargetContent, ReplacementContent, ...more });

    file('x', 'a b');
    await edit(chunk('a', 'b'), chunk('b', 'a'));
    assert.equal(read('x'), 'b a');

    const same = 'one\nsame\ntwo\nsame\nthree\nsame\n';
    file('x', same);
    await edit(chunk('one', 'one\nmore\nlines'), chunk('same\n', 'SAME\n', { StartLine: 4, EndLine: 4 }));
    assert.equal(read('x'), 'one\nmore\nlines\nsame\ntwo\nSAME\nthree\nsame\n');

    file('x', same);
    assert.equal((await edit(chunk('same', 'S', { StartLine: 3, AllowMultiple: true }))).message, 'Changed 2 places in x');
    assert.equal(read('x'), 'one\nsame\ntwo\nS\nthree\nS\n');

    file('x', same);
    assert.match((await edit(chunk('one', '1'), chunk('same', 'S'))).error, /Chunk 1: Multiple occurrences found \(3, at lines 2, 4, 6\)/);
    assert.match((await edit(chunk('one', '1'), chunk('two', '2', { StartLine: 5 }))).error, /not found in lines 5 to the end. It is at line 3/);
    assert.match((await edit(chunk('one', '1'), chunk('nope', ''))).error, /Chunk 1: Target text not found/);
    assert.match((await edit(chunk('one\nsame', '1'), chunk('same\ntwo', '2'))).error, /change the same text/);
    assert.match((await edit(chunk('', 'x', { AllowMultiple: true }))).error, /empty/);
    assert.match((await edit()).error, /empty/);
    assert.equal(read('x'), same);
});

test('an edit keeps the encoding and the line endings of the file', async () => {
    file('latin', Buffer.from('perché\nline two\n', 'latin1'));
    await run('ReplaceFileContent', { TargetFile: 'latin', TargetContent: 'line two', ReplacementContent: 'più' });
    assert.deepEqual(fs.readFileSync(file('latin')), Buffer.from('perché\npiù\n', 'latin1'));
    assert.match((await run('ReplaceFileContent', { TargetFile: 'latin', TargetContent: 'più', ReplacementContent: '日本' })).error, /not saved as UTF-8/);

    file('dos', 'one\r\ntwo\r\nthree\r\n');
    await run('ReplaceFileContent', { TargetFile: 'dos', TargetContent: 'one\ntwo', ReplacementContent: '1\n2\n2b' });
    assert.equal(read('dos'), '1\r\n2\r\n2b\r\nthree\r\n');
});

test('~ is the home folder', async () => {
    await run('WriteToFile', { TargetFile: '~/from-tilde', CodeContent: 'hi' });
    assert.equal(fs.readFileSync(path.join(home, 'from-tilde'), 'utf8'), 'hi');
    assert.equal(fs.existsSync(file('~')), false);
    assert.match((await run('WriteToFile', { TargetFile: '~/from-tilde', CodeContent: 'no' })).error, /already exists/);
});

test('a long file comes in parts, and what is not a text file is refused', async () => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i + 1}`);
    file('long', lines.join('\n'));
    const first = await run('ViewFile', { AbsolutePath: 'long' });
    assert.ok(first.content.length <= 100_000);
    const next = Number(/StartLine (\d+)/.exec(first.note)![1]);
    const second = await run('ViewFile', { AbsolutePath: 'long', StartLine: next });
    assert.equal(first.content.split('\n').at(-1), `line ${next - 1}`);
    assert.equal(second.content.split('\n')[0], `line ${next}`);
    assert.deepEqual(await run('ViewFile', { AbsolutePath: 'long', StartLine: 2, EndLine: 3 }), { success: true, path: file('long'), content: 'line 2\nline 3' });
    assert.match((await run('ViewFile', { AbsolutePath: 'long', StartLine: 40_000 })).error, /only 30000 lines/);

    file('minified', 'x'.repeat(300_000));
    assert.match((await run('ViewFile', { AbsolutePath: 'minified' })).note, /too long to show whole/);
    file('picture', Buffer.from([0x89, 0x50, 0, 1]));
    assert.match((await run('ViewFile', { AbsolutePath: 'picture' })).error, /not a text file/);
    assert.match((await run('ViewFile', { AbsolutePath: '.' })).error, /is a folder/);
});

test('a pipe does not block the server', POSIX, async () => {
    execFileSync('mkfifo', [file('pipe')]);
    assert.match((await run('ViewFile', { AbsolutePath: 'pipe' })).error, /not a regular file/);
});

test('a folder shows its links', POSIX, async () => {
    file('sub/a', '123');
    fs.symlinkSync('sub', file('link'));
    fs.symlinkSync('nowhere', file('broken'));
    assert.deepEqual((await run('ListDir', { DirectoryPath: '.' })).content.split('\n').sort(), ['broken - Link to nowhere', 'link - Link to sub', 'sub/ - Directory']);
});

test('EditJson changes one value and nothing else', async () => {
    const before = '{\n\t"name": "x",\n\t"id": 12345678901234567890,\n\t"dependencies": {\n\t\t"socket.io": "1.0.0"\n\t},\n\t"files": ["a", "b"],\n\t"empty": {}\n}\n';
    const json = async (args: object) => {
        file('p.json', before);
        const result = await run('EditJson', { path: 'p.json', ...args });
        if (!result.success) assert.equal(read('p.json'), before);
        return result.success ? read('p.json') : result.error;
    };
    const set = (where: object, value: string) => json({ operation: 'set', value, ...where });

    assert.equal(await set({ keyPath: 'dependencies.socket.io' }, '"4.8.0"'), before.replace('1.0.0', '4.8.0'));
    assert.equal(await set({ keys: ['dependencies', 'lodash.merge'] }, '"1"'), before.replace('"1.0.0"', '"1.0.0",\n\t\t"lodash.merge": "1"'));
    assert.equal(await set({ keyPath: 'empty.a' }, '{"b":[1]}'), before.replace('{}', '{\n\t\t"a": {\n\t\t\t"b": [\n\t\t\t\t1\n\t\t\t]\n\t\t}\n\t}'));
    assert.equal(await set({ keyPath: 'files.1' }, '"c"'), before.replace('"b"', '"c"'));
    assert.equal(await set({ keyPath: 'files.2' }, '"c"'), before.replace('"b"', '"b", "c"'));
    assert.deepEqual(JSON.parse(await set({ keys: ['scripts', 'build', 'x'] }, 'true')).scripts, { build: { x: true } });
    assert.equal(await json({ operation: 'delete', keyPath: 'name' }), before.replace('"name": "x",\n\t', ''));
    assert.equal(await json({ operation: 'delete', keyPath: 'empty' }), before.replace(',\n\t"empty": {}', ''));
    assert.equal(await json({ operation: 'delete', keyPath: 'dependencies.socket.io' }), before.replace('\n\t\t"socket.io": "1.0.0"\n\t', ''));

    assert.match(await set({ keyPath: 'dependencies.lodash.merge' }, '"1"'), /pass keys: \["dependencies","lodash.merge"\]/);
    assert.match(await set({ keyPath: 'name.first' }, '1'), /neither an object nor a list/);
    assert.match(await set({ keyPath: 'files.7' }, '1'), /next one is number 2/);
    assert.match(await set({ keyPath: 'name' }, 'plain'), /value is not JSON/);
    assert.match(await json({ operation: 'set', keyPath: 'name' }), /value is missing/);
    assert.match(await json({ operation: 'delete', keyPath: 'x.y' }), /There is no "x.y" in the file/);
    assert.match(await json({ operation: 'remove', keyPath: 'name' }), /one of: set, delete/);
    assert.match(await set({ keyPath: '__proto__.polluted' }, '1'), /There is no "__proto__"/);
    assert.equal(({} as any).polluted, undefined);

    file('comments.json', '{ // hi\n}');
    assert.match((await run('EditJson', { path: 'comments.json', keyPath: 'a', operation: 'set', value: '1' })).error, /not plain JSON/);
});

// Search

test('search takes a file or a folder, and says when there is none', async () => {
    file('a/one.txt', 'needle\nhay\nneedle');
    file('dist/built.js', 'needle');
    const folder = await run('GrepSearch', { SearchPath: '.', Query: 'needle' });
    assert.deepEqual([folder.matchesFound, folder.matches[1].line], [2, 3]);
    assert.match(folder.note, /Not searched: .*dist/);
    assert.equal((await run('GrepSearch', { SearchPath: 'dist', Query: 'needle' })).matchesFound, 1);
    assert.equal((await run('GrepSearch', { SearchPath: 'a/one.txt', Query: 'NEEDLE', CaseInsensitive: true })).matchesFound, 2);
    assert.match((await run('GrepSearch', { SearchPath: 'nope', Query: 'needle' })).error, /There is no .*nope/);
    assert.match((await run('GrepSearch', { SearchPath: '.', Query: '(', IsRegex: true })).error, /Invalid regular expression/);

    file('many.txt', 'needle\n'.repeat(1000));
    const many = await run('GrepSearch', { SearchPath: 'many.txt', Query: 'needle' });
    assert.deepEqual([many.matchesFound, many.matches.length, many.truncated], [1000, 250, true]);
});

test('Stop ends a search that would go on forever', async () => {
    file('bad.txt', `${'a'.repeat(40)}!`);
    const controller = new AbortController();
    const search = run('GrepSearch', { SearchPath: '.', Query: '(a+)+$', IsRegex: true }, { abortSignal: controller.signal });
    await sleep(500);
    controller.abort();
    assert.equal((await search).success, false);
    await sleep(200);
    const before = process.cpuUsage().user;
    await sleep(500);
    assert.ok(process.cpuUsage().user - before < 300_000, 'the worker is still busy');
});

// Commands

const isRunning = (pid: number) => {
    try {
        process.kill(pid, 0);
        return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString());
    } catch { return false; }
};
/** A shell line that leaves a child behind, and writes down the child's process id. */
const pidFile = () => Number(read('pid'));

test('stopping a command also stops what it started', POSIX, async () => {
    const started = await run('RunCommand', { CommandLine: '(sleep 60 & echo $! > pid; wait) && echo done', WaitMsBeforeAsync: 500 });
    assert.equal(started.status, 'running_in_background');
    assert.equal(started.success, undefined, 'it is not known yet');
    assert.equal(isRunning(pidFile()), true);
    assert.match((await run('SendCommandInput', { CommandId: started.commandId, Terminate: true })).message, /have ended/);
    assert.equal(isRunning(pidFile()), false);
    assert.match((await run('CommandStatus', { CommandId: started.commandId })).output, /ended by SIGTERM/);
});

test('a command that ignores the request is killed', POSIX, async () => {
    const started = await run('RunCommand', { CommandLine: 'trap "" TERM; echo $$ > pid; while :; do sleep 0.1; done', WaitMsBeforeAsync: 300 });
    assert.match((await run('SendCommandInput', { CommandId: started.commandId, Terminate: true })).message, /have ended/);
    assert.equal(isRunning(pidFile()), false);
});

test('something left in the background is reported and can be stopped', POSIX, async () => {
    const result = await run('RunCommand', { CommandLine: 'sleep 60 > /dev/null 2>&1 & echo $! > pid; echo started' });
    assert.equal(result.success, true);
    assert.match(result.output, /left something running/);
    await run('SendCommandInput', { CommandId: result.commandId, Terminate: true });
    assert.equal(isRunning(pidFile()), false);
});

test('Stop ends a running command at once', POSIX, async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = run('RunCommand', { CommandLine: 'sleep 60 & echo $! > pid; wait', WaitMsBeforeAsync: 50_000 }, { abortSignal: controller.signal });
    await until(() => fs.existsSync(file('pid')) && read('pid').trim(), 'the command to begin');
    controller.abort();
    assert.match((await running).error, /aborted/);
    assert.ok(Date.now() - started < 5000);
    await until(() => !isRunning(pidFile()), 'the command to end');
});

test('a command that fails late is not reported as a success', POSIX, async () => {
    const started = await run('RunCommand', { CommandLine: 'sleep 0.4; echo 3 failed; exit 7', WaitMsBeforeAsync: 100 });
    assert.match(started.outputSoFar, /not known yet/);
    const status = await run('CommandStatus', { CommandId: started.commandId, WaitDurationSeconds: 5 });
    assert.deepEqual([status.status, status.exitCode], ['done', 7]);
    assert.match(status.output, /exited with code 7[^]*3 failed/);
    assert.equal((await run('RunCommand', { CommandLine: 'exit 3' })).success, false);
    assert.match((await run('RunCommand', { CommandLine: 'ls', Cwd: 'nope' })).error, /There is no folder/);
});

test('endless output is cut in the middle', POSIX, async () => {
    const started = await run('RunCommand', { CommandLine: 'echo first; yes', WaitMsBeforeAsync: 1500 });
    assert.ok(started.outputSoFar.length < 40_000);
    assert.match(started.outputSoFar, /first\ny\n[^]*characters left out/);
    await run('SendCommandInput', { CommandId: started.commandId, Terminate: true });

    // Looking at a few characters doesn't throw the rest away.
    const lines = await run('RunCommand', { CommandLine: 'seq 1 100; sleep 5', WaitMsBeforeAsync: 300 });
    await run('CommandStatus', { CommandId: lines.commandId, OutputCharacterCount: 5 });
    assert.match((await run('CommandStatus', { CommandId: lines.commandId })).output, /\n1\n2\n/);
    await run('SendCommandInput', { CommandId: lines.commandId, Terminate: true });
});

test('commands get input only when asked for, and a closed input is an error', POSIX, async () => {
    // Without an end to the input this waits forever, as rg does.
    assert.equal((await run('RunCommand', { CommandLine: 'cat; echo end' })).success, true);
    const talk = await run('RunCommand', { CommandLine: 'read name; echo "hi $name"; sleep 5', Interactive: true, WaitMsBeforeAsync: 200 });
    assert.match((await run('SendCommandInput', { CommandId: talk.commandId, Input: 'Ann\n' })).message, /hi Ann/);
    await run('SendCommandInput', { CommandId: talk.commandId, Terminate: true });

    const closed = await run('RunCommand', { CommandLine: 'exec 0<&-; sleep 5', Interactive: true, WaitMsBeforeAsync: 300 });
    assert.match((await run('SendCommandInput', { CommandId: closed.commandId, Input: 'x\n' })).error, /takes no more input/);
    await run('SendCommandInput', { CommandId: closed.commandId, Terminate: true });
});

test('a command belongs to its own chat', POSIX, async () => {
    const mine = await run('RunCommand', { CommandLine: 'sleep 5', WaitMsBeforeAsync: 100 }, { sessionId: 'mine' });
    assert.match((await run('CommandStatus', { CommandId: mine.commandId }, { sessionId: 'other' })).error, /Unknown command/);
    assert.match((await run('SendCommandInput', { CommandId: mine.commandId, Terminate: true }, { sessionId: 'mine' })).message, /ended/);
});

test('letters that arrive in two pieces stay whole', async () => {
    const script = "const b=Buffer.from('perché');process.stdout.write(b.subarray(0,6));setTimeout(()=>process.stdout.write(b.subarray(6)),100)";
    file('split.cjs', script);
    assert.match((await run('RunCommand', { CommandLine: 'node split.cjs' })).output, /perché$/);
});

test('a missing clipboard program is an error, not a crash', POSIX, async () => {
    const PATH = process.env.PATH;
    process.env.PATH = '/nowhere';
    const results = [await run('WriteClipboard', { text: 'x' }), await run('ReadClipboard', {})];
    process.env.PATH = PATH;
    for (const result of results) assert.match(result.error, /clipboard can't be reached/);
});

// Web

test('a page keeps its text, headings, links and code, and other text comes as it is', async () => {
    const python = 'def f(x: List<int>):\n    if x < 3 and y > 2:\n        return x\n';
    const page = `<html><head><title>T</title><style>.a{color:red}</style><script>var a = "</p>" < 1;</script></head><body>
        <!-- no > --><h1>Big &amp; bold</h1><p>One<br>two <a href="/next?a=1&amp;b=2" title="a > b">next   page</a> 3 < 4</p>
        <ul><li>x</li><li>y</li></ul><pre><code>if a &lt; b:\n    go()</code></pre></body></html>`;
    const pages: Record<string, [number, object, string?]> = {
        '/': [200, { 'content-type': 'text/html' }, page],
        '/a.py': [200, { 'content-type': 'text/plain' }, python],
        '/old': [302, { location: '/a.py' }],
        '/away': [302, { location: 'http://127.0.0.1:1/private' }],
        '/loop': [302, { location: '/loop' }],
        '/image': [200, { 'content-type': 'image/png' }, 'x'],
        '/gone': [404, {}, 'x']
    };
    let hungUp = false;
    const web = http.createServer((req, res) => {
        if (req.url === '/endless') { res.on('close', () => { hungUp = true; }); return void res.write('x'); }
        const [status, headers, body] = pages[req.url!];
        res.writeHead(status, headers as any).end(body);
    });
    await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
    const get = (route: string, context = {}) => run('ReadUrlContent', { url: base + route }, context);

    const { content } = await get('/');
    assert.equal(content, `T\n\n# Big & bold\n\nOne\ntwo [next page](${base}/next?a=1&b=2) 3 < 4\n\n- x\n- y\n\n\`\`\`\nif a < b:\n    go()\n\`\`\``);
    assert.equal((await get('/a.py')).content, python);
    assert.equal((await get('/old')).content, python);
    assert.match((await get('/away')).error, /redirects to another site: http:\/\/127.0.0.1:1\/private/);
    assert.match((await get('/loop')).error, /Too many redirects/);
    assert.match((await get('/image')).error, /not text/);
    assert.match((await get('/gone')).error, /HTTP 404/);
    assert.match((await run('ReadUrlContent', { url: 'file:///etc/hosts' })).error, /Only http/);

    const controller = new AbortController();
    const endless = get('/endless', { abortSignal: controller.signal });
    await sleep(200);
    controller.abort();
    assert.equal((await endless).success, false);
    await until(() => hungUp, 'the request to end');
    web.closeAllConnections();
    web.close();
});

test('a page made to be slow is read quickly', async () => {
    const { htmlToText } = await import('../src/tools/html.js');
    const started = Date.now();
    for (const piece of ['<script', '<a href=', '<', '<p>', '<pre> ', '</pre', '<!--', '<a href="x">y', '&#', '\n ', '<li>x</li>', '<code>'])
        htmlToText(piece.repeat(2_000_000 / piece.length), 'http://x');
    assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
});

// The agent loop

test('a history that is too long loses its oldest parts and never the last prompt', async () => {
    const { ContextManager } = await import('../src/agent/context-manager.js');
    const size = (n: number) => 'x'.repeat(n);
    const prompt = (text: string) => ({ role: 'user', parts: [{ text }] });
    const step = (id: number, n: number) => [
        { role: 'model', parts: [{ functionCall: { id, name: 'T', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { id, name: 'T', response: size(n) } }] }
    ];
    const compact = (messages: any[]) => new ContextManager(1000).compact(messages);
    const answer = { role: 'model', parts: [{ text: 'ok' }] };

    const huge = [prompt('read it'), ...step(1, 9000)];
    assert.deepEqual(compact(huge), huge);
    assert.deepEqual(compact([prompt('old'), ...step(1, 3000), answer, prompt('new'), ...step(2, 100)]), [prompt('new'), ...step(2, 100)]);
    assert.deepEqual(compact([prompt('old'), answer, prompt('only'), ...step(1, 2000), ...step(2, 2000), ...step(3, 1000)]), [prompt('only'), ...step(3, 1000)]);
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { client, home, startModel, until } from './helpers.js';

// These start src/server.ts as its own process, the way the desktop app does.

let model: Awaited<ReturnType<typeof startModel>>;
const started: ReturnType<typeof start>[] = [];
before(async () => { model = await startModel(); });
after(() => {
    started.forEach(s => s.child.kill('SIGKILL'));
    model.close();
});

function start(port: number) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env: { ...process.env, PORT: String(port) } });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    const exited = new Promise<number | null>(resolve => child.on('exit', resolve));
    const server = { child, exited, get log() { return log; }, ready: () => until(() => log.includes(`server on port ${port}`), `the server to start:\n${log}`) };
    started.push(server);
    return server;
}

async function freePort() {
    const probe = net.createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

test('it answers on this machine only, and lets `next dev` in from a checkout', async t => {
    const port = await freePort();
    await start(port).ready();
    assert.equal((await fetch(`http://localhost:${port}/ping`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/ping`, { headers: { origin: 'http://localhost:3000' } })).status, 200);

    const outside = Object.values(os.networkInterfaces()).flat().find(i => i && !i.internal && i.family === 'IPv4')?.address;
    if (!outside) return t.diagnostic('This machine has no other address to try.');
    await assert.rejects(fetch(`http://${outside}:${port}/ping`));
});

test('a new server replaces an idle one', async () => {
    const port = await freePort();
    const first = start(port);
    await first.ready();
    const second = start(port);
    await second.ready();
    assert.equal(await first.exited, 0);
    assert.equal((await client(`http://127.0.0.1:${port}`).json('/ping')).pid, second.child.pid);
});

test('a new server leaves one alone that is in the middle of a run', async () => {
    const port = await freePort();
    const first = start(port);
    await first.ready();
    const api = client(`http://127.0.0.1:${port}`);
    const run = api.prompt('long', 'count 150', { detach: true });
    await run.next('text-delta');

    const second = start(port);
    assert.equal(await second.exited, 0);
    assert.match(second.log, /middle of a run/);
    assert.equal((await run.ended).at(-1).type, 'done');
});

test('another program on the port is not killed', async () => {
    const other = http.createServer((_req, res) => res.end('mine'));
    await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
    const { port } = other.address() as net.AddressInfo;
    const server = start(port);
    assert.equal(await server.exited, 1);
    assert.match(server.log, /taken by another program/);
    assert.equal(await fetch(`http://127.0.0.1:${port}`).then(r => r.text()), 'mine');
    other.close();
});

test('quitting saves the run and ends its command', { skip: process.platform === 'win32' && 'Windows has no SIGTERM' }, async () => {
    const port = await freePort();
    const server = start(port);
    await server.ready();
    const run = client(`http://127.0.0.1:${port}`).prompt('quit', `run echo > ${home}/quit-begun; sleep 1; touch ${home}/quit-survived`, { yolo: true, detach: true });
    await until(() => fs.existsSync(`${home}/quit-begun`), 'the command to begin');
    server.child.kill('SIGTERM');
    assert.equal(await server.exited, 0);
    await run.ended.catch(() => {});
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.parallax', 'quit.json'), 'utf8')).blocks.at(-1).call.status, 'done');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(fs.existsSync(`${home}/quit-survived`), false);
});

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dotenv from 'dotenv';
import { createApp } from './server/app.js';
import { APP_ORIGIN, DEV_ORIGIN } from './server/guard.js';
import { activeCommands } from './tools.js';

// The desktop app starts this file and waits for /ping to answer.

const here = fileURLToPath(import.meta.url);
dotenv.config({ path: path.resolve(path.dirname(here), '../.env') });

const port = Number(process.env.PORT) || 3555;
const sessionId = crypto.randomBytes(4).toString('hex');
// The packaged app runs the compiled file. Only a checkout needs to let `next dev` in.
const fromSource = here.endsWith('.ts');

const { app, runs } = createApp({
    sessionId,
    defaultModel: 'gemini:gemini-3-flash-preview',
    origins: fromSource ? [APP_ORIGIN, DEV_ORIGIN] : [APP_ORIGIN],
    onShutdown: () => void shutdown()
});
// Both loopback addresses, because `localhost` can mean either. Nothing outside this machine can reach them.
const servers = ['127.0.0.1', '::1'].map(host => ({ host, server: http.createServer(app) }));

function listen(server: http.Server, host: string) {
    return new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            resolve();
        });
    });
}

async function listenOnAll() {
    for (const { host, server } of servers) {
        try {
            await listen(server, host);
        } catch (err: any) {
            // Some machines have no IPv6.
            if (host === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code)) continue;
            servers.forEach(s => s.server.close());
            throw err;
        }
    }
}

/** Asks an idle Parallax server on our port to leave. Anything else that holds the port is left alone. */
async function takeOverPort(): Promise<'free' | 'busy' | 'foreign'> {
    const url = `http://localhost:${port}`;
    const signal = AbortSignal.timeout(2000);
    try {
        const ping: any = await fetch(`${url}/ping`, { signal }).then(r => r.json());
        if (ping?.app !== 'parallax') return 'foreign';
        const { status } = await fetch(`${url}/shutdown`, { method: 'POST', signal });
        return status === 409 ? 'busy' : 'free';
    } catch {
        return 'foreign';
    }
}

async function start() {
    const giveUpAt = Date.now() + 5000;
    while (true) {
        try {
            await listenOnAll();
            break;
        } catch (err: any) {
            if (err.code !== 'EADDRINUSE') throw err;
        }
        const answer = await takeOverPort();
        if (answer === 'busy') {
            console.log(`[Startup] A Parallax server on port ${port} is in the middle of a run. Leaving it in place.`);
            process.exit(0);
        }
        if (Date.now() > giveUpAt) {
            throw new Error(`Port ${port} is taken by another program. Close it, or set PORT.`);
        }
        await new Promise(resolve => setTimeout(resolve, answer === 'free' ? 20 : 200));
    }
    console.log(`[Startup] Parallax server on port ${port} (session ${sessionId})`);
}

let closing = false;
/** Stops and saves what is running, ends the commands it started, lets open requests finish, and exits. */
async function shutdown() {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(0), 3000).unref();
    const closed = servers.map(({ server }) => new Promise(resolve => server.close(resolve)));
    await runs.stopAll();
    for (const command of activeCommands.values()) {
        if (command.status === 'running') command.process.kill();
    }
    await Promise.all(closed);
    process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void shutdown());

start().catch(err => {
    console.error('[Startup]', err.message);
    process.exit(1);
});

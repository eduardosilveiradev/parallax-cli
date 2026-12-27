import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

// Codex is a program with its own agent, tools and login. `codex app-server` is the way OpenAI documents for
// putting it inside another app: JSON-RPC over stdin and stdout, one message per line. Only the fields used
// here are typed. `codex app-server generate-ts` writes out the whole protocol for the installed version.

/** Something Codex says without being asked, or, when it has an id, a question that waits for `reply`. */
export interface Message {
    method: string;
    params: any;
    id?: string | number;
}

const NOT_FOUND = 'Codex was not found. Install it, run `codex login` in a terminal, then try again.';
const START_MS = 10000;
const CLOSE_MS = 2000;

/** Apps opened from the Finder get a short PATH, without the places where Codex is usually installed. */
function searchPath() {
    const usual = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')];
    return [process.env.PATH, ...usual].filter(Boolean).join(path.delimiter);
}

/** One running `codex app-server`. */
export class AppServer {
    /** Commands that Codex has started and that are still going. They can outlive the answer that started them. */
    readonly commands = new Set<string>();
    /** Set while nobody reads what Codex says, because only a command keeps it going. Called when the last one ends. */
    onIdle?: () => void;

    private readonly child: ChildProcess;
    private readonly exited: Promise<void>;
    private readonly requests = new Map<number, { resolve: (result: any) => void; reject: (reason: unknown) => void }>();
    private inbox: Message[] = [];
    private reader?: { resolve: (message: Message) => void; reject: (reason: unknown) => void };
    private lastId = 0;
    private gone?: Error;

    private constructor() {
        this.child = spawn('codex', ['app-server'], {
            env: { ...process.env, PATH: searchPath() },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            shell: process.platform === 'win32' // npm installs codex.cmd there, which only a shell can start
        });

        let log = '';
        this.child.stderr!.on('data', data => { log = (log + data).slice(-2000); });
        this.child.stdin!.on('error', () => {}); // It went away. `exit` tells the rest.
        readline.createInterface({ input: this.child.stdout! }).on('line', line => this.receive(line));

        this.exited = new Promise(resolve => {
            this.child.once('error', (err: NodeJS.ErrnoException) => {
                this.lost(new Error(err.code === 'ENOENT' ? NOT_FOUND : `Codex could not start: ${err.message}`));
                resolve();
            });
            this.child.once('exit', code => {
                if (log.trim()) console.error(`[Codex] ${log.trim()}`);
                this.lost(new Error(`Codex stopped unexpectedly (exit code ${code}).`));
                resolve();
            });
        });
    }

    static async start() {
        const server = new AppServer();
        const timer = setTimeout(() => server.abandon(new Error('Codex did not answer.')), START_MS);
        try {
            await server.request('initialize', { clientInfo: { name: 'parallax', title: 'Parallax', version: '1' }, capabilities: null });
            server.send({ method: 'initialized' });
            return server;
        } catch (err) {
            void server.close();
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    get running() {
        return this.gone === undefined;
    }

    request(method: string, params: object = {}): Promise<any> {
        if (this.gone) return Promise.reject(this.gone);
        const id = ++this.lastId;
        return new Promise((resolve, reject) => {
            this.requests.set(id, { resolve, reject });
            this.send({ id, method, params });
        });
    }

    reply(id: string | number, result: object) {
        this.send({ id, result });
    }

    refuse(id: string | number, message: string) {
        this.send({ id, error: { code: -32601, message } });
    }

    /** The next message, in the order they came. */
    next(): Promise<Message> {
        const message = this.inbox.shift();
        if (message) return Promise.resolve(message);
        if (this.gone) return Promise.reject(this.gone);
        return new Promise((resolve, reject) => { this.reader = { resolve, reject }; });
    }

    /** Forgets what nobody has read. */
    clear() {
        this.inbox = [];
    }

    /** Puts a message in line behind those that already came. */
    push(message: Message) {
        if (this.onIdle) {
            if (message.id !== undefined) this.refuse(message.id, 'The answer is over.');
            return;
        }
        const { reader } = this;
        this.reader = undefined;
        if (reader) reader.resolve(message);
        else this.inbox.push(message);
    }

    /** Lets go of everything that waits for an answer. Codex itself goes on. */
    abandon(reason: unknown) {
        for (const { reject } of this.requests.values()) reject(reason);
        this.requests.clear();
        this.reader?.reject(reason);
        this.reader = undefined;
    }

    /** Ends Codex, and with it every command that it started. */
    async close() {
        this.child.stdin!.end();
        const timer = setTimeout(() => this.child.kill('SIGKILL'), CLOSE_MS);
        await this.exited;
        clearTimeout(timer);
    }

    private send(message: object) {
        if (!this.gone) this.child.stdin!.write(`${JSON.stringify(message)}\n`);
    }

    private lost(reason: Error) {
        this.gone = reason;
        this.abandon(reason);
    }

    private receive(line: string) {
        let message: any;
        try {
            message = JSON.parse(line);
        } catch {
            return void console.error(`[Codex] Not a message: ${line.slice(0, 200)}`);
        }
        if (message.method === undefined) {
            const request = this.requests.get(message.id);
            this.requests.delete(message.id);
            if (message.error) request?.reject(new Error(`Codex: ${message.error.message}`));
            else request?.resolve(message.result);
            return;
        }
        const item = message.params?.item;
        if (item?.type === 'commandExecution') {
            if (message.method === 'item/started') this.commands.add(item.id);
            if (message.method === 'item/completed' && this.commands.delete(item.id) && this.commands.size === 0) this.onIdle?.();
        }
        this.push(message);
    }
}

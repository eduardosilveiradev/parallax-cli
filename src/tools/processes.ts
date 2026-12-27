import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';

const WINDOWS = process.platform === 'win32';
const HEAD = 10_000;
const TAIL = 20_000;
/** How long a command gets to clean up before it is killed. */
const GRACE_MS = 2000;
const KEEP_FINISHED = 50;

/** The start and the end of what a command prints. Without a limit, a command that doesn't stop printing fills the memory. */
class Output {
    private head = '';
    private tail = '';
    private total = 0;

    add(text: string) {
        this.total += text.length;
        const room = HEAD - this.head.length;
        if (room > 0) this.head += text.slice(0, room);
        this.tail += room > 0 ? text.slice(room) : text;
        if (this.tail.length > 2 * TAIL) this.tail = this.tail.slice(-TAIL);
    }

    all() {
        const tail = this.tail.slice(-TAIL);
        const missing = this.total - this.head.length - tail.length;
        return this.head + (missing > 0 ? `\n[... ${missing} characters left out ...]\n` : '') + tail;
    }

    end(length: number) {
        return this.total <= HEAD + TAIL ? (this.head + this.tail).slice(-length) : this.tail.slice(-Math.min(length, TAIL));
    }
}

export interface RunningCommand {
    id: string;
    process: ChildProcess;
    output: Output;
    /** `done` once the shell has ended and its output is closed. What it started in the background may still run. */
    status: 'running' | 'done';
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    interactive: boolean;
    sessionId?: string;
    /** Settles when the status is `done`. */
    finished: Promise<void>;
    /** Nothing of it is left. Its process id may belong to another program by now, so it must not be signalled again. */
    gone: boolean;
}

export const activeCommands = new Map<string, RunningCommand>();

export function startCommand(line: string, { cwd, sessionId, interactive }: { cwd: string; sessionId?: string; interactive: boolean }) {
    const child = spawn(line, {
        shell: true,
        cwd,
        // Off Windows this gives the command a process group of its own. That is how everything it starts can be stopped with it.
        detached: !WINDOWS,
        windowsHide: true,
        // Programs such as rg read from an open input instead of the folder, and would wait forever.
        stdio: [interactive ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    const output = new Output();
    // setEncoding keeps a character whole that arrives in two pieces.
    for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding('utf8').on('data', (text: string) => output.add(text));
    // Typing into a program that has closed its input is an error here too, and without a listener it ends the server.
    child.stdin?.on('error', () => {});

    const command: RunningCommand = {
        id: crypto.randomUUID(), process: child, output, status: 'running', exitCode: null, signal: null, interactive, sessionId, gone: false,
        finished: new Promise(resolve => {
            const end = (code: number | null, signal: NodeJS.Signals | null) => {
                if (command.status === 'done') return;
                Object.assign(command, { status: 'done', exitCode: code, signal });
                watchLeftovers(command);
                resolve();
            };
            child.on('error', err => { output.add(`\n[System Error]: ${err.message}`); end(null, null); });
            child.on('close', end);
        })
    };
    activeCommands.set(command.id, command);
    forgetOldOnes();
    return command;
}

function watchLeftovers(command: RunningCommand) {
    if (isAlive(command)) setTimeout(watchLeftovers, 1000, command).unref();
    else command.gone = true;
}

/** Whether the command, or anything it started in the background, is still there. */
export function isAlive({ process: child, status, gone }: RunningCommand) {
    if (!child.pid || gone) return false;
    if (WINDOWS) return status === 'running';
    try {
        process.kill(-child.pid, 0);
        return true;
    } catch (err: any) {
        return err.code === 'EPERM';
    }
}

/** Ends a command and everything it started, by force if asking doesn't help. Returns whether it is gone. */
export async function stopCommand(command: RunningCommand) {
    if (!isAlive(command)) return true;
    if (WINDOWS) {
        // There are no process groups. taskkill follows the tree, and only /F reaches programs without a window.
        const killer = spawn('taskkill', ['/pid', String(command.process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        await Promise.race([new Promise(resolve => killer.once('exit', resolve).once('error', resolve)), sleep(GRACE_MS)]);
        return Promise.race([command.finished.then(() => true), sleep(GRACE_MS).then(() => false)]);
    }
    signalGroup(command, 'SIGTERM');
    if (await isGone(command)) return true;
    signalGroup(command, 'SIGKILL');
    return isGone(command);
}

export async function stopCommands(which: (command: RunningCommand) => boolean = () => true) {
    await Promise.all([...activeCommands.values()].filter(which).map(stopCommand));
}

function signalGroup({ process: child }: RunningCommand, signal: NodeJS.Signals) {
    try {
        process.kill(-child.pid!, signal);
    } catch { /* It just ended. */ }
}

async function isGone(command: RunningCommand) {
    for (const end = Date.now() + GRACE_MS; Date.now() < end; await sleep(25)) {
        if (!isAlive(command)) return true;
    }
    return !isAlive(command);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function forgetOldOnes() {
    const ended = [...activeCommands.values()].filter(c => c.status === 'done' && !isAlive(c));
    for (const { id } of ended.slice(0, -KEEP_FINISHED)) activeCommands.delete(id);
}

// The last resort for an exit that nobody prepared, such as a crash.
process.on('exit', () => {
    if (WINDOWS) return;
    for (const command of activeCommands.values()) if (isAlive(command)) signalGroup(command, 'SIGKILL');
});

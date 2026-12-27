import fs from 'node:fs';
import type { ToolContext } from '../agent/types.js';
import { defineTool } from './define.js';
import { resolvePath } from './paths.js';
import { activeCommands, isAlive, startCommand, stopCommand, type RunningCommand } from './processes.js';

const DEFAULT_WAIT_MS = 5000;
const MAX_WAIT_MS = 10 * 60_000;
const MAX_STATUS_CHARS = 5000;

const between = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Waits for the command to finish, for the time to pass or for Stop, whichever comes first. */
async function wait(command: RunningCommand, ms: number, signal?: AbortSignal) {
    let wake = () => {};
    const enough = new Promise<void>(resolve => { wake = resolve; });
    const timer = setTimeout(wake, ms);
    signal?.addEventListener('abort', wake);
    await Promise.race([command.finished, enough]);
    clearTimeout(timer);
    signal?.removeEventListener('abort', wake);
}

function howItEnded({ exitCode, signal, process: child }: RunningCommand) {
    if (!child.pid) return 'Command could not be started';
    return signal ? `Command was ended by ${signal}` : `Command exited with code ${exitCode}`;
}

const LEFTOVERS = 'It left something running in the background. SendCommandInput with Terminate=true stops that.';

function find(id: string, sessionId?: string) {
    const command = activeCommands.get(id);
    if (!command || command.sessionId !== sessionId) throw new Error(`Unknown command ID ${id}`);
    return command;
}

export const RunCommand = defineTool({
    description: 'PROPOSE a command to run on behalf of the user in the terminal. Returns when it finishes, or after WaitMsBeforeAsync with an ID for CommandStatus while it goes on in the background.',
    parameters: {
        type: 'object',
        properties: {
            CommandLine: { type: 'string', description: 'The exact command line string to execute.' },
            Cwd: { type: 'string', description: 'The current working directory for the command. Will default to project root if left empty.' },
            WaitMsBeforeAsync: { type: 'number', description: 'How long to wait for it to finish, in milliseconds. 5000 if left out, at most 600000. Give tests and builds enough.' },
            Interactive: { type: 'boolean', description: 'Set to true for a command that needs SendCommandInput later. Others get no input.' }
        },
        required: ['CommandLine']
    },
    run: async ({ CommandLine, Cwd, WaitMsBeforeAsync, Interactive }, { cwd: project, sessionId, abortSignal }: Partial<ToolContext> & { cwd: string }) => {
        if (abortSignal?.aborted) throw new Error('Command execution aborted.');
        const cwd = Cwd ? resolvePath(project, Cwd) : project;
        if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${cwd}. The command did not run.`);

        const command = startCommand(CommandLine, { cwd, sessionId, interactive: !!Interactive });
        // Stop also ends what this run left in the background, so this listens for longer than the wait below.
        abortSignal?.addEventListener('abort', () => void stopCommand(command), { once: true });

        await wait(command, between(WaitMsBeforeAsync ?? DEFAULT_WAIT_MS, 0, MAX_WAIT_MS), abortSignal);
        if (abortSignal?.aborted) return { success: false, error: 'Command execution aborted.' };
        if (command.status === 'running') {
            return {
                status: 'running_in_background',
                commandId: command.id,
                outputSoFar: `Command is still running, so it is not known yet whether it succeeds. Check with CommandStatus. ID: ${command.id}\nOutput so far:\n${command.output.all()}`
            };
        }
        const leftovers = isAlive(command);
        return {
            success: command.exitCode === 0,
            ...(leftovers && { commandId: command.id }),
            output: `${howItEnded(command)}.${leftovers ? ` ${LEFTOVERS} ID: ${command.id}` : ''}\nOutput:\n${command.output.all()}`
        };
    }
});

export const CommandStatus = defineTool({
    description: 'Get the status of a previously executed terminal command by its ID.',
    asksFirst: false,
    parameters: {
        type: 'object',
        properties: {
            CommandId: { type: 'string', description: 'ID of the command to get status for' },
            OutputCharacterCount: { type: 'number', description: 'Number of characters to view, from the end. 2000 if left out, at most 5000.' },
            WaitDurationSeconds: { type: 'number', description: 'Seconds to wait for command completion before getting status, at most 600' }
        },
        required: ['CommandId']
    },
    run: async ({ CommandId, OutputCharacterCount, WaitDurationSeconds }, { sessionId, abortSignal }) => {
        const command = find(CommandId, sessionId);
        if (WaitDurationSeconds) await wait(command, between(WaitDurationSeconds * 1000, 0, MAX_WAIT_MS), abortSignal);

        const { status, exitCode } = command;
        const headline = status === 'running' ? 'Command is still running' : howItEnded(command);
        const leftovers = status === 'done' && isAlive(command) ? ` ${LEFTOVERS}` : '';
        const recent = command.output.end(between(OutputCharacterCount || 2000, 1, MAX_STATUS_CHARS));
        return { success: true, status, exitCode, output: `${headline}.${leftovers}\nRecent output:\n${recent}` };
    }
});

export const SendCommandInput = defineTool({
    description: 'Send standard input to a running command that was started with Interactive=true, or terminate a command with everything it started.',
    parameters: {
        type: 'object',
        properties: {
            CommandId: { type: 'string', description: 'The command ID.' },
            Input: { type: 'string', description: 'The input to send to stdin. Include newline characters if needed.' },
            Terminate: { type: 'boolean', description: 'Whether to terminate the command.' }
        },
        required: ['CommandId']
    },
    run: async ({ CommandId, Input, Terminate }, { sessionId }) => {
        const command = find(CommandId, sessionId);
        if (Terminate) {
            if (!isAlive(command)) return { success: true, message: `Command ${CommandId} had already ended.` };
            if (!await stopCommand(command)) throw new Error(`Command ${CommandId} could not be stopped. It is still running.`);
            return { success: true, message: `Command ${CommandId} and what it started have ended.` };
        }

        if (!Input) throw new Error('Pass Input or Terminate. Nothing was done.');
        if (command.status === 'done') throw new Error(`${howItEnded(command)}. It takes no more input.`);
        if (!command.interactive) throw new Error('This command was started without Interactive=true, so it takes no input.');
        await new Promise<void>((resolve, reject) => command.process.stdin!.write(Input, err =>
            err ? reject(new Error(`The command takes no more input (${err.message}).`)) : resolve()));
        await wait(command, 500);
        return { success: true, message: `Input sent.\nCurrent output:\n${command.output.end(1000)}` };
    }
});

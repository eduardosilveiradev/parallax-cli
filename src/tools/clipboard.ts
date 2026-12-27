import { spawn } from 'node:child_process';
import { defineTool } from './define.js';
import { firstPart } from './text.js';

type Program = [name: string, ...args: string[]];

const READ: Partial<Record<NodeJS.Platform, Program[]>> = {
    darwin: [['pbpaste']],
    win32: [['powershell.exe', '-NoProfile', '-Command', 'Get-Clipboard -Raw']],
    linux: [['wl-paste', '--no-newline'], ['xclip', '-selection', 'clipboard', '-o'], ['xsel', '--clipboard', '--output']]
};
const WRITE: Partial<Record<NodeJS.Platform, Program[]>> = {
    darwin: [['pbcopy']],
    win32: [['clip']],
    linux: [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']]
};

/** Runs the first of the programs that works. */
async function firstThatWorks(programs: Program[] | undefined, input?: string) {
    if (!programs) throw new Error('Unsupported clipboard OS platform');
    const problems: string[] = [];
    for (const program of programs) {
        try {
            return await run(program, input);
        } catch (err: any) {
            problems.push(err.message);
        }
    }
    throw new Error(`The clipboard can't be reached: ${problems.join('; ')}`);
}

function run([name, ...args]: Program, input?: string) {
    return new Promise<string>((resolve, reject) => {
        const child = spawn(name, args, {
            // The Linux ones stay behind to serve what was copied. With an output of ours they would keep it open.
            stdio: [input === undefined ? 'ignore' : 'pipe', input === undefined ? 'pipe' : 'ignore', 'ignore'],
            // Without a UTF-8 locale, as in an app opened from the Finder, a Mac garbles accents.
            env: process.platform === 'darwin' ? { ...process.env, LC_CTYPE: 'UTF-8' } : process.env,
            timeout: 5000,
            windowsHide: true
        });
        let output = '';
        child.stdout?.setEncoding('utf8').on('data', text => { output += text; });
        child.stdin?.on('error', () => {}); // The exit code tells.
        child.on('error', err => reject(new Error(`${name}: ${err.message}`)));
        child.on(input === undefined ? 'close' : 'exit', (code, signal) =>
            code === 0 ? resolve(output) : reject(new Error(`${name} ended with ${signal ?? `code ${code}`}`)));
        child.stdin?.end(input);
    });
}

export const ReadClipboard = defineTool({
    description: 'Read the text on the user\'s clipboard. The user is asked first.',
    parameters: { type: 'object', properties: {} },
    run: async () => ({ success: true, clipboardText: firstPart(await firstThatWorks(READ[process.platform])) })
});

export const WriteClipboard = defineTool({
    description: 'Put text on the user\'s clipboard, in place of what is there.',
    parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text']
    },
    run: async ({ text }) => {
        await firstThatWorks(WRITE[process.platform], text);
        return { success: true, msg: 'Clipboard buffer successfully replaced' };
    }
});

import fs from 'node:fs';
import path from 'node:path';
import * as diff from 'diff';
import { defineTool } from './define.js';
import { applyChanges, type Change } from './edit.js';
import { changeJson } from './json.js';
import { insideProject, resolvePath } from './paths.js';
import { firstPart, readText, writeText } from './text.js';

const MAX_ENTRIES = 2000;

export const ListDir = defineTool({
    description: 'List the contents of a directory, i.e. all files and subdirectories. The user is asked first outside the project folder.',
    asksFirst: ({ DirectoryPath }, { cwd }) => !insideProject(cwd, DirectoryPath),
    parameters: {
        type: 'object',
        properties: { DirectoryPath: { type: 'string', description: 'Path to list contents of, should be absolute path to a directory.' } },
        required: ['DirectoryPath']
    },
    run: async ({ DirectoryPath }, { cwd }) => {
        const folder = resolvePath(cwd, DirectoryPath);
        const entries = fs.readdirSync(folder, { withFileTypes: true });
        const lines = entries.slice(0, MAX_ENTRIES).map(entry => {
            const full = path.join(folder, entry.name);
            if (entry.isDirectory()) return `${entry.name}/ - Directory`;
            if (entry.isFile()) return `${entry.name} - File (${fs.statSync(full, { throwIfNoEntry: false })?.size ?? 0} bytes)`;
            if (entry.isSymbolicLink()) return `${entry.name} - Link to ${linkTarget(full)}`;
            return `${entry.name} - Other`;
        });
        if (entries.length > MAX_ENTRIES) lines.push(`... and ${entries.length - MAX_ENTRIES} more`);
        return { success: true, path: folder, content: lines.join('\n') };
    }
});

function linkTarget(link: string) {
    try {
        return fs.readlinkSync(link);
    } catch {
        return 'an unknown place';
    }
}

export const ViewFile = defineTool({
    description: 'View the contents of a text file from the local filesystem. A long file comes in parts. The user is asked first outside the project folder.',
    asksFirst: ({ AbsolutePath }, { cwd }) => !insideProject(cwd, AbsolutePath),
    parameters: {
        type: 'object',
        properties: {
            AbsolutePath: { type: 'string', description: 'Absolute or relative path to the file to read.' },
            StartLine: { type: 'number', description: 'Optional. Startline to view, 1-indexed as usual, inclusive.' },
            EndLine: { type: 'number', description: 'Optional. Endline to view, 1-indexed as usual, inclusive.' }
        },
        required: ['AbsolutePath']
    },
    run: async ({ AbsolutePath, StartLine, EndLine }, { cwd }) => {
        const file = resolvePath(cwd, AbsolutePath);
        const lines = readText(file).text.split('\n');
        const start = Math.max(1, StartLine || 1);
        const end = Math.min(lines.length, EndLine || lines.length);
        if (start > lines.length) throw new Error(`${file} has only ${lines.length} lines.`);

        const wanted = lines.slice(start - 1, end).join('\n');
        const content = firstPart(wanted);
        if (content.length === wanted.length) return { success: true, path: file, content };

        const last = start + content.split('\n').length - 1;
        const cut = lines[last - 1].length > content.length ? ' That line is too long to show whole.' : ` For more, pass StartLine ${last + 1}.`;
        return { success: true, path: file, content, note: `This is line ${start} to ${last} of ${lines.length}.${cut}` };
    }
});

export const WriteToFile = defineTool({
    description: 'Create new files. By default errors if TargetFile exists to prevent overwrite.',
    parameters: {
        type: 'object',
        properties: {
            TargetFile: { type: 'string', description: 'Path to the file to create and write code to.' },
            CodeContent: { type: 'string', description: 'The code contents to write to the file.' },
            Overwrite: { type: 'boolean', description: 'Set this to true to overwrite an existing file.' }
        },
        required: ['TargetFile', 'CodeContent']
    },
    run: async ({ TargetFile, CodeContent, Overwrite }, { cwd }) => {
        const file = resolvePath(cwd, TargetFile);
        if (fs.existsSync(file) && !Overwrite) {
            return { success: false, error: `File already exists at ${TargetFile}. Use Overwrite=true if you are sure.` };
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, CodeContent);
        return { success: true, path: file, bytesWritten: Buffer.byteLength(CodeContent) };
    }
});

/** Changes a file and says what changed, in the form the app draws. */
function editFile(cwd: string, name: string, changes: Change[]) {
    const file = resolvePath(cwd, name);
    const before = readText(file);
    const { text, count } = applyChanges(before.text, changes);
    writeText(file, { ...before, text });
    // A patch can take very long to work out when most of a big file changes. The edit doesn't depend on it.
    const patch = diff.createPatch(name, before.text, text, undefined, undefined, { context: 4, timeout: 2000 });
    return { success: true, message: `Changed ${count} ${count === 1 ? 'place' : 'places'} in ${name}`, ...(patch && { diff: patch }) };
}

export const MultiReplaceFileContent = defineTool({
    description: 'Edit an existing file by making multiple non-adjacent contiguous block edits. Either all chunks are applied or none.',
    parameters: {
        type: 'object',
        properties: {
            TargetFile: { type: 'string', description: 'The target file to modify.' },
            Description: { type: 'string', description: 'Brief explanation of the change' },
            ReplacementChunks: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        StartLine: { type: 'number', description: 'Optional. The target text has to be at or after this line of the file as it is now.' },
                        EndLine: { type: 'number', description: 'Optional. The target text has to end at or before this line.' },
                        TargetContent: { type: 'string', description: 'The exact character-sequence to be replaced, including whitespace.' },
                        ReplacementContent: { type: 'string', description: 'The text to put there. Empty deletes the target.' },
                        AllowMultiple: { type: 'boolean', description: 'If true, replace every occurrence, within the lines given.' }
                    },
                    required: ['TargetContent', 'ReplacementContent']
                }
            }
        },
        required: ['TargetFile', 'ReplacementChunks']
    },
    run: async ({ TargetFile, ReplacementChunks }, { cwd }) => {
        if (ReplacementChunks.length === 0) throw new Error('ReplacementChunks is empty. Nothing was changed.');
        return editFile(cwd, TargetFile, ReplacementChunks.map((chunk: any) => ({
            target: chunk.TargetContent,
            replacement: chunk.ReplacementContent,
            allowMultiple: chunk.AllowMultiple,
            startLine: chunk.StartLine,
            endLine: chunk.EndLine
        })));
    }
});

export const ReplaceFileContent = defineTool({
    description: 'Edit an existing file by making a single contiguous block of edits.',
    parameters: {
        type: 'object',
        properties: {
            TargetFile: { type: 'string', description: 'The target file to modify.' },
            TargetContent: { type: 'string', description: 'The exact character-sequence to be replaced, including whitespace.' },
            ReplacementContent: { type: 'string', description: 'The content to replace the target content with. Empty deletes the target.' },
            AllowMultiple: { type: 'boolean', description: 'If true, replace multiple occurrences.' }
        },
        required: ['TargetFile', 'TargetContent', 'ReplacementContent']
    },
    run: async ({ TargetFile, TargetContent, ReplacementContent, AllowMultiple }, { cwd }) =>
        editFile(cwd, TargetFile, [{ target: TargetContent, replacement: ReplacementContent, allowMultiple: AllowMultiple }])
});

export const EditJson = defineTool({
    description: 'Set or delete one value in a JSON file. The rest of the file stays as it is, formatting included. Target must be plain JSON, without comments.',
    parameters: {
        type: 'object',
        properties: {
            path: { type: 'string', description: 'Path to the json file' },
            keyPath: { type: 'string', description: 'Dot-delimited path of the key to change, e.g. "scripts.build". Its parent has to exist.' },
            keys: { type: 'array', items: { type: 'string' }, description: 'The path as a list, in place of keyPath. For a new key with a dot in it, e.g. ["dependencies", "lodash.merge"], and to create missing parents.' },
            operation: { type: 'string', enum: ['set', 'delete'] },
            value: { type: 'string', description: 'Stringified JSON value to set if operation is "set"' }
        },
        required: ['path', 'operation']
    },
    run: async ({ path: name, keyPath, keys, operation, value }, { cwd }) => {
        const file = resolvePath(cwd, name);
        const before = readText(file);
        const text = changeJson(before.text, { keyPath, keys }, operation === 'set' ? { operation, value: parseValue(value) } : { operation });
        writeText(file, { ...before, text });
        return { success: true, msg: `${operation === 'set' ? 'Set' : 'Deleted'} ${keys?.length ? JSON.stringify(keys) : keyPath} in ${name}` };
    }
});

function parseValue(value: string | undefined) {
    if (value === undefined || value === null) throw new Error('value is missing. Nothing was changed.');
    try {
        return JSON.parse(value);
    } catch {
        throw new Error(`value is not JSON. Text needs quotes, like ${JSON.stringify(JSON.stringify(value.slice(0, 40)))}. Nothing was changed.`);
    }
}

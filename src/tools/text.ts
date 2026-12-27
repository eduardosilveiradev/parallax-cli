import fs from 'node:fs';

/** The longest text a tool hands to the model at once. */
export const MAX_CHARS = 100_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export interface TextFile { text: string; encoding: 'utf8' | 'latin1' }

/** Reads a text file. Refuses what isn't one: a folder, a device or pipe that never ends, a picture, something huge. */
export function readText(file: string): TextFile {
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    if (!stats) throw new Error(`File does not exist: ${file}`);
    if (!stats.isFile()) throw new Error(`${file} is ${stats.isDirectory() ? 'a folder' : 'not a regular file'}.`);
    if (stats.size > MAX_FILE_BYTES) throw new Error(`${file} is ${Math.round(stats.size / 1024 / 1024)} MB, which is too big to read here. Use GrepSearch or RunCommand to get the part you need.`);

    const bytes = fs.readFileSync(file);
    if (bytes.subarray(0, 8000).includes(0)) throw new Error(`${file} is not a text file.`);
    const text = bytes.toString('utf8');
    // Read as UTF-8, the odd bytes of another encoding would be lost when the file is written again. Latin-1 keeps each byte.
    if (text.includes('\uFFFD') && !Buffer.from(text, 'utf8').equals(bytes)) return { text: bytes.toString('latin1'), encoding: 'latin1' };
    return { text, encoding: 'utf8' };
}

export function writeText(file: string, { text, encoding }: TextFile) {
    if (encoding === 'latin1' && /[^\x00-\xff]/.test(text)) {
        throw new Error(`${file} is not saved as UTF-8 and can't hold ${JSON.stringify(text.match(/[^\x00-\xff]/u)![0])}. Nothing was changed.`);
    }
    fs.writeFileSync(file, text, encoding);
}

/** The start of a text, cut at the end of a line where there is one. */
export function firstPart(text: string, limit = MAX_CHARS) {
    if (text.length <= limit) return text;
    const lineEnd = text.lastIndexOf('\n', limit);
    return text.slice(0, lineEnd > 0 ? lineEnd : limit);
}

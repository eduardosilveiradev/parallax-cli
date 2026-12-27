import type { StreamPart } from '../agent/types.js';

// The desktop app draws a card for each of Parallax's own tools. What Codex does is shown as the tool it is closest to.

interface Card { id: string; name: string; input: Record<string, unknown> }

const REJECTED = 'The user rejected this.';

/** The cards for one thing Codex does. A change to several files gets one card per file. */
export function cardsFor(item: any, cwd: string, reason?: string | null): Card[] {
    const extra = reason ? { Reason: reason } : {};
    if (item.type === 'commandExecution') {
        const elsewhere = item.cwd && item.cwd !== cwd ? { Cwd: item.cwd } : {};
        return [{ id: item.id, name: 'RunCommand', input: { CommandLine: withoutShell(item.command), ...elsewhere, ...extra } }];
    }
    if (item.type === 'fileChange') {
        return item.changes.map((change: any, index: number) => ({ id: `${item.id}:${index}`, ...fileCard(change, extra) }));
    }
    if (item.type === 'mcpToolCall') {
        return [{ id: item.id, name: `${item.server}_${item.tool}`, input: { ...item.arguments, ...extra } }];
    }
    if (item.type === 'webSearch') return [{ id: item.id, name: 'SearchWeb', input: { query: item.query } }];
    return [];
}

function fileCard({ path, kind, diff }: any, extra: object) {
    if (kind.type === 'add') return { name: 'WriteToFile', input: { TargetFile: path, CodeContent: diff, ...extra } };
    if (kind.type === 'delete') return { name: 'DeleteFile', input: { TargetFile: path, ...extra } };
    const moved = kind.move_path ? { MoveTo: kind.move_path } : {};
    return { name: 'ReplaceFileContent', input: { TargetFile: path, ...bothSides(diff), ...moved, ...extra } };
}

/** The text before and after a unified diff. The `@@` lines stay in, so that both sides still line up. */
function bothSides(diff: string) {
    const lines = diff.split('\n').filter(line => !line.startsWith('\\'));
    if (lines.at(-1) === '') lines.pop();
    const side = (other: string) => lines
        .filter(line => !line.startsWith(other))
        .map(line => /^[-+ ]/.test(line) ? line.slice(1) : line)
        .join('\n');
    return { TargetContent: side('+'), ReplacementContent: side('-') };
}

/** Codex shows `/bin/zsh -lc 'ls'` for `ls`. The shell is only left out where what remains is exactly what it gets. */
function withoutShell(command: string) {
    const match = /^\S*\/(?:ba|z)?sh -l?c (?:'([^']*)'|"([^"\\$`]*)"|([\w./-]+))$/.exec(command);
    return match ? match[1] ?? match[2] ?? match[3] : command;
}

/** The results for an item's cards, in the shapes that Parallax's own tools return. */
export function resultsFor(item: any, output: string): StreamPart[] {
    const result = (id: string, value: object): StreamPart => ({ type: 'tool-result', toolCallId: id, output: value });
    const declined = item.status === 'declined';

    if (item.type === 'commandExecution') {
        const text = item.aggregatedOutput ?? output;
        if (declined) return [result(item.id, { error: REJECTED })];
        if (item.status === 'inProgress') return [result(item.id, { success: true, status: 'running_in_background', outputSoFar: `The command is still running.\nOutput so far:\n${text}` })];
        return [result(item.id, { success: item.exitCode === 0, output: `Command exited with code ${item.exitCode}.\nOutput:\n${text}` })];
    }
    if (item.type === 'fileChange') {
        return item.changes.map((change: any, index: number) => result(`${item.id}:${index}`,
            declined ? { error: REJECTED }
                : item.status !== 'completed' ? { success: false, error: 'The change could not be made.' }
                    : { success: true, ...(change.kind.type === 'update' && { diff: change.diff }) }));
    }
    if (item.type === 'mcpToolCall') {
        return [result(item.id, item.error ? { error: item.error.message } : item.result ?? { error: 'No result.' })];
    }
    return [result(item.id, { success: true })];
}

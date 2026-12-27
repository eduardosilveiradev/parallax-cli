import fs from 'node:fs';
import path from 'node:path';
import type { CodexThread } from '../codex/chat.js';
import { getHistoryPath, getSessionsDir, isSessionId, sessionModes, type SessionMode } from '../session-state.js';

/** What a session file holds. The terminal app reads and writes the same files. */
export interface Session {
    blocks: any[];
    messages: any[];
    todos: any[];
    mode: SessionMode;
    cwd: string;
    threadName?: string;
    codex?: CodexThread;
    [other: string]: unknown;
}

export const INTERRUPTED = 'This was interrupted before it finished. It may have run in part.';

/** Marks tool calls that never got a result, so the app doesn't offer buttons for a run that is gone. */
export function closeOpenBlocks(blocks: any[]) {
    return blocks.map(b => b?.type === 'tool-call' && b.call?.status === 'calling'
        ? { type: 'tool-call', id: b.id, call: { ...b.call, status: 'done', result: { error: INTERRUPTED } } }
        : b);
}

/** Reads a session. A missing file is a new session. A file that can't be parsed throws and is left alone. */
export function readSession(id: string): Session {
    let raw: any = {};
    try {
        raw = JSON.parse(fs.readFileSync(getHistoryPath(id), 'utf8')) || {};
    } catch (err: any) {
        if (err.code !== 'ENOENT') throw new Error(`Could not read session ${id}: ${err.message}`);
    }
    return {
        ...raw,
        blocks: closeOpenBlocks(raw.blocks || []),
        messages: raw.messages || [],
        todos: raw.todos || [],
        mode: sessionModes.get(id) || raw.mode || 'agent',
        cwd: raw.cwd || process.cwd()
    };
}

/** Writes to a second file and swaps it in, so a crash halfway can't leave a broken session. */
export function writeSession(id: string, session: Session) {
    const file = getHistoryPath(id);
    const json = JSON.stringify({ ...session, mode: sessionModes.get(id) || session.mode }, null, 2);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, json);
    try {
        fs.renameSync(temp, file);
    } catch {
        // Windows refuses the swap while another program has the file open.
        fs.writeFileSync(file, json);
        fs.rmSync(temp, { force: true });
    }
}

export function sessionExists(id: string) {
    return fs.existsSync(getHistoryPath(id));
}

export function deleteSession(id: string) {
    fs.rmSync(getHistoryPath(id), { force: true });
    sessionModes.delete(id);
}

export function listSessions() {
    const dir = getSessionsDir();
    if (!fs.existsSync(dir)) return null;
    return fs.readdirSync(dir)
        .filter(f => f.endsWith('.json') && isSessionId(f.slice(0, -5)))
        .flatMap(f => {
            const id = f.slice(0, -5);
            try {
                return [summarize(id, readSession(id), fs.statSync(path.join(dir, f)).mtimeMs)];
            } catch (err: any) {
                console.error(`[Sessions] Skipped ${f}: ${err.message}`);
                return [];
            }
        })
        .sort((a, b) => b.mtime - a.mtime);
}

function summarize(id: string, session: Session, mtime: number) {
    const last = session.blocks.filter(b => b?.type === 'user' || (b?.type === 'assistant' && b.text)).at(-1);
    let lastMessage = last ? String(last.text || '') : 'Empty session';
    if (last && lastMessage.length > 100) lastMessage = lastMessage.substring(0, 100) + '...';
    return {
        id,
        mtime,
        messageCount: session.messages.length,
        lastMessage,
        displayName: session.threadName || lastMessage,
        threadName: session.threadName || null,
        cwd: session.cwd
    };
}

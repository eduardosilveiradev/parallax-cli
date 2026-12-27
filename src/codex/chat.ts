import crypto from 'node:crypto';
import type { StreamPart } from '../agent/types.js';
import { AppServer, type Message } from './app-server.js';
import { cardsFor, resultsFor } from './cards.js';
import { codexModelName } from './models.js';

/** What a session remembers about its thread in Codex. */
export interface CodexThread {
    id: string;
    /** How many of the session's messages Codex knows. Another model may have answered since. */
    seen: number;
    /** A hash of the instructions it was given last. */
    instructions: string;
}

export interface CodexTurn {
    sessionId: string;
    model: string;
    cwd: string;
    yolo: boolean;
    instructions: string;
    /** The whole conversation. The last message is the new prompt. */
    messages: any[];
    thread?: CodexThread;
    signal: AbortSignal;
    /** Called as soon as Codex has the prompt. */
    onThread: (thread: CodexThread) => void;
    /** Asks the user about a card that was just shown. */
    approve: (card: { id: string; name: string; input: unknown }) => Promise<boolean>;
}

// How long a started command waits for the question that belongs to it, before it is shown as running.
const QUESTION_MS = 250;
const INTERRUPT_MS = 1000;

/** Codex ends with the answer, unless a command it started is still going, such as a dev server. */
const kept = new Map<string, AppServer>();

export async function endCodex(sessionId: string) {
    const codex = kept.get(sessionId);
    kept.delete(sessionId);
    await codex?.close();
}

/** Sends a prompt to Codex and passes on what it does. Codex runs its own tools. */
export async function* codexTurn(turn: CodexTurn): AsyncGenerator<StreamPart, void, unknown> {
    const { sessionId, signal } = turn;
    signal.throwIfAborted();
    let codex = kept.get(sessionId);
    kept.delete(sessionId);
    if (!codex?.running) codex = await AppServer.start();
    codex.onIdle = undefined;
    codex.clear();

    const onAbort = () => codex.abandon(signal.reason);
    signal.addEventListener('abort', onAbort);
    let ids: { threadId: string; turnId: string } | undefined;
    try {
        signal.throwIfAborted();
        ids = await start(codex, turn);
        yield* follow(codex, turn, ids.threadId);
    } finally {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted && ids) {
            // Codex writes down that it was interrupted, so it knows when the thread goes on.
            const interrupted = codex.request('turn/interrupt', ids).catch(() => {});
            await Promise.race([interrupted, new Promise(resolve => setTimeout(resolve, INTERRUPT_MS))]);
        }
        // An interrupt leaves commands running. Only the end of Codex ends them.
        if (signal.aborted || !codex.running || codex.commands.size === 0) await codex.close();
        else keep(sessionId, codex);
    }
}

function keep(sessionId: string, codex: AppServer) {
    kept.set(sessionId, codex);
    codex.onIdle = () => {
        if (kept.get(sessionId) === codex) void endCodex(sessionId);
    };
}

async function start(codex: AppServer, turn: CodexTurn) {
    const { account, requiresOpenaiAuth } = await codex.request('account/read');
    if (!account && requiresOpenaiAuth) throw new Error('Codex is not signed in. Run `codex login` in a terminal, then try again.');

    // Thread settings. A thread that starts with write access makes Codex mark the folder as trusted for good, and
    // then the folder's own .codex/rules can let commands run without asking. So write access is given per turn, below.
    const settings = { cwd: turn.cwd, model: codexModelName(turn.model), sandbox: 'read-only' };
    let known = turn.thread;
    if (known) {
        try {
            await codex.request('thread/resume', { ...settings, threadId: known.id, excludeTurns: true });
        } catch (err: any) {
            console.log(`[Codex] Starting a new thread. ${err.message}`);
            known = undefined;
        }
    }
    const threadId: string = known?.id ?? (await codex.request('thread/start', settings)).thread.id;

    // What Codex doesn't know yet: what was said to other models, and instructions that changed.
    const prompt = turn.messages.at(-1);
    const items = turn.messages.slice(known?.seen ?? 0, -1).flatMap(toItem);
    const instructions = crypto.createHash('sha256').update(turn.instructions).digest('hex');
    if (instructions !== known?.instructions) items.push(item('developer', 'input_text', turn.instructions));
    if (items.length > 0) await codex.request('thread/inject_items', { threadId, items });

    const started = await codex.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: textOf(prompt), text_elements: [] }],
        cwd: turn.cwd,
        // Codex may hand questions to a model instead of the user, unless told otherwise.
        approvalsReviewer: 'user',
        ...(turn.yolo
            ? { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
            : {
                approvalPolicy: 'untrusted',
                sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
            })
    });
    turn.onThread({ id: threadId, seen: turn.messages.length, instructions });
    return { threadId, turnId: started.turn.id as string };
}

/** Turns Codex's messages into the parts that every other model gives. Ends when the answer is complete. */
async function* follow(codex: AppServer, turn: CodexTurn, threadId: string): AsyncGenerator<StreamPart, void, unknown> {
    const items = new Map<string, any>(); // what has started and not ended
    const shown = new Set<string>(); // items that have a card
    const unanswered = new Set<string>(); // items whose card has buttons
    const timers = new Map<string, NodeJS.Timeout>();
    const output = new Map<string, string>();
    const streamed = new Set<string>(); // messages whose text came in pieces

    function show(item: any, awaitConfirm = false, reason?: string | null): StreamPart[] {
        clearTimeout(timers.get(item.id));
        shown.add(item.id);
        return cardsFor(item, turn.cwd, reason).map(card => ({ type: 'tool-call', toolCallId: card.id, toolName: card.name, input: card.input, awaitConfirm }));
    }

    /** Shows an item with buttons and passes the answer on. Several files are approved only when each of them is. */
    async function* ask(item: any, reason: string | null | undefined, reply: (approved: boolean) => void): AsyncGenerator<StreamPart> {
        // A second question about the same item gets a card of its own, such as the one to leave the sandbox.
        const again = shown.has(item.id);
        if (again) item = { ...item, id: crypto.randomUUID() };
        const cards = show(item, true, reason);
        if (cards.length === 0) return reply(false);
        items.set(item.id, item);
        unanswered.add(item.id);
        yield* cards;

        const answer = (approved: boolean) => {
            if (!unanswered.delete(item.id)) return;
            reply(approved);
            if (again) codex.push({ method: 'answered', params: { item, approved } });
        };
        const answers = cards.map(card => turn.approve({ id: card.toolCallId!, name: card.toolName!, input: card.input }));
        for (const one of answers) void one.then(approved => { if (!approved) answer(false); });
        void Promise.all(answers).then(all => { if (all.every(Boolean)) answer(true); });
    }

    const closeCards = (item: any, result: object): StreamPart[] =>
        cardsFor(item, turn.cwd).map(card => ({ type: 'tool-result', toolCallId: card.id, output: result }));

    async function* handle({ method, params, id }: Message): AsyncGenerator<StreamPart> {
        // Codex's own subagents talk here too, under threads of their own. Only what they ask is shown.
        const main = params.threadId === threadId;
        const item = items.get(params.itemId);
        const decide = (approved: boolean) => codex.reply(id!, { decision: approved ? 'accept' : 'decline' });

        switch (method) {
            case 'item/started': {
                const { item } = params;
                items.set(item.id, item);
                if (!main || !['commandExecution', 'fileChange', 'mcpToolCall'].includes(item.type)) return;
                if (turn.yolo) yield* show(item);
                // If a question belongs to it, that comes right after this. The card can't get its buttons later.
                else timers.set(item.id, setTimeout(() => codex.push({ method: 'show', params: { itemId: item.id } }), QUESTION_MS));
                return;
            }
            case 'show':
                if (item && !shown.has(item.id)) yield* show(item);
                return;
            case 'item/completed': {
                const { item } = params;
                items.delete(item.id);
                unanswered.delete(item.id);
                if (item.type === 'agentMessage' && main) {
                    if (!streamed.has(item.id) && item.text) yield { type: 'text-delta', text: item.text };
                    yield { type: 'text-end' };
                } else if (shown.has(item.id) || (main && cardsFor(item, turn.cwd).length > 0)) {
                    if (!shown.has(item.id)) yield* show(item);
                    yield* resultsFor(item, output.get(item.id) ?? '');
                }
                return;
            }
            case 'answered':
                items.delete(params.item.id);
                yield* closeCards(params.item, params.approved ? { success: true, output: 'Approved.' } : { error: 'Rejected.' });
                return;
            case 'item/agentMessage/delta':
                if (!main) return;
                streamed.add(params.itemId);
                yield { type: 'text-delta', text: params.delta };
                return;
            case 'item/reasoning/summaryPartAdded':
                if (main && params.summaryIndex > 0) yield { type: 'thinking-delta', text: '\n\n' };
                return;
            case 'item/reasoning/summaryTextDelta':
            case 'item/reasoning/textDelta':
                if (main) yield { type: 'thinking-delta', text: params.delta };
                return;
            case 'item/commandExecution/outputDelta':
                output.set(params.itemId, (output.get(params.itemId) ?? '') + params.delta);
                return;

            case 'item/commandExecution/requestApproval': {
                const { itemId, command = '', cwd, reason } = params;
                return yield* ask({ type: 'commandExecution', id: itemId, command, cwd }, reason, decide);
            }
            case 'item/fileChange/requestApproval':
                // Nobody can judge a change without seeing it.
                if (!item) return decide(false);
                return yield* ask(item, params.reason, decide);
            case 'mcpServer/elicitation/request': {
                const reply = (approved: boolean) => codex.reply(id!, { action: approved ? 'accept' : 'decline', content: null, _meta: null });
                // The other kind is a form that an MCP server wants filled in, which the app can't show.
                if (params._meta?.codex_approval_kind !== 'mcp_tool_call') return reply(false);
                const { tool_name: tool, tool_params } = params._meta;
                // This names the tool, not the call.
                const call = [...items.values()].find(i => i.type === 'mcpToolCall' && i.server === params.serverName && i.tool === tool && !shown.has(i.id));
                return yield* ask(call ?? { type: 'mcpToolCall', id: crypto.randomUUID(), server: params.serverName, tool, arguments: tool_params }, null, reply);
            }

            case 'error':
            case 'warning':
                console.log(`[Codex] ${params.message ?? params.error?.message}`);
                return;
            default:
                if (id !== undefined) codex.refuse(id, `Parallax does not support ${method}.`);
        }
    }

    try {
        while (true) {
            const message = await codex.next();
            if (message.method !== 'turn/completed' || message.params.threadId !== threadId) {
                yield* handle(message);
                continue;
            }
            // Codex can be done while a command still runs, or while one of its subagents waits for an answer.
            for (const item of items.values()) {
                if (unanswered.has(item.id)) yield* closeCards(item, { error: 'Codex was done before this was answered.' });
                else if (shown.has(item.id)) yield* resultsFor({ ...item, status: 'inProgress' }, output.get(item.id) ?? '');
            }
            const { status, error } = message.params.turn;
            if (status !== 'completed') throw new Error(error?.message ?? 'Codex stopped before it was done.');
            return;
        }
    } finally {
        for (const timer of timers.values()) clearTimeout(timer);
    }
}

const textOf = (message: any) => message.parts.map((p: any) => p.text ?? '').filter(Boolean).join('\n');

function item(role: string, type: string, text: string) {
    return { type: 'message', role, content: [{ type, text }] };
}

/** A message as Codex keeps it. What another model's tools did is left out. */
function toItem(message: any) {
    const text = textOf(message);
    if (!text) return [];
    return [message.role === 'model' ? item('assistant', 'output_text', text) : item('user', 'input_text', text)];
}

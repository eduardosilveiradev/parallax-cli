import crypto from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolLoopAgent } from '../agent/agent.js';
import { ProviderFactory } from '../agent/provider-factory.js';
import type { StreamPart, ToolContext, ToolSet } from '../agent/types.js';
import { codexTurn, type CodexThread } from '../codex/chat.js';
import { isCodexModel } from '../codex/models.js';
import { loadMcpTools } from '../mcp.js';
import { sessionModes, type SessionMode } from '../session-state.js';
import { resolveToolResponse } from '../tool-io.js';
import { allTools } from '../tools.js';
import { buildCodexInstructions, buildInstructions } from './instructions.js';
import { closeOpenBlocks, INTERRUPTED, readSession, sessionExists, writeSession, type Session } from './sessions.js';
import { generateTitle } from './title.js';

/** What a run sends to whoever is watching. The desktop app knows these by name, so they are a contract. */
export type RunEvent =
    | { type: 'text-delta' | 'thinking-delta'; id: string; text: string }
    | { type: 'tool-call'; id: string; name: string; input: unknown; awaitConfirm: boolean; awaitUserInput: boolean; uiHint?: string }
    | { type: 'tool-result'; id: string; output: unknown }
    | { type: 'mode-change'; mode: SessionMode }
    | { type: 'rate-limit'; provider: string; retryAfterSeconds: number; attempt: number; maxAttempts: number; message: string }
    | { type: 'finish-step' }
    | { type: 'done'; todos: any[]; stopped?: true }
    | { type: 'error'; message: string };

export interface RunOptions {
    prompt: string;
    model: string;
    yolo?: boolean;
    cwd?: string | null;
    username?: string | null;
}

const SAVE_EVERY_MS = 2000;
const RATE_LIMIT = /\[Rate limit exceeded \(429\)\. Auto-retrying in (\d+)\s+seconds\.\.\.\s+\(Attempt\s+(\d+)\/(\d+)\)\]/i;

/** One answer from the agent. It belongs to the server, not to a request, and any number of windows can watch it. */
export class Run {
    /** Settles once the run is over and saved. It never rejects. */
    readonly finished: Promise<void>;

    private readonly controller = new AbortController();
    private readonly watchers = new Set<(event: RunEvent) => void>();
    private readonly approvals = new Map<string, (approved: boolean) => void>();
    private lastSave = Date.now();
    private deleted = false;

    // The blocks being written to at the moment, and where the current step starts in the messages.
    private text: any = null;
    private thinking: any = null;
    private stepStart = 0;
    // The provider's ids for this step's tool calls, and ours. Some providers count from zero every time, and the
    // app names only the call when it approves one, so theirs could point at another session's command.
    private readonly callIds = new Map<string, string>();

    constructor(
        readonly sessionId: string,
        readonly session: Session,
        readonly options: RunOptions,
        private readonly onEnd: (completed: boolean) => void
    ) {
        if (options.cwd) session.cwd = options.cwd;
        this.finished = this.execute();
    }

    get stopping() {
        return this.controller.signal.aborted;
    }

    watch(watcher: (event: RunEvent) => void) {
        this.watchers.add(watcher);
        return () => { this.watchers.delete(watcher); };
    }

    /** Ends the model's answer, refuses what waits for approval, and kills the commands this run started. */
    stop() {
        if (this.stopping) return this.finished;
        this.controller.abort();
        for (const answer of [...this.approvals.values()]) answer(false);
        for (const block of this.session.blocks) {
            if (block.type === 'tool-call' && block.call.status === 'calling') resolveToolResponse(block.id, { cancelled: true });
        }
        return this.finished;
    }

    /** Stops the run without writing the session back, because its file is about to be deleted. */
    discard() {
        this.deleted = true;
        return this.stop();
    }

    /** Returns false when no tool call with this id is waiting. */
    confirm(toolCallId: string, approved: boolean) {
        const answer = this.approvals.get(toolCallId);
        answer?.(approved);
        return answer !== undefined;
    }

    save() {
        if (this.deleted) return;
        this.lastSave = Date.now();
        try {
            writeSession(this.sessionId, this.session);
        } catch (err: any) {
            console.error(`[Run ${this.sessionId}] Could not save: ${err.message}`);
        }
    }

    private emit(event: RunEvent) {
        for (const watcher of [...this.watchers]) watcher(event);
    }

    private async execute() {
        const { session, sessionId, options } = this;
        const { signal } = this.controller;
        let failure: string | undefined;

        // Let the caller start watching before anything is sent.
        await Promise.resolve();
        console.log(`[Run ${sessionId}] Started with ${options.model}`);
        try {
            session.messages = answerOpenCalls(session.messages);
            session.blocks.push({ type: 'user', id: crypto.randomUUID(), text: options.prompt });
            this.save();

            if (isCodexModel(options.model)) await this.runCodex();
            else await this.runAgent();
        } catch (err: any) {
            if (!signal.aborted) {
                failure = err?.message || String(err);
                console.error(`[Run ${sessionId}] Failed:`, err);
            }
        }
        this.end(failure);
    }

    /** Runs Parallax's own agent: the model answers, and the tools run here. */
    private async runAgent() {
        const { session, sessionId, options } = this;
        const { signal } = this.controller;
        const provider = ProviderFactory.create(options.model);
        this.addMessage(provider.createUserMessage(options.prompt));

        const clients: Client[] = [];
        const loadingMcp = loadMcpTools(session.cwd, clients);
        try {
            const tools = this.unlessStopped({
                ...allTools,
                ...await unlessAborted(loadingMcp, signal),
                AskQuestion: { ...allTools.AskQuestion, execute: (args, context) => this.askQuestion(args, context) }
            });
            const agent = new ToolLoopAgent({
                provider,
                tools,
                systemInstruction: buildInstructions(this.about()),
                toolContextBase: {
                    sessionId,
                    cwd: session.cwd,
                    model: options.model,
                    get todos() { return session.todos; },
                    abortSignal: signal
                },
                onConfirm: tool => this.askForApproval(tool)
            });

            const parts = agent.stream(session.messages, signal);
            try {
                while (true) {
                    const { done, value } = await unlessAborted(parts.next(), signal);
                    if (done) break;
                    this.handle(value);
                }
            } finally {
                // After a stop the agent may still be waiting for a tool, so this doesn't wait for it.
                void parts.return(undefined).catch(() => {});
            }
        } finally {
            void loadingMcp.catch(() => {}).then(() => Promise.allSettled(clients.map(c => c.close())));
        }
    }

    /** Hands the prompt to Codex, which is an agent itself: it runs its own tools and only asks here for approval. */
    private async runCodex() {
        const { session, sessionId, options } = this;
        this.addMessage({ role: 'user', parts: [{ text: options.prompt }] });
        const firstBlock = session.blocks.length;
        let current: CodexThread | undefined;
        try {
            const parts = codexTurn({
                sessionId,
                model: options.model,
                cwd: session.cwd,
                yolo: !!options.yolo,
                instructions: buildCodexInstructions(this.about()),
                messages: session.messages,
                thread: session.codex,
                signal: this.controller.signal,
                onThread: thread => { session.codex = current = thread; },
                approve: card => this.askForApproval(card)
            });
            // Codex ends by itself after a stop. This waits for that, because the next prompt starts a new one.
            for await (const part of parts) {
                if (!this.stopping) this.handle(part);
            }
        } finally {
            // The conversation is also kept the way other models know it, so the thread can go on with any of them.
            const text = session.blocks.slice(firstBlock).filter(b => b.type === 'assistant').map(b => b.text).join('\n\n');
            if (text) session.messages.push({ role: 'model', parts: [{ text }] });
            if (current) current.seen = session.messages.length;
        }
    }

    private about() {
        const { session, sessionId, options } = this;
        return { mode: sessionModes.get(sessionId) || session.mode, cwd: session.cwd, username: options.username };
    }

    private addMessage(message: any) {
        this.session.messages.push(message);
        this.stepStart = this.session.messages.length;
        this.save();
    }

    /** Not every tool asks first, and the agent may still be working through a list of calls when Stop is pressed. */
    private unlessStopped(tools: ToolSet): ToolSet {
        return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, {
            ...tool,
            execute: async (args: any, context?: ToolContext) => this.stopping ? { error: INTERRUPTED } : tool.execute(args, context)
        }]));
    }

    private handle(part: StreamPart) {
        const { blocks } = this.session;

        if (part.type === 'text-delta') {
            this.closeThinking();
            const text = String(part.text || '');

            // The Gemini provider reports rate limits as text. The app shows them as a banner instead.
            const limited = text.match(RATE_LIMIT);
            if (limited) {
                const [retryAfterSeconds, attempt, maxAttempts] = limited.slice(1).map(Number);
                this.emit({ type: 'rate-limit', provider: 'gemini', retryAfterSeconds, attempt, maxAttempts, message: text.trim() });
                return;
            }

            if (!this.text) {
                this.text = { type: 'assistant', id: crypto.randomUUID(), text: '' };
                blocks.push(this.text);
            }
            this.text.text += text;
            this.emit({ type: 'text-delta', id: this.text.id, text });
            this.saveNowAndThen();
        } else if (part.type === 'text-end') {
            this.text = null;
        } else if (part.type === 'thinking-delta') {
            if (!this.thinking) {
                this.thinking = { type: 'thinking', id: crypto.randomUUID(), text: '', startTime: Date.now() };
                blocks.push(this.thinking);
            }
            const text = part.text || '';
            this.thinking.text += text;
            this.emit({ type: 'thinking-delta', id: this.thinking.id, text });
            this.saveNowAndThen();
        } else if (part.type === 'tool-call') {
            this.closeThinking();
            const name = String(part.toolName || '');
            const id = this.showToolCall(name, part.input, !this.options.yolo && !!part.awaitConfirm);
            if (part.toolCallId) this.callIds.set(part.toolCallId, id);
        } else if (part.type === 'tool-result') {
            this.showToolResult(this.callIds.get(part.toolCallId!)!, part.output);
        } else if (part.type === 'compaction') {
            this.stepStart = this.session.messages.length;
        } else if (part.type === 'finish-step') {
            this.closeThinking();
            this.text = null;
            this.stepStart = this.session.messages.length;
            this.callIds.clear();
            this.emit({ type: 'finish-step' });
            this.save();
        }
    }

    private showToolCall(name: string, input: unknown, awaitConfirm: boolean) {
        const id = crypto.randomUUID();
        console.log(`[Run ${this.sessionId}] ${name}`);
        const awaitUserInput = name === 'AskQuestion';
        const uiHint = awaitUserInput ? 'askQuestion' : undefined;
        this.session.blocks.push({ type: 'tool-call', id, awaitConfirm, awaitUserInput, uiHint, call: { id, name, args: input, status: 'calling' } });
        this.emit({ type: 'tool-call', name, input, id, awaitConfirm, awaitUserInput, uiHint });
        this.save();
        return id;
    }

    /** The block of a call that the app has already been told about. A subagent's calls aren't part of the stream. */
    private openBlock(providerId: string | undefined, name: string) {
        const id = this.callIds.get(providerId ?? '');
        return this.session.blocks.find(b => b.type === 'tool-call' && b.id === id && b.call.name === name && b.call.status === 'calling');
    }

    private showToolResult(id: string, output: any) {
        this.emit({ type: 'tool-result', id, output });
        const { session } = this;
        const index = session.blocks.findLastIndex(b => b.type === 'tool-call' && b.call.id === id);
        if (index >= 0) {
            const { call } = session.blocks[index];
            session.blocks[index] = { type: 'tool-call', id, call: { ...call, status: 'done', result: output } };

            if (call.name === 'SwitchMode' && output?.success) {
                this.emit({ type: 'mode-change', mode: output.mode });
            } else if (call.name === 'TodoWrite' && output?.success && output.todos) {
                session.todos = output.todos;
            } else if (call.name === 'CreatePlan' && output?.success && output.todos && session.todos.length === 0) {
                session.todos = output.todos.map((t: any) => ({ ...t, status: 'pending' }));
            }
        }
        this.save();
    }

    private async askForApproval(tool: { id: string; name: string; input: any }) {
        if (this.stopping) return false;
        if (this.options.yolo) return true;

        const block = this.openBlock(tool.id, tool.name);
        // Without this nobody would know that a subagent is waiting.
        const id = block?.id ?? this.showToolCall(tool.name, tool.input, true);
        const approved = await new Promise<boolean>(resolve => this.approvals.set(id, resolve));
        this.approvals.delete(id);
        if (this.stopping) return false;

        if (block) {
            block.awaitConfirm = false;
            this.save();
        } else {
            this.showToolResult(id, approved
                ? { success: true, output: 'Approved. The result goes to the subagent.' }
                : { error: 'Rejected.' });
        }
        return approved;
    }

    private async askQuestion(args: any, context?: ToolContext) {
        const block = this.openBlock(context?.toolCallId, 'AskQuestion');
        const id = block?.id ?? this.showToolCall('AskQuestion', args, false);
        const answer = await allTools.AskQuestion.execute(args, { ...context!, toolCallId: id });
        if (!block && !this.stopping) this.showToolResult(id, answer);
        return answer;
    }

    private closeThinking() {
        if (!this.thinking) return;
        this.thinking.duration = Math.ceil((Date.now() - this.thinking.startTime) / 1000);
        this.thinking = null;
    }

    private saveNowAndThen() {
        if (Date.now() - this.lastSave > SAVE_EVERY_MS) this.save();
    }

    private end(failure?: string) {
        const { session, sessionId, stopping } = this;
        this.closeThinking();
        if (stopping || failure !== undefined) {
            // The agent may still hold the old array. From here on the session has its own.
            session.messages = [...session.messages];
            const answered = session.messages.slice(this.stepStart).some(m => m.role === 'model');
            if (this.text?.text && !answered) session.messages.push({ role: 'model', parts: [{ text: this.text.text }] });
            session.messages = answerOpenCalls(session.messages);
            session.blocks = closeOpenBlocks(session.blocks);
        }
        if (failure !== undefined) {
            session.blocks.push({ type: 'assistant', id: crypto.randomUUID(), text: `Error: ${failure}` });
        }
        this.save();
        this.onEnd(!stopping && failure === undefined);
        console.log(`[Run ${sessionId}] ${stopping ? 'Stopped' : failure !== undefined ? 'Failed' : 'Finished'}`);
        this.emit(failure !== undefined
            ? { type: 'error', message: failure }
            : { type: 'done', todos: session.todos, ...(stopping && { stopped: true as const }) });
        this.watchers.clear();
    }
}

/** The runs in progress. A session has one at a time, because two would overwrite each other's history. */
export class Runs {
    private readonly active = new Map<string, Run>();

    get size() {
        return this.active.size;
    }

    get(sessionId: string) {
        return this.active.get(sessionId);
    }

    /** Returns null when the session already has a run. */
    async start(sessionId: string, options: RunOptions): Promise<Run | null> {
        const previous = this.active.get(sessionId);
        if (previous?.stopping) await previous.finished;
        if (this.active.has(sessionId)) return null;

        const run = new Run(sessionId, readSession(sessionId), options, completed => {
            this.active.delete(sessionId);
            if (completed) void this.nameThread(run);
        });
        this.active.set(sessionId, run);
        return run;
    }

    confirm(toolCallId: string, approved: boolean) {
        return [...this.active.values()].some(run => run.confirm(toolCallId, approved));
    }

    async stopAll() {
        await Promise.all([...this.active.values()].map(run => run.stop()));
    }

    /** Changes a session, whether or not it is running at the moment. */
    update(sessionId: string, change: (session: Session) => void) {
        const run = this.active.get(sessionId);
        const session = run?.session ?? readSession(sessionId);
        change(session);
        if (run) run.save();
        else writeSession(sessionId, session);
    }

    /** Names a new thread after its first answer. A second prompt may be running by the time the name is there. */
    private async nameThread({ sessionId, session, options }: Run) {
        const users = session.blocks.filter(b => b.type === 'user');
        const answer = session.blocks.find(b => b.type === 'assistant')?.text;
        if (session.threadName || users.length !== 1 || !answer) return;

        const threadName = await generateTitle(users[0].text, answer, options.model);
        // The thread may have been deleted in the meantime.
        if (!threadName || !sessionExists(sessionId)) return;
        try {
            this.update(sessionId, latest => { latest.threadName = threadName; });
        } catch (err: any) {
            console.error(`[Title] ${err.message}`);
        }
    }
}

/**
 * Providers refuse a conversation in which a tool call has no result, which is what a stop leaves behind.
 * This adds the missing results, so the thread can go on.
 */
export function answerOpenCalls(messages: any[]) {
    const calls = messages.at(-1)?.role === 'model'
        ? messages.at(-1).parts.filter((p: any) => p.functionCall).map((p: any) => p.functionCall)
        : [];
    if (calls.length === 0) return messages;
    return [...messages, {
        role: 'user',
        parts: calls.map((c: any) => ({ functionResponse: { id: c.id, name: c.name, response: { error: INTERRUPTED } } }))
    }];
}

/** Waits for the promise, or throws as soon as the signal aborts. */
async function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    promise.catch(() => {}); // When the abort wins, nobody else looks at this promise.
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
        const value = await Promise.race([promise, aborted]);
        signal.throwIfAborted();
        return value;
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

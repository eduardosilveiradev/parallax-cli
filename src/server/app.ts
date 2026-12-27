import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { fetchAvailableModels } from '../agent/model-loader.js';
import { endCodex } from '../codex/chat.js';
import { fetchCodexModels } from '../codex/models.js';
import { isSessionId, sessionModes } from '../session-state.js';
import { resolveToolResponse } from '../tool-io.js';
import { activeCommands } from '../tools.js';
import { onlyTheApp } from './guard.js';
import { Runs, type Run } from './runs.js';
import { deleteSession, listSessions, readSession } from './sessions.js';

export interface AppOptions {
    /** The session the app opens when it isn't asked for another one. */
    sessionId: string;
    defaultModel: string;
    /** Pages that may talk to this server. */
    origins: string[];
    /** Called when a newer server wants the port and nothing is running here. */
    onShutdown: () => void;
}

const Mode = z.enum(['agent', 'plan', 'debug']);
const SessionId = z.string().refine(isSessionId, 'Invalid session id');

const Prompt = z.object({
    prompt: z.string().min(1),
    sessionId: SessionId.optional(),
    model: z.string().min(1).nullish(),
    mode: Mode.nullish(),
    cwd: z.string().nullish(),
    username: z.string().nullish(),
    yolo: z.boolean().optional(),
    detach: z.boolean().optional()
});
const Confirm = z.object({ toolCallId: z.string(), approve: z.boolean().optional() });
const ToolResponse = z.object({ toolCallId: z.string().min(1), payload: z.record(z.string(), z.any()).nullish() });
const ModeChange = z.object({ sessionId: SessionId, mode: Mode });
const Todos = z.object({ todos: z.array(z.any()) });

/**
 * The routes the desktop app uses:
 *
 *   GET    /ping                    is the server up, and which session to open
 *   GET    /models
 *   GET    /sessions
 *   DELETE /sessions/:id            also stops its run
 *   POST   /sessions/:id/todos
 *   GET    /history/:id
 *   POST   /mode
 *   POST   /prompt                  starts a run and streams it as server-sent events
 *   POST   /confirm                 approves or refuses a tool call
 *   POST   /tool-response           answers AskQuestion
 *
 * A run normally ends when the /prompt request that started it is dropped, which is how the app's
 * Stop button works. With `detach: true` in the body it goes on, and these two take over:
 *
 *   GET    /sessions/:id/events     a `snapshot` event with everything so far, then the live events
 *   POST   /sessions/:id/stop
 */
export function createApp({ sessionId: defaultSession, defaultModel, origins, onShutdown }: AppOptions) {
    const runs = new Runs();
    const app = express();
    app.disable('x-powered-by');
    app.use(onlyTheApp(origins));
    app.use(cors({ origin: origins }));
    app.use(express.json({ limit: '10mb' }));

    app.param('sessionId', (_req, res, next, id) => {
        if (isSessionId(id)) next();
        else res.status(400).json({ error: 'Invalid session id' });
    });

    app.get('/ping', (_req, res) => {
        res.json({ status: 'ok', app: 'parallax', pid: process.pid, sessionId: defaultSession });
    });

    app.get('/models', async (_req, res) => {
        const [models, codex] = await Promise.all([fetchAvailableModels(), fetchCodexModels()]);
        res.json([...models.map(({ id, label, group, provider }) => {
            const [first, ...rest] = label.split('-');
            return { id, label: `${first.charAt(0).toUpperCase()}${first.slice(1)} ${rest.join(' ')}`, group, provider };
        }), ...codex]);
    });

    app.get('/sessions', (_req, res) => {
        const sessions = listSessions() ?? [{ id: defaultSession, mtime: Date.now(), messageCount: 0 }];
        res.json(sessions.map(s => ({ ...s, running: runs.get(s.id) !== undefined })));
    });

    app.delete('/sessions/:sessionId', async (req, res) => {
        const { sessionId } = req.params;
        await runs.get(sessionId)?.discard();
        await endCodex(sessionId);
        for (const command of activeCommands.values()) {
            if (command.sessionId === sessionId && command.status === 'running') command.process.kill();
        }
        deleteSession(sessionId);
        res.json({ success: true });
    });

    app.post('/sessions/:sessionId/todos', (req, res) => {
        const { todos } = Todos.parse(req.body);
        runs.update(req.params.sessionId, session => { session.todos = todos; });
        res.json({ success: true, todos });
    });

    app.get('/history/:sessionId', (req, res) => {
        res.json(view(req.params.sessionId));
    });

    app.post('/mode', (req, res) => {
        const { sessionId, mode } = ModeChange.parse(req.body);
        sessionModes.set(sessionId, mode);
        runs.update(sessionId, session => { session.mode = mode; });
        res.json({ success: true, mode });
    });

    app.post('/prompt', async (req, res) => {
        const { sessionId = defaultSession, mode, model, detach, ...rest } = Prompt.parse(req.body);
        if (mode) sessionModes.set(sessionId, mode);

        const run = await runs.start(sessionId, { ...rest, model: model || defaultModel });
        if (!run) return void res.status(409).json({ error: 'This session is already running.' });

        openStream(res);
        follow(run, res);
        if (!detach) {
            // `req` closes as soon as its body is read. Only `res` tells when the app hangs up.
            if (res.destroyed) void run.stop();
            else res.on('close', () => { if (!res.writableEnded) void run.stop(); });
        }
    });

    app.get('/sessions/:sessionId/events', (req, res) => {
        const { sessionId } = req.params;
        const snapshot = view(sessionId);
        openStream(res);
        send(res, { type: 'snapshot', ...snapshot });
        const run = runs.get(sessionId);
        if (run) follow(run, res);
        else res.end();
    });

    app.post('/sessions/:sessionId/stop', async (req, res) => {
        const run = runs.get(req.params.sessionId);
        await run?.stop();
        res.json({ success: true, stopped: run !== undefined });
    });

    app.post('/confirm', (req, res) => {
        const { toolCallId, approve } = Confirm.parse(req.body);
        if (runs.confirm(toolCallId, !!approve)) res.json({ success: true });
        else res.status(404).json({ error: 'Confirmation for this tool call not found or already processed.' });
    });

    app.post('/tool-response', (req, res) => {
        const { toolCallId, payload } = ToolResponse.parse(req.body);
        if (resolveToolResponse(toolCallId, payload || {})) res.json({ success: true });
        else res.status(404).json({ error: 'Tool call not found or already resolved.' });
    });

    // Used by a new server at startup, so that one left over from an earlier window can hand over the port.
    app.post('/shutdown', (_req, res) => {
        if (runs.size > 0) return void res.status(409).json({ error: 'Runs in progress', running: runs.size });
        res.on('finish', onShutdown);
        res.json({ success: true });
    });

    app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) return next(err);
        if (err instanceof z.ZodError) {
            const [issue] = err.issues;
            return void res.status(400).json({ error: `${issue.path.join('.') || 'body'}: ${issue.message}` });
        }
        const status = err.status || 500;
        if (status >= 500) console.error('[Server]', err);
        res.status(status).json({ error: err.message });
    });

    /** A session as the app sees it. While it runs, this is ahead of the file. */
    function view(sessionId: string) {
        const run = runs.get(sessionId);
        const { blocks, messages, todos, mode, cwd, threadName } = run?.session ?? readSession(sessionId);
        return { blocks, messages, todos, mode: sessionModes.get(sessionId) || mode, cwd, threadName, running: run !== undefined };
    }

    return { app, runs };
}

function openStream(res: Response) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
}

function send(res: Response, event: object) {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** Passes a run's events on until it ends or the reader leaves. */
function follow(run: Run, res: Response) {
    const unwatch = run.watch(event => {
        send(res, event);
        if (event.type === 'done' || event.type === 'error') res.end();
    });
    res.on('close', unwatch);
}

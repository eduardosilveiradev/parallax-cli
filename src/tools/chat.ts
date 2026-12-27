import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionModes, type SessionMode } from '../session-state.js';
import { waitForToolResponse } from '../tool-io.js';
import { defineTool } from './define.js';

// These only touch the chat itself, so none of them asks first.

export const AskQuestion = defineTool({
    description: 'Collect structured multiple-choice answers from the user. Blocks until the user responds via the UI.',
    asksFirst: false,
    parameters: {
        type: 'object',
        properties: {
            title: { type: 'string' },
            questions: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                        prompt: { type: 'string' },
                        allow_multiple: { type: 'boolean' },
                        options: {
                            type: 'array',
                            description: 'At least two.',
                            items: {
                                type: 'object',
                                properties: { id: { type: 'string' }, label: { type: 'string' } },
                                required: ['id', 'label']
                            }
                        }
                    },
                    required: ['id', 'prompt', 'options']
                }
            }
        },
        required: ['questions']
    },
    run: async (_args, { toolCallId, abortSignal }) => {
        if (!toolCallId) throw new Error('AskQuestion requires toolCallId in ToolContext');
        const cancelled = { success: false, error: 'User cancelled question prompt.' };
        if (abortSignal?.aborted) return cancelled;

        let onAbort = () => {};
        const aborted = new Promise<{ cancelled: true }>(resolve => { onAbort = () => resolve({ cancelled: true }); });
        abortSignal?.addEventListener('abort', onAbort);
        const payload = await Promise.race([waitForToolResponse(toolCallId), aborted]);
        abortSignal?.removeEventListener('abort', onAbort);
        return payload?.cancelled ? cancelled : { success: true, answers: (payload as any)?.answers || payload };
    }
});

export const CreatePlan = defineTool({
    description: 'Create a structured implementation plan artifact and persist it under ~/.parallax/brain/<artifactId>.md.',
    asksFirst: false,
    parameters: {
        type: 'object',
        properties: {
            name: { type: 'string' },
            overview: { type: 'string' },
            plan: { type: 'string' },
            todos: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: { id: { type: 'string' }, content: { type: 'string' } },
                    required: ['id', 'content']
                }
            }
        }
    },
    run: async ({ name, overview, plan, todos }) => {
        const artifactId = crypto.randomUUID();
        const folder = path.join(os.homedir(), '.parallax', 'brain');
        const list = todos?.length ? `## Todos\n\n${todos.map((t: any) => `- [ ] ${t.content}`).join('\n')}` : '';
        const markdown = [name && `## ${name}`, overview, plan, list].filter(Boolean).join('\n\n') + '\n';

        fs.mkdirSync(folder, { recursive: true });
        const file = path.join(folder, `${artifactId}.md`);
        fs.writeFileSync(file, markdown);
        return { success: true, artifactId, path: file, markdown, todos };
    }
});

export const TodoWrite = defineTool({
    description: 'Create and manage a structured task list for the current session.',
    asksFirst: false,
    parameters: {
        type: 'object',
        properties: {
            todos: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                        content: { type: 'string', description: 'Can be left out when merging into a todo that exists.' },
                        status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] }
                    },
                    required: ['id']
                }
            },
            merge: { type: 'boolean', description: 'True updates the todos with the same ids and keeps the rest. False replaces the list.' }
        },
        required: ['todos', 'merge']
    },
    run: async ({ todos, merge }, context) => {
        const byId = new Map<string, any>();
        if (merge) for (const todo of context.todos ?? []) byId.set(String(todo.id), todo);
        for (const { id, content, status } of todos) {
            const before = byId.get(id);
            byId.set(id, { ...before, id, content: content ?? before?.content ?? '', status: status ?? before?.status ?? 'pending' });
        }
        return { success: true, todos: [...byId.values()] };
    }
});

export const SwitchMode = defineTool({
    description: 'Switch the interaction mode to better match the current task.',
    asksFirst: false,
    parameters: {
        type: 'object',
        properties: {
            target_mode_id: { type: 'string', enum: ['plan', 'agent', 'debug'] },
            explanation: { type: 'string' }
        },
        required: ['target_mode_id']
    },
    run: async ({ target_mode_id: mode, explanation = '' }, { sessionId }) => {
        if (!sessionId) throw new Error('SwitchMode requires sessionId in ToolContext');
        sessionModes.set(sessionId, mode as SessionMode);
        return { success: true, mode, explanation };
    }
});

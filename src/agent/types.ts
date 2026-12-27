import type { ReactNode } from 'react';

export interface ToolCallInfo {
    id: string;
    name: string;
    args: Record<string, unknown>;
    status: 'calling' | 'done';
    result?: unknown;
}

export type MessageBlock =
    | { type: 'user'; id: string; text: string }
    | { type: 'assistant'; id: string; text: string }
    | { type: 'error'; id: string; text: string }
    | { type: 'thinking'; id: string; text: string; startTime?: number; endTime?: number }
    | { type: 'tool-call'; id: string; call: ToolCallInfo }
    | { type: 'tool'; id?: string; calls: ToolCallInfo[] }; // Legacy loaded sessions

export interface StreamPart {
    type: 'text-delta' | 'text-end' | 'thinking-delta' | 'tool-call' | 'tool-result' | 'finish-step' | 'compaction';
    text?: string;
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
    output?: unknown;
    reason?: string;
    /** Whether this call asks the user first, YOLO aside. The agent that runs the tool sets it. */
    awaitConfirm?: boolean;
}

export interface ToolContext {
    provider: AgentProvider;
    tools: ToolSet;
    onConfirm?: (tool: { id: string; name: string; input: any }) => Promise<boolean>;
    toolCallId?: string;
    sessionId?: string;
    cwd?: string;
    /** The chat's model, as ProviderFactory takes it. */
    model?: string;
    todos?: any[];
    abortSignal?: AbortSignal;
}

export interface ToolDefinition {
    description: string;
    parameters: any;
    execute: (args: any, context?: ToolContext) => Promise<unknown>;
    /** Whether the user is asked before it runs. Left out means yes. See approval.ts. */
    asksFirst?: boolean | ((args: any, where: { cwd: string; model?: string }) => boolean);
}

export type ToolSet = Record<string, ToolDefinition>;

export interface AgentProvider {
    name: string;
    setModel(model: string): void;
    stream(args: { systemInstruction?: string; messages: any[]; tools?: ToolSet; abortSignal?: AbortSignal }): AsyncGenerator<StreamPart, void, unknown>;
    createUserMessage(content: string): any;
    createToolResultMessage(id: string, name: string, output: unknown): any;
}

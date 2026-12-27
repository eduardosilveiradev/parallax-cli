import type { AgentProvider, StreamPart, ToolSet, ToolContext } from './types.js';
import { needsApproval } from './approval.js';
import { ContextManager } from './context-manager.js';

export interface ToolLoopAgentSettings {
    provider: AgentProvider;
    systemInstruction?: string;
    tools?: ToolSet;
    onConfirm?: (tool: { id: string; name: string; input: any }) => Promise<boolean>;
    maxContextTokens?: number;
    toolContextBase?: Partial<ToolContext>;
}

const MAX_RESULT_CHARS = 200_000;

/** Parallax's own tools keep their answers short. An MCP server may send anything, and it all goes to the model again with every step. */
function limitOutput(output: unknown) {
    const json = JSON.stringify(output) ?? '';
    if (json.length <= MAX_RESULT_CHARS) return output;
    return { truncated: `This is the start of ${json.length} characters. The rest was left out.`, output: json.slice(0, MAX_RESULT_CHARS) };
}

export class ToolLoopAgent {
    private provider: AgentProvider;
    private systemInstruction?: string;
    private tools?: ToolSet;
    private onConfirm?: (tool: { id: string; name: string; input: any }) => Promise<boolean>;
    private contextManager: ContextManager;
    public toolContextBase?: Partial<ToolContext>;

    constructor(settings: ToolLoopAgentSettings) {
        this.provider = settings.provider;
        this.systemInstruction = settings.systemInstruction;
        this.tools = settings.tools;
        this.onConfirm = settings.onConfirm;
        this.contextManager = new ContextManager(settings.maxContextTokens || 180000);
        this.toolContextBase = settings.toolContextBase;
    }

    /** Models make up names, and `constructor` is on every object. */
    private findTool(name: string) {
        return this.tools && Object.hasOwn(this.tools, name) ? this.tools[name] : undefined;
    }

    async *stream(messages: any[], abortSignal?: AbortSignal): AsyncGenerator<StreamPart, void, unknown> {
        while (true) {
            if (abortSignal?.aborted) {
                yield { type: 'finish-step', reason: 'aborted' };
                break;
            }

            const currentTools: { id: string; name: string; input: any; ask: boolean }[] = [];
            const where = { cwd: this.toolContextBase?.cwd || process.cwd(), model: this.toolContextBase?.model };

            if (this.contextManager.shouldCompact(messages)) {
                // The caller holds this array too, so it is changed in place. What compact() returns may be the same array.
                const compacted = [...this.contextManager.compact(messages)];
                messages.length = 0;
                for (const message of compacted) messages.push(message);
                yield { type: 'compaction' };
            }

            const stream = this.provider.stream({
                systemInstruction: this.systemInstruction,
                messages,
                tools: this.tools,
                abortSignal
            });

            let finishReason = 'stop';

            for await (const part of stream) {
                if (part.type === 'tool-call') {
                    const tool = this.findTool(part.toolName!);
                    part.awaitConfirm = !!tool && needsApproval(tool, part.input, where);
                    currentTools.push({ id: part.toolCallId!, name: part.toolName!, input: part.input, ask: part.awaitConfirm });
                }
                if (part.type === 'finish-step') {
                    finishReason = part.reason || 'stop';
                }
                if (part.type !== 'finish-step') {
                    yield part;
                }
            }

            if (currentTools.length > 0) {
                const executePromises = [];

                for (let i = 0; i < currentTools.length; i++) {
                    const tc = currentTools[i];
                    const toolDef = this.findTool(tc.name);
                    if (toolDef) {
                        const context: ToolContext = {
                            ...(this.toolContextBase || {}),
                            provider: this.provider,
                            tools: this.tools!,
                            onConfirm: this.onConfirm,
                            abortSignal
                        };
                        context.toolCallId = tc.id;

                        const execute = async () => {
                            // An earlier call may have changed where a path leads.
                            if (!tc.ask && needsApproval(toolDef, tc.input, where)) return { error: 'This needs the user\'s approval now. Call it again.' };
                            return limitOutput(await toolDef.execute(tc.input, context));
                        };
                        let executionPromise: Promise<any>;
                        if (tc.ask && this.onConfirm && !await this.onConfirm({ id: tc.id, name: tc.name, input: tc.input })) {
                            executionPromise = Promise.resolve({ error: 'The user manually rejected/cancelled the execution of this tool.' });
                        } else {
                            executionPromise = Promise.resolve().then(execute);
                        }

                        executePromises.push(
                            executionPromise
                                .then(output => ({ tc, output, index: i }))
                                .catch(err => ({ tc, output: { error: err.message || String(err) }, index: i }))
                        );
                    } else {
                        executePromises.push(Promise.resolve({ tc, output: { error: `Tool ${tc.name} not found` }, index: i }));
                    }
                }

                const finalToolParts = new Array(currentTools.length);
                const pendingWrappers = new Set<Promise<any>>();

                for (const p of executePromises) {
                    const wrapper: Promise<any> = p.then(res => ({ wrapper, res }));
                    pendingWrappers.add(wrapper);
                }

                while (pendingWrappers.size > 0) {
                    const { wrapper, res } = await Promise.race(pendingWrappers);
                    pendingWrappers.delete(wrapper);

                    yield { type: 'tool-result', toolCallId: res.tc.id, output: res.output };

                    const toolResultMsg = this.provider.createToolResultMessage(res.tc.id, res.tc.name, res.output);
                    finalToolParts[res.index] = toolResultMsg.parts[0];
                }

                messages.push({ role: 'user', parts: finalToolParts });
                yield { type: 'finish-step', reason: 'tool-calls' };
                continue;
            }

            yield { type: 'finish-step', reason: finishReason };
            break;
        }
    }

    async *smoothStream(stream: AsyncGenerator<StreamPart, void, unknown>, delayMs: number = 10) {
        for await (const part of stream) {
            yield await new Promise(resolve => setTimeout(() => resolve(part), delayMs));
        }
    }
}

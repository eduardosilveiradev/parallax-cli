import { ToolLoopAgent } from '../agent/agent.js';
import { ProviderFactory } from '../agent/provider-factory.js';
import type { ToolContext, ToolSet } from '../agent/types.js';
import { defineTool } from './define.js';

/** What a read-only agent gets. Anything that isn't listed could change something. */
const READ_ONLY = new Set(['AskQuestion', 'GrepSearch', 'ListDir', 'ViewFile', 'SearchWeb', 'ReadUrlContent']);
/** These belong to the chat, whose to-dos and mode a subagent would change unseen. And agents don't start more agents. */
const NOT_FOR_SUBAGENTS = new Set(['CreatePlan', 'TodoWrite', 'SwitchMode', 'Task', 'Subagent']);

const toolsFor = (tools: ToolSet, readonly: boolean): ToolSet => Object.fromEntries(
    Object.entries(tools).filter(([name]) => readonly ? READ_ONLY.has(name) : !NOT_FOR_SUBAGENTS.has(name)));

/** Another model gets to see the project, and costs what it costs. The chat's own model was the user's choice. */
const usesAnotherModel = (args: any, where: { model?: string }) => !!args.model && args.model !== where.model;

interface Job { prompt: string; model?: string; systemInstruction?: string; readonly?: boolean }

async function runAgent({ prompt, model, systemInstruction, readonly = false }: Job, context: Partial<ToolContext>) {
    if (!context.tools) throw new Error('Context not provided to subagent tool');
    const wanted = model || context.model;
    const provider = wanted ? ProviderFactory.create(wanted) : context.provider!;
    const { sessionId, cwd, todos, abortSignal, onConfirm } = context;
    const agent = new ToolLoopAgent({
        provider,
        tools: toolsFor(context.tools, readonly),
        systemInstruction: systemInstruction || 'You are a subagent helping a main agent with a task. Be concise and precise.',
        onConfirm,
        toolContextBase: { sessionId, cwd, todos, abortSignal, model: wanted }
    });

    let answer = '';
    for await (const part of agent.stream([provider.createUserMessage(prompt)], abortSignal)) {
        if (part.type === 'text-delta') answer += part.text;
    }
    if (abortSignal?.aborted) return { success: false, error: 'The subagent was stopped before it finished.' };
    return { success: true, answer };
}

const MODEL = 'Another model to use, e.g. gemini:gemini-3-flash-preview. The user is asked first. Leave it out to use the model of this chat.';

export const Task = defineTool({
    description: 'Launch a new agent to handle complex, multi-step tasks autonomously. It can\'t launch agents itself.',
    asksFirst: usesAnotherModel,
    parameters: {
        type: 'object',
        properties: {
            description: { type: 'string' },
            prompt: { type: 'string' },
            model: { type: 'string', description: MODEL },
            readonly: { type: 'boolean', description: 'Gives the agent only the tools that read and search.' }
        },
        required: ['description', 'prompt']
    },
    run: ({ prompt, model, readonly }, context) => runAgent({
        prompt,
        model,
        readonly,
        systemInstruction: readonly ? 'You are a read-only explorer agent. Do not propose or perform edits. Only report findings.' : undefined
    }, context)
});

export const Subagent = defineTool({
    description: 'Spawns a subagent to perform a specific task. It can\'t spawn subagents itself.',
    asksFirst: usesAnotherModel,
    parameters: {
        type: 'object',
        properties: {
            prompt: { type: 'string', description: 'The task to perform' },
            systemInstruction: { type: 'string', description: 'Optional system instruction for the subagent' },
            model: { type: 'string', description: MODEL }
        },
        required: ['prompt']
    },
    run: ({ prompt, systemInstruction, model }, context) => runAgent({ prompt, systemInstruction, model }, context)
});

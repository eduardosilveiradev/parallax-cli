import type { ModelListing } from '../agent/model-loader.js';
import { getSessionsDir } from '../session-state.js';
import { AppServer } from './app-server.js';

/** Marks a model that runs in Codex, as in `codex:gpt-6.3-astra`. */
const PREFIX = 'codex:';
const LIST_MS = 5000;
const ANSWER_MS = 30000;

export const isCodexModel = (model: string) => model.startsWith(PREFIX);
export const codexModelName = (model: string) => model.slice(PREFIX.length);

/** Uses a Codex of its own for one job, and ends it after that or when time is up. */
async function briefly<T>(limit: number, job: (codex: AppServer) => Promise<T>) {
    const codex = await AppServer.start();
    const timer = setTimeout(() => codex.abandon(new Error('Codex took too long.')), limit);
    try {
        return await job(codex);
    } finally {
        clearTimeout(timer);
        void codex.close();
    }
}

/** The models Codex offers, its default one first. Empty when Codex isn't installed. */
export async function fetchCodexModels(): Promise<ModelListing[]> {
    try {
        const { data } = await briefly(LIST_MS, codex => codex.request('model/list'));
        return data
            .sort((a: any, b: any) => Number(b.isDefault) - Number(a.isDefault))
            .map((m: any) => ({ id: PREFIX + m.model, label: m.displayName, provider: 'openai', group: 'Codex' }));
    } catch (err: any) {
        console.log(`[Codex] Not in the model list: ${err.message}`);
        return [];
    }
}

/** One question with a plain answer, outside any thread. Codex may not use its tools for it. */
export function askCodex(model: string, prompt: string): Promise<string> {
    return briefly(ANSWER_MS, async codex => {
        const { thread } = await codex.request('thread/start', { model: codexModelName(model), cwd: getSessionsDir(), ephemeral: true, approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only' });
        await codex.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }], effort: 'low' });
        let answer = '';
        while (true) {
            const { method, params, id } = await codex.next();
            if (id !== undefined) codex.refuse(id, 'Answer without tools.');
            if (method === 'item/completed' && params.item.type === 'agentMessage') answer = params.item.text;
            if (method !== 'turn/completed') continue;
            if (params.turn.status !== 'completed') throw new Error(params.turn.error?.message ?? 'Codex gave no answer.');
            return answer;
        }
    });
}

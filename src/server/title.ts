import { ProviderFactory } from '../agent/provider-factory.js';
import { askCodex, isCodexModel } from '../codex/models.js';

const MAX_LENGTH = 80;
const TIMEOUT_MS = 30000;

/** Asks the model for a short thread title. Returns null when it fails or takes too long. */
export async function generateTitle(firstUser: string, firstAssistant: string, model: string): Promise<string | null> {
    const prompt = [
        'Generate a concise conversation thread title from these two messages.',
        'Return ONLY the title text.',
        'Rules: 3-8 words, no quotes, no markdown, no trailing punctuation.',
        '',
        `First user message: ${firstUser}`,
        '',
        `First assistant message: ${firstAssistant}`
    ].join('\n');

    const ask = async () => {
        if (isCodexModel(model)) return clean(await askCodex(model, prompt));
        const provider = ProviderFactory.create(model);
        let out = '';
        for await (const part of provider.stream({ messages: [provider.createUserMessage(prompt)] })) {
            if (part.type === 'text-delta') out += part.text || '';
        }
        return clean(out);
    };

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>(resolve => { timer = setTimeout(resolve, TIMEOUT_MS, null); });
    try {
        return await Promise.race([ask(), timeout]);
    } catch (err: any) {
        console.error(`[Title] ${err.message}`);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function clean(text: string) {
    return text
        .split('\n')[0]
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/[.?!,:;]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_LENGTH) || null;
}

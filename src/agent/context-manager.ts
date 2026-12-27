export class ContextManager {
    public compactionCount = 0;
    public maxTokens: number;

    constructor(maxTokens: number) {
        this.maxTokens = maxTokens;
    }

    public addMessage(messages: any[], newMessage: any): any[] {
        return [...messages, newMessage];
    }

    /**
     * Highly generalized naive token estimator. 
     * ~4 characters per token for English text/JSON structure.
     */
    private estimateTokens(message: any): number {
        const str = typeof message === 'string' ? message : JSON.stringify(message);
        return Math.ceil(str.length / 4);
    }

    /**
     * Checks if we are at 90% of our maximum context window.
     */
    public shouldCompact(messages: any[]): boolean {
        let total = 0;
        for (const m of messages) {
            total += this.estimateTokens(m);
        }
        return total > this.maxTokens * 0.9;
    }

    /**
     * Drops the oldest messages until about two thirds of the window are in use. What the user asked last always stays.
     *
     * Whole turns go first, a turn being a prompt with everything up to the next one. If the last turn alone is too
     * long, its oldest steps go. A step is a model message with the results of its tool calls, because providers
     * refuse one without the other.
     */
    public compact(messages: any[]): any[] {
        this.compactionCount++;
        const goal = this.maxTokens * 0.65;
        const sizes = messages.map(m => this.estimateTokens(m));
        let total = sizes.reduce((sum, size) => sum + size, 0);
        const drop = (from: number, to: number) => {
            for (let i = from; i < to; i++) total -= sizes[i];
        };

        const prompts = messages.flatMap((m, i) => isPrompt(m) ? [i] : []);
        let start = 0;
        for (const next of prompts) {
            if (total <= goal) break;
            drop(start, next);
            start = next;
        }

        // From here on `start` is the last prompt, if there is still too much.
        const steps = messages.flatMap((m, i) => i > start && m.role === 'model' ? [i] : []);
        let firstStep = start + 1;
        for (const next of steps.slice(1)) {
            if (total <= goal) break;
            drop(firstStep, next);
            firstStep = next;
        }
        return firstStep === start + 1 ? messages.slice(start) : [messages[start], ...messages.slice(firstStep)];
    }
}

/** A message the user wrote. Tool results have the same role. */
function isPrompt(message: any) {
    return message.role === 'user' && !(message.parts ?? message.content ?? []).some?.((p: any) => p?.functionResponse || p?.type === 'tool_result');
}

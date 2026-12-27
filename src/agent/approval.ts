import type { ToolDefinition } from './types.js';

/**
 * Whether a call needs the user's yes when YOLO is off. Everything does, unless the tool says otherwise. So a new
 * tool, an MCP tool and a check that fails all ask.
 */
export function needsApproval(tool: ToolDefinition, args: unknown, where: { cwd: string; model?: string }) {
    try {
        return (typeof tool.asksFirst === 'function' ? tool.asksFirst(args, where) : tool.asksFirst) !== false;
    } catch {
        return true;
    }
}

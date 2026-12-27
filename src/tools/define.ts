import type { ToolContext, ToolDefinition } from '../agent/types.js';

interface Tool {
    description: string;
    /** JSON schema. The arguments are checked against it before anything else happens. */
    parameters: { type: 'object'; properties: Record<string, Property>; required?: string[] };
    /** Whether the user is asked first. A tool that doesn't say so always asks. */
    asksFirst?: ToolDefinition['asksFirst'];
    /** What it throws reaches the model as an error. */
    run: (args: any, context: Partial<ToolContext> & { cwd: string }) => Promise<object>;
}

interface Property {
    type: 'string' | 'number' | 'boolean' | 'array' | 'object';
    description?: string;
    enum?: string[];
    items?: Property;
    properties?: Record<string, Property>;
    required?: string[];
}

export function defineTool({ description, parameters, asksFirst = true, run }: Tool): ToolDefinition {
    return {
        description,
        parameters,
        // A call with wrong arguments is only answered with an error, so there is nothing to approve.
        asksFirst: (args, where) => !problemWith(args, parameters) && (typeof asksFirst === 'function' ? asksFirst(args, where) : asksFirst),
        execute: async (args, context) => {
            const problem = problemWith(args, parameters);
            if (problem) return { success: false, error: problem };
            try {
                return await run(args, { ...context, cwd: context?.cwd || process.cwd() });
            } catch (err: any) {
                return { success: false, error: err?.message || String(err) };
            }
        }
    };
}

/** Models leave arguments out and mix up types. Returns the first thing that is wrong. */
function problemWith(value: any, schema: Property, name = ''): string | undefined {
    const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    if (type !== schema.type) return `${name || 'The arguments'} must be of type ${schema.type}, not ${type}.`;
    if (schema.enum && !schema.enum.includes(value)) return `${name} must be one of: ${schema.enum.join(', ')}.`;

    const inside = (key: string | number) => name ? `${name}.${key}` : String(key);
    if (type === 'array' && schema.items) {
        for (const [index, item] of value.entries()) {
            const problem = problemWith(item, schema.items, inside(index));
            if (problem) return problem;
        }
    }
    if (type === 'object') {
        for (const key of schema.required ?? []) {
            if (value[key] === undefined) return `${inside(key)} is missing.`;
        }
        for (const [key, property] of Object.entries(schema.properties ?? {})) {
            // Optional arguments may also come as null.
            const absent = value[key] === undefined || (value[key] === null && !schema.required?.includes(key));
            const problem = absent ? undefined : problemWith(value[key], property, inside(key));
            if (problem) return problem;
        }
    }
}

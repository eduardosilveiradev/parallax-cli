import { NOT_SEARCHED, threadedSearch } from '../agent/fast-search.js';
import { defineTool } from './define.js';
import { insideProject, resolvePath } from './paths.js';

const MAX_RESULTS = 250;

export const GrepSearch = defineTool({
    description: 'Fast concurrent worker-threaded codebase search traversing all files internally without needing ripgrep installed locally. Best for finding references, tokens, or variables globally. The user is asked first outside the project folder.',
    asksFirst: ({ SearchPath }, { cwd }) => !insideProject(cwd, SearchPath),
    parameters: {
        type: 'object',
        properties: {
            SearchPath: { type: 'string', description: 'A folder or a file' },
            Query: { type: 'string' },
            IsRegex: { type: 'boolean' },
            CaseInsensitive: { type: 'boolean' }
        },
        required: ['SearchPath', 'Query']
    },
    run: async ({ SearchPath, Query, IsRegex, CaseInsensitive }, { cwd, abortSignal }) => {
        if (!Query) throw new Error('Query is empty.');
        const { matches, total } = await threadedSearch(resolvePath(cwd, SearchPath), Query, {
            isRegex: !!IsRegex,
            caseSensitive: !CaseInsensitive,
            maxResults: MAX_RESULTS,
            signal: abortSignal
        });
        return { success: true, matchesFound: total, truncated: total > matches.length, matches, note: NOT_SEARCHED };
    }
});

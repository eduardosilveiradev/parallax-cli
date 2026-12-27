import fs from 'node:fs';
import path from 'node:path';
import { loadWorkspaceSkills } from '../skills.js';
import { getSystemPrompt } from '../system-prompt.js';
import type { SessionMode } from '../session-state.js';

const PLAN_MODE = `
<planning_mode>
You are in Planning Mode. Exercise judgement on whether a user's request warrants a plan before taking action.

If you decide that a request warrants a plan, then follow this workflow:

## Phase 1: Research
- Thoroughly research the task using research tools.
- DO NOT make any source code changes or run modifying commands during this phase.

## Phase 2: Create Implementation Plan
- Create an implementation plan based on your findings.

## Phase 3: Execute
- Once approved, execute the plan cleanly and incrementally.
</planning_mode>
`;

const DEBUG_MODE = 'You are a debugging assistant. Focus on finding bugs, reasoning about the state, and adding logs.';

/** The system prompt for one run: base prompt, user's name, mode, then the workspace's PARALLAX.md and skills. */
export function buildInstructions({ mode, cwd, username }: { mode: SessionMode; cwd: string; username?: string | null }) {
    let text = getSystemPrompt();
    if (username) {
        text = `The user's name is ${username}. Please address them by their name when appropriate.\n\n${text}`;
    }
    if (mode === 'plan') text = `${PLAN_MODE}\n${text}`;
    if (mode === 'debug') text = `${DEBUG_MODE}\n${text}`;

    const projectNotes = path.join(cwd, 'PARALLAX.md');
    if (fs.existsSync(projectNotes)) {
        text += `\n\n# Project Architecture (PARALLAX.md)\n${fs.readFileSync(projectNotes, 'utf8')}`;
    }

    const skills = loadWorkspaceSkills(cwd);
    if (skills.length > 0) {
        text += '\n\n# Available Skills\nYou have access to the following specialized skills.\n';
        for (const skill of skills) text += `\n${skill.frontmatter}\n`;
    }
    return text;
}

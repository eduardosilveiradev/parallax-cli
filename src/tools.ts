import type { ToolSet } from './agent/types.js';
import { Subagent, Task } from './tools/agents.js';
import { AskQuestion, CreatePlan, SwitchMode, TodoWrite } from './tools/chat.js';
import { ReadClipboard, WriteClipboard } from './tools/clipboard.js';
import { CommandStatus, RunCommand, SendCommandInput } from './tools/commands.js';
import { EditJson, ListDir, MultiReplaceFileContent, ReplaceFileContent, ViewFile, WriteToFile } from './tools/files.js';
import { GrepSearch } from './tools/search.js';
import { ReadUrlContent, SearchWeb } from './tools/web.js';

export { activeCommands, stopCommand, stopCommands } from './tools/processes.js';

/**
 * Parallax's own tools. The desktop app draws them by name and by argument, so those are a contract.
 *
 * With YOLO off, a tool asks the user first unless it says otherwise. The ones that don't ask are AskQuestion,
 * CreatePlan, TodoWrite, SwitchMode and CommandStatus, a subagent on the chat's own model, and ListDir, ViewFile and
 * GrepSearch inside the project folder.
 */
export const allTools: ToolSet = {
    AskQuestion,
    CreatePlan,
    TodoWrite,
    SwitchMode,
    Task,
    EditJson,
    GrepSearch,
    ReadClipboard,
    WriteClipboard,
    ListDir,
    ViewFile,
    WriteToFile,
    MultiReplaceFileContent,
    ReplaceFileContent,
    RunCommand,
    CommandStatus,
    SendCommandInput,
    Subagent,
    SearchWeb,
    ReadUrlContent
};

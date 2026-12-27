import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where a tool's path argument points. `~` is the home folder, as it is in a shell. */
export function resolvePath(cwd: string, given: string) {
    const expanded = /^~(?=$|[\\/])/.test(given) ? path.join(os.homedir(), given.slice(1)) : given;
    return path.resolve(cwd, expanded);
}

/** The path with every link followed. The end of it may not exist yet. */
function realPath(target: string): string {
    try {
        return fs.realpathSync.native(target);
    } catch {
        const parent = path.dirname(target);
        return parent === target ? target : path.join(realPath(parent), path.basename(target));
    }
}

const contains = (folder: string, target: string) => {
    const relative = path.relative(folder, target);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * Whether a path is in the project folder, links included.
 *
 * The home folder and the folders above it don't count as a project: they hold keys, mail and browser data, and `/`
 * is where a packaged app starts when no folder is open.
 */
export function insideProject(cwd: string, given: string) {
    const project = realPath(path.resolve(cwd));
    if (contains(project, realPath(os.homedir()))) return false;
    return contains(project, realPath(resolvePath(cwd, given)));
}

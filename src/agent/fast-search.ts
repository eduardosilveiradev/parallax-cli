import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import * as fs from 'fs';
import * as path from 'path';
import os from 'node:os';

export interface SearchMatch {
  file: string;
  line: number;
  content: string;
}

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'build']);
/** For the model, so that finding nothing isn't taken for more than it is. */
export const NOT_SEARCHED = `Not searched: links, hidden files and folders, folders named ${[...IGNORE_DIRS].join(', ')}, binary files, and files over 5 MB. Search such a folder or file by its own path.`;
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB limit per file

if (!isMainThread) {
  // --- WORKER THREAD LOGIC ---
  const { files, pattern, isRegex, caseSensitive, maxResults } = workerData;
  const matches: SearchMatch[] = [];
  let total = 0;

  const searchRegExp = isRegex
    ? new RegExp(pattern, caseSensitive ? 'g' : 'gi')
    : undefined;

  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      if (stat.size > MAX_FILE_SIZE) continue;

      const content = fs.readFileSync(file, 'utf8');
      if (content.slice(0, 8000).includes('\0')) continue;
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let found = false;

        if (isRegex && searchRegExp) {
          if (searchRegExp.test(line)) found = true;
          searchRegExp.lastIndex = 0; // reset
        } else {
          if (caseSensitive) {
            if (line.includes(pattern)) found = true;
          } else {
            if (line.toLowerCase().includes(pattern.toLowerCase())) found = true;
          }
        }

        if (found && ++total <= maxResults) {
          matches.push({
            file,
            line: i + 1,
            content: line.trim().slice(0, 150) // truncate super long lines natively
          });
        }
      }
    } catch {
      // Ignore read errors natively (broken symlinks, perms, binary file crashes)
    }
  }

  parentPort?.postMessage({ matches, total });
}

// --- MAIN THREAD LOGIC ---
const TIMEOUT_MS = 30_000;

async function getAllFiles(dir: string, signal: AbortSignal, fileList: string[] = []): Promise<string[]> {
  signal.throwIfAborted();
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch { /* A folder that can't be read. */ }

  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) await getAllFiles(fullPath, signal, fileList);
    else if (entry.isFile()) fileList.push(fullPath);
  }
  return fileList;
}

/** Searches a folder or one file. A pattern can keep a worker busy forever, so Stop and a time limit end the workers. */
export async function threadedSearch(
  target: string,
  pattern: string,
  options: { isRegex?: boolean; caseSensitive?: boolean; maxResults: number; signal?: AbortSignal }
): Promise<{ matches: SearchMatch[]; total: number }> {
  const limit = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]);
  const workers: Worker[] = [];
  try {
    const stats = await fs.promises.stat(target).catch(() => null);
    if (!stats) throw new Error(`There is no ${target} to search.`);
    const allFiles = stats.isDirectory() ? await getAllFiles(target, limit) : [target];
    if (allFiles.length === 0) return { matches: [], total: 0 };

    // Cap at 8 threads to prevent thrashing
    const threadCount = Math.min(Math.max(2, os.cpus().length - 1), 8, allFiles.length);
    const chunkSize = Math.ceil(allFiles.length / threadCount);
    const searches: Promise<{ matches: SearchMatch[]; total: number }>[] = [];
    for (let i = 0; i < allFiles.length; i += chunkSize) {
      const worker = new Worker(new URL(import.meta.url), {
        execArgv: process.execArgv,
        workerData: {
          files: allFiles.slice(i, i + chunkSize),
          pattern,
          isRegex: !!options.isRegex,
          caseSensitive: !!options.caseSensitive,
          maxResults: options.maxResults
        }
      });
      workers.push(worker);
      searches.push(new Promise((resolve, reject) => {
        worker.on('message', resolve);
        worker.on('error', reject);
        worker.on('exit', code => reject(new Error(`Worker stopped with exit code ${code}`)));
      }));
    }

    const ended = new Promise<never>((_, reject) => {
      limit.addEventListener('abort', () => reject(limit.reason), { once: true });
    });
    const results = await Promise.race([Promise.all(searches), ended]);
    const matches = results.flatMap(r => r.matches);

    // Sort by file deterministically
    matches.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return { matches: matches.slice(0, options.maxResults), total: results.reduce((sum, r) => sum + r.total, 0) };
  } catch (err: any) {
    if (err?.name === 'TimeoutError') throw new Error(`The search took more than ${TIMEOUT_MS / 1000} seconds. Try a smaller folder or a simpler pattern.`);
    throw err;
  } finally {
    for (const worker of workers) void worker.terminate();
  }
}

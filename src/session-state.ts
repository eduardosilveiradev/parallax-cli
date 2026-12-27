import os from 'os';
import path from 'path';

export type SessionMode = 'agent' | 'plan' | 'debug';

export const sessionModes = new Map<string, SessionMode>();

/** ~/.parallax also holds settings. These .json files there are not sessions. */
const NOT_SESSIONS = new Set(['mcp-config']);

/** Session ids become file names, so only plain names are allowed: no slashes, no dots. */
export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !NOT_SESSIONS.has(value.toLowerCase());
}

export function getSessionsDir() {
  return path.join(os.homedir(), '.parallax');
}

export function getHistoryPath(sessionId: string) {
  if (!isSessionId(sessionId)) throw new Error('Invalid session id');
  return path.join(getSessionsDir(), `${sessionId}.json`);
}


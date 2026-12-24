import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** What Codex's own session file says about one conversation. */
export interface CodexState { agentId: string; status: 'running' | 'waiting'; since: string; used: boolean; }

/** Where Codex keeps its conversations: <year>/<month>/<day>/rollout-<time>-<id>.jsonl. */
export function codexSessionsDir(): string { return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'); }

const TURN = new Set(['task_started', 'task_complete', 'turn_aborted']);
/** Windows spells one folder in several ways (C: or c:, either slash). */
const folderKey = (f: string): string => (process.platform === 'win32' ? f.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : f);
const sameFolder = (a: string, b: string): boolean => folderKey(a) === folderKey(b);
const pad = (n: number): string => String(n).padStart(2, '0');
const dayDir = (root: string, d: Date): string => path.join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
const list = (dir: string): string[] => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };

function parse(line: string): Record<string, unknown> | null {
  try { const o = JSON.parse(line); return o && typeof o === 'object' ? o : null; } catch { return null; }
}

/** The first line of a session file: its id, folder and start. Null for anything that is not one. */
function meta(file: string): { id: string; cwd: string; at: string } | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const first = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8').split('\n')[0];
    const o = parse(first);
    const p = o && o.type === 'session_meta' ? (o.payload as Record<string, unknown> | undefined) : undefined;
    if (!p || typeof p.id !== 'string' || typeof p.cwd !== 'string') return null;
    return { id: p.id, cwd: p.cwd, at: typeof p.timestamp === 'string' ? p.timestamp : String(o!.timestamp ?? '') };
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

function stateOf(file: string, m: { id: string; at: string }): CodexState {
  let text = '';
  try {
    const size = fs.statSync(file).size;
    const tail = 1024 * 1024;
    if (size <= tail) text = fs.readFileSync(file, 'utf8');
    else {
      const fd = fs.openSync(file, 'r');
      const buffer = Buffer.alloc(tail);
      fs.readSync(fd, buffer, 0, tail, size - tail);
      fs.closeSync(fd);
      text = buffer.toString('utf8');
    }
  } catch { /* unreadable: what the first line said stands */ }
  let last: { type: string; at: string } | null = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"event_msg"')) continue;
    const o = parse(line);
    const p = o?.payload as Record<string, unknown> | undefined;
    if (o?.type === 'event_msg' && p && typeof p.type === 'string' && TURN.has(p.type)) last = { type: p.type, at: String(o.timestamp ?? m.at) };
  }
  if (!last) return { agentId: m.id, status: 'waiting', since: m.at, used: text.length >= 1024 * 1024 };
  return { agentId: m.id, status: last.type === 'task_started' ? 'running' : 'waiting', since: last.at, used: true };
}

/**
 * Status and conversation id of a Codex session, read from Codex's own files: the way to follow
 * Codex while its hooks are not trusted yet. With a known id that conversation is followed; without
 * one it is the first conversation that started in the session's folder after the session did and
 * that no other session has claimed.
 */
export function codexState(o: { sessionsDir: string; cwd: string; startedAt: Date; claimed: Set<string>; agentId?: string | null }): CodexState | null {
  if (o.agentId) {
    const suffix = `-${o.agentId}.jsonl`;
    for (const year of list(o.sessionsDir).reverse()) for (const month of list(path.join(o.sessionsDir, year)).reverse()) {
      for (const day of list(path.join(o.sessionsDir, year, month)).reverse()) {
        const dir = path.join(o.sessionsDir, year, month, day);
        const name = list(dir).find(f => f.endsWith(suffix));
        const m = name ? meta(path.join(dir, name)) : null;
        if (name && m) return stateOf(path.join(dir, name), m);
      }
    }
    return null;
  }
  const from = o.startedAt.getTime() - 5000;
  const found: { file: string; m: { id: string; cwd: string; at: string } }[] = [];
  for (const offset of [-1, 0, 1]) {
    const dir = dayDir(o.sessionsDir, new Date(o.startedAt.getTime() + offset * 86_400_000));
    for (const name of list(dir)) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const m = meta(path.join(dir, name));
      if (!m || !sameFolder(m.cwd, o.cwd) || o.claimed.has(m.id)) continue;
      const at = Date.parse(m.at);
      if (Number.isNaN(at) || at < from) continue;
      found.push({ file: path.join(dir, name), m });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => Date.parse(a.m.at) - Date.parse(b.m.at));
  return stateOf(found[0].file, found[0].m);
}

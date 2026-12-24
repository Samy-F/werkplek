import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * The process that holds a Claude conversation right now, or null when it is free. Claude Code keeps one
 * file per running process in <config dir>/sessions/<pid>.json; the config dirs are ~/.claude, ~/.claude2, …
 * A conversation that still runs in another terminal must not be resumed here: it would run twice.
 */
export function claudeLivePid(agentId: string, opts: { home?: string; alive?: (pid: number) => boolean } = {}): number | null {
  const home = opts.home ?? os.homedir();
  const alive = opts.alive ?? isAlive;
  let configDirs: string[];
  try { configDirs = fs.readdirSync(home).filter(n => n.startsWith('.claude')); } catch { return null; }
  for (const configDir of configDirs) {
    const dir = path.join(home, configDir, 'sessions');
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const file = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { pid?: unknown; sessionId?: unknown };
        if (file.sessionId === agentId && typeof file.pid === 'number' && alive(file.pid)) return file.pid;
      } catch { /* half written: the next look reads it */ }
    }
  }
  return null;
}

/** The conversation a running Claude process holds now (it changes when a conversation is copied to another account), or null. */
export function claudeSessionOfPid(pid: number, opts: { home?: string } = {}): string | null {
  const home = opts.home ?? os.homedir();
  let configDirs: string[];
  try { configDirs = fs.readdirSync(home).filter(n => n.startsWith('.claude')); } catch { return null; }
  for (const configDir of configDirs) {
    try {
      const file = JSON.parse(fs.readFileSync(path.join(home, configDir, 'sessions', `${pid}.json`), 'utf8')) as { sessionId?: unknown };
      if (typeof file.sessionId === 'string' && file.sessionId) return file.sessionId;
    } catch { /* not in this config dir */ }
  }
  return null;
}

const CHUNK = 1024 * 1024;
/** How far back a first look goes for a title; a conversation writes its title again every few dozen lines. */
const BACK_MAX = 32 * CHUNK;
const MISSING_MS = 30_000;

/** The titles in a piece of a conversation file: the last one the owner gave (/rename) and the last one Claude made. */
function titlesIn(text: string): { custom: string | null; ai: string | null } {
  let custom: string | null = null;
  let ai: string | null = null;
  for (const line of text.split('\n')) {
    if (!line.includes('-title"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; customTitle?: unknown; aiTitle?: unknown };
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) custom = entry.customTitle.trim();
      if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) ai = entry.aiTitle.trim();
    } catch { /* not a whole line of JSON */ }
  }
  return { custom, ai };
}

function readPiece(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, start);
  return buffer.subarray(0, read);
}

/**
 * Whether Claude Code already keeps this conversation (its file exists, in any config dir). Such an id can only be
 * resumed: starting it again with --session-id fails at once ("Session ID … is already in use"). Not cached.
 */
export function claudeHasConversation(agentId: string, opts: { home?: string; cwd?: string } = {}): boolean {
  const home = opts.home ?? os.homedir();
  missing.delete(`${home}\n${agentId}\n${opts.cwd ?? ''}`);
  return locate(home, agentId, opts.cwd) !== null;
}

/** What is known of a conversation file: its titles up to `size` (the end of its last whole line). */
interface Known { size: number; custom: string | null; ai: string | null; }
const known = new Map<string, Known>();
const located = new Map<string, string>();
const missing = new Map<string, number>();

function locate(home: string, agentId: string, cwd: string | undefined): string | null {
  const key = `${home}\n${agentId}\n${cwd ?? ''}`;
  const before = located.get(key);
  if (before && fs.existsSync(before)) return before;
  // A session that was never typed in has no file yet: not every folder is searched again on every look.
  if (Date.now() - (missing.get(key) ?? 0) < MISSING_MS) return null;
  let configDirs: string[];
  try { configDirs = fs.readdirSync(home).filter(n => n.startsWith('.claude')); } catch { return null; }
  let file: string | undefined;
  if (cwd) file = configDirs.map(c => path.join(home, c, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${agentId}.jsonl`)).find(f => fs.existsSync(f));
  if (!file) {
    // Started in another folder than the session's: look through every project.
    for (const configDir of configDirs) {
      const projects = path.join(home, configDir, 'projects');
      let names: string[] = [];
      try { names = fs.readdirSync(projects); } catch { continue; }
      file = names.map(n => path.join(projects, n, `${agentId}.jsonl`)).find(f => fs.existsSync(f));
      if (file) break;
    }
  }
  if (!file) { missing.set(key, Date.now()); return null; }
  located.set(key, file);
  missing.delete(key);
  return file;
}

/** The first look at a file: from the end backwards, whole lines only, until its newest titles are found. */
function scanBack(fd: number, size: number): Known {
  let custom: string | null = null;
  let ai: string | null = null;
  let end = size;                 // the end of the last whole line
  let pos = size;
  let carry: Buffer = Buffer.alloc(0);       // the beginning of a line whose start lies further back
  let extra = 1;                  // after Claude's own title: one more piece, in case the owner renamed just before
  let first = true;
  while (pos > 0 && size - pos < BACK_MAX) {
    const start = Math.max(0, pos - CHUNK);
    let piece: Buffer = Buffer.concat([readPiece(fd, start, pos - start), carry]);
    if (first) {
      // A last line without its line end is still being written: it is read the next time.
      const lastBreak = piece.lastIndexOf(0x0a);
      end = lastBreak < 0 ? start : start + lastBreak + 1;
      piece = piece.subarray(0, lastBreak + 1);
      first = false;
    }
    const firstBreak = start === 0 ? -1 : piece.indexOf(0x0a);
    if (start > 0 && firstBreak < 0) { carry = piece; pos = start; continue; }       // still inside one huge line
    const found = titlesIn(piece.subarray(firstBreak + 1).toString('utf8'));
    carry = start === 0 ? Buffer.alloc(0) : piece.subarray(0, firstBreak + 1);
    custom = custom ?? found.custom;
    ai = ai ?? found.ai;
    pos = start;
    if (custom) break;
    if (ai && extra-- <= 0) break;
  }
  if (!custom && !ai && pos > 0) {
    // Nothing in the last stretch: the title from the beginning is better than none.
    const head = titlesIn(readPiece(fd, 0, Math.min(size, CHUNK)).toString('utf8'));
    custom = head.custom;
    ai = head.ai;
  }
  return { size: end, custom, ai };
}

/** A later look: only what was written since, whole lines only. */
function scanNew(fd: number, k: Known, size: number): void {
  let pos = k.size;
  let carry: Buffer = Buffer.alloc(0);
  while (pos < size) {
    const piece = Buffer.concat([carry, readPiece(fd, pos, Math.min(CHUNK, size - pos))]);
    pos += piece.length - carry.length;
    const lastBreak = piece.lastIndexOf(0x0a);
    if (lastBreak < 0) { carry = piece; continue; }
    const found = titlesIn(piece.subarray(0, lastBreak + 1).toString('utf8'));
    k.custom = found.custom ?? k.custom;
    k.ai = found.ai ?? k.ai;
    k.size = pos - (piece.length - lastBreak - 1);
    carry = piece.subarray(lastBreak + 1);
  }
}

/**
 * The name of a Claude conversation: the one the owner gave with /rename, else the title Claude Code made
 * itself. Read from the conversation's own file (<config dir>/projects/<folder>/<id>.jsonl), never asked
 * of the agent. Such a file can be hundreds of megabytes with lines of megabytes: the first look reads back
 * from the end until it finds the newest title, every later look reads only what was added. Null when there
 * is no title (yet).
 */
export function claudeTitle(agentId: string, opts: { home?: string; cwd?: string } = {}): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId.includes('..')) return null;
  const file = locate(opts.home ?? os.homedir(), agentId, opts.cwd);
  if (!file) return null;
  try {
    const size = fs.statSync(file).size;
    let k = known.get(file);
    if (k && size === k.size) return k.custom ?? k.ai;
    const fd = fs.openSync(file, 'r');
    try {
      if (k && size > k.size && size - k.size <= BACK_MAX) scanNew(fd, k, size);
      else { k = scanBack(fd, size); known.set(file, k); }
    } finally { fs.closeSync(fd); }
    return k.custom ?? k.ai;
  } catch { return null; }
}

/**
 * The end of a Claude conversation's file (at most `bytes`) and when it was last written, or null when
 * there is no such file (yet). For the look whether a /loop still waits for its next turn (core/sleep.ts).
 */
export function claudeTail(agentId: string, bytes: number, opts: { home?: string; cwd?: string } = {}): { text: string; mtimeMs: number } | null {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId.includes('..')) return null;
  const file = locate(opts.home ?? os.homedir(), agentId, opts.cwd);
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const start = Math.max(0, st.size - bytes);
      return { text: readPiece(fd, start, st.size - start).toString('utf8'), mtimeMs: st.mtimeMs };
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

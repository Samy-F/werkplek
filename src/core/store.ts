import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultDataDir } from './platform';
import { Group, Layout, Report, Sheet, Win, toGroup, toReport, toSheet } from './model';

/** The directory the extension, the hook script and Vandaag share. */
export function dataDir(): string {
  return process.env.WERKPLEK_DATA_DIR || defaultDataDir();
}

export function newId(prefix: 'g' | 's' | 'w'): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${prefix}_${out}`;
}

/** Only this shape is ever turned into a file name: an id from a web address must not walk out of the data directory. */
export const isGroupId = (id: unknown): id is string => typeof id === 'string' && /^g_[A-Za-z0-9_]+$/.test(id);
export const isSheetId = (id: unknown): id is string => typeof id === 'string' && /^w_[A-Za-z0-9_]+$/.test(id);

const STALE_LOCK_MS = 5000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => { Atomics.wait(sleepCell, 0, 0, ms); };

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** Temp file + rename: a reader sees the old file or the new one, never half of one. */
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n');
  fs.renameSync(tmp, file);
}

const folderHash = (folder: string | null): string =>
  crypto.createHash('sha1').update(folder ?? 'algemeen').digest('hex').slice(0, 16);

export class Store {
  constructor(readonly dir: string) {
    for (const sub of ['groups', 'sheets', 'status', 'layout', 'requests']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }

  private groupFile(id: string): string { return path.join(this.dir, 'groups', `${id}.json`); }

  private jsonFiles(sub: string): string[] {
    try {
      return fs.readdirSync(path.join(this.dir, sub)).filter(f => f.endsWith('.json') && !f.startsWith('.')).sort()
        .map(f => path.join(this.dir, sub, f));
    } catch { return []; }
  }

  /** Every group on disk, closed ones included. A file that cannot be read is skipped. */
  groups(): Group[] {
    return this.jsonFiles('groups').map(f => { const g = toGroup(readJson(f)); return g && `${g.id}.json` === path.basename(f) ? g : null; })
      .filter((g): g is Group => g !== null);
  }

  group(id: string): Group | null {
    if (!isGroupId(id)) return null;
    const g = toGroup(readJson(this.groupFile(id)));
    return g && g.id === id ? g : null;
  }

  createGroup(g: Group): void { writeJson(this.groupFile(g.id), g); this.remember(g); }

  /** Where a task stands is also kept beside its file: an older window rewrites group files without the sheet. */
  private remember(g: Group): void {
    if (g.sheetId && isGroupId(g.id)) writeJson(path.join(this.dir, 'layout', `placed-${g.id}.json`), { sheetId: g.sheetId, pos: g.pos });
  }

  /** The sheet and place a task last had, or null. */
  placeOf(groupId: string): { sheetId: string; pos: number } | null {
    if (!isGroupId(groupId)) return null;
    const raw = readJson(path.join(this.dir, 'layout', `placed-${groupId}.json`)) as { sheetId?: unknown; pos?: unknown } | undefined;
    return raw && isSheetId(raw.sheetId) ? { sheetId: raw.sheetId, pos: typeof raw.pos === 'number' && Number.isFinite(raw.pos) ? raw.pos : 0 } : null;
  }

  /** Read, change, write under a lock, so two windows changing the same group lose nothing. */
  updateGroup(id: string, change: (g: Group) => void): Group {
    const lock = path.join(this.dir, 'groups', `.${id}.lock`);
    const started = Date.now();
    for (;;) {
      try { fs.mkdirSync(lock); break; } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        let age = 0;
        try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
        if (age > STALE_LOCK_MS || Date.now() - started > 2 * STALE_LOCK_MS) { try { fs.rmdirSync(lock); } catch { /* another one took it */ } continue; }
        sleepSync(3);
      }
    }
    try {
      const g = this.group(id);
      if (!g) throw new Error(`Groep ${id} bestaat niet`);
      change(g);
      writeJson(this.groupFile(id), g);
      this.remember(g);
      return g;
    } finally {
      try { fs.rmdirSync(lock); } catch { /* already gone */ }
    }
  }

  /** What the agents' hooks last reported, per session key. */
  reports(): Map<string, Report> {
    const out = new Map<string, Report>();
    for (const f of this.jsonFiles('status')) {
      const r = toReport(readJson(f));
      if (r) out.set(r.key, r);
    }
    return out;
  }

  /** A report that did not come from a hook: what Codex's own session file says. */
  writeReport(r: Report): void { writeJson(path.join(this.dir, 'status', `${r.key}.json`), r); }

  /** After a restart of its process: back to waiting, keeping its conversation id and whether it was used. */
  resetReport(key: string): void {
    const r = this.reports().get(key);
    if (!r) return;
    writeJson(path.join(this.dir, 'status', `${key}.json`), { ...r, status: 'waiting', since: new Date().toISOString().replace(/\.\d+Z$/, 'Z') });
  }

  /** A conversation that already exists elsewhere (an attached session): it must be resumed, not started. */
  markUsed(key: string, agentId: string): void {
    writeJson(path.join(this.dir, 'status', `${key}.json`), { key, status: 'waiting', since: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), agentId, used: true });
    // The hook script keeps the used conversations of a session here: a resume reports another id first.
    const list = path.join(this.dir, 'status', `${key}.used`);
    let known = '';
    try { known = fs.readFileSync(list, 'utf8'); } catch { /* none yet */ }
    if (!known.split('\n').includes(agentId)) fs.appendFileSync(list, `${agentId}\n`);
  }

  clearReport(key: string): void {
    try { fs.unlinkSync(path.join(this.dir, 'status', `${key}.json`)); } catch { /* none */ }
    try { fs.unlinkSync(path.join(this.dir, 'status', `${key}.used`)); } catch { /* none */ }
  }

  private readLayout(file: string): Layout | null {
    const raw = readJson(file) as Layout | undefined;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.panes)) return null;
    return {
      grid: raw.grid,
      panes: raw.panes.filter(p => p && typeof p.column === 'number' && Array.isArray(p.sessions))
        .map(p => ({ column: p.column, sessions: p.sessions.filter(s => typeof s === 'string'), active: typeof p.active === 'string' ? p.active : null })),
    };
  }

  /** Which sessions stand in which column on this sheet, as the owner left them. */
  sheetLayout(sheetId: string): Layout | null {
    return isSheetId(sheetId) ? this.readLayout(path.join(this.dir, 'layout', `sheet-${sheetId}.json`)) : null;
  }

  saveSheetLayout(sheetId: string, l: Layout): void {
    if (isSheetId(sheetId)) writeJson(path.join(this.dir, 'layout', `sheet-${sheetId}.json`), l);
  }

  /** Column widths and the tab in front per task, for the board (see core/board.ts). */
  boardLayout(sheetId: string): { widths: Record<string, number>; front: Record<string, string> } | null {
    if (!isSheetId(sheetId)) return null;
    const raw = readJson(path.join(this.dir, 'layout', `board-${sheetId}.json`)) as { widths?: unknown; front?: unknown } | undefined;
    if (!raw || typeof raw !== 'object') return null;
    const widths: Record<string, number> = {};
    const front: Record<string, string> = {};
    if (raw.widths && typeof raw.widths === 'object') for (const [k, v] of Object.entries(raw.widths)) if (typeof v === 'number') widths[k] = v;
    if (raw.front && typeof raw.front === 'object') for (const [k, v] of Object.entries(raw.front)) if (typeof v === 'string') front[k] = v;
    return { widths, front };
  }

  saveBoardLayout(sheetId: string, l: { widths: Record<string, number>; front: Record<string, string> }): void {
    if (isSheetId(sheetId)) writeJson(path.join(this.dir, 'layout', `board-${sheetId}.json`), l);
  }

  /** How wide each sheet is on a screen that sheets share (shares of the screen), by the id of that screen. */
  screenLayout(screen: string): Record<string, number> | null {
    if (!isSheetId(screen)) return null;
    const raw = readJson(path.join(this.dir, 'layout', `screen-${screen}.json`)) as { shares?: unknown } | undefined;
    if (!raw || typeof raw !== 'object' || !raw.shares || typeof raw.shares !== 'object') return null;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.shares)) if (typeof v === 'number') out[k] = v;
    return out;
  }

  saveScreenLayout(screen: string, shares: Record<string, number>): void {
    if (isSheetId(screen)) writeJson(path.join(this.dir, 'layout', `screen-${screen}.json`), { shares });
  }

  /** What was finished on a day (see core/score.ts); undefined when nothing was or the file is unreadable. */
  score(day: string): unknown {
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? readJson(path.join(this.dir, 'layout', `score-${day}.json`)) : undefined;
  }

  saveScore(day: string, raw: unknown): void {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) writeJson(path.join(this.dir, 'layout', `score-${day}.json`), raw);
  }

  /** The sheet a window (by its folder; the main window or the second one) shows. */
  activeSheet(folder: string | null, win: Win = 'main'): string | null {
    const raw = readJson(path.join(this.dir, 'layout', `active-${folderHash(folder)}${win === '2' ? '-2' : ''}.json`)) as { sheetId?: unknown } | undefined;
    return raw && isSheetId(raw.sheetId) ? raw.sheetId : null;
  }

  setActiveSheet(folder: string | null, sheetId: string | null, win: Win = 'main'): void {
    writeJson(path.join(this.dir, 'layout', `active-${folderHash(folder)}${win === '2' ? '-2' : ''}.json`), { sheetId });
  }

  /** Every sheet, in its order. A file that cannot be read is skipped. */
  sheets(): Sheet[] {
    return this.jsonFiles('sheets').map(f => { const s = toSheet(readJson(f)); return s && `${s.id}.json` === path.basename(f) ? s : null; })
      .filter((s): s is Sheet => s !== null)
      .sort((a, b) => a.pos - b.pos || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  sheet(id: string): Sheet | null {
    if (!isSheetId(id)) return null;
    const s = toSheet(readJson(path.join(this.dir, 'sheets', `${id}.json`)));
    return s && s.id === id ? s : null;
  }

  createSheet(s: Sheet): void { if (isSheetId(s.id)) writeJson(path.join(this.dir, 'sheets', `${s.id}.json`), s); }

  updateSheet(id: string, change: (s: Sheet) => void): Sheet | null {
    const s = this.sheet(id);
    if (!s) return null;
    change(s);
    this.createSheet(s);
    return s;
  }

  removeSheet(id: string): void {
    if (!isSheetId(id)) return;
    try { fs.unlinkSync(path.join(this.dir, 'sheets', `${id}.json`)); } catch { /* none */ }
    try { fs.unlinkSync(path.join(this.dir, 'layout', `sheet-${id}.json`)); } catch { /* none */ }
    try { fs.unlinkSync(path.join(this.dir, 'layout', `board-${id}.json`)); } catch { /* none */ }
  }

  /**
   * Requests have their own file name since the sheets: a window that still runs an older version of the
   * extension took every request for its folder and opened it its own way (starting a conversation twice).
   */
  private requestFile(folder: string | null): string { return path.join(this.dir, 'requests', `v2-${folderHash(folder)}.json`); }

  /** Ask the window that has this folder open to show a group or a sheet, or to bring its view in line (after a task was moved from elsewhere). */
  postRequest(folder: string | null, what: { groupId?: string; sheetId?: string; sync?: boolean }): void {
    writeJson(this.requestFile(folder), { ...what, at: new Date().toISOString() });
  }

  /** The pending request for this folder, taken by exactly one caller. */
  takeRequest(folder: string | null): { groupId?: string; sheetId?: string; sync?: boolean } | null {
    const file = this.requestFile(folder);
    const mine = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.taken`;
    try { fs.renameSync(file, mine); } catch { return null; }
    const raw = readJson(mine) as { groupId?: unknown; sheetId?: unknown; sync?: unknown } | undefined;
    try { fs.unlinkSync(mine); } catch { /* fine */ }
    if (raw && isGroupId(raw.groupId)) return { groupId: raw.groupId };
    if (raw && isSheetId(raw.sheetId)) return { sheetId: raw.sheetId };
    if (raw && raw.sync === true) return { sync: true };
    return null;
  }

  /** Calls back (debounced) when groups, reports or requests change on disk, by any process. */
  watch(onChange: () => void): { dispose(): void } {
    let timer: NodeJS.Timeout | undefined;
    const fire = (): void => { if (timer) clearTimeout(timer); timer = setTimeout(onChange, 150); };
    const watchers = ['groups', 'sheets', 'status', 'requests'].map(sub => {
      try { return fs.watch(path.join(this.dir, sub), fire); } catch { return null; }
    });
    return { dispose: () => { if (timer) clearTimeout(timer); for (const w of watchers) w?.close(); } };
  }
}

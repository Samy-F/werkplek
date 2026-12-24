import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** A timer or stopwatch of Vandaag, as its state file has it. Moments in ms, lengths in seconds. */
export interface Timer {
  id: string;
  /** The todos that count along with it. */
  taskIds: string[];
  /** What a timer was set to; null = a stopwatch. */
  minutes: number | null;
  startedAt: number;
  pausedAt: number | null;
  pausedTotal: number;
  extra: number;
}

export type VandaagAction = 'start' | 'startFree' | 'pause' | 'resume' | 'stop' | 'refresh';

/** A loose timer (one without a todo) is pointed at by its own id; `startFree` takes minutes (none = a stopwatch). */
export interface VandaagExtra { sessionId?: string; minutes?: number }

/** Swift writes a Date as seconds since 1 Jan 2001. */
const APPLE_EPOCH = 978_307_200;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const moment = (v: unknown): number | null => { const n = num(v); return n === null ? null : Math.round((n + APPLE_EPOCH) * 1000); };

function toTimer(x: unknown): Timer | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  const startedAt = moment(r.startedAt);
  if (typeof r.id !== 'string' || startedAt === null) return null;
  // Before timers could be shared a session was its one task.
  const tasks = Array.isArray(r.tasks) ? r.tasks.map(t => (t && typeof t === 'object' ? (t as Record<string, unknown>).id : null)).filter((id): id is string => typeof id === 'string') : [r.id];
  const mode = r.mode && typeof r.mode === 'object' ? (r.mode as Record<string, unknown>) : {};
  const timer = mode.timer && typeof mode.timer === 'object' ? num((mode.timer as Record<string, unknown>).minutes) : null;
  return { id: r.id, taskIds: tasks, minutes: timer, startedAt, pausedAt: moment(r.pausedAt), pausedTotal: num(r.pausedTotal) ?? 0, extra: num(r.extra) ?? 0 };
}

/** Seconds on the clock: what is left of a timer (negative = over time), or what a stopwatch counted. */
export function timerSeconds(t: Timer, now: number): number {
  const elapsed = Math.max(0, ((t.pausedAt ?? now) - t.startedAt) / 1000 - t.pausedTotal);
  return t.minutes === null ? elapsed : t.minutes * 60 + t.extra - elapsed;
}

/** "12:40", "1:47:05", "+3:12" (over time): the same text as Vandaag shows. */
export function timerText(t: Timer, now: number): string {
  const s = timerSeconds(t, now);
  const total = Math.max(0, t.minutes !== null && s >= 0 ? Math.ceil(s) : Math.floor(Math.abs(s)));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
  const two = (n: number): string => String(n).padStart(2, '0');
  return (t.minutes !== null && s < 0 ? '+' : '') + (h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`);
}

export function vandaagDir(): string {
  if (process.env.WERKPLEK_VANDAAG_DIR) return process.env.WERKPLEK_VANDAAG_DIR;
  // Tests and the demo have their own data directory: they never see the owner's Vandaag.
  if (process.env.WERKPLEK_DATA_DIR) return path.join(process.env.WERKPLEK_DATA_DIR, 'vandaag');
  if (process.platform === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming', 'Werkplek', 'vandaag');      // never used: no Vandaag on Windows
  return path.join(os.homedir(), 'Library/Application Support/Vandaag');
}

/**
 * Vandaag, seen from the editor. Its timers are read from its state file; Vandaag stays the one that keeps
 * them. What the editor wants (start, pause, ...) goes in as a small file that Vandaag takes and removes.
 */
export class Vandaag {
  constructor(readonly dir: string) {}

  timers(): Timer[] {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, 'state.json'), 'utf8')) as { sessions?: unknown };
      return Array.isArray(raw.sessions) ? raw.sessions.map(toTimer).filter((t): t is Timer => t !== null) : [];
    } catch { return []; }
  }

  /** Leaves a request for Vandaag. Returns its file: while that file is there, Vandaag did not take it. */
  ask(action: VandaagAction, taskId?: string, extra: VandaagExtra = {}): string {
    const inbox = path.join(this.dir, 'requests');
    fs.mkdirSync(inbox, { recursive: true });
    const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(inbox, `${name}.json`);
    // Written whole or not at all: Vandaag skips names that start with a dot.
    const tmp = path.join(inbox, `.${name}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ action, ...(taskId ? { taskId } : {}), ...extra, at: new Date().toISOString() }));
    fs.renameSync(tmp, file);
    return file;
  }

  /** True when Vandaag has not taken the request; the request is then withdrawn. */
  withdraw(file: string): boolean {
    try { fs.unlinkSync(file); return true; } catch { return false; }
  }

  /** Calls back (debounced) when Vandaag saved its state. */
  watch(onChange: () => void): { dispose(): void } {
    let timer: NodeJS.Timeout | undefined;
    let watcher: fs.FSWatcher | null = null;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      // The file is replaced on every save, so the directory is watched.
      watcher = fs.watch(this.dir, (_event, name) => {
        if (name && !String(name).startsWith('state.json')) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(onChange, 100);
      });
    } catch { /* no timers on the board, nothing else */ }
    return { dispose: () => { if (timer) clearTimeout(timer); watcher?.close(); } };
  }
}

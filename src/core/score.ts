import { Store } from './store';

/**
 * The game of finishing things: every task or todo that is done today counts, one soon after another is a
 * combo, and XP fills a level. Kept per day on disk, so every window shows the same score.
 */
export interface Score {
  /** Local date, YYYY-MM-DD. */
  day: string;
  /** How many things were finished today. */
  count: number;
  xp: number;
  /** 1 and up; level n asks 100 + 50·(n-1) XP. */
  level: number;
  /** XP into the current level, and what the current level asks in all. */
  levelXp: number;
  nextXp: number;
  /** How many in a row, each within 15 minutes of the one before (0 = none yet today). */
  combo: number;
  lastAt: string | null;
}

export interface Point { score: Score; gained: number; levelUp: boolean; }

const BASE = { task: 40, todo: 20 } as const;
const COMBO_MS = 15 * 60_000;

const pad = (n: number): string => String(n).padStart(2, '0');
const dayOf = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function levelOf(xp: number): { level: number; levelXp: number; nextXp: number } {
  let level = 1, rest = xp;
  for (;;) {
    const need = 100 + 50 * (level - 1);
    if (rest < need) return { level, levelXp: rest, nextXp: need };
    rest -= need;
    level++;
  }
}

function read(store: Store, day: string): { count: number; xp: number; combo: number; lastAt: string | null } {
  const raw = store.score(day) as Record<string, unknown> | undefined;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  if (!raw || typeof raw !== 'object') return { count: 0, xp: 0, combo: 0, lastAt: null };
  return { count: num(raw.count), xp: num(raw.xp), combo: num(raw.combo), lastAt: typeof raw.lastAt === 'string' ? raw.lastAt : null };
}

/** Today's score as it stands. */
export function scoreOf(store: Store, now: Date): Score {
  const day = dayOf(now);
  const r = read(store, day);
  return { day, count: r.count, xp: r.xp, ...levelOf(r.xp), combo: r.combo, lastAt: r.lastAt };
}

/** One more thing finished: a task 40 XP, a todo 20; a combo gives half more per step, at most triple. */
export function addPoint(store: Store, now: Date, kind: 'task' | 'todo'): Point {
  const day = dayOf(now);
  const was = read(store, day);
  const last = was.lastAt ? new Date(was.lastAt).getTime() : NaN;
  const combo = Number.isFinite(last) && now.getTime() - last <= COMBO_MS ? was.combo + 1 : 1;
  const gained = Math.round(BASE[kind] * Math.min(3, 1 + 0.5 * (combo - 1)));
  const next = { count: was.count + 1, xp: was.xp + gained, combo, lastAt: now.toISOString() };
  store.saveScore(day, next);
  const levelUp = levelOf(next.xp).level > levelOf(was.xp).level;
  return { score: { day, count: next.count, xp: next.xp, ...levelOf(next.xp), combo, lastAt: next.lastAt }, gained, levelUp };
}

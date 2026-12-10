import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { Task } from './model';

export type TodoistResult =
  | { ok: true; tasks: Task[]; tickedOffToday: Set<string> }
  | { ok: false; reason: 'no-token' | 'unauthorized' | 'offline' };

export type CloseResult = { ok: true } | { ok: false; reason: 'unauthorized' | 'offline' };
export type OpenResult = { ok: true; tasks: Task[] } | { ok: false; reason: 'unauthorized' | 'offline' };

export interface TaskSource {
  today(): Promise<TodoistResult>;
  /** Ticks a task off. A source without it (the demo, a test) has nothing to write to. */
  close?(id: string): Promise<CloseResult>;
  /** Makes a new task for today. */
  add?(title: string): Promise<CloseResult>;
  /** Every open task, today's or not (to hang a task of the board on). */
  open?(): Promise<OpenResult>;
}

type Run = (file: string, args: string[]) => Promise<string>;
const runSecurity: Run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 5000 }, (err, stdout) => (err ? reject(new Error('keychain')) : resolve(stdout)));
});

/** The token Vandaag stored in the keychain. It stays in memory: never in a file, a log or a session. */
export async function readToken(run: Run = runSecurity): Promise<string | null> {
  try {
    const out = (await run('/usr/bin/security', ['find-generic-password', '-s', 'com.samyfarahat.vandaag', '-a', 'todoist-token', '-w'])).trim();
    return out || null;
  } catch { return null; }
}

const BASE = 'https://api.todoist.com/api/v1/';
/** The same list as Vandaag (Sources/Vandaag/Todoist/TodoistClient.swift). */
const TODAY_QUERY = '(today | overdue) & (!assigned | assigned to: me)';

interface Raw { id: string; title: string; description: string; dueDate: string; dayOrder: number; childOrder: number; priority: number; }
class Unauthorized extends Error {}

const pad = (n: number): string => String(n).padStart(2, '0');
const localDay = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** "2026-11-24" stays; a moment with a zone counts on the local day it falls on. */
function localDueDate(raw: string): string {
  const time = raw.slice(10);
  if (!/[Z+-]/.test(time)) return raw.slice(0, 10);
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw.slice(0, 10) : localDay(date);
}

function toRaw(x: unknown): Raw | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  const due = r.due as Record<string, unknown> | null | undefined;
  if (typeof r.id !== 'string' || !due || typeof due.date !== 'string') return null;
  const num = (v: unknown, fallback: number): number => (typeof v === 'number' ? v : fallback);
  return {
    id: r.id, title: typeof r.content === 'string' ? r.content : '', description: typeof r.description === 'string' ? r.description.trim() : '', dueDate: localDueDate(due.date),
    dayOrder: num(r.day_order, 0), childOrder: num(r.child_order, 0), priority: num(r.priority, 1),
  };
}

// The two orders of Sources/Vandaag/Logic/TaskSections.swift.
function overdueOrder(a: Raw, b: Raw): number {
  if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  const ao = a.dayOrder >= 0, bo = b.dayOrder >= 0;
  if (ao !== bo) return ao ? -1 : 1;
  if (ao && a.dayOrder !== b.dayOrder) return a.dayOrder - b.dayOrder;
  return a.childOrder - b.childOrder;
}
function todayOrder(a: Raw, b: Raw): number {
  const ao = a.dayOrder >= 0, bo = b.dayOrder >= 0;
  if (ao !== bo) return ao ? -1 : 1;
  if (ao && a.dayOrder !== b.dayOrder) return a.dayOrder - b.dayOrder;
  if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.childOrder - b.childOrder;
}

/** Reads Todoist; it writes only what the owner does himself: ticking a task off (`close`) and making one (`add`). Every failure comes back as a reason, never as an exception. */
export class Todoist implements TaskSource {
  constructor(private readonly token: string, private readonly fetchFn: typeof fetch = fetch, private readonly now: () => Date = () => new Date()) {}

  private async get(path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
    const qs = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const res = await this.fetchFn(`${BASE}${path}?${qs}`, { method: 'GET', headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401 || res.status === 403) throw new Unauthorized();
    if (!res.ok) throw new Error(`http ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  /** All pages of a list; a cursor that repeats would loop forever. */
  private async pages(path: string, query: Record<string, string>, listKey: string): Promise<unknown[]> {
    const out: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: Record<string, unknown> = await this.get(path, cursor ? { ...query, cursor } : query);
      if (Array.isArray(page[listKey])) out.push(...(page[listKey] as unknown[]));
      cursor = typeof page.next_cursor === 'string' && page.next_cursor ? page.next_cursor : null;
      if (cursor && seen.has(cursor)) break;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return out;
  }

  /** Ticks the task off, like the round in Todoist itself (a repeating task moves on to its next day). */
  async close(id: string): Promise<CloseResult> {
    try {
      const res = await this.fetchFn(`${BASE}tasks/${encodeURIComponent(id)}/close`, { method: 'POST', headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 401 || res.status === 403) return { ok: false, reason: 'unauthorized' };
      return res.ok ? { ok: true } : { ok: false, reason: 'offline' };
    } catch { return { ok: false, reason: 'offline' }; }
  }

  /** A new task, due today, in the inbox: it is on today's list at the next read. */
  async add(title: string): Promise<CloseResult> {
    try {
      const res = await this.fetchFn(`${BASE}tasks`, {
        method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: title, due_string: 'today' }), signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401 || res.status === 403) return { ok: false, reason: 'unauthorized' };
      return res.ok ? { ok: true } : { ok: false, reason: 'offline' };
    } catch { return { ok: false, reason: 'offline' }; }
  }

  async open(): Promise<OpenResult> {
    try {
      const ids = new Set<string>();
      const tasks: Task[] = [];
      for (const x of await this.pages('tasks', { limit: '200' }, 'results')) {
        const r = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        if (typeof r.id !== 'string' || ids.has(r.id)) continue;
        ids.add(r.id);
        const title = typeof r.content === 'string' ? r.content : '';
        const description = typeof r.description === 'string' ? r.description.trim() : '';
        tasks.push(description ? { id: r.id, title, description } : { id: r.id, title });
      }
      return { ok: true, tasks };
    } catch (e) {
      return { ok: false, reason: e instanceof Unauthorized ? 'unauthorized' : 'offline' };
    }
  }

  async today(): Promise<TodoistResult> {
    const now = this.now();
    let raws: Raw[];
    try {
      const ids = new Set<string>();
      raws = (await this.pages('tasks/filter', { query: TODAY_QUERY, limit: '200' }, 'results'))
        .map(toRaw).filter((r): r is Raw => r !== null && !ids.has(r.id) && !!ids.add(r.id));
    } catch (e) {
      return { ok: false, reason: e instanceof Unauthorized ? 'unauthorized' : 'offline' };
    }
    const today = localDay(now);
    const ordered = [...raws.filter(r => r.dueDate < today).sort(overdueOrder), ...raws.filter(r => r.dueDate >= today).sort(todayOrder)];

    const tickedOffToday = new Set<string>();
    try {
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const items = await this.pages('tasks/completed/by_completion_date', { since: midnight.toISOString(), until: now.toISOString(), limit: '200' }, 'items');
      for (const item of items) {
        const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : null;
        if (typeof id === 'string') tickedOffToday.add(id);
      }
    } catch { /* the list of today stands; ticked-off groups are seen on the next refresh */ }
    return { ok: true, tasks: ordered.map(r => (r.description ? { id: r.id, title: r.title, description: r.description } : { id: r.id, title: r.title })), tickedOffToday };
  }
}

/** Tasks from a file instead of Todoist: for the demo and the tests, never the owner's real list. */
export function demoSource(file: string): TaskSource {
  return {
    async today(): Promise<TodoistResult> {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { tasks?: Task[]; tickedOffToday?: string[] };
        return { ok: true, tasks: (raw.tasks ?? []).map(t => (t.description ? { id: String(t.id), title: String(t.title), description: String(t.description) } : { id: String(t.id), title: String(t.title) })), tickedOffToday: new Set(raw.tickedOffToday ?? []) };
      } catch { return { ok: false, reason: 'offline' }; }
    },
  };
}

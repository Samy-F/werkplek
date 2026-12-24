import { DONE_GREEN, Group, PALETTE, Report, Session, Sheet, Task } from './model';
import { shownSessionName } from './names';
import { shortFolder } from './search';

/** none = a shell: it has no status. sleeping: its agent stopped, its place stays (core/sleep.ts). */
export type SessionStatus = 'running' | 'waiting' | 'sleeping' | 'stopped' | 'none';
/** idle = only shells. */
export type GroupStatus = 'waiting' | 'running' | 'done' | 'idle';

export function sessionStatus(s: Session, report: Report | undefined, alive: boolean, asleep = false): SessionStatus {
  if (!alive) return 'stopped';
  if (s.kind === 'shell') return 'none';
  if (asleep) return 'sleeping';
  return report ? report.status : 'waiting';
}

/** Done wins; then running; an agent that does not run waits on the owner (also when it is stopped or sleeps). */
export function groupStatus(g: Group, statuses: SessionStatus[]): GroupStatus {
  if (g.doneMarked || g.tickedOffAt) return 'done';
  if (statuses.includes('running')) return 'running';
  if (g.sessions.some(s => s.kind !== 'shell')) return 'waiting';
  return 'idle';
}

export interface Row {
  type: 'group' | 'task';
  /** Group id, or the Todoist task id for a task without a group. */
  id: string;
  title: string;
  status: GroupStatus | 'new';
  colorHex: string | null;
  sessions: { key: string; name: string; starter: string; kind: Session['kind']; status: SessionStatus; folder: string }[];
  /** A task (group) that hangs on a Todoist todo: its id. Left out when it hangs on none. */
  todoId?: string;
}

/** A sheet as the sidebar and the bar on top draw it. */
export interface SheetView {
  id: string;
  name: string;
  colorHex: string;
  /** Something on this sheet waits on the owner. */
  waiting: boolean;
  /** Sheets with the same value stand on one screen, side by side; null = a screen of its own. */
  screen: string | null;
  /** The account new sessions on it get, when the sheet has its own. */
  account?: string;
  rows: Row[];
}

/** A todo of today on the todo tab: with the task that works on it, if there is one. */
export interface TodoView {
  id: string;
  title: string;
  /** The open task (group) that hangs on it, in any window; null = not begun. */
  groupId: string | null;
  status: GroupStatus | 'new';
  colorHex: string | null;
}

export interface Overview { sheets: SheetView[]; fresh: Row[]; todos: TodoView[]; }

/**
 * The main overview: every sheet with its tasks, in the order the owner gave them. A status never moves
 * a row. `tasks` is today's list in Todoist's order, or null when Todoist could not be read: then the
 * sheets still show and only the tasks that were not started are missing.
 */
export function buildOverview(input: { sheets: Sheet[]; groups: Group[]; reports: Map<string, Report>; alive: Set<string>; tasks: Task[] | null; asleep?: Set<string> }): Overview {
  const open = input.groups.filter(g => !g.closed);
  const asleep = input.asleep ?? new Set<string>();
  const statusOf = (s: Session): SessionStatus => sessionStatus(s, input.reports.get(s.key), input.alive.has(s.key), asleep.has(s.key));
  const titles = new Map((input.tasks ?? []).map(t => [t.id, t.title]));
  const byPlace = (a: Group, b: Group): number => a.pos - b.pos || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  const sheets: SheetView[] = input.sheets.map(sheet => {
    const rows: Row[] = open.filter(g => g.sheetId === sheet.id).sort(byPlace).map(group => {
      const sessions = group.sessions.map(s => ({
        key: s.key, name: shownSessionName(s), starter: s.starter, kind: s.kind, status: statusOf(s), folder: shortFolder(s.cwd),
      }));
      const status = groupStatus(group, sessions.map(s => s.status));
      return {
        type: 'group', id: group.id, title: (group.todoId && titles.get(group.todoId)) || group.name, status,
        colorHex: status === 'done' ? DONE_GREEN : sheet.color.hex, sessions, ...(group.todoId ? { todoId: group.todoId } : {}),
      };
    });
    return { id: sheet.id, name: sheet.name, colorHex: sheet.color.hex, waiting: rows.some(r => r.status === 'waiting'), screen: sheet.screen, ...(sheet.account ? { account: sheet.account } : {}), rows };
  });
  const taken = new Set(open.map(g => g.todoId).filter((id): id is string => !!id));
  const fresh: Row[] = (input.tasks ?? []).filter(t => !taken.has(t.id))
    .map(t => ({ type: 'task', id: t.id, title: t.title, status: 'new', colorHex: null, sessions: [] }));
  // The whole list of today, in Todoist's order. A task on a sheet of another window has no row here: it is found by its group.
  const rowOf = new Map(sheets.flatMap(s => s.rows.map(r => [r.id, r] as const)));
  const todos: TodoView[] = (input.tasks ?? []).map(t => {
    const group = open.filter(g => g.todoId === t.id).sort(byPlace)[0];
    const row = group ? rowOf.get(group.id) : undefined;
    const status = row ? row.status : group ? groupStatus(group, group.sessions.map(statusOf)) : 'new';
    return { id: t.id, title: t.title, groupId: group ? group.id : null, status, colorHex: row ? row.colorHex : group ? (status === 'done' ? DONE_GREEN : group.color.hex) : null };
  });
  return { sheets, fresh, todos };
}

/** The palette colour that the fewest open groups use; the lowest number on a tie. */
export function nextColor(groups: Group[]): { nr: number; hex: string } {
  const counts = PALETTE.map(() => 0);
  for (const g of groups) if (!g.closed && g.color.nr >= 1 && g.color.nr <= PALETTE.length) counts[g.color.nr - 1]++;
  const nr = counts.indexOf(Math.min(...counts)) + 1;
  return { nr, hex: PALETTE[nr - 1] };
}

/**
 * What a successful Todoist read changes in a group, or null. Never call this with a failed read:
 * an empty list would look like "nothing is on today any more".
 */
export function applyTodoist(g: Group, tasks: Task[], tickedOffToday: Set<string>, now: string): Partial<Group> | null {
  if (!g.todoId) return null;
  const change: Partial<Group> = {};
  const task = tasks.find(t => t.id === g.todoId);
  if (task) {
    if (g.tickedOffAt) change.tickedOffAt = null;        // a recurring task is back: not done any more
    if (task.title && task.title !== g.name) change.name = task.title;
  } else if (tickedOffToday.has(g.todoId) && !g.tickedOffAt) {
    change.tickedOffAt = now;
  }
  return Object.keys(change).length ? change : null;
}

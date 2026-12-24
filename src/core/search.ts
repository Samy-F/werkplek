import * as os from 'node:os';
import { Group, Kind, Sheet, Task } from './model';
import { shownSessionName } from './names';

/** A session the search on the board can find besides those on its own sheets. */
export interface OtherSession { key: string; name: string; kind: Kind; starter: string; folder: string; }

/** A task that is not on this window's board: open in another window, or closed (its sessions can be opened again). */
export interface OtherTask {
  id: string;
  title: string;
  colorHex: string;
  /** The sheet it stands on (open elsewhere), or the sheet it last stood on when that one is still there. */
  sheet: string | null;
  /** When it was closed; null for an open task. */
  closedAt: string | null;
  sessions: OtherSession[];
}

/** A folder as the search shows and matches it: the home folder as "~". */
export function shortFolder(cwd: string, home = os.homedir()): string {
  if (!cwd) return '';
  return home && (cwd === home || cwd.startsWith(home + '/') || cwd.startsWith(home + '\\')) ? '~' + cwd.slice(home.length) : cwd;
}

/**
 * What the search finds beyond the board of this window: open tasks on sheets of other windows, and closed
 * tasks that still have their sessions (newest first, at most `limit`). Empty tasks are left out: there is
 * nothing to open.
 */
export function buildOthers(input: { sheets: Sheet[]; groups: Group[]; shown: Set<string>; tasks: Task[] | null; home?: string; limit?: number }): { elsewhere: OtherTask[]; closed: OtherTask[] } {
  const sheetById = new Map(input.sheets.map(s => [s.id, s]));
  const titles = new Map((input.tasks ?? []).map(t => [t.id, t.title]));
  const view = (g: Group): OtherTask => {
    const sheet = g.sheetId ? sheetById.get(g.sheetId) : undefined;
    return {
      id: g.id, title: (g.todoId && titles.get(g.todoId)) || g.name, colorHex: sheet ? sheet.color.hex : g.color.hex,
      sheet: sheet ? sheet.name : null, closedAt: g.closed ? g.closedAt : null,
      sessions: g.sessions.map(s => ({ key: s.key, name: shownSessionName(s), kind: s.kind, starter: s.starter, folder: shortFolder(s.cwd, input.home) })),
    };
  };
  const withSessions = input.groups.filter(g => g.sessions.length > 0);
  const elsewhere = withSessions.filter(g => !g.closed && !(g.sheetId && input.shown.has(g.sheetId)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(view);
  const closed = withSessions.filter(g => g.closed)
    .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? '') || b.createdAt.localeCompare(a.createdAt))
    .slice(0, input.limit ?? 300).map(view);
  return { elsewhere, closed };
}

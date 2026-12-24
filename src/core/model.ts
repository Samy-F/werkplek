// The data the extension, the hook script and Vandaag share. Field names are the on-disk JSON.

export type Kind = 'claude' | 'codex' | 'shell';

export interface Session {
  /** Our own key: the tmux session name and the name of its status file. */
  key: string;
  /** Name of the starter it was created with (looked up again on resume). */
  starter: string;
  kind: Kind;
  cwd: string;
  name: string;
  /** The agent's own conversation id; null until known (or for a shell). */
  agentId: string | null;
  /** Its process was stopped on purpose ("Stop agents"); it resumes on open. */
  stopped: boolean;
  /** The last name it took from its conversation's title; while `name` equals it, the name keeps following. */
  autoName: string | null;
}

export interface Group {
  id: string;
  /** Todoist task id, or null for a loose group. */
  todoId: string | null;
  name: string;
  /** nr = 1..8 in PALETTE. */
  color: { nr: number; hex: string };
  /** Folder of the window it was started in; null = "algemeen". */
  folder: string | null;
  /** The owner said it is done. Never touches Todoist. */
  doneMarked: boolean;
  /** When its task was seen ticked off in Todoist; cleared when the task returns. */
  tickedOffAt: string | null;
  closed: boolean;
  createdAt: string;
  closedAt: string | null;
  /** The sheet it stands on; null in a file from before the sheets (it then gets its own sheet). */
  sheetId: string | null;
  /** Its place among the tasks of its sheet. */
  pos: number;
  /** A loose task: the last name it took from its first session's conversation. */
  autoName: string | null;
  sessions: Session[];
}

/** A werkblad: tasks that belong together or run at the same time, shown side by side. */
export interface Sheet {
  id: string;
  name: string;
  /** nr = 1..8 in PALETTE; its tasks and their tabs carry it. */
  color: { nr: number; hex: string };
  /** Folder of the window it lives in; null = "algemeen". */
  folder: string | null;
  /** Its place among the sheets. */
  pos: number;
  createdAt: string;
  /** Sheets that share a screen carry the same value here (they stand side by side, each in its own colour); null = a screen of its own. */
  screen: string | null;
  /** '2' = it stands in the second window of its folder (shown in the main window while that one is closed); left out = the main window. */
  win?: '2';
  /** The starter (account) a new session on this sheet gets; left out = the project's default. */
  account?: string;
}

/** The main window of a folder, or the second one beside it (a loose window of the editor with the same board). */
export type Win = 'main' | '2';

/** Written by resources/report.sh from the agents' hooks. */
export interface Report {
  key: string;
  status: 'running' | 'waiting';
  since: string;
  agentId: string | null;
  /** A prompt was sent at least once: only then is there a conversation to resume. */
  used: boolean;
  /** Not from a hook but read from Codex's own session file (hooks not trusted yet); a hook report replaces it. */
  fromFile: boolean;
}

export interface Layout {
  /** What vscode.getEditorLayout returned. */
  grid: unknown;
  panes: { column: number; sessions: string[]; active: string | null }[];
}

/** A Todoist task of today (or overdue), in Todoist's order. */
export interface Task {
  id: string;
  title: string;
  /** The description under the task in Todoist; left out when it has none. */
  description?: string;
}

/** Soft tints, no green: green means done. */
export const PALETTE: string[] = ['#8f84d8', '#cf8aa6', '#6fb3c2', '#cf9a6b', '#9aa7d6', '#c9a0c9', '#7fb0a0', '#c9b27a'];
export const DONE_GREEN = '#5cb88a';

const KINDS: Kind[] = ['claude', 'codex', 'shell'];
const text = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Reads whatever is on disk into a Session; null when it is not one. Missing fields get defaults. */
export function toSession(raw: unknown): Session | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || !r.key) return null;
  const kind = KINDS.includes(r.kind as Kind) ? (r.kind as Kind) : 'shell';
  return {
    key: r.key, starter: text(r.starter, ''), kind, cwd: text(r.cwd, ''), name: text(r.name, r.key),
    agentId: textOrNull(r.agentId), stopped: r.stopped === true, autoName: textOrNull(r.autoName),
  };
}

/** Reads whatever is on disk into a Group; null when it is not one. A file from an older version still loads. */
export function toGroup(raw: unknown): Group | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  const c = (r.color && typeof r.color === 'object' ? r.color : {}) as Record<string, unknown>;
  const nr = typeof c.nr === 'number' && c.nr >= 1 && c.nr <= PALETTE.length ? Math.floor(c.nr) : 1;
  const sessions = Array.isArray(r.sessions) ? r.sessions.map(toSession).filter((s): s is Session => s !== null) : [];
  return {
    id: r.id, todoId: textOrNull(r.todoId), name: text(r.name, ''),
    color: { nr, hex: text(c.hex, PALETTE[nr - 1]) },
    folder: textOrNull(r.folder), doneMarked: r.doneMarked === true, tickedOffAt: textOrNull(r.tickedOffAt),
    closed: r.closed === true, createdAt: text(r.createdAt, ''), closedAt: textOrNull(r.closedAt),
    sheetId: textOrNull(r.sheetId), pos: typeof r.pos === 'number' && Number.isFinite(r.pos) ? r.pos : 0, autoName: textOrNull(r.autoName), sessions,
  };
}

function toColor(raw: unknown): { nr: number; hex: string } {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const nr = typeof c.nr === 'number' && c.nr >= 1 && c.nr <= PALETTE.length ? Math.floor(c.nr) : 1;
  return { nr, hex: text(c.hex, PALETTE[nr - 1]) };
}

/** Reads whatever is on disk into a Sheet; null when it is not one. */
export function toSheet(raw: unknown): Sheet | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  return {
    id: r.id, name: text(r.name, ''), color: toColor(r.color), folder: textOrNull(r.folder),
    pos: typeof r.pos === 'number' && Number.isFinite(r.pos) ? r.pos : 0, createdAt: text(r.createdAt, ''),
    screen: textOrNull(r.screen), ...(r.win === '2' ? { win: '2' as const } : {}),
    ...(typeof r.account === 'string' && r.account ? { account: r.account } : {}),
  };
}

export function toReport(raw: unknown): Report | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || (r.status !== 'running' && r.status !== 'waiting')) return null;
  return { key: r.key, status: r.status, since: text(r.since, ''), agentId: textOrNull(r.agentId), used: r.used === true, fromFile: r.fromFile === true };
}

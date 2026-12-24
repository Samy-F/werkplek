import { Group, Session } from './model';
import { isDefaultSessionName } from './names';
import { groupsOn, lastPlace, moveGroup } from './sheets';
import { Store, isGroupId, isSheetId, newId } from './store';

/**
 * The Werkplek board: one page in the editor that draws every sheet, its tasks as columns side by side and
 * the sessions of a task as tabs in its column. These are the rules for what dragging does to the data.
 */

/** How the owner arranged a sheet: the width of each task's column (shares that add up to about 1) and the tab in front per task. */
export interface BoardLayout { widths: Record<string, number>; front: Record<string, string>; }

const findSession = (store: Store, key: string): { group: Group; session: Session } | null => {
  for (const group of store.groups()) {
    if (group.closed) continue;
    const session = group.sessions.find(s => s.key === key);
    if (session) return { group, session };
  }
  return null;
};

/** A task that lost its last session to a drag closes: an empty column means nothing. Its todo (if any) stays open. */
function closeIfEmpty(store: Store, groupId: string): void {
  const g = store.group(groupId);
  if (g && !g.closed && g.sessions.length === 0) store.updateGroup(groupId, x => { x.closed = true; x.closedAt = new Date().toISOString(); });
}

/**
 * Moves a session into another task, at `index` among its tabs (past the end = last). Within the same task
 * it only changes the order. The session keeps running; only where it is listed changes. False when the
 * session or the task is not there.
 */
export function moveSession(store: Store, key: string, toGroupId: string, index: number): boolean {
  const found = findSession(store, key);
  const target = isGroupId(toGroupId) ? store.group(toGroupId) : null;
  if (!found || !target || target.closed) return false;
  if (found.group.id === target.id) {
    store.updateGroup(target.id, g => {
      const from = g.sessions.findIndex(s => s.key === key);
      if (from < 0) return;
      const [s] = g.sessions.splice(from, 1);
      const at = Math.max(0, Math.min(index > from ? index - 1 : index, g.sessions.length));
      g.sessions.splice(at, 0, s);
    });
    return true;
  }
  // First into the new task, then out of the old one: a crash in between lists it twice, never nowhere.
  store.updateGroup(target.id, g => {
    if (g.sessions.some(s => s.key === key)) return;
    g.sessions.splice(Math.max(0, Math.min(index, g.sessions.length)), 0, { ...found.session });
  });
  store.updateGroup(found.group.id, g => { g.sessions = g.sessions.filter(s => s.key !== key); });
  closeIfEmpty(store, found.group.id);
  return true;
}

/**
 * Takes a session out of its task into a new loose task of its own, on a sheet, before another task or at
 * the end. The new task is named after the session. Returns the new task's id, or null.
 */
export function splitSession(store: Store, key: string, sheetId: string, before: string | null, folder: string | null): string | null {
  const found = findSession(store, key);
  const sheet = isSheetId(sheetId) ? store.sheet(sheetId) : null;
  if (!found || !sheet) return null;
  // A session that is alone in its task already is that task: the task moves instead.
  if (found.group.sessions.length === 1) {
    moveGroup(store, found.group.id, sheet.id, before, folder);
    return found.group.id;
  }
  const g: Group = {
    id: newId('g'), todoId: null, name: found.session.name, color: { ...sheet.color }, folder: sheet.folder, doneMarked: false, tickedOffAt: null,
    closed: false, createdAt: new Date().toISOString(), closedAt: null, sheetId: sheet.id, pos: lastPlace(store, sheet.id),
    // A tab that still has the name of its starter gives the task a name that follows the conversation's title, like the tab itself.
    autoName: isDefaultSessionName(found.session) ? found.session.name : found.session.autoName, sessions: [{ ...found.session }],
  };
  store.createGroup(g);
  store.updateGroup(found.group.id, x => { x.sessions = x.sessions.filter(s => s.key !== key); });
  moveGroup(store, g.id, sheet.id, before, folder);
  return g.id;
}

/** The arrangement of a sheet, with only the tasks that still stand on it. */
export function boardLayout(store: Store, sheetId: string): BoardLayout {
  const saved = store.boardLayout(sheetId);
  const groups = groupsOn(store, sheetId);
  const ids = new Set(groups.map(g => g.id));
  const keysOf = new Map(groups.map(g => [g.id, new Set(g.sessions.map(s => s.key))]));
  const widths: Record<string, number> = {};
  const front: Record<string, string> = {};
  for (const [id, w] of Object.entries(saved?.widths ?? {})) if (ids.has(id) && Number.isFinite(w) && w > 0) widths[id] = w;
  for (const [id, key] of Object.entries(saved?.front ?? {})) if (keysOf.get(id)?.has(key)) front[id] = key;
  return { widths, front };
}

/** Keeps the column widths the owner dragged (shares; a column never gets narrower than 5 %). */
export function saveWidths(store: Store, sheetId: string, widths: Record<string, number>): void {
  const clean: Record<string, number> = {};
  for (const [id, w] of Object.entries(widths)) if (isGroupId(id) && Number.isFinite(w)) clean[id] = Math.max(0.05, Math.min(1, w));
  const was = store.boardLayout(sheetId) ?? { widths: {}, front: {} };
  store.saveBoardLayout(sheetId, { ...was, widths: clean });
}

/** Remembers which tab of a task is in front. */
export function saveFront(store: Store, groupId: string, key: string): void {
  const g = store.group(groupId);
  if (!g || !g.sheetId || !g.sessions.some(s => s.key === key)) return;
  const was = store.boardLayout(g.sheetId) ?? { widths: {}, front: {} };
  if (was.front[groupId] === key) return;
  store.saveBoardLayout(g.sheetId, { ...was, front: { ...was.front, [groupId]: key } });
}

/** How wide each sheet is on a screen it shares with others (shares of the screen); null when nothing was dragged. */
export function screenShares(store: Store, screen: string): Record<string, number> | null {
  const saved = store.screenLayout(screen);
  if (!saved) return null;
  const out: Record<string, number> = {};
  for (const [id, w] of Object.entries(saved)) if (isSheetId(id) && Number.isFinite(w) && w > 0) out[id] = w;
  return Object.keys(out).length ? out : null;
}

/** Keeps the widths the owner dragged between sheets on one screen (a sheet never gets less than 10 % or more than 90 %). */
export function saveScreenShares(store: Store, screen: string, shares: Record<string, number>): void {
  const clean: Record<string, number> = {};
  for (const [id, w] of Object.entries(shares)) if (isSheetId(id) && Number.isFinite(w)) clean[id] = Math.max(0.1, Math.min(0.9, w));
  store.saveScreenLayout(screen, clean);
}

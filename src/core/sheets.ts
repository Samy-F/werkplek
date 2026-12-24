import { Group, PALETTE, Sheet, Win } from './model';
import { Store, newId } from './store';

/** A sheet this young is not pruned: its first task may still be on its way to disk, or it waits to be opened in another window. */
const FRESH_MS = 60_000;

/** The palette colour that the fewest sheets use; the lowest number on a tie. */
export function sheetColor(sheets: Sheet[]): { nr: number; hex: string } {
  const counts = PALETTE.map(() => 0);
  for (const s of sheets) if (s.color.nr >= 1 && s.color.nr <= PALETTE.length) counts[s.color.nr - 1]++;
  const nr = counts.indexOf(Math.min(...counts)) + 1;
  return { nr, hex: PALETTE[nr - 1] };
}

const byPlace = (a: Group, b: Group): number => a.pos - b.pos || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** The open tasks of a sheet, in the order the owner gave them. */
export function groupsOn(store: Store, sheetId: string): Group[] {
  return store.groups().filter(g => !g.closed && g.sheetId === sheetId).sort(byPlace);
}

/** The place of a task that comes last on a sheet. Not the number of tasks: closed tasks leave gaps in the places. */
export function lastPlace(store: Store, sheetId: string): number {
  return groupsOn(store, sheetId).reduce((max, g) => Math.max(max, g.pos), -1) + 1;
}

/** A new sheet with this name, in the colour the fewest sheets use. */
export function newSheet(store: Store, name: string, folder: string | null): Sheet { return makeSheet(store, name, sheetColor(store.sheets()), folder); }

function makeSheet(store: Store, name: string, color: { nr: number; hex: string }, folder: string | null): Sheet {
  const sheets = store.sheets();
  const sheet: Sheet = {
    id: newId('w'), name, color, folder, pos: sheets.reduce((max, s) => Math.max(max, s.pos), -1) + 1, createdAt: new Date().toISOString(), screen: null,
  };
  store.createSheet(sheet);
  return sheet;
}

/**
 * Every open group stands on a sheet. A group from before the sheets (or whose sheet is gone) gets a sheet
 * of its own, with its name, colour and folder. Done under the group's lock, so two windows give it one sheet.
 * True when something changed.
 */
export function ensureSheets(store: Store): boolean {
  const known = new Set(store.sheets().map(s => s.id));
  const lost = store.groups().filter(g => !g.closed && (!g.sheetId || !known.has(g.sheetId)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  let changed = false;
  for (const g of lost) {
    try {
      store.updateGroup(g.id, x => {
        if (x.closed || (x.sheetId && store.sheet(x.sheetId))) return;       // another window was first
        changed = true;
        // An older window of the extension rewrites a group without the fields it does not know: the task goes back where it stood.
        const was = store.placeOf(x.id);
        if (was && store.sheet(was.sheetId)) { x.sheetId = was.sheetId; x.pos = was.pos; return; }
        x.sheetId = makeSheet(store, x.name, x.color, x.folder).id;
        x.pos = 0;
      });
    } catch { /* a group that cannot be written: the next look tries again */ }
  }
  return changed;
}

/**
 * Where a new task goes: the sheet the window shows, or a new sheet named after the task (in that window).
 * `secondOpen`: the second window is open. While it is closed its sheets stand in the main window (see sheetsFor).
 */
export function homeSheet(store: Store, folder: string | null, name: string, win: Win = 'main', secondOpen = true): Sheet {
  const active = store.activeSheet(folder, win);
  const open = active ? store.sheet(active) : null;
  // The sheet this window showed may stand in the other window by now: a task made here must not land there, out of sight.
  if (open && (open.win === '2' && secondOpen ? '2' : 'main') === win) return open;
  const made = makeSheet(store, name, sheetColor(store.sheets()), folder);
  if (win === '2') setWin(store, made.id, '2');
  return store.sheet(made.id) ?? made;
}

/**
 * Puts a task on a sheet, before another task or at the end; `sheetId` null makes a new sheet named after
 * the task. The task takes the sheet's colour and folder. Null when the task or the sheet is not there.
 */
export function moveGroup(store: Store, groupId: string, sheetId: string | null, before: string | null, folder: string | null): Sheet | null {
  const g = store.group(groupId);
  if (!g || g.closed) return null;
  const target = sheetId ? store.sheet(sheetId) : makeSheet(store, g.name, sheetColor(store.sheets()), folder);
  if (!target) return null;
  const all = groupsOn(store, target.id).map(x => x.id);
  const order = all.filter(id => id !== groupId);
  // "Before itself" means: stay where it is (a drop on its own edge).
  const at = before === groupId ? all.indexOf(groupId) : before ? order.indexOf(before) : -1;
  order.splice(at >= 0 ? at : order.length, 0, groupId);
  for (const [pos, id] of order.entries()) {
    const current = store.group(id);
    if (!current) continue;
    if (id === groupId) store.updateGroup(id, x => { x.sheetId = target.id; x.color = { ...target.color }; x.folder = target.folder; x.pos = pos; });
    else if (current.pos !== pos) store.updateGroup(id, x => { x.pos = pos; });
  }
  return target;
}

/** The sheets that stand on one screen with this one (itself included), in their order. */
export function screenOf(store: Store, sheetId: string): Sheet[] {
  const me = store.sheet(sheetId);
  if (!me) return [];
  return me.screen ? store.sheets().filter(s => s.screen === me.screen && s.folder === me.folder) : [me];
}

/**
 * Puts a sheet on the screen of another one, left or right of it. Both stay sheets of their own, with their
 * own tasks and name; they only share the screen. A sheet in the colour of one it comes to stand beside takes
 * another colour, so the two grounds differ. False when either is not there, or they are the same.
 */
export function joinSheet(store: Store, fromId: string, toId: string, side: 'left' | 'right'): boolean {
  const from = store.sheet(fromId);
  const to = store.sheet(toId);
  if (!from || !to || from.id === to.id) return false;
  const screen = to.screen ?? newId('w');
  if (!to.screen) store.updateSheet(to.id, s => { s.screen = screen; });
  // Its place in the list: directly beside the other one.
  const order = store.sheets().map(s => s.id).filter(id => id !== from.id);
  order.splice(order.indexOf(to.id) + (side === 'left' ? 0 : 1), 0, from.id);
  const neighbours = store.sheets().filter(s => s.id !== from.id && s.screen === screen);
  const clash = neighbours.some(s => s.color.nr === from.color.nr);
  const color = clash ? freeColor(neighbours, store.sheets()) : from.color;
  for (const [pos, id] of order.entries()) {
    const current = store.sheet(id);
    if (!current) continue;
    if (id === from.id) store.updateSheet(id, s => { s.screen = screen; s.pos = pos; s.folder = to.folder; s.color = { ...color }; });
    else if (current.pos !== pos) store.updateSheet(id, s => { s.pos = pos; });
  }
  for (const g of groupsOn(store, from.id)) {
    if (g.color.nr !== color.nr || g.folder !== to.folder) store.updateGroup(g.id, x => { x.color = { ...color }; x.folder = to.folder; });
  }
  return true;
}

/** A colour none of `beside` has; among those, the one the fewest sheets use. */
function freeColor(beside: Sheet[], all: Sheet[]): { nr: number; hex: string } {
  const taken = new Set(beside.map(s => s.color.nr));
  const counts = PALETTE.map(() => 0);
  for (const s of all) if (s.color.nr >= 1 && s.color.nr <= PALETTE.length) counts[s.color.nr - 1]++;
  let nr = 0;
  for (let i = 0; i < PALETTE.length; i++) if (!taken.has(i + 1) && (!nr || counts[i] < counts[nr - 1])) nr = i + 1;
  if (!nr) nr = counts.indexOf(Math.min(...counts)) + 1;       // more sheets on one screen than colours
  return { nr, hex: PALETTE[nr - 1] };
}

/**
 * Gives a sheet a screen of its own again, just past the sheets it stood beside. One that is left alone on
 * a screen is simply a screen of its own too. False when the sheet is not there or shares no screen.
 */
export function splitSheet(store: Store, id: string): boolean {
  const me = store.sheet(id);
  if (!me || !me.screen) return false;
  const rest = screenOf(store, id).filter(s => s.id !== id);
  const order = store.sheets().map(s => s.id).filter(x => x !== id);
  const last = rest.length ? rest[rest.length - 1].id : null;
  order.splice(last ? order.indexOf(last) + 1 : order.length, 0, id);
  for (const [pos, x] of order.entries()) {
    const current = store.sheet(x);
    if (!current) continue;
    if (x === id) store.updateSheet(x, s => { s.screen = null; s.pos = pos; });
    else if (current.pos !== pos) store.updateSheet(x, s => { s.pos = pos; });
  }
  if (rest.length === 1) store.updateSheet(rest[0].id, s => { s.screen = null; });
  return true;
}

/**
 * Removes sheets without open tasks, except the open sheet of a window, one that was only just made and
 * the ones in `keep` (sheets this window is about to open). Returns their ids.
 */
export function pruneSheets(store: Store, now: Date = new Date(), keep: Set<string> = new Set()): string[] {
  const used = new Set(store.groups().filter(g => !g.closed).map(g => g.sheetId));
  const gone: string[] = [];
  const sheets = store.sheets();
  // In view: the open sheet of each window, and the sheets that share its screen (an empty one beside it is on screen too).
  const inView = new Set<string>();
  for (const s of sheets) {
    if (store.activeSheet(s.folder) !== s.id && store.activeSheet(s.folder, '2') !== s.id) continue;
    for (const x of screenOf(store, s.id)) inView.add(x.id);
    inView.add(s.id);
  }
  for (const s of sheets) {
    if (used.has(s.id) || keep.has(s.id) || inView.has(s.id)) continue;
    const age = now.getTime() - new Date(s.createdAt).getTime();
    if (Number.isFinite(age) && age < FRESH_MS) continue;
    store.removeSheet(s.id);
    gone.push(s.id);
  }
  return gone;
}

/**
 * The sheets a window shows: the second window those that were put there; the main window the rest, and
 * also those of the second window while it is closed (nothing is ever out of sight).
 */
export function sheetsFor<T extends { win?: '2' }>(sheets: T[], win: Win, secondOpen: boolean): T[] {
  if (win === '2') return sheets.filter(s => s.win === '2');
  return secondOpen ? sheets.filter(s => s.win !== '2') : sheets;
}

/** Puts a sheet in a window, together with the sheets it shares a screen with. False when it is not there. */
export function setWin(store: Store, sheetId: string, win: Win): boolean {
  if (!store.sheet(sheetId)) return false;
  for (const s of screenOf(store, sheetId)) {
    const from: Win = s.win === '2' ? '2' : 'main';
    store.updateSheet(s.id, x => { if (win === '2') x.win = '2'; else delete x.win; });
    // The window it left no longer shows it: what is made there next must not follow it to the other window.
    if (from !== win && store.activeSheet(s.folder, from) === s.id) store.setActiveSheet(s.folder, null, from);
  }
  return true;
}

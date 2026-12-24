import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Store } from '../../src/core/store';
import { ensureSheets, groupsOn, homeSheet, joinSheet, lastPlace, moveGroup, pruneSheets, screenOf, setWin, sheetColor, sheetsFor, splitSheet } from '../../src/core/sheets';
import { toSheet } from '../../src/core/model';
import { PALETTE } from '../../src/core/model';
import type { Group, Session, Sheet } from '../../src/core/model';

const session = (key: string): Session => ({ key, starter: 'Claude', kind: 'claude', cwd: '/tmp', name: key, agentId: null, stopped: false, autoName: null });
const group = (id: string, extra: Partial<Group> = {}): Group => ({
  id, todoId: null, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, doneMarked: false, tickedOffAt: null,
  closed: false, createdAt: '2026-11-24T10:00:00Z', closedAt: null, sheetId: null, pos: 0, autoName: null, sessions: [], ...extra,
});
const sheet = (id: string, extra: Partial<Sheet> = {}): Sheet =>
  ({ id, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, pos: 0, createdAt: '2026-11-25T08:00:00Z', screen: null, ...extra });

let dir: string;
let store: Store;
const OLD = '2026-11-25T08:00:00Z';
const LATER = new Date('2026-11-25T09:00:00Z');

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-sheets-')); store = new Store(dir); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('a new sheet takes the colour the fewest sheets use', () => {
  assert.deepEqual(sheetColor([]), { nr: 1, hex: PALETTE[0] });
  assert.deepEqual(sheetColor([sheet('w_1'), sheet('w_2', { color: { nr: 2, hex: PALETTE[1] } })]), { nr: 3, hex: PALETTE[2] });
});

test('every open group from before the sheets gets its own sheet, with its name, colour and folder, in the order they were made', () => {
  store.createGroup(group('g_b', { name: 'Leads', color: { nr: 3, hex: PALETTE[2] }, folder: '/p', createdAt: '2026-11-24T10:00:00Z' }));
  store.createGroup(group('g_a', { name: 'Stempelkaart', createdAt: '2026-11-24T09:00:00Z' }));
  store.createGroup(group('g_dicht', { name: 'Dicht', closed: true }));
  assert.equal(ensureSheets(store), true);
  const sheets = store.sheets();
  assert.deepEqual(sheets.map(s => [s.name, s.color.nr, s.folder]), [['Stempelkaart', 1, null], ['Leads', 3, '/p']]);
  assert.equal(store.group('g_a')!.sheetId, sheets[0].id);
  assert.equal(store.group('g_b')!.sheetId, sheets[1].id);
  assert.equal(store.group('g_dicht')!.sheetId, null);
  assert.equal(ensureSheets(store), false, 'a second look changes nothing');
  assert.equal(store.sheets().length, 2);
});

test('a group whose sheet no longer exists gets a new one; a group on a living sheet is left alone', () => {
  store.createSheet(sheet('w_1'));
  store.createGroup(group('g_goed', { sheetId: 'w_1' }));
  store.createGroup(group('g_wees', { sheetId: 'w_weg', name: 'Wees' }));
  ensureSheets(store);
  assert.equal(store.group('g_goed')!.sheetId, 'w_1');
  assert.notEqual(store.group('g_wees')!.sheetId, 'w_weg');
  assert.equal(store.sheet(store.group('g_wees')!.sheetId!)!.name, 'Wees');
});

test('a new task comes on the open sheet of the window; without one it gets a sheet of its own', () => {
  store.createSheet(sheet('w_1', { folder: '/p' }));
  store.setActiveSheet('/p', 'w_1');
  assert.equal(homeSheet(store, '/p', 'Nieuwe taak').id, 'w_1');
  const fresh = homeSheet(store, '/q', 'Nieuwe taak');
  assert.deepEqual([fresh.name, fresh.folder, fresh.color.nr], ['Nieuwe taak', '/q', 2]);
  assert.equal(store.sheet(fresh.id)!.name, 'Nieuwe taak');
  store.setActiveSheet('/r', 'w_bestaat_niet');
  assert.equal(homeSheet(store, '/r', 'Nog een').name, 'Nog een');
});

test('a new task from the second window comes on the sheet that window shows, or on a new sheet in that window; the main window keeps its own', () => {
  store.createSheet(sheet('w_1', { folder: '/p' }));
  store.createSheet(sheet('w_2', { folder: '/p', pos: 1 }));
  setWin(store, 'w_2', '2');
  store.setActiveSheet('/p', 'w_1');
  store.setActiveSheet('/p', 'w_2', '2');
  assert.equal(homeSheet(store, '/p', 'Daar', '2').id, 'w_2');
  assert.equal(homeSheet(store, '/p', 'Hier').id, 'w_1');
  store.setActiveSheet('/p', null, '2');
  const fresh = homeSheet(store, '/p', 'Nieuw daar', '2');
  assert.equal(store.sheet(fresh.id)!.win, '2', 'it stands in the second window');
  assert.equal(store.activeSheet('/p'), 'w_1', 'the main window is untouched');
  assert.equal(store.sheet(homeSheet(store, '/q', 'Nieuw hier').id)!.win, undefined);
});

test('moving a task to another sheet gives it that sheet, its colour and its folder, at the end', () => {
  store.createSheet(sheet('w_1'));
  store.createSheet(sheet('w_2', { color: { nr: 3, hex: PALETTE[2] }, folder: '/p', pos: 1 }));
  store.createGroup(group('g_a', { sheetId: 'w_1', pos: 0 }));
  store.createGroup(group('g_b', { sheetId: 'w_2', pos: 0 }));
  store.createGroup(group('g_c', { sheetId: 'w_2', pos: 1 }));
  assert.equal(moveGroup(store, 'g_a', 'w_2', null, null)!.id, 'w_2');
  const a = store.group('g_a')!;
  assert.deepEqual([a.sheetId, a.color, a.folder], ['w_2', { nr: 3, hex: PALETTE[2] }, '/p']);
  assert.deepEqual(groupsOn(store, 'w_2').map(g => g.id), ['g_b', 'g_c', 'g_a']);
  assert.deepEqual(groupsOn(store, 'w_1'), []);
});

test('dropping before another task puts it there, also within the same sheet', () => {
  store.createSheet(sheet('w_1'));
  for (const [i, id] of ['g_a', 'g_b', 'g_c'].entries()) store.createGroup(group(id, { sheetId: 'w_1', pos: i }));
  moveGroup(store, 'g_c', 'w_1', 'g_a', null);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_c', 'g_a', 'g_b']);
  moveGroup(store, 'g_c', 'w_1', 'g_bestaat_niet', null);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_a', 'g_b', 'g_c']);
  moveGroup(store, 'g_a', 'w_1', 'g_a', null);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_a', 'g_b', 'g_c'], 'before itself = it stays where it is');
});

test('moving to no sheet makes a new one, named after the task, in the window\'s folder', () => {
  store.createSheet(sheet('w_1'));
  store.createGroup(group('g_a', { sheetId: 'w_1', name: 'Nieuwe versie /probeer' }));
  const made = moveGroup(store, 'g_a', null, null, '/p')!;
  assert.deepEqual([made.name, made.folder, made.color.nr], ['Nieuwe versie /probeer', '/p', 2]);
  assert.equal(store.group('g_a')!.sheetId, made.id);
});

test('a task that does not exist, is closed, or goes to a sheet that does not exist moves nowhere', () => {
  store.createSheet(sheet('w_1'));
  store.createGroup(group('g_a', { sheetId: 'w_1' }));
  store.createGroup(group('g_dicht', { sheetId: 'w_1', closed: true }));
  assert.equal(moveGroup(store, 'g_weg', 'w_1', null, null), null);
  assert.equal(moveGroup(store, 'g_dicht', 'w_1', null, null), null);
  assert.equal(moveGroup(store, 'g_a', 'w_weg', null, null), null);
  assert.equal(store.group('g_a')!.sheetId, 'w_1');
});

test('an empty sheet goes away, unless it is the open sheet of its window or was only just made', () => {
  store.createSheet(sheet('w_leeg', { createdAt: OLD }));
  store.createSheet(sheet('w_open', { createdAt: OLD, folder: '/p' }));
  store.createSheet(sheet('w_vol', { createdAt: OLD }));
  store.createSheet(sheet('w_alleen_dicht', { createdAt: OLD }));
  store.createSheet(sheet('w_nieuw', { createdAt: '2026-11-25T08:59:58Z' }));
  store.setActiveSheet('/p', 'w_open');
  store.createGroup(group('g_a', { sheetId: 'w_vol', sessions: [session('s_1')] }));
  store.createGroup(group('g_dicht', { sheetId: 'w_alleen_dicht', closed: true }));
  assert.deepEqual(pruneSheets(store, LATER).sort(), ['w_alleen_dicht', 'w_leeg']);
  assert.deepEqual(store.sheets().map(s => s.id).sort(), ['w_nieuw', 'w_open', 'w_vol']);
});

test('a sheet that is waiting to be opened is kept, however old and empty it is', () => {
  store.createSheet(sheet('w_wacht', { createdAt: OLD }));
  store.createSheet(sheet('w_leeg', { createdAt: OLD }));
  assert.deepEqual(pruneSheets(store, LATER, new Set(['w_wacht'])), ['w_leeg']);
  assert.ok(store.sheet('w_wacht'));
});

test('a sheet that was made less than a minute ago is not pruned: its first task may still be on its way', () => {
  store.createSheet(sheet('w_nieuw', { createdAt: '2026-11-25T08:59:20Z' }));
  store.createSheet(sheet('w_oud', { createdAt: '2026-11-25T08:58:30Z' }));
  assert.deepEqual(pruneSheets(store, LATER), ['w_oud']);
});

test('a group whose file lost its sheet (an older window rewrote it) goes back to the sheet and the place it had', () => {
  store.createSheet(sheet('w_1'));
  store.createSheet(sheet('w_2', { pos: 1 }));
  for (const [i, id] of ['g_a', 'g_b', 'g_c'].entries()) store.createGroup(group(id, { sheetId: 'w_1', pos: i }));
  moveGroup(store, 'g_b', 'w_2', null, null);
  moveGroup(store, 'g_b', 'w_1', 'g_c', null);
  // An older version of the extension reads the group and writes it back without the fields it does not know.
  for (const id of ['g_b', 'g_c']) {
    const file = path.join(dir, 'groups', `${id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete raw.sheetId; delete raw.pos;
    fs.writeFileSync(file, JSON.stringify(raw));
  }
  assert.equal(ensureSheets(store), true);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_a', 'g_b', 'g_c']);
  assert.equal(store.sheets().length, 2, 'a new sheet was made for a task that only lost its field');
});

test('a group whose remembered sheet is gone still gets a sheet of its own', () => {
  store.createSheet(sheet('w_1'));
  store.createGroup(group('g_a', { sheetId: 'w_1', name: 'Taak A' }));
  moveGroup(store, 'g_a', 'w_1', null, null);
  store.removeSheet('w_1');
  ensureSheets(store);
  assert.equal(store.sheet(store.group('g_a')!.sheetId!)!.name, 'Taak A');
});

test('a task dropped before itself stays where it is', () => {
  store.createSheet(sheet('w_1'));
  for (const [i, id] of ['g_a', 'g_b', 'g_c'].entries()) store.createGroup(group(id, { sheetId: 'w_1', pos: i }));
  moveGroup(store, 'g_a', 'w_1', 'g_a', null);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_a', 'g_b', 'g_c']);
  moveGroup(store, 'g_b', 'w_1', 'g_b', null);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_a', 'g_b', 'g_c']);
});

test('a sheet put together with another: both stay sheets with their own tasks, they share a screen and stand beside each other in the list', () => {
  store.createSheet(sheet('w_a'));
  store.createSheet(sheet('w_x', { pos: 1, color: { nr: 3, hex: PALETTE[2] } }));
  store.createSheet(sheet('w_b', { color: { nr: 2, hex: PALETTE[1] }, pos: 2 }));
  store.createGroup(group('g_a1', { sheetId: 'w_a', pos: 0 }));
  store.createGroup(group('g_b1', { sheetId: 'w_b', pos: 0, color: { nr: 2, hex: PALETTE[1] } }));
  assert.equal(joinSheet(store, 'w_b', 'w_b', 'right'), false);
  assert.equal(joinSheet(store, 'w_b', 'w_weg', 'right'), false);
  assert.equal(joinSheet(store, 'w_b', 'w_a', 'right'), true);
  assert.deepEqual(store.sheets().map(s => s.id), ['w_a', 'w_b', 'w_x']);
  assert.ok(store.sheet('w_a')!.screen);
  assert.equal(store.sheet('w_b')!.screen, store.sheet('w_a')!.screen);
  assert.equal(store.sheet('w_x')!.screen, null);
  assert.deepEqual(screenOf(store, 'w_a').map(s => s.id), ['w_a', 'w_b']);
  // Nothing moved between them, and each kept its colour.
  assert.deepEqual(groupsOn(store, 'w_a').map(g => g.id), ['g_a1']);
  assert.deepEqual(groupsOn(store, 'w_b').map(g => g.id), ['g_b1']);
  assert.equal(store.sheet('w_b')!.color.nr, 2);
  // A third one, on the left of the first.
  assert.equal(joinSheet(store, 'w_x', 'w_a', 'left'), true);
  assert.deepEqual(screenOf(store, 'w_a').map(s => s.id), ['w_x', 'w_a', 'w_b']);
});

test('two sheets in the same colour that come to share a screen: the one that was dragged takes another colour, with its tasks', () => {
  store.createSheet(sheet('w_a'));
  store.createSheet(sheet('w_b', { pos: 1 }));
  store.createGroup(group('g_b1', { sheetId: 'w_b', pos: 0 }));
  joinSheet(store, 'w_b', 'w_a', 'right');
  assert.equal(store.sheet('w_a')!.color.nr, 1);
  assert.notEqual(store.sheet('w_b')!.color.nr, 1);
  assert.equal(store.group('g_b1')!.color.nr, store.sheet('w_b')!.color.nr);
});

test('a sheet set loose gets a screen of its own again, just past the ones it stood beside; one left alone is loose too', () => {
  store.createSheet(sheet('w_a'));
  store.createSheet(sheet('w_b', { pos: 1, color: { nr: 2, hex: PALETTE[1] } }));
  store.createSheet(sheet('w_c', { pos: 2, color: { nr: 3, hex: PALETTE[2] } }));
  joinSheet(store, 'w_b', 'w_a', 'right');
  joinSheet(store, 'w_c', 'w_b', 'right');
  assert.equal(splitSheet(store, 'w_a'), true);
  assert.deepEqual(store.sheets().map(s => s.id), ['w_b', 'w_c', 'w_a']);
  assert.equal(store.sheet('w_a')!.screen, null);
  assert.deepEqual(screenOf(store, 'w_b').map(s => s.id), ['w_b', 'w_c']);
  assert.equal(splitSheet(store, 'w_c'), true);
  assert.equal(store.sheet('w_b')!.screen, null);
  assert.equal(store.sheet('w_c')!.screen, null);
  assert.equal(splitSheet(store, 'w_c'), false);
});

test('the second window shows the sheets put there; the main window the rest, and all of them while the second window is closed', () => {
  const a = sheet('w_a'), b = sheet('w_b', { win: '2' }), c = sheet('w_c', { pos: 2 });
  const ids = (xs: Sheet[]): string[] => xs.map(x => x.id);
  assert.deepEqual(ids(sheetsFor([a, b, c], 'main', true)), ['w_a', 'w_c']);
  assert.deepEqual(ids(sheetsFor([a, b, c], '2', true)), ['w_b']);
  assert.deepEqual(ids(sheetsFor([a, b, c], 'main', false)), ['w_a', 'w_b', 'w_c'], 'closed: nothing is out of sight');
  assert.equal(toSheet({ ...a, win: '2' })!.win, '2');
  assert.equal(toSheet({ ...a, win: 'iets' })!.win, undefined);
  assert.equal(toSheet(a)!.win, undefined);
});

test('a sheet goes to the other window with the sheets it shares a screen with; back to the main window it loses the mark', () => {
  store.createSheet(sheet('w_a', { screen: 'w_scr' }));
  store.createSheet(sheet('w_b', { screen: 'w_scr', pos: 1 }));
  store.createSheet(sheet('w_c', { pos: 2 }));
  assert.equal(setWin(store, 'w_a', '2'), true);
  assert.deepEqual(store.sheets().map(s => [s.id, s.win ?? null]), [['w_a', '2'], ['w_b', '2'], ['w_c', null]]);
  setWin(store, 'w_b', 'main');
  assert.deepEqual(store.sheets().map(s => [s.id, s.win ?? null]), [['w_a', null], ['w_b', null], ['w_c', null]]);
  assert.equal(setWin(store, 'w_nope', '2'), false);
});

test('the empty sheet in view in the second window is not cleaned up', () => {
  store.createSheet(sheet('w_a', { createdAt: '2026-01-01T00:00:00Z', win: '2' }));
  store.setActiveSheet(null, 'w_a', '2');
  assert.deepEqual(pruneSheets(store, new Date('2026-12-01T00:00:00Z')), []);
  assert.equal(store.activeSheet(null), null, 'the main window has its own sheet in view');
  assert.equal(store.activeSheet(null, '2'), 'w_a');
});

test('a task that comes last gets a place past the highest one, also after tasks before it were closed', () => {
  store.createSheet(sheet('w_1'));
  for (const [id, pos, closed] of [['g_1', 0, true], ['g_2', 1, true], ['g_3', 2, false], ['g_4', 3, false]] as const) store.createGroup(group(id, { sheetId: 'w_1', pos, closed }));
  assert.equal(lastPlace(store, 'w_1'), 4);
  assert.equal(lastPlace(store, 'w_leeg'), 0);
});

test('an empty sheet that shares the screen with the open sheet is on screen too: it is not cleaned up', () => {
  store.createSheet(sheet('w_a', { createdAt: OLD }));
  store.createSheet(sheet('w_b', { createdAt: OLD, pos: 1 }));
  store.createGroup(group('g_a', { sheetId: 'w_a' }));
  assert.ok(joinSheet(store, 'w_b', 'w_a', 'right'));
  store.setActiveSheet(null, 'w_a');
  assert.deepEqual(pruneSheets(store, LATER), []);
  assert.ok(store.sheet('w_b'));
});

test('a sheet that went to the other window is no longer the sheet its old window makes tasks on', () => {
  store.createSheet(sheet('w_s', { createdAt: OLD }));
  store.setActiveSheet(null, 'w_s');
  assert.ok(setWin(store, 'w_s', '2'));
  assert.equal(store.activeSheet(null), null, 'the main window let go of it');
  const made = homeSheet(store, null, 'Nieuwe taak');
  assert.notEqual(made.id, 'w_s');
  assert.equal(made.win, undefined, 'a task made in the main window stays in the main window');
  // Also when the old window still names it (an older window of the extension wrote that).
  store.setActiveSheet(null, 'w_s');
  assert.notEqual(homeSheet(store, null, 'Nog een').id, 'w_s');
  // With the second window closed its sheets stand in the main window: the one in view takes the new task.
  assert.equal(homeSheet(store, null, 'Tweede venster dicht', 'main', false).id, 'w_s');
});

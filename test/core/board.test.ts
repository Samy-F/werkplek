import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Store } from '../../src/core/store';
import { boardLayout, moveSession, saveFront, saveScreenShares, saveWidths, screenShares, splitSession } from '../../src/core/board';
import { groupsOn } from '../../src/core/sheets';
import { applyTitle } from '../../src/core/names';
import { PALETTE } from '../../src/core/model';
import type { Group, Session, Sheet } from '../../src/core/model';

const session = (key: string): Session => ({ key, starter: 'Claude', kind: 'claude', cwd: '/tmp', name: key, agentId: null, stopped: false, autoName: null });
const group = (id: string, extra: Partial<Group> = {}): Group => ({
  id, todoId: null, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, doneMarked: false, tickedOffAt: null,
  closed: false, createdAt: '2026-11-24T10:00:00Z', closedAt: null, sheetId: 'w_1', pos: 0, autoName: null, sessions: [], ...extra,
});
const sheet = (id: string, extra: Partial<Sheet> = {}): Sheet =>
  ({ id, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, pos: 0, createdAt: '2026-11-25T08:00:00Z', screen: null, ...extra });

let dir: string;
let store: Store;
const keys = (id: string): string[] => store.group(id)!.sessions.map(s => s.key);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-board-'));
  store = new Store(dir);
  store.createSheet(sheet('w_1'));
  store.createSheet(sheet('w_2', { color: { nr: 3, hex: PALETTE[2] }, pos: 1 }));
  store.createGroup(group('g_a', { pos: 0, sessions: [session('s_1'), session('s_2'), session('s_3')] }));
  store.createGroup(group('g_b', { pos: 1, todoId: '123', sessions: [session('s_4')] }));
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('a tab dragged within its task only changes the order', () => {
  assert.equal(moveSession(store, 's_1', 'g_a', 3), true);
  assert.deepEqual(keys('g_a'), ['s_2', 's_3', 's_1']);
  assert.equal(moveSession(store, 's_1', 'g_a', 0), true);
  assert.deepEqual(keys('g_a'), ['s_1', 's_2', 's_3']);
  moveSession(store, 's_3', 'g_a', 1);
  assert.deepEqual(keys('g_a'), ['s_1', 's_3', 's_2']);
});

test('a tab dragged onto another task moves the session there, at the place it was dropped', () => {
  assert.equal(moveSession(store, 's_2', 'g_b', 0), true);
  assert.deepEqual(keys('g_a'), ['s_1', 's_3']);
  assert.deepEqual(keys('g_b'), ['s_2', 's_4']);
});

test('a task that gives away its last session closes; its todo is not touched', () => {
  moveSession(store, 's_4', 'g_a', 99);
  assert.deepEqual(keys('g_a'), ['s_1', 's_2', 's_3', 's_4']);
  const b = store.group('g_b')!;
  assert.equal(b.closed, true);
  assert.equal(b.todoId, '123');
});

test('a move to a task that is closed or does not exist changes nothing', () => {
  store.createGroup(group('g_dicht', { closed: true }));
  assert.equal(moveSession(store, 's_1', 'g_dicht', 0), false);
  assert.equal(moveSession(store, 's_1', 'g_nope', 0), false);
  assert.equal(moveSession(store, 's_nope', 'g_b', 0), false);
  assert.deepEqual(keys('g_a'), ['s_1', 's_2', 's_3']);
});

test('a tab dropped between two columns becomes a loose task of its own there, named after the session', () => {
  const id = splitSession(store, 's_2', 'w_1', 'g_b', null)!;
  assert.ok(id && id !== 'g_a' && id !== 'g_b');
  assert.deepEqual(keys('g_a'), ['s_1', 's_3']);
  const made = store.group(id)!;
  assert.deepEqual(made.sessions.map(s => s.key), ['s_2']);
  assert.equal(made.name, 's_2');
  assert.equal(made.todoId, null);
  assert.deepEqual(groupsOn(store, 'w_1').map(g => g.id), ['g_a', id, 'g_b']);
});

test('a tab dropped on another sheet becomes a task there and takes its colour', () => {
  const id = splitSession(store, 's_1', 'w_2', null, null)!;
  const made = store.group(id)!;
  assert.equal(made.sheetId, 'w_2');
  assert.equal(made.color.nr, 3);
});

test('a session that is alone in its task moves its whole task instead of making a new one', () => {
  const id = splitSession(store, 's_4', 'w_2', null, null);
  assert.equal(id, 'g_b');
  assert.equal(store.group('g_b')!.sheetId, 'w_2');
  assert.equal(store.groups().filter(g => !g.closed).length, 2);
});

test('column widths and the tab in front are kept per sheet, and forgotten for tasks that left it', () => {
  saveWidths(store, 'w_1', { g_a: 0.7, g_b: 0.3, g_weg: 0.5 });
  saveFront(store, 'g_a', 's_2');
  saveFront(store, 'g_a', 's_nope');
  assert.deepEqual(boardLayout(store, 'w_1'), { widths: { g_a: 0.7, g_b: 0.3 }, front: { g_a: 's_2' } });
  moveSession(store, 's_2', 'g_b', 0);
  assert.deepEqual(boardLayout(store, 'w_1').front, {}, 'the tab in front left the task');
  store.removeSheet('w_1');
  assert.equal(store.boardLayout('w_1'), null);
});

test('a width is never below 5 % or above the whole sheet', () => {
  saveWidths(store, 'w_1', { g_a: 0.001, g_b: 4 });
  assert.deepEqual(boardLayout(store, 'w_1').widths, { g_a: 0.05, g_b: 1 });
});

test('the shares of sheets that stand side by side on one screen are kept per screen, only sheet ids, held between 0.1 and 0.9', () => {
  assert.equal(screenShares(store, 'w_scr'), null);
  saveScreenShares(store, 'w_scr', { w_1: 0.95, w_2: 0.05, nope: 0.5 });
  assert.deepEqual(screenShares(store, 'w_scr'), { w_1: 0.9, w_2: 0.1 });
  saveScreenShares(store, 'w_scr', { w_1: 0.7, w_2: 0.3 });
  assert.deepEqual(screenShares(store, 'w_scr'), { w_1: 0.7, w_2: 0.3 });
  saveScreenShares(store, '../evil', { w_1: 0.5 });
  assert.equal(screenShares(store, '../evil'), null, 'a screen id is a w_ id, never a path');
});

test('a tab with the name of its starter, dragged to a column of its own: the new task follows the title of the conversation', () => {
  store.updateGroup('g_a', g => { g.sessions[1].name = 'Claude 2'; g.sessions[1].starter = 'Claude'; });
  const id = splitSession(store, 's_2', 'w_2', null, null)!;
  const made = store.group(id)!;
  assert.equal(made.autoName, 'Claude 2');
  const after = store.updateGroup(id, g => { applyTitle(g, 's_2', 'Factuur repareren'); });
  assert.deepEqual([after.name, after.sessions[0].name], ['Factuur repareren', 'Factuur repareren']);
});

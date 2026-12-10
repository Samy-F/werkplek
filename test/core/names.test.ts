import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTitle, isDefaultSessionName, shownSessionName } from '../../src/core/names';
import { PALETTE } from '../../src/core/model';
import type { Group, Session } from '../../src/core/model';

const session = (key: string, extra: Partial<Session> = {}): Session =>
  ({ key, starter: 'Claude 2', kind: 'claude', cwd: '/tmp', name: 'Claude 2', agentId: null, stopped: false, autoName: null, ...extra });
const group = (extra: Partial<Group> = {}): Group => ({
  id: 'g_1', todoId: null, name: 'Sessie 1', color: { nr: 1, hex: PALETTE[0] }, folder: null, doneMarked: false, tickedOffAt: null,
  closed: false, createdAt: '2026-11-25T10:00:00Z', closedAt: null, sheetId: null, pos: 0, autoName: null, sessions: [session('s_1')], ...extra,
});

test('a session that still carries the name of its starter has no name of its own', () => {
  assert.equal(isDefaultSessionName(session('s')), true);
  assert.equal(isDefaultSessionName(session('s', { name: 'Claude 2 3' })), true);
  assert.equal(isDefaultSessionName(session('s', { name: 'achterkant' })), false);
  assert.equal(isDefaultSessionName(session('s', { starter: 'C++ (x)', name: 'C++ (x) 2' })), true);
  assert.equal(shownSessionName(session('s')), 'Nieuwe sessie');
  assert.equal(shownSessionName(session('s', { name: 'achterkant' })), 'achterkant');
});

test('a session without a name of its own takes the title of its conversation, and keeps following it', () => {
  const g = group({ todoId: 't1', name: 'Flyer IJssalon afronden' });
  assert.equal(applyTitle(g, 's_1', 'Flyer achterkant rustiger'), true);
  assert.deepEqual([g.sessions[0].name, g.sessions[0].autoName], ['Flyer achterkant rustiger', 'Flyer achterkant rustiger']);
  assert.equal(applyTitle(g, 's_1', 'Flyer achterkant rustiger'), false, 'the same title changes nothing');
  assert.equal(applyTitle(g, 's_1', 'flyer-achterkant'), true);
  assert.equal(g.sessions[0].name, 'flyer-achterkant');
  assert.equal(g.name, 'Flyer IJssalon afronden', 'a task of Todoist keeps its own name');
});

test('a name the owner gave in the Werkplek is never replaced', () => {
  const g = group({ sessions: [session('s_1', { name: 'achterkant' })], name: 'Mijn eigen naam' });
  assert.equal(applyTitle(g, 's_1', 'Iets van Claude'), false);
  assert.deepEqual([g.sessions[0].name, g.name], ['achterkant', 'Mijn eigen naam']);
});

test('a loose session: the task takes the title too, through its first session only', () => {
  const g = group({ sessions: [session('s_1'), session('s_2', { name: 'Claude 2 2' })] });
  assert.equal(applyTitle(g, 's_2', 'Tweede gesprek'), true);
  assert.deepEqual([g.name, g.sessions[1].name], ['Sessie 1', 'Tweede gesprek']);
  assert.equal(applyTitle(g, 's_1', 'Stempelkaart Bakkerij Zon redesign'), true);
  assert.deepEqual([g.name, g.autoName], ['Stempelkaart Bakkerij Zon redesign', 'Stempelkaart Bakkerij Zon redesign']);
  assert.equal(applyTitle(g, 's_1', 'zon-kaart'), true);
  assert.equal(g.name, 'zon-kaart', 'it follows a later /rename');
  g.name = 'Door mij hernoemd';
  assert.equal(applyTitle(g, 's_1', 'Weer iets anders'), true);
  assert.deepEqual([g.name, g.sessions[0].name], ['Door mij hernoemd', 'Weer iets anders']);
});

test('an empty title or an unknown session changes nothing', () => {
  const g = group();
  assert.equal(applyTitle(g, 's_1', '   '), false);
  assert.equal(applyTitle(g, 's_weg', 'Titel'), false);
  assert.equal(g.sessions[0].name, 'Claude 2');
});

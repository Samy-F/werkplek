import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOthers, shortFolder } from '../../src/core/search';
import { PALETTE } from '../../src/core/model';
import type { Group, Session, Sheet } from '../../src/core/model';

const session = (key: string, extra: Partial<Session> = {}): Session =>
  ({ key, starter: 'Claude', kind: 'claude', cwd: '/Users/x/code', name: key, agentId: null, stopped: false, autoName: null, ...extra });
const group = (id: string, extra: Partial<Group> = {}): Group => ({
  id, todoId: null, name: id, color: { nr: 2, hex: PALETTE[1] }, folder: null, doneMarked: false, tickedOffAt: null,
  closed: false, createdAt: '2026-11-24T10:00:00Z', closedAt: null, sheetId: null, pos: 0, autoName: null, sessions: [], ...extra,
});
const sheet = (id: string, name: string): Sheet => ({ id, name, color: { nr: 3, hex: PALETTE[2] }, folder: null, pos: 0, createdAt: '2026-11-24T09:00:00Z', screen: null });

test('the search finds open tasks of other windows and closed tasks with sessions, newest closed first; the board\'s own and empty tasks are left out', () => {
  const sheets = [sheet('w_hier', 'Hier'), sheet('w_daar', 'Daar')];
  const groups = [
    group('g_hier', { sheetId: 'w_hier', sessions: [session('s1')] }),
    group('g_daar', { sheetId: 'w_daar', sessions: [session('s2', { name: 'Flyer Noord', cwd: '/Users/x/Desktop/Zakelijk' })] }),
    group('g_oud', { closed: true, closedAt: '2026-11-20T10:00:00Z', sessions: [session('s3')] }),
    group('g_nieuw', { closed: true, closedAt: '2026-12-01T10:00:00Z', sheetId: 'w_hier', sessions: [session('s4', { name: 'Claude 2', starter: 'Claude 2' })] }),
    group('g_leeg', { closed: true, closedAt: '2026-12-02T10:00:00Z', sessions: [] }),
  ];
  const out = buildOthers({ sheets, groups, shown: new Set(['w_hier']), tasks: null, home: '/Users/x' });
  assert.deepEqual(out.elsewhere.map(t => [t.id, t.sheet, t.closedAt]), [['g_daar', 'Daar', null]]);
  assert.deepEqual(out.elsewhere[0].sessions, [{ key: 's2', name: 'Flyer Noord', kind: 'claude', starter: 'Claude', folder: '~/Desktop/Zakelijk' }]);
  assert.deepEqual(out.closed.map(t => [t.id, t.sheet, t.closedAt]), [['g_nieuw', 'Hier', '2026-12-01T10:00:00Z'], ['g_oud', null, '2026-11-20T10:00:00Z']]);
  assert.equal(out.closed[0].sessions[0].name, 'Nieuwe sessie', 'a session without a name of its own does not show its starter');
});

test('a closed task takes the current Todoist title, and the list of closed tasks has a limit', () => {
  const groups = Array.from({ length: 5 }, (_, i) => group(`g_${i}`, { closed: true, closedAt: `2026-12-0${i + 1}T10:00:00Z`, todoId: i === 4 ? 't1' : null, sessions: [session(`s${i}`)] }));
  const out = buildOthers({ sheets: [], groups, shown: new Set(), tasks: [{ id: 't1', title: 'Todo uit Todoist' }], limit: 3 });
  assert.deepEqual(out.closed.map(t => t.title), ['Todo uit Todoist', 'g_3', 'g_2']);
});

test('a folder under home shows as ~', () => {
  assert.equal(shortFolder('/Users/x/Desktop/Project', '/Users/x'), '~/Desktop/Project');
  assert.equal(shortFolder('/Users/xy/a', '/Users/x'), '/Users/xy/a');
  assert.equal(shortFolder('', '/Users/x'), '');
});

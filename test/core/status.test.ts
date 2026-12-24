import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTodoist, buildOverview, groupStatus, nextColor, sessionStatus } from '../../src/core/status';
import { DONE_GREEN, PALETTE } from '../../src/core/model';
import type { Group, Report, Session, Sheet } from '../../src/core/model';

const session = (key: string, extra: Partial<Session> = {}): Session =>
  ({ key, starter: 'Claude', kind: 'claude', cwd: '/tmp', name: key, agentId: null, stopped: false, autoName: null, ...extra });
const group = (id: string, extra: Partial<Group> = {}): Group => ({
  id, todoId: null, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, doneMarked: false, tickedOffAt: null,
  closed: false, createdAt: '2026-11-24T10:00:00Z', closedAt: null, sheetId: null, pos: 0, autoName: null, sessions: [], ...extra,
});
const report = (key: string, status: 'running' | 'waiting', since = '2026-11-24T10:00:00Z'): Report => ({ key, status, since, agentId: null, used: true, fromFile: false });
const reports = (...r: Report[]): Map<string, Report> => new Map(r.map(x => [x.key, x]));

test('a session whose tmux session is gone is stopped, whatever its last report said', () => {
  assert.equal(sessionStatus(session('s'), report('s', 'running'), false), 'stopped');
});
test('a shell has no status', () => {
  assert.equal(sessionStatus(session('s', { kind: 'shell' }), undefined, true), 'none');
});
test('an agent follows its report, and waits when it has none yet', () => {
  assert.equal(sessionStatus(session('s'), report('s', 'running'), true), 'running');
  assert.equal(sessionStatus(session('s'), undefined, true), 'waiting');
});

test('a group runs when one of its sessions runs', () => {
  assert.equal(groupStatus(group('g', { sessions: [session('a'), session('b')] }), ['waiting', 'running']), 'running');
});
test('a group with an agent that does not run waits on the owner', () => {
  assert.equal(groupStatus(group('g', { sessions: [session('a')] }), ['waiting']), 'waiting');
});
test('a group whose tmux sessions are all gone shows as waiting', () => {
  assert.equal(groupStatus(group('g', { sessions: [session('a'), session('b')] }), ['stopped', 'stopped']), 'waiting');
});
test('a group with only shells is idle', () => {
  assert.equal(groupStatus(group('g', { sessions: [session('a', { kind: 'shell' })] }), ['none']), 'idle');
});
test('done wins: marked done or ticked off, even while a session runs', () => {
  assert.equal(groupStatus(group('g', { doneMarked: true, sessions: [session('a')] }), ['running']), 'done');
  assert.equal(groupStatus(group('g', { tickedOffAt: '2026-11-24T11:00:00Z', sessions: [session('a')] }), ['running']), 'done');
});

const sheet = (id: string, extra: Partial<Sheet> = {}): Sheet =>
  ({ id, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, pos: 0, createdAt: '2026-11-25T08:00:00Z', screen: null, ...extra });

const v8 = () => {
  const sheets = [
    sheet('w_kaart', { name: 'Stempelkaart', pos: 0 }),
    sheet('w_leads', { name: 'Leads', color: { nr: 3, hex: PALETTE[2] }, pos: 1 }),
    sheet('w_leeg', { name: 'Leeg blad', color: { nr: 4, hex: PALETTE[3] }, pos: 2 }),
  ];
  const groups = [
    group('g_zon', { sheetId: 'w_kaart', pos: 1, todoId: 't2', name: 'Stempelkaart Zon', createdAt: '2026-11-24T09:10:00Z', sessions: [session('s3', { name: 'Claude 2' })] }),
    group('g_preview', { sheetId: 'w_kaart', pos: 0, todoId: 't1', name: 'Preview samenvoegen', createdAt: '2026-11-24T09:30:00Z', sessions: [session('s1', { name: 'flyer v9' }), session('s2', { name: 'QR-check', kind: 'codex', starter: 'Codex' })] }),
    group('g_klaar', { sheetId: 'w_kaart', pos: 2, name: 'Kaartontwerp groter', doneMarked: true, sessions: [session('s6')] }),
    group('g_funnel', { sheetId: 'w_leads', pos: 0, name: 'Social leads-funnel', color: { nr: 3, hex: PALETTE[2] }, sessions: [session('s4', { kind: 'codex' })] }),
    group('g_dicht', { sheetId: 'w_leads', pos: 1, name: 'Gesloten groep', closed: true, sessions: [session('s7')] }),
    group('g_wees', { sheetId: 'w_bestaat_niet', name: 'Zonder blad', sessions: [session('s8')] }),
  ];
  const tasks = [
    { id: 't2', title: 'Stempelkaart Bakkerij Zon' }, { id: 't1', title: 'Preview samenvoegen' },
    { id: 't3', title: 'Onderzoeksvoorstel nakijken' }, { id: 't4', title: 'Offerte Pizzeria Roma sturen' },
  ];
  const r = reports(report('s1', 'running'), report('s2', 'waiting'), report('s3', 'waiting'), report('s4', 'running'), report('s6', 'waiting'));
  return { sheets, groups, tasks, reports: r, alive: new Set(['s1', 's2', 's3', 's4', 's6']) };
};

test('the overview lists every sheet in its order, with its tasks in their own order (not by status)', () => {
  const o = buildOverview(v8());
  assert.deepEqual(o.sheets.map(s => [s.id, s.name]), [['w_kaart', 'Stempelkaart'], ['w_leads', 'Leads'], ['w_leeg', 'Leeg blad']]);
  assert.deepEqual(o.sheets[0].rows.map(r => [r.id, r.status]), [['g_preview', 'running'], ['g_zon', 'waiting'], ['g_klaar', 'done']]);
  assert.deepEqual(o.sheets[1].rows.map(r => r.id), ['g_funnel']);
  assert.deepEqual(o.sheets[2].rows, []);
});

test('a status change moves nothing: the same tasks stay in the same order', () => {
  const input = v8();
  const before = buildOverview(input).sheets[0].rows.map(r => r.id);
  input.reports = reports(report('s1', 'waiting'), report('s2', 'waiting'), report('s3', 'running'), report('s6', 'waiting'));
  assert.deepEqual(buildOverview(input).sheets[0].rows.map(r => r.id), before);
});

test('a sheet says whether something on it waits on the owner', () => {
  const o = buildOverview(v8());
  assert.deepEqual(o.sheets.map(s => s.waiting), [true, false, false]);
});

test('tasks carry the colour of their sheet; a done task is green', () => {
  const o = buildOverview(v8());
  assert.equal(o.sheets[0].colorHex, PALETTE[0]);
  assert.deepEqual(o.sheets[0].rows.map(r => r.colorHex), [PALETTE[0], PALETTE[0], DONE_GREEN]);
  assert.equal(o.sheets[1].rows[0].colorHex, PALETTE[2]);
});

test('a row lists its sessions with their status and starter, and shows the current Todoist title', () => {
  const row = buildOverview(v8()).sheets[0].rows[0];
  assert.deepEqual(row.sessions, [
    { key: 's1', name: 'flyer v9', starter: 'Claude', kind: 'claude', status: 'running', folder: '/tmp' },
    { key: 's2', name: 'QR-check', starter: 'Codex', kind: 'codex', status: 'waiting', folder: '/tmp' },
  ]);
  assert.equal(buildOverview(v8()).sheets[0].rows[1].title, 'Stempelkaart Bakkerij Zon');
});

test('nog niet begonnen: today\'s tasks without an open group, in Todoist order', () => {
  assert.deepEqual(buildOverview(v8()).fresh.map(r => [r.type, r.id, r.title, r.status]), [
    ['task', 't3', 'Onderzoeksvoorstel nakijken', 'new'], ['task', 't4', 'Offerte Pizzeria Roma sturen', 'new'],
  ]);
});

test('a closed group and a group whose sheet is gone never appear; a closed group\'s task counts as not started', () => {
  const input = v8();
  input.groups.push(group('g_oud', { sheetId: 'w_kaart', todoId: 't3', closed: true }));
  const o = buildOverview(input);
  assert.ok(!o.sheets.flatMap(s => s.rows).some(r => ['g_dicht', 'g_wees', 'g_oud'].includes(r.id)));
  assert.ok(o.fresh.some(r => r.id === 't3'));
});

test('Todoist unreachable: the sheets stay, nothing is listed as not started', () => {
  const o = buildOverview({ ...v8(), tasks: null });
  assert.equal(o.sheets[0].rows.length, 3);
  assert.equal(o.sheets[0].rows[1].title, 'Stempelkaart Zon');
  assert.deepEqual(o.fresh, []);
});

test('nextColor takes the least used colour among open groups', () => {
  assert.deepEqual(nextColor([]), { nr: 1, hex: PALETTE[0] });
  const used = [group('a'), group('b', { color: { nr: 2, hex: PALETTE[1] } }), group('c', { color: { nr: 3, hex: PALETTE[2] }, closed: true })];
  assert.deepEqual(nextColor(used), { nr: 3, hex: PALETTE[2] });
});

test('a task seen ticked off marks its group, once', () => {
  const g = group('g', { todoId: 't1' });
  assert.deepEqual(applyTodoist(g, [], new Set(['t1']), '2026-11-24T12:00:00Z'), { tickedOffAt: '2026-11-24T12:00:00Z' });
  assert.equal(applyTodoist({ ...g, tickedOffAt: '2026-11-24T12:00:00Z' }, [], new Set(['t1']), '2026-11-24T13:00:00Z'), null);
});
test('a ticked-off group stays done the next day, when Todoist no longer lists the task', () => {
  const g = group('g', { todoId: 't1', tickedOffAt: '2026-11-23T12:00:00Z' });
  assert.equal(applyTodoist(g, [], new Set(), '2026-11-24T09:00:00Z'), null);
});
test('a recurring task that returns is no longer done', () => {
  const g = group('g', { todoId: 't1', name: 'Rittenregistratie', tickedOffAt: '2026-11-23T12:00:00Z' });
  assert.deepEqual(applyTodoist(g, [{ id: 't1', title: 'Rittenregistratie' }], new Set(), '2026-11-24T09:00:00Z'), { tickedOffAt: null });
});
test('a renamed task renames its group', () => {
  const g = group('g', { todoId: 't1', name: 'Oud' });
  assert.deepEqual(applyTodoist(g, [{ id: 't1', title: 'Nieuw' }], new Set(), 'x'), { name: 'Nieuw' });
});
test('a loose group is never touched by Todoist', () => {
  assert.equal(applyTodoist(group('g'), [{ id: 't1', title: 'x' }], new Set(['t1']), 'x'), null);
});

test('the todo tab: today\'s whole list in Todoist order, each todo with the task that works on it (its status and colour) or as not begun', () => {
  const input = v8();
  const o = buildOverview(input);
  assert.deepEqual(o.todos.map(t => t.id), (input.tasks ?? []).map(t => t.id));
  const begun = o.todos.filter(t => t.groupId);
  assert.ok(begun.length > 0);
  for (const t of begun) {
    const row = o.sheets.flatMap(s => s.rows).find(r => r.id === t.groupId);
    assert.ok(row, 'its task is on a sheet');
    assert.deepEqual([t.status, t.colorHex, t.title], [row.status, row.colorHex, row.title]);
  }
  assert.deepEqual(o.todos.filter(t => !t.groupId).map(t => [t.id, t.status, t.colorHex]), [['t3', 'new', null], ['t4', 'new', null]]);
  assert.deepEqual(buildOverview({ ...v8(), tasks: null }).todos, []);
});

test('a living agent whose place is held by its sleeper sleeps; a shell or a gone session does not', () => {
  assert.equal(sessionStatus(session('s'), report('s', 'waiting'), true, true), 'sleeping');
  assert.equal(sessionStatus(session('s', { kind: 'shell' }), undefined, true, true), 'none');
  assert.equal(sessionStatus(session('s'), report('s', 'waiting'), false, true), 'stopped');
});
test('a task whose agents all sleep still waits on the owner', () => {
  assert.equal(groupStatus(group('g', { sessions: [session('a'), session('b')] }), ['sleeping', 'sleeping']), 'waiting');
});
test('the overview shows a sleeping session as sleeping', () => {
  const sheet: Sheet = { id: 'w_1', name: 'W', color: { nr: 1, hex: PALETTE[0] }, folder: null, pos: 0, createdAt: '', screen: null };
  const o = buildOverview({ sheets: [sheet], groups: [group('g_1', { sheetId: 'w_1', sessions: [session('s_a'), session('s_b')] })], reports: reports(report('s_a', 'waiting'), report('s_b', 'waiting')), alive: new Set(['s_a', 's_b']), tasks: [], asleep: new Set(['s_b']) });
  assert.deepEqual(o.sheets[0].rows[0].sessions.map(s => s.status), ['waiting', 'sleeping']);
});

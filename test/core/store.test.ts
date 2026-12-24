import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { Store, newId } from '../../src/core/store';
import type { Group, Session, Sheet } from '../../src/core/model';

let dir: string;
let store: Store;

export function session(key: string, extra: Partial<Session> = {}): Session {
  return { key, starter: 'Claude', kind: 'claude', cwd: '/tmp', name: key, agentId: null, stopped: false, autoName: null, ...extra };
}
export function group(id: string, extra: Partial<Group> = {}): Group {
  return {
    id, todoId: null, name: 'Flyer IJssalon afronden', color: { nr: 1, hex: '#8f84d8' }, folder: null,
    doneMarked: false, tickedOffAt: null, closed: false, createdAt: '2026-11-24T10:00:00Z', closedAt: null,
    sheetId: null, pos: 0, autoName: null, sessions: [], ...extra,
  };
}

export function sheet(id: string, extra: Partial<Sheet> = {}): Sheet {
  return { id, name: 'Stempelkaart', color: { nr: 1, hex: '#8f84d8' }, folder: null, pos: 0, createdAt: '2026-11-25T08:00:00Z', screen: null, ...extra };
}

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-store-')); store = new Store(dir); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('a group survives a round trip', () => {
  const g = group('g_1', { todoId: '123', sessions: [session('s_1')] });
  store.createGroup(g);
  assert.deepEqual(store.group('g_1'), g);
});

test('a corrupt group file is skipped, the others load', () => {
  store.createGroup(group('g_1'));
  fs.writeFileSync(path.join(dir, 'groups', 'g_bad.json'), '{"id": "g_ba');
  assert.deepEqual(store.groups().map(x => x.id), ['g_1']);
});

test('a group file from an older version gets defaults', () => {
  fs.writeFileSync(path.join(dir, 'groups', 'g_old.json'), JSON.stringify({ id: 'g_old', name: 'Oud' }));
  const old = store.group('g_old')!;
  assert.equal(old.closed, false);
  assert.deepEqual(old.sessions, []);
  assert.equal(old.tickedOffAt, null);
  assert.equal(old.todoId, null);
  assert.equal(typeof old.color.hex, 'string');
});

test('a group file whose content is not a group is skipped', () => {
  fs.writeFileSync(path.join(dir, 'groups', 'g_x.json'), '[1,2,3]');
  fs.writeFileSync(path.join(dir, 'groups', 'g_y.json'), '{"name":"zonder id"}');
  assert.deepEqual(store.groups(), []);
});

test('updateGroup changes only what the change touches', () => {
  store.createGroup(group('g_1'));
  const after = store.updateGroup('g_1', g => { g.doneMarked = true; });
  assert.equal(after.doneMarked, true);
  assert.equal(store.group('g_1')!.name, 'Flyer IJssalon afronden');
});

test('four processes updating the same group lose nothing', async () => {
  store.createGroup(group('g_1'));
  const storeModule = require.resolve('../../src/core/store');
  const script = `
    const { Store } = require(${JSON.stringify(storeModule)});
    const s = new Store(${JSON.stringify(dir)});
    for (let i = 0; i < 25; i++) s.updateGroup('g_1', g => { g.sessions.push({ key: 's_' + process.argv[1] + '_' + i, starter: 'Claude', kind: 'claude', cwd: '/tmp', name: 'x', agentId: null, stopped: false, autoName: null }); });
  `;
  await Promise.all([0, 1, 2, 3].map(n => new Promise<void>((resolve, reject) =>
    execFile(process.execPath, ['-e', script, String(n)], err => err ? reject(err) : resolve()))));
  assert.equal(store.group('g_1')!.sessions.length, 100);
});

test('a stale lock does not block an update forever', () => {
  store.createGroup(group('g_1'));
  const lock = path.join(dir, 'groups', '.g_1.lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(store.updateGroup('g_1', g => { g.doneMarked = true; }).doneMarked, true);
});

test('a half-written report is ignored', () => {
  fs.mkdirSync(path.join(dir, 'status'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'status', 's_1.json'), '{"key":"s_1","stat');
  assert.equal(store.reports().size, 0);
});

test('a report written by the hook script is read', () => {
  fs.mkdirSync(path.join(dir, 'status'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'status', 's_1.json'), '{"key":"s_1","status":"running","since":"2026-11-24T18:25:44Z","agentId":null}\n');
  assert.deepEqual(store.reports().get('s_1'), { key: 's_1', status: 'running', since: '2026-11-24T18:25:44Z', agentId: null, used: false, fromFile: false });
  store.clearReport('s_1');
  assert.equal(store.reports().size, 0);
});

test('a request is taken once, by the window of its folder', () => {
  store.postRequest('/p', { groupId: 'g_1' });
  assert.equal(store.takeRequest('/andere'), null);
  assert.deepEqual(store.takeRequest('/p'), { groupId: 'g_1' });
  assert.equal(store.takeRequest('/p'), null);
  store.postRequest('/p', { groupId: '../weg' });
  assert.equal(store.takeRequest('/p'), null);
});

test('watch fires after a report file changes', async () => {
  let fired = 0;
  const w = store.watch(() => { fired++; });
  try {
    await new Promise(r => setTimeout(r, 100));
    fs.writeFileSync(path.join(dir, 'status', 's_1.json'), '{"key":"s_1","status":"waiting","since":"x","agentId":null}');
    const t0 = Date.now();
    while (!fired && Date.now() - t0 < 1000) await new Promise(r => setTimeout(r, 20));
    assert.ok(fired >= 1, 'onChange was not called within 1 s');
  } finally { w.dispose(); }
});

test('newId gives the prefix and never the same id twice', () => {
  const ids = new Set([...Array(200)].map(() => newId('g')));
  assert.equal(ids.size, 200);
  assert.match([...ids][0], /^g_[a-z0-9]{8}$/);
});

test('an id that is not a group id never reaches the disk', () => {
  store.createGroup(group('g_1'));
  fs.writeFileSync(path.join(dir, 'buiten.json'), JSON.stringify({ id: 'x', name: 'buiten de map' }));
  assert.equal(store.group('../buiten'), null);
  assert.equal(store.group('g_1/../g_1'), null);
  assert.equal(store.group(''), null);
  assert.ok(store.group('g_1'));
});

test('a group file whose id is not its file name is skipped', () => {
  fs.writeFileSync(path.join(dir, 'groups', 'g_a.json'), JSON.stringify({ id: 'g_b', name: 'verkeerd' }));
  assert.deepEqual(store.groups(), []);
});

test('a sheet survives a round trip, and sheets come in their order', () => {
  store.createSheet(sheet('w_b', { name: 'Leads', pos: 1 }));
  store.createSheet(sheet('w_a', { name: 'School', pos: 2 }));
  store.createSheet(sheet('w_c', { name: 'Stempelkaart', pos: 0, folder: '/p' }));
  assert.deepEqual(store.sheet('w_c'), sheet('w_c', { name: 'Stempelkaart', pos: 0, folder: '/p' }));
  assert.deepEqual(store.sheets().map(s => s.name), ['Stempelkaart', 'Leads', 'School']);
});

test('a sheet can be renamed and removed; a corrupt or foreign sheet file is skipped', () => {
  store.createSheet(sheet('w_1'));
  store.updateSheet('w_1', s => { s.name = 'Kaarten'; });
  assert.equal(store.sheet('w_1')!.name, 'Kaarten');
  fs.writeFileSync(path.join(dir, 'sheets', 'w_kapot.json'), '{"id":"w_kap');
  fs.writeFileSync(path.join(dir, 'sheets', 'w_anders.json'), JSON.stringify(sheet('w_echt')));
  assert.deepEqual(store.sheets().map(s => s.id), ['w_1']);
  store.removeSheet('w_1');
  assert.equal(store.sheet('w_1'), null);
  assert.equal(store.sheet('../groups/g_1'), null);
});

test('a group keeps its sheet and its place; an older group file has neither', () => {
  store.createGroup(group('g_1', { sheetId: 'w_1', pos: 3 }));
  assert.deepEqual([store.group('g_1')!.sheetId, store.group('g_1')!.pos], ['w_1', 3]);
  fs.writeFileSync(path.join(dir, 'groups', 'g_oud.json'), JSON.stringify({ id: 'g_oud', name: 'Oud' }));
  assert.deepEqual([store.group('g_oud')!.sheetId, store.group('g_oud')!.pos], [null, 0]);
});

test('each sheet has its own layout, and each window remembers its open sheet', () => {
  assert.equal(store.sheetLayout('w_1'), null);
  store.saveSheetLayout('w_1', { grid: { groups: [{}, {}] }, panes: [{ column: 1, sessions: ['s_1'], active: 's_1' }] });
  store.saveSheetLayout('w_2', { grid: null, panes: [{ column: 1, sessions: ['s_9'], active: null }] });
  assert.deepEqual(store.sheetLayout('w_1')!.panes, [{ column: 1, sessions: ['s_1'], active: 's_1' }]);
  assert.deepEqual(store.sheetLayout('w_2')!.panes[0].sessions, ['s_9']);
  assert.equal(store.activeSheet('/p'), null);
  store.setActiveSheet('/p', 'w_1');
  store.setActiveSheet(null, 'w_2');
  assert.deepEqual([store.activeSheet('/p'), store.activeSheet(null), store.activeSheet('/q')], ['w_1', 'w_2', null]);
  store.setActiveSheet('/p', null);
  assert.equal(store.activeSheet('/p'), null);
});

test('a request can also ask a window to bring its view in line, after a task was moved from another window', () => {
  store.postRequest('/p', { sync: true });
  assert.deepEqual(store.takeRequest('/p'), { sync: true });
  assert.equal(store.takeRequest('/p'), null);
});

test('a request names a group or a sheet', () => {
  store.postRequest('/p', { sheetId: 'w_1' });
  assert.deepEqual(store.takeRequest('/p'), { sheetId: 'w_1' });
  store.postRequest('/p', { groupId: 'g_1' });
  assert.deepEqual(store.takeRequest('/p'), { groupId: 'g_1' });
  assert.equal(store.takeRequest('/p'), null);
});

test('watch fires after a sheet changes', async () => {
  let fired = 0;
  const w = store.watch(() => { fired++; });
  try {
    await new Promise(r => setTimeout(r, 100));       // the watcher needs a moment before it sees changes
    store.createSheet(sheet('w_1'));
    const t0 = Date.now();
    while (!fired && Date.now() - t0 < 1000) await new Promise(r => setTimeout(r, 20));
    assert.ok(fired >= 1, 'onChange was not called within 1 s');
  } finally { w.dispose(); }
});

test('a request is written where an older version of the extension does not look', () => {
  store.postRequest('/p', { groupId: 'g_1' });
  const names = fs.readdirSync(path.join(dir, 'requests'));
  assert.equal(names.length, 1);
  assert.match(names[0], /^v2-[0-9a-f]{16}\.json$/);
});

test('a werkblad keeps its account; each project has its own default account', () => {
  store.createSheet(sheet('w_acc', { account: 'Claude' }));
  assert.equal(store.sheet('w_acc')?.account, 'Claude');
  store.updateSheet('w_acc', s => { delete s.account; });
  assert.equal(store.sheet('w_acc')?.account, undefined);
  assert.equal(store.projectAccount('/p/project'), null);
  store.setProjectAccount('/p/project', 'Claude');
  store.setProjectAccount(null, 'Claude 2');
  assert.equal(store.projectAccount('/p/project'), 'Claude');
  assert.equal(store.projectAccount('/p/ander'), null);
  assert.equal(store.projectAccount(null), 'Claude 2');
  store.setProjectAccount('/p/project', null);
  assert.equal(store.projectAccount('/p/project'), null);
});

test('a session sleeps while its marker is there; the marker holds the command that wakes it', () => {
  assert.equal(store.asleep().size, 0);
  assert.equal(store.markAsleep('s_1', "claude --resume abc 'x'", true), true);
  assert.deepEqual([...store.asleep()], ['s_1']);
  assert.equal(fs.readFileSync(store.sleepFile('s_1')!, 'utf8'), "claude --resume abc 'x'");
  store.clearAsleep('s_1');
  assert.equal(store.asleep().size, 0);
});

test('a session is put to sleep once: a second window that tries as well is told no', () => {
  assert.equal(store.markAsleep('s_1', 'a', true), true);
  assert.equal(store.markAsleep('s_1', 'b', true), false);
  assert.equal(fs.readFileSync(store.sleepFile('s_1')!, 'utf8'), 'a');
  assert.equal(store.markAsleep('s_1', 'c', false), true, 'starting asleep may overwrite');
});

test('a key that is no plain name never becomes a file', () => {
  assert.equal(store.markAsleep('../s_1', 'x', true), false);
  assert.equal(store.sleepFile('a/b'), null);
  store.markTyped('../x');
  assert.equal(store.typedAt('../x'), null);
  assert.equal(store.wokeAt('../x'), null);
});

test('typing and waking up are kept as moments, in every window alike', () => {
  assert.equal(store.typedAt('s_1'), null);
  const before = Date.now() - 1000;
  store.markTyped('s_1');
  assert.ok((store.typedAt('s_1') ?? 0) >= before);
  assert.equal(store.wokeAt('s_1'), null);
  fs.writeFileSync(path.join(dir, 'status', 's_1.woke'), '');
  assert.ok((store.wokeAt('s_1') ?? 0) >= before);
});

test('clearing a report also forgets that it slept', () => {
  store.markAsleep('s_1', 'x', true);
  fs.writeFileSync(path.join(dir, 'status', 's_1.woke'), '');
  store.clearReport('s_1');
  assert.equal(store.asleep().size, 0);
  assert.equal(store.wokeAt('s_1'), null);
});

test('a project keeps its account and its reserves apart: setting one leaves the other', () => {
  store.setProjectBackups('/p/werk', ['Werk', 'Claude 3']);
  store.setProjectAccount('/p/werk', 'Claude 2');
  assert.deepEqual(store.projectBackups('/p/werk'), ['Werk', 'Claude 3']);
  assert.equal(store.projectAccount('/p/werk'), 'Claude 2');
  store.setProjectBackups('/p/werk', []);
  assert.deepEqual(store.projectBackups('/p/werk'), []);
  assert.equal(store.projectAccount('/p/werk'), 'Claude 2');
  assert.deepEqual(store.projectBackups('/p/ander'), []);
});

test('an older file with one reserve still counts', () => {
  fs.mkdirSync(path.join(dir, 'layout'), { recursive: true });
  store.setProjectAccount('/p/oud', null);
  const file = fs.readdirSync(path.join(dir, 'layout')).map(f => path.join(dir, 'layout', f)).find(f => JSON.parse(fs.readFileSync(f, 'utf8')).folder === '/p/oud')!;
  fs.writeFileSync(file, JSON.stringify({ folder: '/p/oud', account: null, backup: 'Werk' }));
  assert.deepEqual(store.projectBackups('/p/oud'), ['Werk']);
});

test('an account that is out stays out until its reset time, then is free again', () => {
  const now = Date.now();
  store.markAccountOut('Claude 2', now + 60_000);
  store.markAccountOut('Werk', now + 120_000);
  assert.deepEqual(store.accountsOut(now), { 'Claude 2': now + 60_000, Werk: now + 120_000 });
  assert.deepEqual(store.accountsOut(now + 90_000), { Werk: now + 120_000 });
});

test('a limit mark is taken on by one window only, and goes when the switch is done', () => {
  fs.mkdirSync(path.join(dir, 'status'), { recursive: true });
  assert.equal(store.anyLimit(), false);
  fs.writeFileSync(path.join(dir, 'status', 's_a.limit'), 'x');
  assert.equal(store.anyLimit(), true);
  assert.equal(store.limitMarked('s_a'), true);
  assert.equal(store.claimLimit('s_a'), true);
  assert.equal(store.claimLimit('s_a'), false, 'a second window leaves it');
  store.releaseLimit('s_a');
  assert.equal(store.limitMarked('s_a'), false);
  assert.equal(store.claimLimit('s_a'), true, 'free again');
});

test('a limit mark has a time; marks nobody took up go after a day; a chat that waits for an account is known to every window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-marks-'));
  try {
    const store = new Store(dir);
    assert.equal(store.limitMarkedAt('s_a'), null);
    const mark = path.join(dir, 'status', 's_a.limit');
    fs.writeFileSync(mark, '');
    const at = store.limitMarkedAt('s_a');
    assert.ok(at !== null && Math.abs(at - Date.now()) < 5000);
    store.dropOldLimitMarks();
    assert.ok(fs.existsSync(mark), 'a fresh mark stays');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    fs.utimesSync(mark, old, old);
    store.dropOldLimitMarks();
    assert.ok(!fs.existsSync(mark), 'a mark of two days ago goes');
    store.setWaitingForAccount('s_b', true);
    assert.deepEqual([...new Store(dir).waitingForAccount()], ['s_b'], 'another window reads it from disk');
    store.setWaitingForAccount('s_b', false);
    assert.equal(store.waitingForAccount().size, 0);
    store.setWaitingForAccount('s_c', true);
    store.clearReport('s_c');
    assert.equal(store.waitingForAccount().size, 0, 'a session that is closed takes its marks along');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

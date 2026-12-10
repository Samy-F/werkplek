import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { quit, routeGroup } from '../../src/core/quit';
import { PALETTE } from '../../src/core/model';
import type { Group, Session } from '../../src/core/model';
import { Store } from '../../src/core/store';
import { Tmux, TMUX_BIN } from '../../src/core/tmux';

const server = `werkplek-test-q-${process.pid}`;
const tmux = new Tmux({ server, config: path.resolve(__dirname, '../../../resources/tmux.conf') });
let tmp: string, store: Store, n = 0;

const session = (key: string, kind: Session['kind'] = 'claude'): Session =>
  ({ key, starter: 'Claude', kind, cwd: tmp, name: key, agentId: null, stopped: false, autoName: null });
const group = (id: string, sessions: Session[], extra: Partial<Group> = {}): Group => ({
  id, todoId: null, name: id, color: { nr: 1, hex: PALETTE[0] }, folder: null, doneMarked: false, tickedOffAt: null,
  closed: false, createdAt: '2026-11-24T10:00:00Z', closedAt: null, sheetId: null, pos: 0, autoName: null, sessions, ...extra,
});
const report = (key: string, status: 'running' | 'waiting'): void =>
  fs.writeFileSync(path.join(store.dir, 'status', `${key}.json`), JSON.stringify({ key, status, since: 'x', agentId: null, used: true }));

before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-quit-')); });
beforeEach(() => { store = new Store(path.join(tmp, `data-${++n}`)); });
after(() => {
  try { execFileSync(TMUX_BIN, ['-L', server, 'kill-server'], { stdio: 'ignore' }); } catch { /* none */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Two groups: one agent running, one waiting, one shell. Returns their keys. */
async function scene(): Promise<{ run: string; wait: string; shell: string }> {
  const k = { run: `s_run${n}`, wait: `s_wait${n}`, shell: `s_shell${n}` };
  store.createGroup(group(`g_a${n}`, [session(k.run), session(k.shell, 'shell')]));
  store.createGroup(group(`g_b${n}`, [session(k.wait)]));
  for (const key of Object.values(k)) await tmux.start(key, tmp, 'sleep 600', {});
  report(k.run, 'running'); report(k.wait, 'waiting');
  return k;
}

test('no running agents: the editor quits without a question', async () => {
  const k = await scene();
  report(k.run, 'waiting');
  let asked = 0, exits = 0;
  await quit({ store, tmux, ask: async () => { asked++; return 'cancel'; }, exit: () => { exits++; } });
  assert.deepEqual([asked, exits], [0, 1]);
  assert.ok((await tmux.alive()).has(k.wait), 'quitting stopped a waiting agent');
});

test('the question says how many agents are still busy', async () => {
  await scene();
  let count = -1;
  await quit({ store, tmux, ask: async running => { count = running; return 'cancel'; }, exit: () => {} });
  assert.equal(count, 1);
});

test('cancel neither quits nor stops anything', async () => {
  const k = await scene();
  let exits = 0;
  await quit({ store, tmux, ask: async () => 'cancel', exit: () => { exits++; } });
  assert.equal(exits, 0);
  const alive = await tmux.alive();
  assert.ok(alive.has(k.run) && alive.has(k.wait) && alive.has(k.shell));
});

test('laat doorwerken: the editor quits and every session stays alive', async () => {
  const k = await scene();
  let exits = 0;
  await quit({ store, tmux, ask: async () => 'continue', exit: () => { exits++; } });
  assert.equal(exits, 1);
  const alive = await tmux.alive();
  assert.ok(alive.has(k.run) && alive.has(k.wait) && alive.has(k.shell));
  assert.ok(store.groups().every(g => g.sessions.every(s => !s.stopped)));
});

test('stop agents: the agents stop, the groups and sessions stay on record, then the editor quits', async () => {
  const k = await scene();
  const order: string[] = [];
  await quit({ store, tmux, ask: async () => 'stop', exit: () => { order.push(`exit:${[...(execFileSync(TMUX_BIN, ['-L', server, 'list-sessions', '-F', '#{session_name}']).toString().split('\n'))].filter(x => x === k.run).length}`); } });
  assert.deepEqual(order, ['exit:0'], 'the editor quit before the agents had stopped');
  const alive = await tmux.alive();
  assert.ok(!alive.has(k.run) && !alive.has(k.wait), 'an agent is still alive');
  const groups = store.groups();
  assert.equal(groups.length, 2);
  assert.ok(groups.every(g => !g.closed));
  const flags = Object.fromEntries(groups.flatMap(g => g.sessions).map(s => [s.key, s.stopped]));
  assert.deepEqual([flags[k.run], flags[k.wait]], [true, true]);
});

test('a running agent of a closed group, or one whose process is gone, does not count', async () => {
  const k = await scene();
  store.updateGroup(`g_a${n}`, g => { g.closed = true; });
  await tmux.stop(k.wait);
  report(k.wait, 'running');
  let asked = 0;
  await quit({ store, tmux, ask: async () => { asked++; return 'cancel'; }, exit: () => {} });
  assert.equal(asked, 0);
});

test('a group opens in the window that has its folder; a group without a folder opens where it is asked', () => {
  assert.equal(routeGroup(group('g', [], { folder: '/a' }), '/a'), 'here');
  assert.equal(routeGroup(group('g', [], { folder: '/a' }), '/b'), 'other');
  assert.equal(routeGroup(group('g', [], { folder: '/a' }), null), 'other');
  assert.equal(routeGroup(group('g', [], { folder: null }), '/b'), 'here');
  assert.equal(routeGroup(group('g', [], { folder: null }), null), 'here');
});

test('stop agents: the stopped sessions no longer report "running"', async () => {
  const k = await scene();
  await quit({ store, tmux, ask: async () => 'stop', exit: () => {} });
  assert.equal(store.reports().get(k.run)!.status, 'waiting');
});

test('stop agents: the editor is told before the first agent stops', async () => {
  const k = await scene();
  let aliveWhenTold = false;
  await quit({ store, tmux, ask: async () => 'stop', exit: () => {}, beforeStop: () => { aliveWhenTold = execFileSync(TMUX_BIN, ['-L', server, 'list-sessions', '-F', '#{session_name}']).toString().includes(k.run); } });
  assert.equal(aliveWhenTold, true);
});

test('the editor still quits when stopping runs into an error', async () => {
  await scene();
  class Broken extends Store { updateGroup(): never { throw new Error('schijf vol'); } }
  let exits = 0;
  await quit({ store: new Broken(store.dir), tmux, ask: async () => 'stop', exit: () => { exits++; } });
  assert.equal(exits, 1);
});

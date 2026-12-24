import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Vandaag, timerText } from '../../src/core/vandaag';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-vandaag-'));
/** 15 Nov 2026 12:00 in Amsterdam, as Swift writes it. */
const NOON_MS = Date.parse('2026-11-15T11:00:00Z');
const NOON_SWIFT = NOON_MS / 1000 - 978_307_200;

test('the timers are read from the state file of Vandaag: a timer, a shared stopwatch, a session from before sharing', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessions: [
    { id: 'a', tasks: [{ id: 'a', title: 'A' }], mode: { timer: { minutes: 25 } }, startedAt: NOON_SWIFT, pausedTotal: 0, extra: 600, tint: 0 },
    { id: 'b', tasks: [{ id: 'b', title: 'B' }, { id: 'c', title: 'C' }], mode: { stopwatch: {} }, startedAt: NOON_SWIFT, pausedAt: NOON_SWIFT + 90, pausedTotal: 30, extra: 0, tint: 1 },
    { id: 'oud', title: 'Oud', mode: { stopwatch: {} }, startedAt: NOON_SWIFT },
    { id: 'kapot' }, 'rommel',
  ] }));
  const timers = new Vandaag(dir).timers();
  assert.deepEqual(timers.map(t => [t.id, t.taskIds, t.minutes]), [['a', ['a'], 25], ['b', ['b', 'c'], null], ['oud', ['oud'], null]]);
  assert.equal(timers[0].startedAt, NOON_MS);
  assert.equal(timers[1].pausedAt, NOON_MS + 90_000);
  // A timer counts down (the plus ten minutes included) and goes over time with a plus; a stopwatch counts up and stands still while paused.
  assert.equal(timerText(timers[0], NOON_MS + 60_000), '34:00');
  assert.equal(timerText(timers[0], NOON_MS + 500), '35:00');
  assert.equal(timerText(timers[0], NOON_MS + 35 * 60_000 + 192_000), '+3:12');
  assert.equal(timerText(timers[1], NOON_MS + 3_600_000), '1:00');
  assert.equal(timerText(timers[2], NOON_MS + 3_723_000), '1:02:03');
});

test('no state file, or one that is half written: no timers', () => {
  const dir = tmp();
  assert.deepEqual(new Vandaag(dir).timers(), []);
  fs.writeFileSync(path.join(dir, 'state.json'), '{"sessions":[');
  assert.deepEqual(new Vandaag(dir).timers(), []);
});

test('a request is one whole file; while it is there Vandaag did not take it, and it can be withdrawn once', () => {
  const dir = tmp();
  const v = new Vandaag(dir);
  const file = v.ask('start', 't1');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'requests')), [path.basename(file)]);
  const asked = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(asked.action, 'start');
  assert.equal(asked.taskId, 't1');
  assert.ok(Math.abs(Date.parse(asked.at) - Date.now()) < 5000);
  assert.equal('taskId' in JSON.parse(fs.readFileSync(v.ask('refresh'), 'utf8')), false);
  assert.equal(v.withdraw(file), true);
  assert.equal(v.withdraw(file), false);      // taken (here: already gone)
});

test('a loose timer (no todo) is started with minutes or as a stopwatch, and pointed at by its own id; a loose timer reads with no todos', () => {
  const dir = tmp();
  const v = new Vandaag(dir);
  const read = (f: string): Record<string, unknown> => JSON.parse(fs.readFileSync(f, 'utf8'));
  const timer = read(v.ask('startFree', undefined, { minutes: 25 }));
  assert.equal(timer.action, 'startFree');
  assert.equal(timer.minutes, 25);
  assert.equal('taskId' in timer, false);
  assert.equal('minutes' in read(v.ask('startFree')), false);
  assert.equal(read(v.ask('stop', undefined, { sessionId: 'los-1' })).sessionId, 'los-1');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessions: [{ id: 'los-1', tasks: [], mode: { stopwatch: {} }, startedAt: 788_000_000 }] }));
  assert.deepEqual(v.timers().map(t => [t.id, t.taskIds, t.minutes]), [['los-1', [], null]]);
});

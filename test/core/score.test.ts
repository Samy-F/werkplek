import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Store } from '../../src/core/store';
import { addPoint, scoreOf } from '../../src/core/score';

let dir: string;
let store: Store;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-score-')); store = new Store(dir); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const at = (hhmm: string, day = '2026-12-09'): Date => new Date(`${day}T${hhmm}:00`);

test('a day without anything done: nothing counted, level 1 with 100 XP to go', () => {
  assert.deepEqual(scoreOf(store, at('09:00')), { day: '2026-12-09', count: 0, xp: 0, level: 1, levelXp: 0, nextXp: 100, combo: 0, lastAt: null });
});

test('the first task of the day is #1 and gives 40 XP; a todo gives 20', () => {
  const first = addPoint(store, at('09:00'), 'task');
  assert.equal(first.score.count, 1);
  assert.equal(first.score.combo, 1);
  assert.equal(first.gained, 40);
  assert.equal(first.score.xp, 40);
  assert.equal(first.levelUp, false);
  const todo = addPoint(store, at('11:00'), 'todo');
  assert.equal(todo.gained, 20);
  assert.equal(todo.score.count, 2);
  assert.equal(scoreOf(store, at('12:00')).xp, 60, 'kept on disk');
});

test('within 15 minutes of the last one it is a combo: x2 gives half more, x3 double, never more than triple', () => {
  addPoint(store, at('09:00'), 'task');
  const two = addPoint(store, at('09:15'), 'task');
  assert.equal(two.score.combo, 2);
  assert.equal(two.gained, 60);
  const three = addPoint(store, at('09:20'), 'task');
  assert.equal(three.score.combo, 3);
  assert.equal(three.gained, 80);
  addPoint(store, at('09:21'), 'task');
  const five = addPoint(store, at('09:22'), 'task');
  assert.equal(five.score.combo, 5);
  assert.equal(five.gained, 120, 'x3 at most');
  const late = addPoint(store, at('09:38'), 'task');
  assert.equal(late.score.combo, 1, 'more than 15 minutes: the combo starts over');
});

test('level n asks 100 + 50*(n-1) XP; passing the line is a level up', () => {
  addPoint(store, at('09:00'), 'task');              // 40
  const up = addPoint(store, at('09:10'), 'task');   // +60 = 100: level 2
  assert.equal(up.levelUp, true);
  assert.deepEqual([up.score.level, up.score.levelXp, up.score.nextXp], [2, 0, 150]);
  const more = addPoint(store, at('10:00'), 'task'); // +40 = 140
  assert.equal(more.levelUp, false);
  assert.deepEqual([more.score.level, more.score.levelXp, more.score.nextXp], [2, 40, 150]);
});

test('a new day starts at nothing again; a broken file counts as nothing', () => {
  addPoint(store, at('22:00', '2026-12-08'), 'task');
  assert.equal(scoreOf(store, at('08:00')).count, 0);
  fs.writeFileSync(path.join(dir, 'layout', 'score-2026-12-09.json'), '{kapot');
  assert.equal(addPoint(store, at('08:05'), 'task').score.count, 1);
});

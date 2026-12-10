import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { codexState } from '../../src/core/codex';

let root: string;
const day = (d: Date): string => path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
/** Writes a Codex session file the way Codex 0.171 does: a meta line, then events. */
function rollout(id: string, cwd: string, startedAt: Date, events: [string, string][] = []): string {
  const dir = day(startedAt);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${startedAt.toISOString().replace(/[:.]/g, '-')}-${id}.jsonl`);
  const lines = [JSON.stringify({ timestamp: startedAt.toISOString(), type: 'session_meta', payload: { id, cwd, timestamp: startedAt.toISOString() } })];
  for (const [type, at] of events) lines.push(JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type } }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}
const T0 = new Date('2026-11-24T18:33:40Z');
const at = (s: number): string => new Date(T0.getTime() + s * 1000).toISOString();

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-codex-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('the conversation of a Codex session is found by its folder and start time', () => {
  rollout('id-ander', '/andere/map', new Date(T0.getTime() + 2000), [['task_started', at(3)]]);
  rollout('id-oud', '/p', new Date(T0.getTime() - 3600_000), [['task_started', at(-3590)]]);
  rollout('id-goed', '/p', new Date(T0.getTime() + 2000), [['task_started', at(3)]]);
  assert.deepEqual(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set() }), { agentId: 'id-goed', status: 'running', since: at(3), used: true });
});

test('a turn that ended or was interrupted waits on the owner', () => {
  rollout('a', '/p', new Date(T0.getTime() + 1000), [['task_started', at(2)], ['token_count', at(3)], ['task_complete', at(9)]]);
  assert.deepEqual(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set() }), { agentId: 'a', status: 'waiting', since: at(9), used: true });
  rollout('b', '/q', new Date(T0.getTime() + 1000), [['task_started', at(2)], ['turn_aborted', at(4)]]);
  assert.equal(codexState({ sessionsDir: root, cwd: '/q', startedAt: T0, claimed: new Set() })!.status, 'waiting');
});

test('a conversation without a turn is known but not yet used', () => {
  rollout('a', '/p', new Date(T0.getTime() + 1000));
  assert.deepEqual(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set() }), { agentId: 'a', status: 'waiting', since: new Date(T0.getTime() + 1000).toISOString(), used: false });
});

test('two Codex sessions in the same folder do not take the same conversation', () => {
  rollout('eerste', '/p', new Date(T0.getTime() + 1000), [['task_started', at(2)]]);
  rollout('tweede', '/p', new Date(T0.getTime() + 5000), [['task_started', at(6)]]);
  assert.equal(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set() })!.agentId, 'eerste');
  assert.equal(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set(['eerste']) })!.agentId, 'tweede');
});

test('a known conversation is followed by its id, wherever it started', () => {
  rollout('vast', '/p', new Date(T0.getTime() - 86_400_000), [['task_started', at(-86_000)], ['task_complete', at(-85_000)]]);
  assert.deepEqual(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set(), agentId: 'vast' }), { agentId: 'vast', status: 'waiting', since: at(-85_000), used: true });
});

test('no sessions folder, or only broken files, gives nothing and does not throw', () => {
  assert.equal(codexState({ sessionsDir: path.join(root, 'bestaat-niet'), cwd: '/p', startedAt: T0, claimed: new Set() }), null);
  fs.mkdirSync(day(T0), { recursive: true });
  fs.writeFileSync(path.join(day(T0), 'rollout-kapot.jsonl'), '{"type":"session_me');
  fs.writeFileSync(path.join(day(T0), 'notities.txt'), 'geen sessie');
  assert.equal(codexState({ sessionsDir: root, cwd: '/p', startedAt: T0, claimed: new Set() }), null);
});

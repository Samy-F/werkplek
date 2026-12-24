import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeHasConversation, claudeLivePid, claudeTitle } from '../../src/core/claude';

let home: string;
/** Writes the file Claude Code keeps per running process: <config dir>/sessions/<pid>.json. */
function running(configDir: string, pid: number, sessionId: string): void {
  const dir = path.join(home, configDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: '/p', status: 'idle' }));
}

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-claude-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

test('a conversation that a living Claude process holds is found, in any Claude config dir', () => {
  running('.claude', 100, 'gesprek-a');
  running('.claude2', 200, 'gesprek-b');
  const alive = (pid: number): boolean => pid === 100 || pid === 200;
  assert.equal(claudeLivePid('gesprek-a', { home, alive }), 100);
  assert.equal(claudeLivePid('gesprek-b', { home, alive }), 200);
});

test('a conversation nobody holds, or whose process is gone, is free', () => {
  running('.claude2', 200, 'gesprek-b');
  assert.equal(claudeLivePid('gesprek-x', { home, alive: () => true }), null);
  assert.equal(claudeLivePid('gesprek-b', { home, alive: () => false }), null);
});

test('files that are not a process file are skipped: keys, half written files, other folders', () => {
  const dir = path.join(home, '.claude2', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '300.abc.key'), 'gesprek-c');
  fs.writeFileSync(path.join(dir, '301.json'), '{"pid":301,"sessionId":"gesprek-c"');
  fs.writeFileSync(path.join(dir, '302.json'), JSON.stringify({ pid: 'x', sessionId: 'gesprek-c' }));
  fs.mkdirSync(path.join(home, 'Documents', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Documents', 'sessions', '303.json'), JSON.stringify({ pid: 303, sessionId: 'gesprek-c' }));
  assert.equal(claudeLivePid('gesprek-c', { home, alive: () => true }), null);
  assert.equal(claudeLivePid('gesprek-c', { home: path.join(home, 'bestaat-niet'), alive: () => true }), null);
});

/** Writes a conversation file the way Claude Code does: <config dir>/projects/<folder with dashes>/<id>.jsonl. */
function conversation(configDir: string, cwd: string, id: string, lines: unknown[]): string {
  const dir = path.join(home, configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return file;
}
const said = (text: string): unknown => ({ type: 'user', message: { role: 'user', content: text } });

test('the title Claude Code gave a conversation is read from its file; the latest one counts', () => {
  conversation('.claude2', '/Users/x/Desktop/Project', 'gesprek-a', [
    said('hoi'), { type: 'ai-title', aiTitle: 'Eerste titel', sessionId: 'gesprek-a' }, said('en nu iets anders'),
    { type: 'ai-title', aiTitle: 'Stempelkaart Bakkerij Zon redesign', sessionId: 'gesprek-a' }, said('ok'),
  ]);
  assert.equal(claudeTitle('gesprek-a', { home, cwd: '/Users/x/Desktop/Project' }), 'Stempelkaart Bakkerij Zon redesign');
  assert.equal(claudeTitle('gesprek-a', { home }), 'Stempelkaart Bakkerij Zon redesign', 'without the folder it is still found');
});

test('a name the owner gave with /rename wins from the title Claude made', () => {
  conversation('.claude', '/p', 'gesprek-b', [
    { type: 'custom-title', customTitle: 'zon-kaart', sessionId: 'gesprek-b' }, said('x'),
    { type: 'ai-title', aiTitle: 'Stempelkaart redesign', sessionId: 'gesprek-b' },
  ]);
  assert.equal(claudeTitle('gesprek-b', { home, cwd: '/p' }), 'zon-kaart');
});

test('in a very long conversation the title is still found: at the end, or else at the beginning', () => {
  const filler = Array.from({ length: 4000 }, (_, i) => said(`regel ${i} ${'x'.repeat(200)}`));
  conversation('.claude2', '/p', 'gesprek-lang', [said('begin'), { type: 'ai-title', aiTitle: 'Titel vooraan', sessionId: 'gesprek-lang' }, ...filler]);
  assert.equal(claudeTitle('gesprek-lang', { home, cwd: '/p' }), 'Titel vooraan');
  conversation('.claude2', '/p', 'gesprek-lang2', [...filler, { type: 'ai-title', aiTitle: 'Titel achteraan', sessionId: 'gesprek-lang2' }, said('slot')]);
  assert.equal(claudeTitle('gesprek-lang2', { home, cwd: '/p' }), 'Titel achteraan');
});

test('no conversation, no title yet, a half written line or a strange id give no title', () => {
  assert.equal(claudeTitle('gesprek-x', { home, cwd: '/p' }), null);
  conversation('.claude2', '/p', 'gesprek-leeg', [said('hoi'), '{"type":"ai-title","aiTitle":"Half', { type: 'ai-title', aiTitle: '   ' }]);
  assert.equal(claudeTitle('gesprek-leeg', { home, cwd: '/p' }), null);
  conversation('.claude2', '/p', 'geheim', [{ type: 'ai-title', aiTitle: 'Niet voor jou' }]);
  assert.equal(claudeTitle('../p/geheim', { home, cwd: '/p' }), null);
  assert.equal(claudeTitle('', { home }), null);
});

test('a conversation with huge lines: the newest name counts, not the first title in the file', () => {
  const big = said('x'.repeat(1_300_000));
  const file = conversation('.claude2', '/p', 'gesprek-groot', [
    said('begin'), { type: 'ai-title', aiTitle: 'Oude titel', sessionId: 'gesprek-groot' }, big,
    { type: 'custom-title', customTitle: 'nieuwe-naam', sessionId: 'gesprek-groot' }, said('x'.repeat(2_000_000)),
  ]);
  assert.equal(claudeTitle('gesprek-groot', { home, cwd: '/p' }), 'nieuwe-naam');
  // What is written later without a title changes nothing; a later title is picked up from what was added.
  fs.appendFileSync(file, JSON.stringify(said('y'.repeat(600_000))) + '\n');
  assert.equal(claudeTitle('gesprek-groot', { home, cwd: '/p' }), 'nieuwe-naam');
  fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: 'nog-nieuwer', sessionId: 'gesprek-groot' }) + '\n' + JSON.stringify(said('z'.repeat(700_000))) + '\n');
  assert.equal(claudeTitle('gesprek-groot', { home, cwd: '/p' }), 'nog-nieuwer');
});

test('a title line that is still being written is read the next time, not skipped', () => {
  const file = conversation('.claude2', '/p', 'gesprek-half', [said('hoi'), { type: 'ai-title', aiTitle: 'Eerste', sessionId: 'gesprek-half' }]);
  assert.equal(claudeTitle('gesprek-half', { home, cwd: '/p' }), 'Eerste');
  const line = JSON.stringify({ type: 'ai-title', aiTitle: 'Tweede', sessionId: 'gesprek-half' });
  fs.appendFileSync(file, line.slice(0, 20));
  assert.equal(claudeTitle('gesprek-half', { home, cwd: '/p' }), 'Eerste');
  fs.appendFileSync(file, line.slice(20) + '\n');
  assert.equal(claudeTitle('gesprek-half', { home, cwd: '/p' }), 'Tweede');
});

test('a conversation whose file exists in any config dir must be resumed, also right after it was missing', () => {
  const cwd = '/Users/x/Documents/Werk';
  assert.equal(claudeHasConversation('gesprek-u', { home, cwd }), false);
  const dir = path.join(home, '.claudewerk', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gesprek-u.jsonl'), '{}\n');
  assert.equal(claudeHasConversation('gesprek-u', { home, cwd }), true, 'not held back by the cache of missing files');
  assert.equal(claudeHasConversation('gesprek-u', { home }), true, 'without the folder it is still found');
});

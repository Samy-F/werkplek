import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeAccountDir } from '../../src/core/limits';
import { parsePs, processList } from '../../src/core/sleep';
import { installHooks } from '../../src/core/starters';
import { Store } from '../../src/core/store';

// What only a real Windows can show: these run there (CI) and are skipped on a Mac.
const onlyWin = { skip: process.platform === 'win32' ? false : 'alleen op Windows' };
const resources = path.resolve(__dirname, '../../../resources');

test('Windows: report.ps1 writes what the store reads, remembers that the conversation was used, and marks a limit', onlyWin, () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'wp report '));
  try {
    const out = installHooks(data, resources);
    const settings = JSON.parse(fs.readFileSync(out.claudeSettings, 'utf8')) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    // Run exactly the line the hooks hold, through cmd as a shell would.
    const report = (key: string | null, event: 'Stop' | 'UserPromptSubmit', input: string): string =>
      execFileSync(settings.hooks[event][0].hooks[0].command, { shell: true, input, env: { ...process.env, WERKPLEK_DATA_DIR: data, WERKPLEK_KEY: key ?? '' } }).toString();
    const store = new Store(data);
    assert.equal(report('s_1', 'Stop', '{"session_id":"abc-1","hook_event_name":"SessionStart"}'), '');
    assert.deepEqual({ ...store.reports().get('s_1'), since: '' }, { key: 's_1', status: 'waiting', since: '', agentId: 'abc-1', used: false, fromFile: false });
    report('s_1', 'UserPromptSubmit', '{"session_id":"abc-1"}');
    assert.equal(store.reports().get('s_1')!.status, 'running');
    assert.equal(store.reports().get('s_1')!.used, true);
    report('s_1', 'Stop', '{"hook_event_name":"Stop"}');
    const r = store.reports().get('s_1')!;
    assert.deepEqual([r.status, r.used, r.agentId], ['waiting', true, 'abc-1']);
    assert.equal(store.limitMarked('s_1'), false);
    report('s_1', 'Stop', '{"session_id":"abc-1","hook_event_name":"StopFailure","error":"rate_limit"}');
    assert.equal(store.limitMarked('s_1'), true, 'a turn that ended on the usage limit is marked');
    report('s_1', 'UserPromptSubmit', '{"session_id":"abc-1"}');
    assert.equal(store.limitMarked('s_1'), false, 'the chat went on: the limit of before no longer counts');
    report('s_1', 'Stop', '{"hook_event_name":"Stop"}');
    // What the extension wrote itself (spaces after the colons) is read back too.
    store.resetReport('s_1');
    report('s_1', 'Stop', '{"hook_event_name":"Stop"}');
    assert.deepEqual([store.reports().get('s_1')!.agentId, store.reports().get('s_1')!.used], ['abc-1', true]);
    assert.equal(report(null, 'Stop', '{}'), '', 'outside a session it does nothing');
    assert.deepEqual(fs.readdirSync(path.join(data, 'status')).filter(n => n.endsWith('.tmp')), [], 'no temp file stays behind');
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

test('Windows: a new account shares the folders of its source through junctions, without special rights', onlyWin, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp acc '));
  try {
    for (const d of ['projects', 'skills']) fs.mkdirSync(path.join(home, '.claude', d), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'history.jsonl'), 'x\n');
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'gesprek.jsonl'), 'hallo');
    const dir = makeAccountDir(home, 'werk');
    assert.equal(dir, path.join(home, '.claude-werk'));
    assert.ok(fs.lstatSync(path.join(dir, 'projects')).isSymbolicLink(), 'a junction');
    assert.equal(fs.readFileSync(path.join(dir, 'projects', 'gesprek.jsonl'), 'utf8'), 'hallo', 'the conversations are the same ones');
    fs.writeFileSync(path.join(dir, 'projects', 'nieuw.jsonl'), 'ook');
    assert.ok(fs.existsSync(path.join(home, '.claude', 'projects', 'nieuw.jsonl')), 'what the new account writes, the first one sees');
    assert.equal(fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8'), 'x\n');
    assert.ok(!fs.lstatSync(path.join(dir, 'settings.json')).isSymbolicLink(), 'its settings are its own copy');
    // An account made from this one links what that one links.
    const second = makeAccountDir(home, 'twee', dir);
    assert.equal(fs.readFileSync(path.join(second, 'projects', 'gesprek.jsonl'), 'utf8'), 'hallo');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('Windows: every process is listed with its parent and command line', onlyWin, () => {
  const { file, args } = processList();
  const procs = parsePs(execFileSync(file, args, { maxBuffer: 32 * 1024 * 1024, windowsHide: true }).toString());
  assert.ok(procs.length > 10, `only ${procs.length} processes`);
  const me = procs.find(p => p.pid === process.pid);
  assert.ok(me, 'this process is in the list');
  assert.equal(me!.ppid, process.ppid);
  assert.match(me!.command, /node/i);
});

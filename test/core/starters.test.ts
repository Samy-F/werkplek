import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_STARTERS, defaultStarter, installHooks, resumeCommand, sessionEnv, shellQuote, startCommand, todoContext } from '../../src/core/starters';
import { Store } from '../../src/core/store';
import { Tmux, TMUX_BIN } from '../../src/core/tmux';
import type { Session } from '../../src/core/model';

const resources = path.resolve(__dirname, '../../../resources');
const fakeAgent = path.resolve(__dirname, '../../../test/fixtures/fake-agent.sh');
const server = `werkplek-test-st-${process.pid}`;
const [claude, codex, shell] = DEFAULT_STARTERS;
const claude2 = { ...claude, name: 'Claude 2', start: 'claude2', resume: 'claude2 --resume {id}' };
const hooks = { claudeSettings: '/tmp/d/bin/claude-hooks.json' };
const ID = '6f1c0b7e-0c3e-4a51-9f0e-0a1b2c3d4e5f';
const s = (extra: Partial<Session> = {}): Session =>
  ({ key: 's_1', starter: 'Claude', kind: 'claude', cwd: '/tmp', name: 'flyer v9', agentId: ID, stopped: false, autoName: null, ...extra });
let tmp: string;

before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-starters-')); });
after(() => {
  try { execFileSync(TMUX_BIN, ['-L', server, 'kill-server'], { stdio: 'ignore' }); } catch { /* not running */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the default starters are Claude, Codex and a shell', () => {
  assert.deepEqual(DEFAULT_STARTERS.map(x => [x.name, x.kind, x.start]), [
    ['Claude', 'claude', 'claude --dangerously-skip-permissions'],
    ['Codex', 'codex', 'codex --dangerously-bypass-approvals-and-sandbox'], ['Shell', 'shell', ''],
  ]);
});

test('the starter that is used without asking is the first, or the one the owner names', () => {
  assert.equal(defaultStarter(DEFAULT_STARTERS, 'Claude').kind, 'claude');
  assert.equal(defaultStarter(DEFAULT_STARTERS, 'Codex').kind, 'codex');
  assert.equal(defaultStarter(DEFAULT_STARTERS, 'bestaat niet').name, 'Claude', 'an unknown name falls back to the first starter');
  assert.equal(defaultStarter(DEFAULT_STARTERS, '').name, 'Claude');
});

test('claude start carries the id and the settings file', () => {
  assert.equal(startCommand(claude, s(), hooks), `claude --dangerously-skip-permissions --session-id ${ID} --settings '/tmp/d/bin/claude-hooks.json'`);
  assert.equal(startCommand(claude2, s(), hooks), `claude2 --session-id ${ID} --settings '/tmp/d/bin/claude-hooks.json'`);
});

test('claude resume reopens the conversation by id', () => {
  assert.equal(resumeCommand(claude, s(), hooks, true), `claude --dangerously-skip-permissions --resume ${ID} --settings '/tmp/d/bin/claude-hooks.json'`);
});

test('a conversation that was never used is started again instead of resumed', () => {
  assert.equal(resumeCommand(claude, s(), hooks, false), startCommand(claude, s(), hooks));
});

test('resume without a known id falls back to a fresh start', () => {
  assert.equal(resumeCommand(claude, s({ agentId: null }), hooks, true), startCommand(claude, s({ agentId: null }), hooks));
  assert.equal(startCommand(claude, s({ agentId: null }), hooks), `claude --dangerously-skip-permissions --settings '/tmp/d/bin/claude-hooks.json'`);
});

test('an agent id that is not a plain id never reaches the command line', () => {
  const evil = s({ agentId: 'x; rm -rf ~' });
  assert.equal(startCommand(claude, evil, hooks), `claude --dangerously-skip-permissions --settings '/tmp/d/bin/claude-hooks.json'`);
  assert.equal(resumeCommand(claude, evil, hooks, true), `claude --dangerously-skip-permissions --settings '/tmp/d/bin/claude-hooks.json'`);
});

test('codex gets its hooks for this one session on the command line', () => {
  const cmd = startCommand(codex, s({ kind: 'codex', agentId: null }), hooks);
  assert.ok(cmd.startsWith('codex --dangerously-bypass-approvals-and-sandbox -c '));
  for (const [event, status] of [['SessionStart', 'waiting'], ['UserPromptSubmit', 'running'], ['PostToolUse', 'running'], ['PermissionRequest', 'waiting'], ['Stop', 'waiting']]) {
    assert.ok(cmd.includes(`hooks.${event}=[{hooks=[{type="command",command="\\"$WERKPLEK_DATA_DIR/bin/report.sh\\" ${status}"}]}]`), `${event} is missing`);
  }
  // zsh must hand every -c value to codex as one untouched argument
  const argv = execFileSync('/bin/zsh', ['-c', `print -rl -- ${cmd.replace(/^codex/, '')}`]).toString().trimEnd().split('\n');
  assert.equal(argv.filter(a => a === '-c').length, 5);
  assert.ok(argv.includes('hooks.Stop=[{hooks=[{type="command",command="\\"$WERKPLEK_DATA_DIR/bin/report.sh\\" waiting"}]}]'));
});

test('codex resume uses the resume subcommand and keeps the hooks', () => {
  const cmd = resumeCommand(codex, s({ kind: 'codex', agentId: '01a20ed5-ce5d-78c2-b27b-a879fcce99be' }), hooks, true);
  assert.ok(cmd.startsWith('codex --dangerously-bypass-approvals-and-sandbox resume 01a20ed5-ce5d-78c2-b27b-a879fcce99be -c '));
});

test('a shell has no command', () => {
  assert.equal(startCommand(shell, s({ kind: 'shell' }), hooks), '');
  assert.equal(resumeCommand(shell, s({ kind: 'shell' }), hooks, true), '');
});

test('shellQuote neutralises quotes, dollars and backticks', () => {
  for (const v of ["it's", '$(rm -rf ~)', '`id`', 'a b', 'ijs 🍦', '', 'a"b', '~', '*', 'x\ny']) {
    const out = execFileSync('/bin/zsh', ['-c', `print -rn -- ${shellQuote(v)}`]).toString();
    assert.equal(out, v);
  }
});

test('the session env holds our two variables and no token', () => {
  assert.deepEqual(sessionEnv(s(), '/data'), { WERKPLEK_KEY: 's_1', WERKPLEK_DATA_DIR: '/data' });
});

test('installHooks puts the script and the Claude hooks at a stable place', () => {
  const data = path.join(tmp, 'data a');
  const out = installHooks(data, resources);
  assert.equal(out.script, path.join(data, 'bin', 'report.sh'));
  assert.equal(out.claudeSettings, path.join(data, 'bin', 'claude-hooks.json'));
  assert.ok(fs.statSync(out.script).mode & 0o100, 'report.sh is not executable');
  assert.equal(out.sleepScript, path.join(data, 'bin', 'sleep.sh'));
  assert.ok(fs.statSync(out.sleepScript).mode & 0o100, 'sleep.sh is not executable');
  const settings = JSON.parse(fs.readFileSync(out.claudeSettings, 'utf8'));
  const cmd = (event: string): string => settings.hooks[event][0].hooks[0].command;
  assert.equal(cmd('UserPromptSubmit'), '"$WERKPLEK_DATA_DIR/bin/report.sh" running');
  assert.equal(cmd('PostToolUse'), '"$WERKPLEK_DATA_DIR/bin/report.sh" running');
  for (const event of ['SessionStart', 'Stop', 'StopFailure', 'Notification']) assert.equal(cmd(event), '"$WERKPLEK_DATA_DIR/bin/report.sh" waiting');
  const before = fs.statSync(out.claudeSettings).mtimeMs;
  installHooks(data, resources);
  assert.equal(fs.statSync(out.claudeSettings).mtimeMs, before, 'an unchanged file was rewritten');
});

const report = (data: string, key: string | null, status: string, input: string): string =>
  execFileSync(path.join(data, 'bin', 'report.sh'), [status], {
    input, env: { PATH: '/usr/bin:/bin', WERKPLEK_DATA_DIR: data, ...(key ? { WERKPLEK_KEY: key } : {}) },
  }).toString();

test('report.sh writes what the store reads, and remembers that the conversation was used', () => {
  const data = path.join(tmp, 'data b');
  installHooks(data, resources);
  const store = new Store(data);
  assert.equal(report(data, 's_1', 'waiting', '{"session_id":"abc-1","hook_event_name":"SessionStart"}'), '');
  assert.deepEqual({ ...store.reports().get('s_1'), since: '' }, { key: 's_1', status: 'waiting', since: '', agentId: 'abc-1', used: false, fromFile: false });
  report(data, 's_1', 'running', '{"session_id":"abc-1"}');
  assert.equal(store.reports().get('s_1')!.status, 'running');
  assert.equal(store.reports().get('s_1')!.used, true);
  report(data, 's_1', 'waiting', '{"hook_event_name":"Stop"}');
  const r = store.reports().get('s_1')!;
  assert.deepEqual([r.status, r.used, r.agentId], ['waiting', true, 'abc-1']);
});

test('report.sh: a resume that first reports a fresh id and then the old conversation keeps it used', () => {
  const data = path.join(tmp, 'data r');
  installHooks(data, resources);
  const store = new Store(data);
  report(data, 's_1', 'waiting', '{"session_id":"abc-1","hook_event_name":"SessionStart"}');
  report(data, 's_1', 'running', '{"session_id":"abc-1"}');
  report(data, 's_1', 'waiting', '{"session_id":"abc-1","hook_event_name":"Stop"}');
  // What Claude Code does on --resume: a start under a new id, then the conversation that was asked for.
  report(data, 's_1', 'waiting', '{"session_id":"tijdelijk-9","hook_event_name":"SessionStart"}');
  assert.equal(store.reports().get('s_1')!.used, false, 'a conversation nobody typed in is not there to resume');
  report(data, 's_1', 'waiting', '{"session_id":"abc-1","hook_event_name":"SessionStart"}');
  const r = store.reports().get('s_1')!;
  assert.deepEqual([r.agentId, r.used], ['abc-1', true]);
  // After /clear the new conversation starts unused again, and going back to the old one is still a resume.
  report(data, 's_1', 'waiting', '{"session_id":"nieuw-2","hook_event_name":"SessionStart"}');
  assert.equal(store.reports().get('s_1')!.used, false);
});

test('an attached conversation stays used through the two reports of its first resume, and is forgotten with its report', () => {
  const data = path.join(tmp, 'data s');
  installHooks(data, resources);
  const store = new Store(data);
  store.markUsed('s_2', 'oud-gesprek');
  store.resetReport('s_2');
  report(data, 's_2', 'waiting', '{"session_id":"tijdelijk-3","hook_event_name":"SessionStart"}');
  report(data, 's_2', 'waiting', '{"session_id":"oud-gesprek","hook_event_name":"SessionStart"}');
  const r = store.reports().get('s_2')!;
  assert.deepEqual([r.agentId, r.used], ['oud-gesprek', true]);
  store.clearReport('s_2');
  assert.deepEqual(fs.readdirSync(path.join(data, 'status')).filter(n => n.startsWith('s_2')), []);
  assert.equal(store.reports().size, 0);
});

test('report.sh keeps the moment a status began when the same status is reported again', () => {
  const data = path.join(tmp, 'data c');
  installHooks(data, resources);
  report(data, 's_1', 'waiting', '{}');
  const file = path.join(data, 'status', 's_1.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"since":"[^"]*"/, '"since":"2026-11-24T08:00:00Z"'));
  report(data, 's_1', 'waiting', '{}');
  assert.equal(new Store(data).reports().get('s_1')!.since, '2026-11-24T08:00:00Z');
});

test('report.sh does nothing outside a Werkplek session and for an unknown status', () => {
  const data = path.join(tmp, 'data d');
  installHooks(data, resources);
  assert.equal(report(data, null, 'running', '{}'), '');
  assert.equal(report(data, 's_1', 'kapot', '{}'), '');
  assert.equal(new Store(data).reports().size, 0);
});

test('resetReport sets a session back to waiting and keeps what is known about it', () => {
  const data = path.join(tmp, 'data e');
  installHooks(data, resources);
  const store = new Store(data);
  report(data, 's_1', 'running', '{"session_id":"abc-1"}');
  store.resetReport('s_1');
  const r = store.reports().get('s_1')!;
  assert.deepEqual([r.status, r.used, r.agentId], ['waiting', true, 'abc-1']);
  store.resetReport('s_onbekend');
  assert.equal(store.reports().has('s_onbekend'), false);
});

test('a session in a folder with spaces and quotes starts in tmux and reports', async () => {
  const data = path.join(tmp, 'data f');
  const cwd = path.join(tmp, "map met 'quote' en $dollar");
  fs.mkdirSync(cwd);
  const h = installHooks(data, resources);
  const store = new Store(data);
  const session = s({ key: 's_fake', kind: 'claude', cwd, agentId: null });
  const tmux = new Tmux({ server, config: path.join(resources, 'tmux.conf') });
  await tmux.start(session.key, cwd, `FAKE_AGENT_DELAY=0.2 ${shellQuote(fakeAgent)}`, sessionEnv(session, data));
  const t0 = Date.now();
  let seen: string[] = [];
  while (Date.now() - t0 < 8000) {
    const st = store.reports().get('s_fake')?.status;
    if (st && seen[seen.length - 1] !== st) seen.push(st);
    if (seen.join(',').endsWith('running,waiting')) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(seen.join(',').endsWith('running,waiting'), `statuses seen: ${seen.join(',')}`);
  assert.equal(store.reports().get('s_fake')!.used, true);
  assert.ok(h.script.length > 0);
});

test('report.sh: a new conversation id starts as not used, until it gets a prompt', () => {
  const data = path.join(tmp, 'data g');
  installHooks(data, resources);
  const store = new Store(data);
  report(data, 's_1', 'running', '{"session_id":"oud"}');
  report(data, 's_1', 'waiting', '{"session_id":"oud"}');
  assert.deepEqual([store.reports().get('s_1')!.agentId, store.reports().get('s_1')!.used], ['oud', true]);
  report(data, 's_1', 'waiting', '{"session_id":"nieuw"}');          // /clear: SessionStart with a fresh id
  assert.deepEqual([store.reports().get('s_1')!.agentId, store.reports().get('s_1')!.used], ['nieuw', false]);
  report(data, 's_1', 'running', '{"session_id":"nieuw"}');
  assert.equal(store.reports().get('s_1')!.used, true);
});

test('report.sh does not rewrite the file when nothing changed', () => {
  const data = path.join(tmp, 'data h');
  installHooks(data, resources);
  const file = path.join(data, 'status', 's_1.json');
  report(data, 's_1', 'running', '{"session_id":"a"}');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  report(data, 's_1', 'running', '{"session_id":"a"}');
  report(data, 's_1', 'running', '{}');
  assert.equal(Math.round(fs.statSync(file).mtimeMs), Math.round(old.getTime()), 'an unchanged status was written again');
  report(data, 's_1', 'waiting', '{}');
  assert.ok(fs.statSync(file).mtimeMs > old.getTime() + 1000);
});

test('a Claude session of a task with a todo is told the todo, on a start and on a resume; nothing is sent as a prompt', () => {
  const context = todoContext("Flyer  IJssalon afronden: 'final'", 'Drukker wil A5.\nVoor vrijdag.');
  assert.ok(context);
  assert.match(context, /"Flyer IJssalon afronden: 'final'"/);
  assert.match(context, /Drukker wil A5\.\nVoor vrijdag\./);
  const flag = ` --append-system-prompt ${shellQuote(context)}`;
  assert.equal(startCommand(claude, s(), hooks, context), `claude --dangerously-skip-permissions --session-id ${ID} --settings '/tmp/d/bin/claude-hooks.json'${flag}`);
  assert.equal(resumeCommand(claude, s(), hooks, true, context), `claude --dangerously-skip-permissions --resume ${ID} --settings '/tmp/d/bin/claude-hooks.json'${flag}`);
  assert.equal(resumeCommand(claude, s(), hooks, false, context), startCommand(claude, s(), hooks, context));
  // The quote in the title cannot end the argument.
  assert.ok(flag.includes(`'\\''final'\\''`));
  // Without a todo, and for Codex and a shell, the command is what it was.
  assert.equal(startCommand(claude, s(), hooks, null), startCommand(claude, s(), hooks));
  assert.equal(startCommand(codex, s({ kind: 'codex', agentId: null }), hooks, context), startCommand(codex, s({ kind: 'codex', agentId: null }), hooks));
  assert.equal(startCommand(shell, s({ kind: 'shell' }), hooks, context), '');
  assert.equal(todoContext('   '), null);
});

test('a new session takes the account of its werkblad, else of its project, else the default', async () => {
  const { chooseStarter, accounts } = await import('../../src/core/starters');
  const two = [claude2, ...DEFAULT_STARTERS];
  assert.deepEqual(accounts(two).map(a => a.name), ['Claude 2', 'Claude']);
  assert.equal(chooseStarter(two, { sheet: 'Claude', project: 'Claude 2', global: 'Claude 2' }).starter.name, 'Claude');
  assert.deepEqual(chooseStarter(two, { sheet: null, project: 'Claude', global: 'Claude 2' }), { starter: claude, from: 'project' });
  assert.deepEqual(chooseStarter(two, { global: 'Claude' }), { starter: claude, from: 'global' });
  // A name that no longer exists is skipped, not an error.
  assert.deepEqual(chooseStarter(two, { sheet: 'Weg', project: 'Ook weg', global: 'Claude 2' }), { starter: claude2, from: 'global' });
});

test('report.sh reads back what the extension wrote itself, and a chat that goes on drops its limit mark', () => {
  const data = path.join(tmp, 'data d');
  installHooks(data, resources);
  const store = new Store(data);
  report(data, 's_1', 'running', '{"session_id":"abc-1"}');
  report(data, 's_1', 'waiting', '{"session_id":"abc-1","hook_event_name":"StopFailure","error":"rate_limit"}');
  assert.equal(store.limitMarked('s_1'), true);
  const since = store.reports().get('s_1')!.since;
  // A resume: the extension writes the report itself, indented.
  store.resetReport('s_1');
  const reset = store.reports().get('s_1')!.since;
  report(data, 's_1', 'waiting', '{"hook_event_name":"Notification"}');
  const r = store.reports().get('s_1')!;
  assert.deepEqual([r.agentId, r.used, r.since], ['abc-1', true, reset], 'nothing changed, so nothing was written again');
  assert.ok(since.length > 0);
  report(data, 's_1', 'running', '{"session_id":"abc-1"}');
  assert.equal(store.limitMarked('s_1'), false, 'the chat went on: the limit of before no longer counts');
});

test('report.sh takes the session id of the session itself, not one further on in a tool call', () => {
  const data = path.join(tmp, 'data e');
  installHooks(data, resources);
  const store = new Store(data);
  report(data, 's_1', 'running', '{"session_id":"echt-1","hook_event_name":"PostToolUse","tool_input":{"session_id":"ander-2"},"tool_response":{"session_id":"ander-3"}}');
  assert.equal(store.reports().get('s_1')!.agentId, 'echt-1');
});

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Tmux, TMUX_BIN } from '../../src/core/tmux';

const server = `werkplek-test-${process.pid}`;
const config = path.resolve(__dirname, '../../../resources/tmux.conf');
const tmux = new Tmux({ server, config });
let tmp: string;

const raw = (...args: string[]): string => execFileSync(TMUX_BIN, ['-L', server, ...args]).toString().trim();
const until = async (ok: () => boolean, ms = 6000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (ok()) return true; await new Promise(r => setTimeout(r, 50)); }
  return ok();
};

before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-tmux-')); });
after(() => {
  try { execFileSync(TMUX_BIN, ['-L', server, 'kill-server'], { stdio: 'ignore' }); } catch { /* not running */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('alive() on a server that does not exist is empty', async () => {
  const none = new Tmux({ server: `werkplek-geen-${process.pid}`, config });
  assert.deepEqual([...await none.alive()], []);
});

test('a started session is alive, in its folder, also when the folder has a space', async () => {
  const cwd = path.join(tmp, 'map met spatie');
  fs.mkdirSync(cwd);
  const out = path.join(tmp, 'pwd.txt');
  await tmux.start('s_a', cwd, `pwd > '${out}'; sleep 600`, {});
  assert.ok((await tmux.alive()).has('s_a'));
  assert.ok(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').trim().length > 0));
  assert.equal(fs.realpathSync(fs.readFileSync(out, 'utf8').trim()), fs.realpathSync(cwd));
});

test('starting a key that already exists resolves and leaves one session', async () => {
  await tmux.start('s_a', tmp, 'sleep 600', {});
  assert.equal(raw('list-sessions', '-F', '#{session_name}').split('\n').filter(n => n === 's_a').length, 1);
});

test('starting in a folder that does not exist is refused', async () => {
  await assert.rejects(tmux.start('s_weg', path.join(tmp, 'bestaat-niet'), 'sleep 600', {}), /Map bestaat niet meer/);
  assert.ok(!(await tmux.alive()).has('s_weg'));
});

test('a session gets the given variables and none of the launching process', async () => {
  process.env.CLAUDE_CONFIG_DIR = '/lek';
  const out = path.join(tmp, 'env.txt');
  try {
    await tmux.start('s_env', tmp, `print -r -- "[$CLAUDE_CONFIG_DIR][$WERKPLEK_KEY]" > '${out}'; sleep 600`, { WERKPLEK_KEY: 's_env' });
    assert.ok(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes(']')));
    assert.equal(fs.readFileSync(out, 'utf8').trim(), '[][s_env]');
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

test('an empty command is a plain shell that stays', async () => {
  await tmux.start('s_shell', tmp, '', {});
  await new Promise(r => setTimeout(r, 1500));
  assert.ok((await tmux.alive()).has('s_shell'));
});

test('stop ends the session, and stopping twice is fine', async () => {
  await tmux.start('s_b', tmp, 'sleep 600', {});
  await tmux.stop('s_b');
  await tmux.stop('s_b');
  assert.ok(!(await tmux.alive()).has('s_b'));
});

test('a key is matched exactly, not by prefix', async () => {
  await tmux.start('s_prefix_lang', tmp, 'sleep 600', {});
  await tmux.stop('s_prefix');
  assert.ok((await tmux.alive()).has('s_prefix_lang'));
  assert.equal(await tmux.viewers('s_prefix'), 0);
});

test('nobody is watching a session without a view', async () => {
  assert.equal(await tmux.viewers('s_a'), 0);
});

test('the view is an attach to exactly that session on our own server', () => {
  assert.deepEqual(tmux.viewArgs('s_a'), { shellPath: TMUX_BIN, shellArgs: ['-L', server, '-f', config, 'attach', '-t', '=s_a'] });
});

test('setTitle sets the tab title of that session only, also with a # in it', async () => {
  await tmux.setTitle('s_a', '● flyer #9 · Flyer IJssalon');
  assert.equal(raw('show-options', '-t', '=s_a:', '-v', 'set-titles'), 'on');
  assert.equal(raw('display-message', '-p', '-t', '=s_a:', '#{T:set-titles-string}'), '● flyer #9 · Flyer IJssalon');
  assert.notEqual(raw('display-message', '-p', '-t', '=s_shell:', '#{T:set-titles-string}'), '● flyer #9 · Flyer IJssalon');
});

test('the status bar is off even when the server was first started without our config', async () => {
  const other = `werkplek-test-b-${process.pid}`;
  try {
    execFileSync(TMUX_BIN, ['-L', other, 'new-session', '-d', '-s', 'vooraf', 'sleep 600']);
    assert.equal(execFileSync(TMUX_BIN, ['-L', other, 'show-options', '-g', '-v', 'status']).toString().trim(), 'on');
    await new Tmux({ server: other, config }).start('s_x', tmp, 'sleep 600', {});
    assert.equal(execFileSync(TMUX_BIN, ['-L', other, 'show-options', '-g', '-v', 'status']).toString().trim(), 'off');
  } finally {
    try { execFileSync(TMUX_BIN, ['-L', other, 'kill-server'], { stdio: 'ignore' }); } catch { /* gone */ }
  }
});

test('a title with a percent sign or a date code arrives unchanged', async () => {
  await tmux.start('s_pct', tmp, 'sleep 600', {});
  await tmux.setTitle('s_pct', '● 20% korting %d · 100%');
  assert.equal(raw('display-message', '-p', '-t', '=s_pct:', '#{T:set-titles-string}'), '● 20% korting %d · 100%');
});

test('a session can reach the ssh agent and the temp folder of the launching process, and nothing else of it', async () => {
  process.env.SSH_AUTH_SOCK = '/private/tmp/agent.sock';
  process.env.GEHEIM = 'nee';
  const out = path.join(tmp, 'ssh.txt');
  try {
    const other = new Tmux({ server: `werkplek-test-c-${process.pid}`, config });
    await other.start('s_ssh', tmp, `print -r -- "[$SSH_AUTH_SOCK][$GEHEIM]" > '${out}'; sleep 600`, {});
    assert.ok(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes(']')));
    assert.equal(fs.readFileSync(out, 'utf8').trim(), '[/private/tmp/agent.sock][]');
  } finally {
    delete process.env.SSH_AUTH_SOCK; delete process.env.GEHEIM;
    try { execFileSync(TMUX_BIN, ['-L', `werkplek-test-c-${process.pid}`, 'kill-server'], { stdio: 'ignore' }); } catch { /* gone */ }
  }
});

test('created() tells when each living session started', async () => {
  const before = Math.floor(Date.now() / 1000) - 2;
  await tmux.start('s_when', tmp, 'sleep 600', {});
  const at = (await tmux.created()).get('s_when')!;
  assert.ok(at >= before && at <= Math.floor(Date.now() / 1000) + 2, `created ${at}`);
});

test('started() says whether a session survived its first moment', async () => {
  await tmux.start('s_dood', tmp, 'exit 3', {});
  assert.equal(await tmux.survives('s_dood', 1500), false);
  await tmux.start('s_leeft', tmp, 'sleep 600', {});
  assert.equal(await tmux.survives('s_leeft', 600), true);
});

test('respawn puts another program in a session: the old one ends, the session stays', async () => {
  const out = path.join(tmp, 'respawn.txt');
  await tmux.start('s_resp', tmp, 'sleep 600', {});
  const before = (await tmux.panePids()).get('s_resp');
  assert.ok(before && before > 0);
  await tmux.respawn('s_resp', tmp, ['/bin/sh', '-c', `echo "[$WERKPLEK_KEY]" > '${out}'; sleep 600`], { WERKPLEK_KEY: 's_resp' });
  assert.ok(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes(']')));
  assert.equal(fs.readFileSync(out, 'utf8').trim(), '[s_resp]');
  assert.ok((await tmux.alive()).has('s_resp'));
  const after = (await tmux.panePids()).get('s_resp');
  assert.notEqual(after, before);
  assert.ok(await until(() => { try { process.kill(before!, 0); return false; } catch { return true; } }), 'the old program still runs');
});

test('respawn of a session that is gone fails, and of a folder that is gone is refused', async () => {
  await assert.rejects(tmux.respawn('s_bestaat_niet', tmp, ['/bin/sh', '-c', 'sleep 1'], {}));
  await assert.rejects(tmux.respawn('s_resp', path.join(tmp, 'weg'), ['/bin/sh', '-c', 'sleep 1'], {}), /Map bestaat niet meer/);
});

/** The real sleeper (resources/sleep.sh): it holds the place and, on Enter, runs its command with the message. */
test('a sleeping session wakes on Enter and goes on with what was typed as its first message', async () => {
  const sleeper = path.resolve(__dirname, '../../../resources/sleep.sh');
  const status = path.join(tmp, 'status');
  fs.mkdirSync(status, { recursive: true });
  const wake = path.join(tmp, 'wake.sh');
  const got = path.join(tmp, 'woke-with.txt');
  fs.writeFileSync(wake, `#!/bin/sh\nprintf '%s' "$1" > '${got}'\nsleep 600\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(status, 's_slaap.sleep'), `'${wake}'`);
  await tmux.startArgv('s_slaap', tmp, ['/bin/zsh', '-f', sleeper, status, 's_slaap'], {});
  assert.ok(await until(() => raw('capture-pane', '-p', '-t', '=s_slaap:').includes('Slaapt sinds')), 'the sleeper does not say it sleeps');
  raw('send-keys', '-t', '=s_slaap:', '-l', '--', "-dit is 'een' $HOME bericht");
  await tmux.enter('s_slaap');
  assert.ok(await until(() => fs.existsSync(got) && fs.readFileSync(got, 'utf8').length > 0, 15000), 'the wake command did not run');
  assert.equal(fs.readFileSync(got, 'utf8'), " -dit is 'een' $HOME bericht");
  assert.ok(!fs.existsSync(path.join(status, 's_slaap.sleep')), 'the marker is still there');
  assert.ok(fs.existsSync(path.join(status, 's_slaap.woke')), 'waking up left no trace');
  assert.ok((await tmux.alive()).has('s_slaap'));
});

test('a sleeper survives Ctrl+C: the place is not thrown away by accident', async () => {
  const sleeper = path.resolve(__dirname, '../../../resources/sleep.sh');
  const status = path.join(tmp, 'status');
  fs.mkdirSync(status, { recursive: true });
  fs.writeFileSync(path.join(status, 's_cc.sleep'), 'sleep 600');
  await tmux.startArgv('s_cc', tmp, ['/bin/zsh', '-f', sleeper, status, 's_cc'], {});
  assert.ok(await until(() => raw('capture-pane', '-p', '-t', '=s_cc:').includes('Slaapt sinds')));
  raw('send-keys', '-t', '=s_cc:', 'C-c');
  await new Promise(r => setTimeout(r, 500));
  assert.ok((await tmux.alive()).has('s_cc'));
  assert.ok(fs.existsSync(path.join(status, 's_cc.sleep')), 'Ctrl+C woke it');
});

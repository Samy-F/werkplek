import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HOST_VERSION, shellFor } from '../../src/core/ptyhost';
import { shellQuote } from '../../src/core/starters';
import { accountStarter, configDirFromText } from '../../src/core/limits';
import { busySessions, descendants, parsePs, processList } from '../../src/core/sleep';
import { installHooks, reportCommand, startCommand } from '../../src/core/starters';
import { cleanEnv } from '../../src/core/tmux';

// The host is one plain script (it is copied next to the data, so it survives an update of the extension):
// what it shares with the extension is written twice, and held together here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const host = require(path.resolve(__dirname, '../../../resources/ptyhost.js')) as {
  VERSION: number;
  quote(value: string, win?: boolean): string;
  shellFor(command: string, win?: boolean): { file: string; args: string[] };
  keySeq(name: string, appCursor: boolean): string;
  sleepFeed(z: { line: string; pendingEnter: boolean }, data: string): string;
  wakeCommand(cmd: string, line: string, win?: boolean): string;
  plainTail(buf: string, lines?: number): string;
};

test('the host script and the extension speak the same version, quote alike and start the same shell', () => {
  assert.equal(host.VERSION, HOST_VERSION);
  for (const win of [false, true]) {
    for (const text of ['gewoon', "it's", 'zeg "hoi"', 'a b\nc', '$HOME `x` %PATH%', 'a\u201ab\u201bc\u2018d\u2019', '']) assert.equal(host.quote(text, win), shellQuote(text, win), `${win ? 'win' : 'mac'}: ${text}`);
    for (const cmd of ['', "claude --resume abc --settings 'C:/x y/h.json'"]) assert.deepEqual(host.shellFor(cmd, win), shellFor(cmd, win));
  }
});

test('keys by their tmux names; arrows follow the mode the program asked for', () => {
  assert.equal(host.keySeq('Enter', false), '\r');
  assert.equal(host.keySeq('Escape', false), '\x1b');
  assert.equal(host.keySeq('Down', false), '\x1b[B');
  assert.equal(host.keySeq('Up', true), '\x1bOA');
  assert.equal(host.keySeq('x', false), 'x');
  assert.equal(host.keySeq('Onbekend', false), '');
});

test('a sleeping session: typing makes the line, Enter ends it, a paste of several lines stays one message', () => {
  const z = { line: '', pendingEnter: false };
  assert.equal(host.sleepFeed(z, 'hoi'), 'hoi');
  assert.equal(host.sleepFeed(z, '\x7f'), '\b \b');
  assert.equal(z.line, 'ho');
  assert.equal(host.sleepFeed(z, '\x1b[A\x1b[I\x1bOB'), '', 'arrows and focus reports are no text');
  host.sleepFeed(z, '\r');
  assert.deepEqual(z, { line: 'ho', pendingEnter: true });
  const paste = { line: '', pendingEnter: false };
  host.sleepFeed(paste, 'een\r\ntwee\rdrie\r');
  assert.deepEqual(paste, { line: 'een\ntwee\ndrie', pendingEnter: true });
  const empty = { line: '', pendingEnter: false };
  host.sleepFeed(empty, '\x7f\x03\r');
  assert.deepEqual(empty, { line: '', pendingEnter: true }, 'backspace on nothing and Ctrl+C change nothing');
});

test('waking: what was typed is the first message, quoted for the shell of the system', () => {
  assert.equal(host.wakeCommand('claude --resume x', '', false), 'claude --resume x');
  assert.equal(host.wakeCommand('claude --resume x', '   \n', false), 'claude --resume x');
  assert.equal(host.wakeCommand('claude --resume x', "ga door, 't is goed", false), "claude --resume x 'ga door, '\\''t is goed'");
  assert.equal(host.wakeCommand('claude --resume x', "ga door, 't is \"goed\"", true), "claude --resume x 'ga door, ''t is \u201dgoed\u201d'");
  assert.equal(host.wakeCommand('claude --resume x', '-geen optie', false), "claude --resume x ' -geen optie'");
});

test('without a terminal to ask, the screen is the end of the output without its codes', () => {
  assert.equal(host.plainTail('\x1b[2J\x1b[H\x1b[1mKop\x1b[0m\r\nregel \x1b]0;titel\x07twee\r\n'), 'Kop\nregel twee\n');
});

test('Windows: every process is asked of PowerShell and read like ps', () => {
  assert.equal(processList(false).file, '/bin/ps');
  const win = processList(true);
  assert.equal(win.file, 'powershell.exe');
  assert.ok(win.args.includes('-NoProfile'));
  const procs = parsePs('4 0 System\r\n812 4 smss.exe\r\n5120 3000 powershell.exe -NoLogo -EncodedCommand YQ==\r\n5200 5120 "C:\\Users\\x\\.local\\bin\\claude.exe" --resume abc\r\n5300 5200 "C:\\Program Files\\Git\\bin\\bash.exe" -c -l "source /c/Users/x/.claude/shell-snapshots/snapshot-bash-1.sh && eval \'npm test\'"\r\n');
  assert.equal(procs.length, 5);
  assert.deepEqual(descendants(procs, 5120), [5200, 5300]);
  assert.deepEqual([...busySessions(procs, new Map([['s_a', 5120], ['s_b', 812]]))], ['s_a'], 'a command of the agent runs below the shell of the session');
});

test('Windows: an account is a PowerShell line, and its folder is read back from it (also with a space in the path)', () => {
  const st = accountStarter('Werk', 'C:\\Users\\Jan Jansen\\.claude-werk', true);
  assert.equal(st.start, "$env:CLAUDE_CONFIG_DIR='C:\\Users\\Jan Jansen\\.claude-werk'; $env:CLAUDE_CODE_OAUTH_TOKEN=''; claude --dangerously-skip-permissions");
  assert.ok(st.resume.endsWith('--resume {id}'));
  assert.equal(configDirFromText(st.start, 'C:\\Users\\Jan Jansen'), 'C:\\Users\\Jan Jansen\\.claude-werk');
  assert.equal(configDirFromText('$env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\\.claude2"; claude', 'C:\\Users\\x'), 'C:\\Users\\x\\.claude2');
  assert.equal(configDirFromText("CLAUDE_CONFIG_DIR='/Users/x y/.claude-werk' claude", '/Users/x y'), '/Users/x y/.claude-werk');
  const s = { key: 's_1', starter: 'Werk', kind: 'claude' as const, cwd: 'C:\\p', name: 'x', stopped: false, autoName: null, agentId: 'abc-1' };
  assert.ok(startCommand(st, s, { claudeSettings: 'C:/d/bin/claude-hooks.json' }).includes('claude --dangerously-skip-permissions --session-id abc-1 --settings '));
});

test('Windows: a session gets the environment of the editor, without what belongs to the editor or to a running Claude session', () => {
  const env = cleanEnv({
    PATH: 'C:\\Windows', SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\x\\AppData\\Roaming', CLAUDE_CONFIG_DIR: 'D:\\claude', CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Git\\bin\\bash.exe',
    ANTHROPIC_MODEL: 'x', VSCODE_PID: '1', ELECTRON_RUN_AS_NODE: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SSE_PORT: '5', WERKPLEK_KEY: 's_old', TERM_PROGRAM: 'vscode',
  }, true);
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_MODEL', 'APPDATA', 'CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR', 'PATH', 'SystemRoot', 'TERM']);
});

test('Windows: the hooks run the PowerShell twin of the hook script by its full path, the same line in Git Bash and in PowerShell', () => {
  assert.equal(reportCommand('C:\\Users\\Jan Jansen\\AppData\\Roaming\\Werkplek\\bin', true), 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:/Users/Jan Jansen/AppData/Roaming/Werkplek/bin/report.ps1"');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-hooks-'));
  try {
    const out = installHooks(data, path.resolve(__dirname, '../../../resources'), true);
    const settings = JSON.parse(fs.readFileSync(out.claudeSettings, 'utf8')) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const cmd = settings.hooks.Stop[0].hooks[0].command;
    assert.ok(cmd.startsWith('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "'), cmd);
    assert.ok(cmd.endsWith('/bin/report.ps1" waiting'), cmd);
    assert.ok(!cmd.includes('$'), 'nothing for a shell to expand');
    const script = fs.readFileSync(path.join(data, 'bin', 'report.ps1'), 'utf8');
    // eslint-disable-next-line no-control-regex
    assert.ok(/^[\x00-\x7f]*$/.test(script), 'report.ps1 is ASCII only: Windows PowerShell 5 reads a file without BOM in the system code page');
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

test('Windows: every character PowerShell reads as a single quote is doubled, so no text can end its own quotes', () => {
  assert.equal(shellQuote('a\u201ab\u201bc\u2018d\u2019e\'f', true), "'a''b''c''d''e''f'");
});

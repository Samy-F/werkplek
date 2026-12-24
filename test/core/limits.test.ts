import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { accountSlug, accountStarter, configDirFromText, limitResetAt, makeAccountDir, rotationTarget, screenHitLimit, stateFileOf, trustFolder } from '../../src/core/limits';
import { resumeCommand, startCommand } from '../../src/core/starters';

const screen = (...bottom: string[]): string => ['● Ik pas de tests aan.', '', ...bottom, '', '────', '❯ ', '────', '  ⏵⏵ bypass permissions on'].join('\n');

test('the limit messages of Claude Code are seen at the bottom of the screen', () => {
  assert.ok(screenHitLimit(screen("  ⎿  You've hit your usage limit · resets 6pm (Europe/Amsterdam)")));
  assert.ok(screenHitLimit(screen('  ⎿  You’ve hit your session limit ∙ resets 3am')));
  assert.ok(screenHitLimit(screen("You've hit your weekly limit")));
  assert.ok(screenHitLimit(screen('5-hour limit reached ∙ resets 2pm')));
  assert.ok(!screenHitLimit(screen('● Klaar: alle tests slagen.')));
  assert.ok(!screenHitLimit(screen('● De rate limit van de API staat op 100 per minuut.')), 'talk about limits is no limit');
  assert.ok(!screenHitLimit(screen("● Claude toont dan \"You've hit your usage limit\".")), 'an answer that quotes it is no limit');
  assert.ok(!screenHitLimit(screen("● You've hit your usage limit is de tekst die we zoeken.")), 'an answer line is no limit');
});

test('an old limit message high up does not count once the chat went on', () => {
  const old = ["You've hit your usage limit · resets 6pm", ...Array.from({ length: 20 }, (_, i) => `● regel ${i}`)];
  assert.ok(!screenHitLimit(screen(...old)));
});

test('a chat rotates to the next free account, and back to the first once its limit is over', () => {
  const c = (name: string) => ({ name, kind: 'claude' as const, start: name, resume: '' });
  const all = [c('Claude 2'), c('Werk'), c('Claude 3')];
  const ring = ['Claude 2', 'Werk', 'Claude 3'];
  const now = 1000;
  assert.equal(rotationTarget('Claude 2', ring, all, {}, now), 'Werk');
  assert.equal(rotationTarget('Werk', ring, all, { 'Claude 2': 5000 }, now), 'Claude 3');
  assert.equal(rotationTarget('Claude 3', ring, all, { 'Claude 2': 5000, Werk: 5000 }, now), null, 'all out: it waits');
  assert.equal(rotationTarget('Claude 3', ring, all, { 'Claude 2': 500, Werk: 5000 }, now), 'Claude 2', 'the first is free again');
  assert.equal(rotationTarget('Werk', ['Claude 2', 'Werk'], all, {}, now), 'Claude 2', 'with one reserve it goes back and forth');
  assert.equal(rotationTarget('Claude 2', ['Claude 2', 'Weg'], all, {}, now), null, 'a reserve that is gone does not count');
  assert.equal(rotationTarget('Claude 3', ['Claude 2', 'Werk'], all, {}, now), 'Claude 2', 'a chat outside the rotation starts at its beginning');
});

test('the reset time of a limit screen is read in local time', () => {
  const now = new Date(2026, 11, 17, 13, 0);
  assert.equal(limitResetAt(screen("You've hit your session limit · resets 3pm (Europe/Amsterdam)"), now), new Date(2026, 11, 17, 15, 0).getTime());
  assert.equal(limitResetAt(screen("You've hit your usage limit · resets 9:30am"), now), new Date(2026, 11, 18, 9, 30).getTime(), 'past today: tomorrow');
  assert.equal(limitResetAt(screen("You've hit your weekly limit · resets Dec 20, 9am"), now), new Date(2026, 11, 20, 9, 0).getTime());
  assert.equal(limitResetAt(screen('Your limit will reset at 15:00'), now), new Date(2026, 11, 17, 15, 0).getTime());
  assert.equal(limitResetAt(screen("You've hit your usage limit"), now), null);
});

test('a new account gets a plain folder name and a starter with its own config dir', () => {
  assert.equal(accountSlug('Claude 3'), 'claude-3');
  assert.equal(accountSlug('  Één Twee! '), 'een-twee');
  assert.equal(accountSlug('!!!'), null);
  const st = accountStarter('Claude 3', '/Users/x/.claude-claude-3', false);
  assert.equal(st.kind, 'claude');
  const s = { key: 's_1', starter: 'Claude 3', kind: 'claude' as const, cwd: '/p', name: 'x', stopped: false, autoName: null, agentId: 'abc-1' };
  const start = startCommand(st, s, { claudeSettings: '/h.json' });
  assert.ok(start.startsWith("CLAUDE_CONFIG_DIR='/Users/x/.claude-claude-3' CLAUDE_CODE_OAUTH_TOKEN= "));
  assert.ok(start.includes('claude --dangerously-skip-permissions --session-id abc-1'));
  assert.ok(resumeCommand(st, s, { claudeSettings: '/h.json' }, true).includes('--resume abc-1 --settings'));
});

// (Windows links folders as junctions: its own test is in windows.test.ts)
test('the folder of a new account takes over the settings of its source account, never its login', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-acc-'));
  try {
    for (const d of ['projects', 'skills']) fs.mkdirSync(path.join(home, '.claude', d), { recursive: true });
    const src = path.join(home, '.claude2');
    fs.mkdirSync(path.join(src, 'brandkits'), { recursive: true });
    fs.mkdirSync(path.join(src, 'cache'), { recursive: true });
    fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(src, 'projects'));
    fs.writeFileSync(path.join(src, 'settings.json'), '{"hooks":{}}');
    fs.writeFileSync(path.join(src, 'CLAUDE.md'), '# eigen regels');
    fs.writeFileSync(path.join(src, 'daemon.log'), 'x');
    fs.writeFileSync(path.join(src, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'a@b' }, userID: 'u', cachedGrowthBookFeatures: {}, hasCompletedOnboarding: true, theme: 'dark',
      mcpServers: { todoist: { command: 'x' } }, projects: { '/p': { hasTrustDialogAccepted: true, allowedTools: ['Bash'], lastCost: 3, lastSessionId: 'z' } },
    }));
    const dir = makeAccountDir(home, 'claude-3', src);
    assert.equal(dir, path.join(home, '.claude-claude-3'));
    assert.equal(fs.readlinkSync(path.join(dir, 'projects')), path.join(home, '.claude', 'projects'), 'what the source links, the new one links');
    assert.equal(fs.readlinkSync(path.join(dir, 'brandkits')), path.join(src, 'brandkits'), 'the source\'s own folders are shared with it');
    assert.equal(fs.readlinkSync(path.join(dir, 'skills')), path.join(home, '.claude', 'skills'), 'shared with ~/.claude where the source has nothing');
    assert.ok(!fs.existsSync(path.join(dir, 'cache')), 'runtime stays its own');
    assert.ok(!fs.existsSync(path.join(dir, 'daemon.log')));
    assert.ok(!fs.lstatSync(path.join(dir, 'settings.json')).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '# eigen regels');
    const state = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
    assert.deepEqual(state, { hasCompletedOnboarding: true, theme: 'dark', mcpServers: { todoist: { command: 'x' } }, projects: { '/p': { allowedTools: ['Bash'], hasTrustDialogAccepted: true } } });
    assert.throws(() => makeAccountDir(home, 'claude-3', src), /bestaat al/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the config dir of a launcher is read from its command or shell function; none = ~/.claude', () => {
  assert.equal(configDirFromText('claude2 () {\n\tCLAUDE_CONFIG_DIR="$HOME/.claude2" CLAUDE_CODE_OAUTH_TOKEN= exec claude "$@"\n}', '/Users/x'), '/Users/x/.claude2');
  assert.equal(configDirFromText("CLAUDE_CONFIG_DIR='/Users/x/.claude-werk' claude", '/Users/x'), '/Users/x/.claude-werk');
  assert.equal(configDirFromText('CLAUDE_CONFIG_DIR=~/.claude3 claude', '/Users/x'), '/Users/x/.claude3');
  assert.equal(configDirFromText('claude --verbose', '/Users/x'), path.join('/Users/x', '.claude'));
});

test('a folder is trusted in the state of the account a chat moves to', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
  const file = path.join(dir, '.claude.json');
  assert.equal(trustFolder(file, '/a'), false, 'no state file: nothing is made');
  fs.writeFileSync(file, JSON.stringify({ oauthAccount: { x: 1 }, projects: { '/a': { allowedTools: ['x'] } } }));
  assert.equal(trustFolder(file, '/a'), true);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(state.projects['/a'], { allowedTools: ['x'], hasTrustDialogAccepted: true });
  assert.deepEqual(state.oauthAccount, { x: 1 });
  assert.equal(trustFolder(file, '/a'), false, 'already trusted: not written again');
  assert.equal(stateFileOf(path.join('/h', '.claude'), '/h'), path.join('/h', '.claude.json'));
  assert.equal(stateFileOf(path.join('/h', '.claude-werk'), '/h'), path.join('/h', '.claude-werk', '.claude.json'));
});

test('a limit message with an answer under it is history: the chat went on after it', () => {
  const went = ["  ⎿  You've hit your session limit · resets 3pm", '❯ ga verder', '● Ik ga verder waar ik was.', '● Klaar.'];
  assert.ok(!screenHitLimit(screen(...went)), 'the old message must not move the chat again');
  assert.ok(!screenHitLimit(screen("You've hit your usage limit · resets 6pm", '\u23fa Verder.')), 'the bullet of Claude Code on a Mac');
  assert.ok(screenHitLimit(screen('● Eerder antwoord.', "  ⎿  You've hit your session limit · resets 3pm")), 'an answer above it changes nothing');
});

test('the reset time is counted from the moment the limit was hit, not from when the screen is read', () => {
  const hit = new Date(2026, 11, 19, 14, 0);
  // Read two days later (a window that was closed, an old mark): still 3pm of that day, which lies behind us by now.
  assert.equal(limitResetAt(screen("You've hit your session limit · resets 3pm"), hit), new Date(2026, 11, 19, 15, 0).getTime());
  assert.equal(limitResetAt(screen("You've hit your weekly limit · resets Dec 18, 9am"), hit), new Date(2026, 11, 18, 9, 0).getTime(), 'a date that passed is a reset that passed, not next year');
  assert.equal(limitResetAt(screen("You've hit your weekly limit · resets Jan 2, 9am"), new Date(2026, 11, 30, 10, 0)), new Date(2027, 0, 2, 9, 0).getTime(), 'the year turned in between');
  assert.equal(limitResetAt(screen('● Ik reset 2 bestanden.', "You've hit your usage limit · resets 6pm"), hit), new Date(2026, 11, 19, 18, 0).getTime(), 'a "reset" that is no time is passed over');
});

test('the first account keeps its state one folder up; a new account takes over that one, not a stale copy inside', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-state-'));
  try {
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.claude.json'), JSON.stringify({ theme: 'oud' }));
    const old = new Date(Date.now() - 60 * 24 * 60 * 60_000);
    fs.utimesSync(path.join(home, '.claude', '.claude.json'), old, old);
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ theme: 'nu', oauthAccount: { geheim: 1 } }));
    assert.equal(stateFileOf(path.join(home, '.claude'), home), path.join(home, '.claude.json'));
    const dir = makeAccountDir(home, 'nieuw');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')), { theme: 'nu' });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

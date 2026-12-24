import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEYS, keysFor, readScreen } from '../../src/core/accountswitch';

// The screens as Claude Code 2.1.348 drew them (captured 16 dec 2026).
const OTHER = `  This session belongs to another account
  Started as    another account
  Logged in as  someone (Powergiants)
  ❯ Exit Claude Code
    Change login
    Copy to someone (Powergiants) and continue
  enter to confirm · esc to exit`;
const CONFIRM = `  Copy this session to someone (Powergiants)?
  Continuing this conversation in a new account shares its history
    Continue
  ❯ Go Back
  enter to confirm · esc to cancel`;
const TRUST = ` Quick safety check: Is this a project you created or one you trust?
 ❯ No, exit
   Yes, I trust this folder
 enter to confirm · esc to cancel`;
const READY = `∷ Copied to someone (Powergiants). The original stays with the account that started it.
────────────────
❯ 
────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)`;

test('the screens of an account switch are told apart', () => {
  assert.equal(readScreen(OTHER), 'otherAccount', 'its "❯ Exit" line is not the input line');
  assert.equal(readScreen(CONFIRM), 'copyConfirm');
  assert.equal(readScreen(TRUST), 'trust');
  assert.equal(readScreen(READY), 'ready');
  assert.equal(readScreen('> '), 'ready', 'an agent that prompts with ">"');
  assert.equal(readScreen('────\n❯\u00a0Try "edit <filepath> to…"\n────'), 'ready', 'the input line with its grey hint');
  assert.equal(readScreen(''), 'loading');
  assert.equal(readScreen('Resuming conversation…'), 'loading');
});

test('the words of a question in the conversation above are no question', () => {
  const quoted = ['● Claude toont dan: "This session belongs to another account" en "Copy this session to … Go Back".', '', ...READY.split('\n')].join('\n');
  assert.equal(readScreen(quoted), 'ready');
});

test('an unknown menu is a question for the owner, not an input line', () => {
  const menu = `  Do you want to continue?
  ❯ Yes
    No, exit Claude Code
  enter to confirm · esc to cancel`;
  assert.equal(readScreen(menu), 'question');
});

test('the keys are counted from where the cursor stands', () => {
  assert.deepEqual(keysFor('otherAccount', OTHER), ['Down', 'Down', 'Enter']);
  assert.deepEqual(keysFor('copyConfirm', CONFIRM), ['Up', 'Enter']);
  assert.deepEqual(keysFor('trust', TRUST), ['Down', 'Enter']);
  assert.deepEqual(keysFor('otherAccount', OTHER.replace('  ❯ Exit Claude Code\n    Change login', '    Exit Claude Code\n  ❯ Change login')), ['Down', 'Enter'], 'half answered');
  assert.deepEqual(keysFor('trust', 'nothing to read'), KEYS.trust);
});

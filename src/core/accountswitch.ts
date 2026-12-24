// What Claude Code shows after a chat was started again with another account, and what to press.

/** Claude asks this when the conversation was started by another account (another organisation). */
export const OTHER_ACCOUNT = 'This session belongs to another account';
/** The second question of the copy: Continue (above) or Go Back (chosen). */
export const COPY_CONFIRM = 'Copy this session to';
export const TRUST = 'Yes, I trust this folder';

/** question: a menu of Claude that is none of the known ones (the owner must answer it). */
export type Screen = 'otherAccount' | 'copyConfirm' | 'trust' | 'question' | 'ready' | 'loading';

/** The footer under every menu of Claude Code: "enter to confirm · esc to exit/cancel". */
const MENU = /enter to (?:confirm|select)\s*·\s*esc to/i;

/**
 * The bottom of a screen: the menu or input line Claude draws now. The conversation above it (a resumed chat
 * can quote these very questions) does not count.
 */
export function bottomOf(text: string, lines = 14): string[] {
  const all = text.split('\n').map(l => l.replace(/\s+$/, ''));
  while (all.length && !all[all.length - 1].trim()) all.pop();
  return all.slice(-lines);
}

/** Reads the screen of a session that is coming up with another account. */
export function readScreen(text: string): Screen {
  const bottom = bottomOf(text);
  const tail = bottom.join('\n');
  // A question is a menu with its footer at the very bottom; its words alone (in the conversation) are none.
  if (bottom.slice(-3).some(l => MENU.test(l))) {
    if (tail.includes(COPY_CONFIRM) && tail.includes('Go Back')) return 'copyConfirm';
    if (tail.includes(OTHER_ACCOUNT)) return 'otherAccount';
    if (tail.includes(TRUST)) return 'trust';
    return 'question';
  }
  // The input line of Claude Code (❯) or of an agent that prompts with ">".
  // (Claude's line may hold a grey hint after ❯, with a no-break space; its status line says bypass permissions.)
  if (/^\s*❯/m.test(tail) || /^\s*>\s*$/m.test(tail) || tail.includes('⏵⏵')) return 'ready';
  return 'loading';
}

/** The option each question is answered with. */
const CHOICE: Record<'otherAccount' | 'copyConfirm' | 'trust', RegExp> = {
  otherAccount: /^\s*(?:❯\s*)?Copy to\b/,
  copyConfirm: /^\s*(?:❯\s*)?Continue\s*$/,
  trust: /^\s*(?:❯\s*)?Yes, I trust this folder/,
};

/** The keys that answer each question when the menu cannot be read (the order of Claude Code 2.1). */
export const KEYS: Record<'otherAccount' | 'copyConfirm' | 'trust', string[]> = {
  otherAccount: ['Down', 'Down', 'Enter'],
  copyConfirm: ['Up', 'Enter'],
  trust: ['Down', 'Enter'],
};

/**
 * The keys that pick the wanted option of a question, counted from where the cursor (❯) stands now: a menu
 * that was half answered, or that got an option more, is still answered right.
 */
export function keysFor(screen: 'otherAccount' | 'copyConfirm' | 'trust', text: string): string[] {
  const bottom = bottomOf(text);
  const at = bottom.findIndex(l => /^\s*❯/.test(l));
  const want = bottom.findIndex(l => CHOICE[screen].test(l));
  if (at < 0 || want < 0 || Math.abs(want - at) > 6) return KEYS[screen];
  const step = want > at ? 'Down' : 'Up';
  return [...Array.from({ length: Math.abs(want - at) }, () => step), 'Enter'];
}

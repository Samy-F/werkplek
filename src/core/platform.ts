import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Windows has no tmux, no keychain and no Vandaag. There the sessions live in a small host process of our
 * own (see ptyhost.ts and resources/ptyhost.js), there are no todos, and data sits in %APPDATA%\Werkplek.
 * WERKPLEK_HOST=pty runs that host on a Mac as well (tests).
 */
export const IS_WIN = process.platform === 'win32';

/** Which keeper of sessions: tmux on a Mac, our own pty host on Windows (or when asked). */
export function hostKind(): 'tmux' | 'pty' {
  return IS_WIN || process.env.WERKPLEK_HOST === 'pty' ? 'pty' : 'tmux';
}

/** Todoist and the menu bar app Vandaag exist on the owner's Mac only. */
export const HAS_TODOIST = !IS_WIN;
export const HAS_VANDAAG = !IS_WIN;

/** Forward slashes on Windows: the path also goes into the hook command, which Git Bash runs. */
export function defaultDataDir(): string {
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Werkplek').replace(/\\/g, '/');
  return path.join(os.homedir(), 'Library/Application Support/Vandaag/werkplek');
}

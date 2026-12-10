import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type { Spawn } from './views';

/** What keeps the sessions alive: tmux on a Mac, our own pty host on Windows. */
export interface Host {
  alive(): Promise<Set<string>>;
  start(key: string, cwd: string, command: string, env: Record<string, string>): Promise<void>;
  created(): Promise<Map<string, number>>;
  survives(key: string, ms: number): Promise<boolean>;
  stop(key: string): Promise<void>;
  viewers(key: string): Promise<number>;
  /** What a view opens to look at a session, and how it is opened. */
  attachCommand(key: string): { file: string; args: string[] };
  spawn: Spawn;
}

export const TMUX_BIN = '/opt/homebrew/bin/tmux';

/**
 * The environment every tmux call and every session starts from. Whoever starts the server first
 * decides what its sessions inherit, so nothing of the launching process (CLAUDE_CONFIG_DIR of a
 * Claude session, for one) may leak in. ~/.zshrc builds the rest: sessions run in a login shell.
 */
export function cleanEnv(): Record<string, string> {
  if (process.platform === 'win32') {
    // Windows needs most of what it gave the editor (SystemRoot, APPDATA, PATH, ...): only what belongs to the editor or a Claude session goes.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || /^(VSCODE_|ELECTRON_|CLAUDE|CHROME_|TERM_PROGRAM|WERKPLEK_)/i.test(k)) continue;
      env[k] = v;
    }
    env.TERM = 'xterm-256color';
    return env;
  }
  const user = os.userInfo().username;
  const env: Record<string, string> = {
    HOME: os.homedir(), USER: user, LOGNAME: user, SHELL: '/bin/zsh',
    LANG: process.env.LANG || 'en_US.UTF-8', TERM: 'xterm-256color',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
  };
  // What macOS gives every app and no shell start file rebuilds: without the ssh agent an agent cannot `git push`.
  for (const name of ['SSH_AUTH_SOCK', 'TMPDIR']) if (process.env[name]) env[name] = process.env[name] as string;
  return env;
}

/** Sessions live on our own tmux server, with our own config; the owner's tmux is never touched. */
export class Tmux implements Host {
  private readonly bin: string;
  readonly spawn: Spawn;
  constructor(private readonly o: { server: string; config: string; bin?: string; spawn?: Spawn }) {
    this.bin = o.bin ?? TMUX_BIN;
    this.spawn = o.spawn ?? (() => { throw new Error('Geen terminal beschikbaar'); });
  }

  private run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.bin, ['-L', this.o.server, '-f', this.o.config, ...args], { env: cleanEnv(), timeout: 5000 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim())); else resolve(stdout);
      });
    });
  }

  /** The keys of the sessions that exist right now. No server = none. */
  async alive(): Promise<Set<string>> {
    try { return new Set((await this.run(['list-sessions', '-F', '#{session_name}'])).split('\n').filter(Boolean)); }
    catch { return new Set(); }
  }

  /**
   * Starts a session that runs `command` in a login shell (an empty command = just the shell).
   * A key that already exists is fine: another window was first.
   */
  async start(key: string, cwd: string, command: string, env: Record<string, string>): Promise<void> {
    let isDir = false;
    try { isDir = fs.statSync(cwd).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new Error(`Map bestaat niet meer: ${cwd}`);   // tmux would silently start in the home folder
    const args = ['new-session', '-d', '-s', key, '-x', '200', '-y', '50', '-c', cwd];
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
    args.push('/bin/zsh', ...(command ? ['-ilc', command] : ['-il']));
    try { await this.run(args); } catch (e) {
      if (!/duplicate session/.test((e as Error).message)) throw e;
    }
    // Someone else may have started this server without our config.
    try { await this.run(['source-file', this.o.config]); } catch { /* the session ended already */ }
  }

  /** When each living session started, in seconds since 1970. */
  async created(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    try {
      for (const line of (await this.run(['list-sessions', '-F', '#{session_name} #{session_created}'])).split('\n')) {
        const [name, at] = line.split(' ');
        if (name && Number(at) > 0) out.set(name, Number(at));
      }
    } catch { /* no server */ }
    return out;
  }

  /** False when the session is gone again within `ms`: its command failed at once (a resume that found no conversation, a missing program). */
  async survives(key: string, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      if (!(await this.alive()).has(key)) return false;
      if (Date.now() >= until) return true;
      await new Promise(r => setTimeout(r, 100));
    }
  }

  async stop(key: string): Promise<void> {
    try { await this.run(['kill-session', '-t', `=${key}`]); } catch { /* already gone */ }
  }

  /** How many views are attached to this session, in any window. */
  async viewers(key: string): Promise<number> {
    try { return (await this.run(['list-clients', '-t', `=${key}`, '-F', 'x'])).split('\n').filter(Boolean).length; }
    catch { return 0; }
  }

  /** The program and arguments a view runs to look at this session (`tmux attach`). Closing the view stops nothing. */
  attachCommand(key: string): { file: string; args: string[] } {
    return { file: this.bin, args: ['-L', this.o.server, '-f', this.o.config, 'attach', '-t', `=${key}`] };
  }

  /** What an editor terminal runs to look at this session. Closing it stops nothing. */
  viewArgs(key: string): { shellPath: string; shellArgs: string[] } {
    return { shellPath: this.bin, shellArgs: ['-L', this.o.server, '-f', this.o.config, 'attach', '-t', `=${key}`] };
  }

  /** The tab name of this session's view (the editor shows it when its tab title is ${sequence}). */
  async setTitle(key: string, title: string): Promise<void> {
    try {
      await this.run(['set-option', '-t', `=${key}:`, 'set-titles', 'on']);
      await this.run(['set-option', '-t', `=${key}:`, 'set-titles-string', title.replace(/#/g, '##').replace(/%/g, '%%')]);   // tmux reads # as a format and % as a date code
    } catch { /* the session is gone */ }
  }
}

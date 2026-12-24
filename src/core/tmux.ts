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
  /** Starts a session that sleeps: no agent runs, Enter in its window starts the command in <statusDir>/<key>.sleep. */
  startAsleep(key: string, cwd: string, env: Record<string, string>, sleeper: Sleeper): Promise<void>;
  /** A running session falls asleep: its process ends, the session and every view on it stay. */
  fallAsleep(key: string, cwd: string, env: Record<string, string>, sleeper: Sleeper): Promise<void>;
  /** Presses Enter in a session (wakes a sleeping one without a message). */
  enter(key: string): Promise<void>;
  /** The process each living session runs right now, by key (the agent itself under tmux; the shell around it on Windows). */
  panePids(): Promise<Map<string, number>>;
  panePid(key: string): Promise<number | null>;
  /** What the session's screen shows now ('' when it is gone). */
  capture(key: string): Promise<string>;
  /** Presses keys in the session, by their tmux names: Up, Down, Enter, Escape. */
  press(key: string, ...keys: string[]): Promise<void>;
  /** Types text in the session and sends it. */
  type(key: string, text: string): Promise<void>;
}

/** What holds the place of a session that sleeps: the script tmux runs (resources/sleep.sh) and the folder with <key>.sleep. */
export interface Sleeper { script: string; statusDir: string; }

export const TMUX_BIN = '/opt/homebrew/bin/tmux';

/** Windows: variables of the editor, of the Werkplek itself, and those a running Claude session hands its own children. */
const WIN_NOT_PASSED = /^(?:VSCODE_|ELECTRON_|CHROME_|TERM_PROGRAM|WERKPLEK_)|^(?:CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SSE_PORT|CLAUDE_CODE_SESSION\w*|CLAUDE_CODE_EXECPATH|CLAUDE_CODE_REMOTE\w*|CLAUDE_PROJECT_DIR|CLAUDE_ENV_FILE|CLAUDE_PLUGIN_ROOT)$/i;

/**
 * The environment every tmux call and every session starts from. Whoever starts the server first
 * decides what its sessions inherit, so nothing of the launching process (CLAUDE_CONFIG_DIR of a
 * Claude session, for one) may leak in. ~/.zshrc builds the rest: sessions run in a login shell.
 */
export function cleanEnv(from: NodeJS.ProcessEnv = process.env, win = process.platform === 'win32'): Record<string, string> {
  if (win) {
    // Windows has no login shell that builds the environment again: a session gets what the editor got
    // (SystemRoot, APPDATA, PATH, and what the owner set for Claude Code himself: CLAUDE_CONFIG_DIR,
    // CLAUDE_CODE_GIT_BASH_PATH, ...). Only what belongs to the editor or to one running Claude session goes.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(from)) {
      if (v === undefined || WIN_NOT_PASSED.test(k)) continue;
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

/** tmux would silently start in the home folder. */
function checkDir(cwd: string): void {
  let isDir = false;
  try { isDir = fs.statSync(cwd).isDirectory(); } catch { /* missing */ }
  if (!isDir) throw new Error(`Map bestaat niet meer: ${cwd}`);
}

/** What tmux says when its server does not run (no sessions), as opposed to a call that failed. */
const NO_SERVER = /no server running|error connecting to|No such file or directory|no sessions/i;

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

  /**
   * The keys of the sessions that exist right now. No server = none. A call that failed for another reason
   * (it timed out on a busy Mac) is asked once more: "none" would make every session look dead.
   */
  async alive(): Promise<Set<string>> {
    for (let attempt = 0; ; attempt++) {
      try { return new Set((await this.run(['list-sessions', '-F', '#{session_name}'])).split('\n').filter(Boolean)); }
      catch (e) {
        if (attempt >= 1 || NO_SERVER.test((e as Error).message)) return new Set();
        await new Promise(r => setTimeout(r, 250));
      }
    }
  }

  /**
   * Starts a session that runs `command` in a login shell (an empty command = just the shell).
   * A key that already exists is fine: another window was first.
   */
  async start(key: string, cwd: string, command: string, env: Record<string, string>): Promise<void> {
    await this.startArgv(key, cwd, ['/bin/zsh', ...(command ? ['-ilc', command] : ['-il'])], env);
  }

  /** Starts a session that runs exactly `argv`, without a login shell (a sleeping session: see resources/sleep.sh). */
  async startArgv(key: string, cwd: string, argv: string[], env: Record<string, string>): Promise<void> {
    checkDir(cwd);
    const args = ['new-session', '-d', '-s', key, '-x', '200', '-y', '50', '-c', cwd];
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
    args.push(...argv);
    try { await this.run(args); } catch (e) {
      if (!/duplicate session/.test((e as Error).message)) throw e;
    }
    // Someone else may have started this server without our config.
    try { await this.run(['source-file', this.o.config]); } catch { /* the session ended already */ }
  }

  /**
   * Puts `argv` in the place of what the session runs now: that process ends, the session and every view
   * on it stay. This is how a session falls asleep without its window on the board closing.
   */
  async respawn(key: string, cwd: string, argv: string[], env: Record<string, string>): Promise<void> {
    checkDir(cwd);
    const args = ['respawn-pane', '-k', '-t', `=${key}:`, '-c', cwd];
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
    await this.run([...args, ...argv]);
  }

  private sleeperArgv(key: string, sleeper: Sleeper): string[] { return ['/bin/zsh', '-f', sleeper.script, sleeper.statusDir, key]; }

  async startAsleep(key: string, cwd: string, env: Record<string, string>, sleeper: Sleeper): Promise<void> {
    await this.startArgv(key, cwd, this.sleeperArgv(key, sleeper), env);
  }

  async fallAsleep(key: string, cwd: string, env: Record<string, string>, sleeper: Sleeper): Promise<void> {
    await this.respawn(key, cwd, this.sleeperArgv(key, sleeper), env);
  }

  /** Presses Enter in a session (wakes a sleeping one without a message). */
  async enter(key: string): Promise<void> {
    try { await this.run(['send-keys', '-t', `=${key}:`, 'Enter']); } catch { /* the session is gone */ }
  }

  /**
   * The process each living session runs right now (the agent, or the sleeper), by key. No server = none;
   * a call that failed for another reason throws: "none" would say that no agent has work going.
   */
  async panePids(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    try {
      for (const line of (await this.run(['list-panes', '-a', '-F', '#{session_name} #{pane_pid}'])).split('\n')) {
        const [name, pid] = line.split(' ');
        if (name && Number(pid) > 0 && !out.has(name)) out.set(name, Number(pid));
      }
    } catch (e) { if (!NO_SERVER.test((e as Error).message)) throw e; }
    return out;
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

  /** What the session's screen shows now ('' when it is gone). */
  async capture(key: string): Promise<string> {
    try { return await this.run(['capture-pane', '-p', '-t', `=${key}:`]); } catch { return ''; }
  }

  /** Presses keys in the session (tmux key names: Up, Down, Enter, Escape). */
  async press(key: string, ...keys: string[]): Promise<void> {
    try { await this.run(['send-keys', '-t', `=${key}:`, ...keys]); } catch { /* the session is gone */ }
  }

  /** Types text in the session and sends it (Enter apart, so the agent sees one finished line). */
  async type(key: string, text: string): Promise<void> {
    try {
      await this.run(['send-keys', '-t', `=${key}:`, '-l', text]);
      await new Promise(r => setTimeout(r, 300));
      await this.run(['send-keys', '-t', `=${key}:`, 'Enter']);
    } catch { /* the session is gone */ }
  }

  /** The process the session runs (the agent itself: the login shell execs it), or null. */
  async panePid(key: string): Promise<number | null> {
    try { const n = Number((await this.run(['display-message', '-p', '-t', `=${key}:`, '#{pane_pid}'])).trim()); return n > 0 ? n : null; }
    catch { return null; }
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

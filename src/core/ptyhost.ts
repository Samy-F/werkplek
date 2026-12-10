import { spawn as spawnChild } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Host, cleanEnv } from './tmux';
import type { Pty, Spawn } from './views';

/**
 * Sessions in our own host process (resources/ptyhost.js) instead of tmux: for Windows. The host is
 * started detached on first need and outlives the editor, so closing or reloading a window stops nothing.
 */
export class PtyHost implements Host {
  private starting: Promise<void> | null = null;
  readonly spawn: Spawn;

  constructor(private readonly o: {
    /** Named pipe (Windows) or socket file. */
    address: string;
    /** The host script, in a folder that stays the same when the extension updates. */
    script: string;
    /** The editor's app root: the host loads the editor's node-pty from there. */
    appRoot: string;
    /** The program that runs the host as node (the editor itself, with ELECTRON_RUN_AS_NODE). */
    exec?: string;
  }) {
    this.spawn = (_file, args, opts) => this.view(args[0], opts.cols, opts.rows);
  }

  /** One question, one answer. No host = null. */
  private ask(msg: object): Promise<Record<string, unknown> | null> {
    return new Promise(resolve => {
      const sock = net.connect(this.o.address);
      let buf = '';
      let done = false;
      const end = (v: Record<string, unknown> | null): void => { if (done) return; done = true; clearTimeout(t); sock.destroy(); resolve(v); };
      const t = setTimeout(() => end(null), 5000);
      sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(JSON.stringify(msg) + '\n'));
      sock.on('data', d => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { try { end(JSON.parse(buf.slice(0, nl))); } catch { end(null); } } });
      sock.on('error', () => end(null));
      sock.on('close', () => end(null));
    });
  }

  /** Starts the host when none answers, and waits until it does. */
  private ensure(): Promise<void> {
    this.starting ??= (async () => {
      if (await this.ask({ op: 'ping' })) return;
      const child = spawnChild(this.o.exec ?? process.execPath, [this.o.script, this.o.address, this.o.appRoot], {
        detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir(),
        env: { ...cleanEnv(), ELECTRON_RUN_AS_NODE: '1' },
      });
      child.unref();
      const until = Date.now() + 8000;
      while (Date.now() < until) {
        await new Promise(r => setTimeout(r, 100));
        if (await this.ask({ op: 'ping' })) return;
      }
      throw new Error('De sessiehost van de Werkplek start niet.');
    })().finally(() => { this.starting = null; });
    return this.starting;
  }

  async alive(): Promise<Set<string>> {
    const a = await this.ask({ op: 'list' });
    return new Set(((a?.sessions as { key: string }[] | undefined) ?? []).map(s => s.key));
  }

  async created(): Promise<Map<string, number>> {
    const a = await this.ask({ op: 'list' });
    return new Map(((a?.sessions as { key: string; created: number }[] | undefined) ?? []).map(s => [s.key, s.created]));
  }

  async start(key: string, cwd: string, command: string, env: Record<string, string>): Promise<void> {
    let isDir = false;
    try { isDir = fs.statSync(cwd).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new Error(`Map bestaat niet meer: ${cwd}`);
    await this.ensure();
    const { file, args } = shellFor(command);
    const a = await this.ask({ op: 'start', key, cwd, file, args, env: { ...cleanEnv(), ...env }, cols: 200, rows: 50 });
    if (!a?.ok) throw new Error(String(a?.error ?? 'De sessie startte niet.'));
  }

  async survives(key: string, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      if (!(await this.alive()).has(key)) return false;
      if (Date.now() >= until) return true;
      await new Promise(r => setTimeout(r, 100));
    }
  }

  async stop(key: string): Promise<void> { await this.ask({ op: 'stop', key }); }

  async viewers(key: string): Promise<number> { return Number((await this.ask({ op: 'viewers', key }))?.n ?? 0); }

  attachCommand(key: string): { file: string; args: string[] } { return { file: 'werkplek-host', args: [key] }; }

  /** A view on a session, shaped like a pty: the board does not know the difference. */
  private view(key: string, cols: number, rows: number): Pty {
    const dataCbs = new Set<(d: string) => void>();
    const exitCbs = new Set<(e: { exitCode: number }) => void>();
    let exited = false;
    const exit = (code: number): void => { if (exited) return; exited = true; for (const cb of exitCbs) cb({ exitCode: code }); };
    const sock = net.connect(this.o.address);
    let size: [number, number] = [cols, rows];
    let attached = false;
    const pending: string[] = [];
    const write = (obj: object): void => { const line = JSON.stringify(obj) + '\n'; if (attached) sock.write(line); else pending.push(line); };
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      sock.write(JSON.stringify({ op: 'attach', key, cols: size[0], rows: size[1] }) + '\n');
      attached = true;
      for (const line of pending.splice(0)) sock.write(line);
    });
    sock.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const m = JSON.parse(line) as { d?: string; exit?: number };
          if (typeof m.d === 'string') for (const cb of dataCbs) cb(m.d);
          else if (typeof m.exit === 'number') exit(m.exit);
        } catch { /* not a line of ours */ }
      }
    });
    sock.on('error', () => exit(1));
    sock.on('close', () => exit(0));
    return {
      onData: cb => { dataCbs.add(cb); return { dispose: () => dataCbs.delete(cb) }; },
      onExit: cb => { exitCbs.add(cb); return { dispose: () => exitCbs.delete(cb) }; },
      write: data => write({ i: data }),
      resize: (cols, rows) => { if (!attached) size = [cols, rows]; else write({ r: [cols, rows] }); },
      kill: () => { exited = true; sock.destroy(); },
    };
  }
}

/**
 * The program a session runs. Windows: PowerShell with the user's profile (aliases work), the command
 * passed encoded so no quote is ever read twice. Elsewhere (tests on a Mac): zsh as a login shell, like tmux.
 */
export function shellFor(command: string, win = process.platform === 'win32'): { file: string; args: string[] } {
  if (win) {
    const base = ['-NoLogo', '-ExecutionPolicy', 'Bypass'];
    if (!command) return { file: 'powershell.exe', args: base };
    return { file: 'powershell.exe', args: [...base, '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] };
  }
  return { file: '/bin/zsh', args: command ? ['-ilc', command] : ['-il'] };
}

/** Where the host listens: one pipe per user on Windows, a socket file in the data folder elsewhere. */
export function hostAddress(dataDir: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\werkplek-${os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  return path.join(dataDir, 'host.sock');
}

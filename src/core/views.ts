import * as path from 'node:path';
import { cleanEnv } from './tmux';

/** The part of node-pty the views use. */
export interface Pty {
  onData(cb: (data: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
export type Spawn = (file: string, args: string[], opts: { cols: number; rows: number; cwd: string; env: Record<string, string>; name: string }) => Pty;

/**
 * node-pty as the editor itself ships it: no dependency of our own and no native build. It lives in the
 * editor's asar archive; only an Electron process (the extension host, or the editor run as node) can load it.
 */
export function editorPty(appRoot: string): Spawn {
  // Loaded on the first terminal, not at start-up: an editor that moved it costs the terminals, not the whole extension.
  let pty: { spawn: Spawn } | null = null;
  return (file, args, opts) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    pty ??= require(path.join(appRoot, 'node_modules.asar', 'node-pty')) as { spawn: Spawn };
    return pty.spawn(file, args, opts);
  };
}

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.floor(Number.isFinite(n) ? n : lo)));

/**
 * The terminals on the board: each is a `tmux attach` on a session, in a pseudo terminal. A view is only a
 * window on a session: closing it (or the board) stops nothing. Output is gathered for a few milliseconds,
 * so a flood of output is a handful of messages and not thousands.
 */
export class Views {
  private readonly open = new Map<string, { pty: Pty; key: string; buffer: string; timer: NodeJS.Timeout | null; subs: { dispose(): void }[] }>();

  constructor(private readonly deps: {
    spawn: Spawn;
    attach: (key: string) => { file: string; args: string[] };
    send: (viewId: string, data: string) => void;
    ended: (viewId: string, key: string) => void;
    flushMs?: number;
  }) {}

  /** Opens a view with id `viewId` on session `key`. A second attach with the same id replaces the first. */
  attach(viewId: string, key: string, cols: number, rows: number): void {
    this.detach(viewId);
    const { file, args } = this.deps.attach(key);
    const env: Record<string, string> = { ...cleanEnv(), COLORTERM: 'truecolor' };
    const pty = this.deps.spawn(file, args, { name: 'xterm-256color', cols: clamp(cols, 2, 1000), rows: clamp(rows, 2, 500), cwd: env.HOME, env });
    const view = { pty, key, buffer: '', timer: null as NodeJS.Timeout | null, subs: [] as { dispose(): void }[] };
    const flush = (): void => {
      view.timer = null;
      if (!view.buffer) return;
      const out = view.buffer;
      view.buffer = '';
      this.deps.send(viewId, out);
    };
    view.subs.push(pty.onData(data => {
      view.buffer += data;
      if (!view.timer) view.timer = setTimeout(flush, this.deps.flushMs ?? 5);
    }));
    view.subs.push(pty.onExit(() => {
      flush();
      if (this.open.get(viewId) !== view) return;
      this.cleanup(viewId);
      this.deps.ended(viewId, key);
    }));
    this.open.set(viewId, view);
  }

  input(viewId: string, data: string): void { this.open.get(viewId)?.pty.write(data); }

  resize(viewId: string, cols: number, rows: number): void {
    try { this.open.get(viewId)?.pty.resize(clamp(cols, 2, 1000), clamp(rows, 2, 500)); } catch { /* it just ended */ }
  }

  /** Closes a view. The session keeps running. */
  detach(viewId: string): void {
    const view = this.open.get(viewId);
    if (!view) return;
    this.cleanup(viewId);
    try { view.pty.kill(); } catch { /* already gone */ }
  }

  private cleanup(viewId: string): void {
    const view = this.open.get(viewId);
    if (!view) return;
    this.open.delete(viewId);
    if (view.timer) clearTimeout(view.timer);
    for (const s of view.subs) s.dispose();
  }

  /** Every view on a session (it is being stopped). */
  detachSession(key: string): void { for (const [id, v] of [...this.open]) if (v.key === key) this.detach(id); }

  detachAll(): void { for (const id of [...this.open.keys()]) this.detach(id); }

  /** The session a view looks at, or null. */
  keyOfView(viewId: string): string | null { return this.open.get(viewId)?.key ?? null; }

  /** The id of a view on this session, or null. */
  viewOf(key: string): string | null { for (const [id, v] of this.open) if (v.key === key) return id; return null; }

  /** The sessions that have a view right now. */
  keys(): Set<string> { return new Set([...this.open.values()].map(v => v.key)); }
}

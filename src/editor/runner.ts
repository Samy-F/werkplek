import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Group, Session } from '../core/model';
import { claudeHasConversation } from '../core/claude';
import { Starter, resumeCommand, sessionEnv } from '../core/starters';
import { Store } from '../core/store';
import { Host, Sleeper } from '../core/tmux';

/**
 * How a session that does not run comes up. awake: its agent starts (whatever the owner opens).
 * asleep: only its sleeper starts (core/sleep.ts), no memory until the owner types (the editor opening).
 */
export type StartMode = 'awake' | 'asleep';

/** Starts, resumes and puts to sleep the processes of sessions. One at a time: sessions come up one after the other. */
export class Runner {
  private queue: Promise<void> = Promise.resolve();
  private error = '';
  private notice = '';
  /** Why each session did not start the last time, by key: a column says its own reason, not that of another session. */
  private readonly why = new Map<string, string>();

  constructor(private readonly deps: {
    store: Store; tmux: Host; starters: () => Starter[]; hooks: { claudeSettings: string; sleepScript: string };
    /** The process that holds this session's conversation outside the Werkplek (an old terminal), or null. */
    liveElsewhere: (s: Session) => number | null;
    /** What an agent of this task is told about its todo (null = a loose task). */
    context?: (g: Group) => string | null;
  }) {}

  lastNotice(): string { return this.notice; }
  lastError(): string { return this.error; }
  clearMessages(): void { this.error = ''; this.notice = ''; }
  /** Why this session did not start the last time it was tried ('' = it did, or was never tried). */
  whyNot(key: string): string { return this.why.get(key) ?? ''; }

  private starterOf(s: Session): Starter | undefined {
    const starters = this.deps.starters();
    return starters.find(x => x.name === s.starter) ?? starters.find(x => x.kind === s.kind);
  }

  /** What holds the place of a session that sleeps: resources/sleep.sh and the status folder (see Host.startAsleep). */
  private sleeper(): Sleeper {
    return { script: this.deps.hooks.sleepScript, statusDir: path.join(this.deps.store.dir, 'status') };
  }

  /** Runs one change of a session's process after the ones before it. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Starts the session's process when it is not running: a resume of its conversation, never a prompt.
   * A conversation that still runs in another terminal is left alone (it would run twice); `quiet` says so
   * without a message, for the look that happens on its own.
   */
  async ensureRunning(g: Group, s: Session, quiet = false, mode: StartMode = 'awake'): Promise<boolean> {
    if ((await this.deps.tmux.alive()).has(s.key)) { this.why.delete(s.key); return true; }
    if (this.deps.liveElsewhere(s) !== null) {
      this.notice = `"${s.name}" draait nog in een andere terminal. Sluit hem daar met /exit; daarna opent hij hier.`;
      this.why.set(s.key, this.notice);
      if (!quiet) void vscode.window.showInformationMessage(this.notice);
      return false;
    }
    const starter = this.starterOf(s);
    if (!starter) { this.fail(`Starter "${s.starter}" bestaat niet meer.`, quiet, s.key); return false; }
    const used = this.used(s);
    const asleep = mode === 'asleep' && starter.kind !== 'shell' && !!starter.start;
    try {
      await this.serial(async () => {
        if ((await this.deps.tmux.alive()).has(s.key)) return;       // another call was first
        this.deps.store.resetReport(s.key);       // what the old process last said no longer holds; the new one reports for itself
        this.deps.store.clearLimitMark(s.key);    // a limit of the old process must not count against the account it starts with now
        const command = resumeCommand(starter, s, this.deps.hooks, used, this.deps.context?.(g) ?? null);
        const env = sessionEnv(s, this.deps.store.dir);
        if (asleep) {
          this.deps.store.markAsleep(s.key, command, false);
          await this.deps.tmux.startAsleep(s.key, s.cwd, env, this.sleeper());
        } else {
          this.deps.store.clearAsleep(s.key);
          await this.deps.tmux.start(s.key, s.cwd, command, env);
        }
        // A command that is gone again at once (no such conversation, no such program) must not leave a view that flashes and closes.
        if (!(await this.deps.tmux.survives(s.key, 700))) throw new Error(`De sessie "${s.name}" stopte meteen na het starten.`);
        if (s.stopped) this.deps.store.updateGroup(g.id, x => { const y = x.sessions.find(z => z.key === s.key); if (y) y.stopped = false; });
      });
      this.why.delete(s.key);
      return true;
    } catch (e) { this.fail((e as Error).message, quiet, s.key); return false; }
  }

  /**
   * Whether the session's conversation exists, so it must be resumed. The hook's word is not enough: a session
   * whose conversation was started by another account (or a report that was reset) says "not used" while
   * Claude already has the conversation, and a fresh start with that id would stop at once.
   */
  private used(s: Session): boolean {
    if (this.deps.store.reports().get(s.key)?.used === true) return true;
    return s.kind === 'claude' && !!s.agentId && claudeHasConversation(s.agentId, { cwd: s.cwd });
  }

  /**
   * Puts a living agent to sleep: its process ends (its memory is free), the session and its window on the
   * board stay, and Enter in that window wakes it. False for a shell, a session that does not run, or one
   * that already sleeps (another window was first).
   */
  async sleep(g: Group, s: Session): Promise<boolean> {
    const starter = this.starterOf(s);
    if (s.kind === 'shell' || !starter || starter.kind === 'shell' || !starter.start) return false;
    return this.serial(async () => {
      if (!(await this.deps.tmux.alive()).has(s.key)) return false;
      const used = this.used(s);
      const command = resumeCommand(starter, s, this.deps.hooks, used, this.deps.context?.(g) ?? null);
      if (!this.deps.store.markAsleep(s.key, command, true)) return false;
      try {
        // A folder that is gone (a removed worktree) must not keep its agent awake for good: the sleeper waits in the home folder.
        let there = false;
        try { there = fs.statSync(s.cwd).isDirectory(); } catch { /* gone */ }
        await this.deps.tmux.fallAsleep(s.key, there ? s.cwd : os.homedir(), sessionEnv(s, this.deps.store.dir), this.sleeper());
      } catch (e) { this.deps.store.clearAsleep(s.key); throw e; }
      this.deps.store.resetReport(s.key);       // its agent is gone: Vandaag must not keep showing "draait"
      this.deps.store.clearLimitMark(s.key);    // and a limit it hit says nothing about the process that wakes later
      return true;
    });
  }

  private fail(message: string, quiet: boolean, key?: string): void {
    this.error = message;
    if (key) this.why.set(key, message);
    if (!quiet) void vscode.window.showErrorMessage(message);
  }
}

import * as vscode from 'vscode';
import { Group, Session } from '../core/model';
import { Starter, resumeCommand, sessionEnv } from '../core/starters';
import { Store } from '../core/store';
import { Host } from '../core/tmux';

/** Starts and resumes the processes of sessions. One at a time: sessions come up one after the other. */
export class Runner {
  private queue: Promise<void> = Promise.resolve();
  private error = '';
  private notice = '';

  constructor(private readonly deps: {
    store: Store; tmux: Host; starters: () => Starter[]; hooks: { claudeSettings: string };
    /** The process that holds this session's conversation outside the Werkplek (an old terminal), or null. */
    liveElsewhere: (s: Session) => number | null;
    /** What an agent of this task is told about its todo (null = a loose task). */
    context?: (g: Group) => string | null;
  }) {}

  lastNotice(): string { return this.notice; }
  lastError(): string { return this.error; }
  clearMessages(): void { this.error = ''; this.notice = ''; }

  /**
   * Starts the session's process when it is not running: a resume of its conversation, never a prompt.
   * A conversation that still runs in another terminal is left alone (it would run twice); `quiet` says so
   * without a message, for the look that happens on its own.
   */
  async ensureRunning(g: Group, s: Session, quiet = false): Promise<boolean> {
    if ((await this.deps.tmux.alive()).has(s.key)) return true;
    if (this.deps.liveElsewhere(s) !== null) {
      this.notice = `"${s.name}" draait nog in een andere terminal. Sluit hem daar met /exit; daarna opent hij hier.`;
      if (!quiet) void vscode.window.showInformationMessage(this.notice);
      return false;
    }
    const starters = this.deps.starters();
    const starter = starters.find(x => x.name === s.starter) ?? starters.find(x => x.kind === s.kind);
    if (!starter) { this.fail(`Starter "${s.starter}" bestaat niet meer.`, quiet); return false; }
    const used = this.deps.store.reports().get(s.key)?.used === true;
    const run = this.queue.then(async () => {
      if ((await this.deps.tmux.alive()).has(s.key)) return;       // another call was first
      this.deps.store.resetReport(s.key);       // what the old process last said no longer holds; the new one reports for itself
      await this.deps.tmux.start(s.key, s.cwd, resumeCommand(starter, s, this.deps.hooks, used, this.deps.context?.(g) ?? null), sessionEnv(s, this.deps.store.dir));
      // A command that is gone again at once (no such conversation, no such program) must not leave a view that flashes and closes.
      if (!(await this.deps.tmux.survives(s.key, 700))) throw new Error(`De sessie "${s.name}" stopte meteen na het starten.`);
      if (s.stopped) this.deps.store.updateGroup(g.id, x => { const y = x.sessions.find(z => z.key === s.key); if (y) y.stopped = false; });
    });
    this.queue = run.then(() => undefined, () => undefined);
    try { await run; return true; } catch (e) { this.fail((e as Error).message, quiet); return false; }
  }

  private fail(message: string, quiet: boolean): void {
    this.error = message;
    if (!quiet) void vscode.window.showErrorMessage(message);
  }
}

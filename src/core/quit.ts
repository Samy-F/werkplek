import { Group } from './model';
import { Store } from './store';
import { Host } from './tmux';

export type QuitChoice = 'continue' | 'stop' | 'cancel';

/**
 * Cmd+Q. With agents still busy the owner chooses first; nothing closes before that.
 * "Stop agents" ends the processes and keeps every group and session on record: they resume on open.
 * `beforeStop` lets the editor freeze its saved layout: the tabs that close now were not closed by the owner.
 */
export async function quit(deps: {
  store: Store; tmux: Host; ask: (running: number) => Promise<QuitChoice>; exit: () => void | Promise<void>; beforeStop?: () => void;
}): Promise<void> {
  let open: Group[] = [];
  let alive = new Set<string>();
  let running = 0;
  try {
    open = deps.store.groups().filter(g => !g.closed);
    alive = await deps.tmux.alive();
    const reports = deps.store.reports();
    running = open.flatMap(g => g.sessions).filter(s => alive.has(s.key) && s.kind !== 'shell' && reports.get(s.key)?.status === 'running').length;
  } catch { /* counting failed: quitting must still work */ }
  if (running === 0) { await deps.exit(); return; }
  const choice = await deps.ask(running);
  if (choice === 'cancel') return;
  if (choice === 'stop') {
    try {
      deps.beforeStop?.();
      for (const g of open) {
        const stopping = g.sessions.filter(s => s.kind !== 'shell' && alive.has(s.key)).map(s => s.key);
        for (const key of stopping) {
          await deps.tmux.stop(key);
          deps.store.resetReport(key);          // Vandaag must not keep showing "draait" for an agent that is gone
        }
        if (stopping.length) deps.store.updateGroup(g.id, x => { for (const s of x.sessions) if (stopping.includes(s.key)) s.stopped = true; });
      }
    } catch { /* whatever went wrong while stopping, the owner asked to quit */ }
  }
  await deps.exit();
}

/** A sheet (and a group) belongs to the folder of the window it was made in; one without a folder opens wherever it is asked. */
export function routeGroup(g: { folder: string | null }, windowFolder: string | null): 'here' | 'other' {
  return g.folder === null || g.folder === windowFolder ? 'here' : 'other';
}

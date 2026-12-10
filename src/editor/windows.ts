import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { Group } from '../core/model';
import { routeGroup } from '../core/quit';
import { ensureSheets } from '../core/sheets';
import { Store, isGroupId } from '../core/store';

export type Shown = 'here' | 'other' | 'missing';

interface Deps {
  store: Store; layout: { show(sheetId: string, focusKey?: string | null): Promise<boolean> }; windowFolder: string | null; openFolder: (folder: string) => Thenable<void> | Promise<void>;
}

/** The session of a task that should get the keyboard: one that waits on the owner, else the first. */
function frontOf(store: Store, g: Group): string | null {
  const reports = store.reports();
  return (g.sessions.find(s => reports.get(s.key)?.status === 'waiting') ?? g.sessions[0])?.key ?? null;
}

/**
 * Whether a sheet of this folder belongs in this window. Projects are never mixed: a window shows the
 * sheets of its own folder and the ones without a folder. A folder that is gone (a removed worktree) has
 * no window to jump to: its sheets show here instead of being out of reach.
 */
export const here = (folder: string | null, windowFolder: string | null): boolean =>
  (folder !== null && !fs.existsSync(folder)) || routeGroup({ folder }, windowFolder) === 'here';

/**
 * Shows a sheet in the window that has its folder open. For another window: leave a request on disk
 * for it and bring it forward (or open it). Every window picks up the requests for its own folder.
 */
export async function showSheet(sheetId: string, deps: Deps): Promise<Shown> {
  const sheet = deps.store.sheet(sheetId);
  if (!sheet) return 'missing';
  if (here(sheet.folder, deps.windowFolder)) { await deps.layout.show(sheet.id); return 'here'; }
  deps.store.postRequest(sheet.folder, { sheetId: sheet.id });
  await deps.openFolder(sheet.folder as string);
  return 'other';
}

/** Shows a task: its sheet opens (in the window it belongs to) and the task gets the keyboard, on `focusKey` or on the session that waits. */
export async function showGroup(groupId: string, deps: Deps & { focusKey?: string | null }): Promise<Shown> {
  let g = deps.store.group(groupId);
  if (!g || g.closed) return 'missing';
  if (!g.sheetId || !deps.store.sheet(g.sheetId)) { ensureSheets(deps.store); g = deps.store.group(groupId); }
  const sheet = g?.sheetId ? deps.store.sheet(g.sheetId) : null;
  if (!g || !sheet) return 'missing';
  if (here(sheet.folder, deps.windowFolder)) { await deps.layout.show(sheet.id, deps.focusKey ?? frontOf(deps.store, g)); return 'here'; }
  deps.store.postRequest(sheet.folder, { groupId: g.id });
  await deps.openFolder(sheet.folder as string);
  return 'other';
}

/** A folder that is already open in a window comes forward; otherwise it opens in a new window. */
export const openFolderWindow = (folder: string): Thenable<void> =>
  vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });

/** The group id in vscode://samyfarahat.werkplek/open?groep=<id>, or null. */
export function groupInUri(uri: vscode.Uri): string | null {
  if (uri.path !== '/open') return null;
  const id = new URLSearchParams(uri.query).get('groep');
  return isGroupId(id) ? id : null;
}

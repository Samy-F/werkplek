import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Group, Session, Sheet, Win } from '../core/model';
import { boardLayout } from '../core/board';
import { groupsOn, homeSheet, setWin, sheetColor, sheetsFor, splitSheet } from '../core/sheets';
import { Starter, defaultStarter } from '../core/starters';
import { newId } from '../core/store';
import type { Werkplek } from './extension';

/** Every question a command can ask. The editor tests answer these themselves. */
export interface Prompts {
  pick<T extends { label: string }>(items: T[], placeholder: string): Promise<T | undefined>;
  input(prompt: string, value?: string): Promise<string | undefined>;
  /** A modal with one action button and "Annuleren". */
  confirm(message: string, action: string, detail?: string): Promise<boolean>;
  /** A modal with several action buttons and "Annuleren": the one chosen, undefined for Annuleren. */
  choose?(message: string, detail: string, options: string[]): Promise<string | undefined>;
  folder(fallback: string): Promise<string | undefined>;
}

export const editorPrompts: Prompts = {
  pick: (items, placeHolder) => Promise.resolve(vscode.window.showQuickPick(items, { placeHolder })),
  input: (prompt, value) => Promise.resolve(vscode.window.showInputBox({ prompt, value })),
  confirm: async (message, action, detail) =>
    (await vscode.window.showWarningMessage(message, { modal: true, detail }, { title: action }, { title: 'Annuleren', isCloseAffordance: true }))?.title === action,
  choose: async (message, detail, options) => {
    const items: vscode.MessageItem[] = [...options.map(title => ({ title })), { title: 'Annuleren', isCloseAffordance: true }];
    const choice = (await vscode.window.showWarningMessage(message, { modal: true, detail }, ...items))?.title;
    return choice && options.includes(choice) ? choice : undefined;
  },
  folder: async fallback => {
    const other = { label: 'Andere map…', description: '' };
    const here = { label: path.basename(fallback) || fallback, description: fallback };
    const choice = await vscode.window.showQuickPick([here, other], { placeHolder: 'In welke map start de sessie?' });
    if (!choice) return undefined;
    if (choice !== other) return fallback;
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: vscode.Uri.file(fallback), openLabel: 'Kies map' });
    return picked?.[0]?.fsPath;
  },
};

/** What a command gets from a sidebar click or a context menu: a group or sheet id, or a session key. */
type Target = { id?: string; key?: string; groupId?: string; choose?: boolean; step?: 'ask' | 'do'; nr?: number; win?: Win } | undefined;

const PLAIN_ID = /^[A-Za-z0-9._-]+$/;

export function registerCommands(ctx: vscode.ExtensionContext, w: Werkplek, prompts: () => Prompts): void {
  const openGroups = (): Group[] => w.store.groups().filter(g => !g.closed);

  /** The group a command is about: the one clicked, or one chosen from the list. */
  async function groupOf(target: Target, placeholder: string): Promise<Group | undefined> {
    const id = target?.id ?? target?.groupId;
    if (id) return w.store.group(id) ?? undefined;
    const choice = await prompts().pick(openGroups().map(g => ({ label: g.name, id: g.id })), placeholder);
    return choice ? w.store.group(choice.id) ?? undefined : undefined;
  }

  const uniqueName = (g: Group, wanted: string): string => {
    const taken = new Set(g.sessions.map(s => s.name));
    if (!taken.has(wanted)) return wanted;
    for (let n = 2; ; n++) if (!taken.has(`${wanted} ${n}`)) return `${wanted} ${n}`;
  };

  /**
   * Adds a session to the group. Without `ask` it starts at once with the default starter (Claude 2
   * unless the owner set another) in the folder the group last used; with `ask` the owner chooses
   * starter and folder. Undefined = the owner cancelled.
   */
  async function addSessionTo(groupId: string, ask: boolean, only?: (s: Starter) => boolean, agentId?: string): Promise<Session | undefined> {
    const before = w.store.group(groupId);
    if (!before) return undefined;
    const fallback = before.sessions[before.sessions.length - 1]?.cwd || w.folder || os.homedir();
    const usable = w.starters().filter(s => !only || only(s));
    let starter: { starter: Starter } | undefined;
    let cwd: string | undefined = fallback;
    if (ask) {
      starter = await prompts().pick(usable.map(s => ({ label: s.name, starter: s })), 'Waarmee start de sessie?');
      if (!starter) return undefined;
      cwd = await prompts().folder(fallback);
      if (!cwd) return undefined;
    } else {
      const wanted = vscode.workspace.getConfiguration('werkplek').get<string>('defaultStarter') ?? '';
      starter = { starter: defaultStarter(usable, wanted) };
    }
    const chosenCwd = cwd;
    let session: Session | undefined;
    w.store.updateGroup(groupId, g => {
      const st = starter.starter;
      session = {
        key: newId('s'), starter: st.name, kind: st.kind, cwd: chosenCwd, name: uniqueName(g, st.name), stopped: false, autoName: null,
        agentId: agentId ?? (st.kind === 'claude' ? crypto.randomUUID() : null),
      };
      g.sessions.push(session);
    });
    return session;
  }

  /** The window a command was given in: the page says so (a click, its right-click menu); else the one last worked in. */
  const workWin = (t: Target): Win => (t?.win === '2' || t?.win === 'main' ? t.win : w.board.lastWindow());

  /** A new task comes on the sheet the window shows; without one it gets a sheet of its own (in that window). */
  const newGroup = (name: string, todoId: string | null, win: Win): Group => {
    const sheet = homeSheet(w.store, w.folder, name, win);
    const g: Group = {
      id: newId('g'), todoId, name, color: { ...sheet.color }, folder: sheet.folder, doneMarked: false, tickedOffAt: null,
      closed: false, createdAt: new Date().toISOString(), closedAt: null, sheetId: sheet.id, pos: groupsOn(w.store, sheet.id).length, autoName: null, sessions: [],
    };
    w.store.createGroup(g);
    return g;
  };

  /** Started by accident: every session is an agent nobody typed in yet. There is nothing to lose, so no question. */
  const untouched = (group: Group): boolean => {
    const reports = w.store.reports();
    return group.sessions.every(s => s.kind !== 'shell' && reports.get(s.key)?.used === false);
  };

  /** A task that hangs on a todo that is still open, and was worked in: closing it asks whether the todo is done too. */
  const asksTick = (group: Group): boolean => !!group.todoId && !group.tickedOffAt && !untouched(group);
  const TICK = 'Afvinken en sluiten', ONLY = 'Alleen sluiten';
  /** Close with or without ticking the todo off; undefined = cancelled. */
  async function askTick(message: string, detail: string): Promise<'tick' | 'close' | undefined> {
    const p = prompts();
    if (p.choose) { const c = await p.choose(message, detail, [TICK, ONLY]); return c === TICK ? 'tick' : c === ONLY ? 'close' : undefined; }
    return (await p.confirm(message, ONLY, detail)) ? 'close' : undefined;      // answers without a choice (older tests): close, the todo stays open
  }

  /**
   * Finishing a task: its todo is ticked off in Todoist, its sessions stop and it closes, done. When Todoist
   * says no nothing is closed (false) and the owner hears why.
   */
  async function finishGroup(group: Group): Promise<boolean> {
    if (group.todoId) {
      const failed = await w.closeTodo(group.todoId);
      if (failed) { void vscode.window.showWarningMessage(`"${group.name}" is niet afgerond: ${failed}. Er is niets gesloten.`); return false; }
    }
    for (const s of group.sessions) w.board.views.detachSession(s.key);
    for (const s of group.sessions) await w.tmux.stop(s.key);
    const now = new Date().toISOString();
    w.store.updateGroup(group.id, g => { g.doneMarked = true; g.closed = true; g.closedAt = now; });
    return true;
  }

  /** Stops the sessions of a group, lets go of their terminals and keeps its record as closed. */
  async function endGroup(group: Group): Promise<void> {
    for (const s of group.sessions) w.board.views.detachSession(s.key);
    for (const s of group.sessions) await w.tmux.stop(s.key);
    w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); });
  }

  /** The sheet a command is about: the one clicked, or one chosen from the list. */
  async function sheetOf(target: Target, placeholder: string): Promise<Sheet | undefined> {
    if (target?.id) return w.store.sheet(target.id) ?? undefined;
    const choice = await prompts().pick(w.sheetsHere().map(s => ({ label: s.name, id: s.id })), placeholder);
    return choice ? w.store.sheet(choice.id) ?? undefined : undefined;
  }

  async function startTask(target: Target, ask: boolean): Promise<void> {
    const todoId = target?.id;
    const task = w.tasks()?.find(t => t.id === todoId);
    if (!todoId || !task) return;
    const existing = openGroups().find(g => g.todoId === todoId);
    const win = workWin(target);
    if (!existing && target?.choose) {
      // Not begun yet: it never lands on the open sheet by itself. The owner chooses: here, or a sheet of its own.
      const active = w.store.activeSheet(w.folder, win);
      const open = active ? w.store.sheet(active) : null;
      if (open) {
        const where = await prompts().pick([
          { label: `Nieuwe sessie op "${open.name}"`, fresh: false },
          { label: 'Nieuw werkblad', fresh: true },
        ], `Waar start je "${task.title}"?`);
        if (!where) return;
        if (where.fresh) w.store.setActiveSheet(w.folder, null, win);
      }
    }
    const group = existing ?? newGroup(task.title, todoId, win);
    const session = await addSessionTo(group.id, ask);
    if (!session) {
      // Cancelled: a group that was made for this click and has nothing in it goes away again.
      if (!existing) { w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); }); await w.settle(); }
      return;
    }
    await w.showGroup(group.id, session.key);
  }

  /** The task Cmd+T and Cmd+W are about: the one last clicked or typed in, else the one whose session has the keyboard. */
  const selectedGroup = (): Group | undefined => {
    const id = w.board.focusedGroup();
    const picked = id ? w.store.group(id) : null;
    if (picked && !picked.closed) return picked;
    const key = w.board.focusedKey();
    return key ? openGroups().find(g => g.sessions.some(s => s.key === key)) : undefined;
  };
  const frontOf = (g: Group): Session | undefined => {
    const front = g.sheetId ? boardLayout(w.store, g.sheetId).front[g.id] : undefined;
    return g.sessions.find(s => s.key === front) ?? g.sessions[0];
  };
  /** One press of a key reaches us twice (from the page and as the editor's shortcut): the second one is dropped. */
  const pressed = new Map<string, number>();
  const once = (k: string): boolean => {
    const now = Date.now();
    if (now - (pressed.get(k) ?? 0) < 250) return false;
    pressed.set(k, now);
    return true;
  };

  const commands: Record<string, (target: Target) => Promise<void>> = {
    /** A task of today gets its group and a first session, at once; "met…" asks starter and folder first. */
    'werkplek.startTask': target => startTask(target, false),
    'werkplek.startTaskWith': target => startTask(target, true),
    'werkplek.addSessionWith': async target => {
      const group = await groupOf(target, 'Bij welke groep komt de sessie?');
      if (!group) return;
      const session = await addSessionTo(group.id, true);
      if (session) await w.showGroup(group.id, session.key);
    },

    'werkplek.addSession': async target => {
      const group = await groupOf(target, 'Bij welke groep komt de sessie?');
      if (!group) return;
      const session = await addSessionTo(group.id, false);
      if (session) await w.showGroup(group.id, session.key);
    },

    'werkplek.newGroup': async target => {
      // A session that hangs on nothing: it starts at once, on the open sheet. Its name can be changed afterwards.
      const taken = new Set(openGroups().map(g => g.name));
      let n = 1;
      while (taken.has(`Sessie ${n}`)) n++;
      const group = newGroup(`Sessie ${n}`, null, workWin(target));
      const session = await addSessionTo(group.id, false);
      if (session) await w.showGroup(group.id, session.key);
    },

    /** The bar on top keeps tasks without a group behind one button: choose one and it starts. */
    'werkplek.pickTask': async () => {
      const taken = new Set(openGroups().map(g => g.todoId));
      const free = (w.tasks() ?? []).filter(t => !taken.has(t.id));
      if (!free.length) { void vscode.window.showInformationMessage('Er is geen taak van vandaag zonder groep.'); return; }
      const task = await prompts().pick(free.map(t => ({ label: t.title, id: t.id })), 'Welke taak start je?');
      if (task) await startTask({ id: task.id }, false);
    },

    'werkplek.newSheet': async target => {
      const name = (await prompts().input('Naam van het werkblad'))?.trim();
      if (!name) return;
      const sheets = w.store.sheets();
      const sheet: Sheet = {
        id: newId('w'), name, color: sheetColor(sheets), folder: w.folder,
        pos: sheets.reduce((max, s) => Math.max(max, s.pos), -1) + 1, createdAt: new Date().toISOString(), screen: null,
        ...(workWin(target) === '2' ? { win: '2' as const } : {}),     // made in the second window: it stands there
      };
      w.store.createSheet(sheet);
      await w.showSheet(sheet.id);
    },

    'werkplek.renameSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad hernoem je?');
      if (!sheet) return;
      const name = (await prompts().input('Naam van het werkblad', sheet.name))?.trim();
      if (name) w.store.updateSheet(sheet.id, s => { s.name = name; });
    },

    /** A sheet that shares its screen with another gets a screen of its own again. */
    'werkplek.splitSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad zet je los?');
      if (!sheet) return;
      if (!splitSheet(w.store, sheet.id)) { void vscode.window.showInformationMessage('Dit werkblad staat al op een eigen scherm.'); return; }
      await w.settle();
      await w.showSheet(sheet.id);
    },

    /** Only an empty sheet goes: tasks are never closed or moved behind the owner's back. */
    'werkplek.removeSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad verwijder je?');
      if (!sheet) return;
      if (groupsOn(w.store, sheet.id).length) { void vscode.window.showInformationMessage('Op dit werkblad staan nog taken. Sleep ze eerst naar een ander werkblad of sluit ze.'); return; }
      for (const win of ['main', '2'] as const) if (w.store.activeSheet(sheet.folder, win) === sheet.id) w.store.setActiveSheet(sheet.folder, null, win);
      w.store.removeSheet(sheet.id);
    },

    /**
     * The cross on a sheet: the sheet goes with its tasks, the way a tab of a file closes. One question for
     * the whole sheet when there is work to lose; the records of the tasks stay, so they can be opened again.
     */
    'werkplek.closeSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad sluit je?');
      if (!sheet) return;
      let groups = groupsOn(w.store, sheet.id);
      const linked = groups.filter(asksTick);
      const tasks = groups.length === 1 ? '1 taak sluit' : `${groups.length} taken sluiten`;
      const n = groups.reduce((sum, g) => sum + g.sessions.length, 0);
      const sessions = n === 1 ? 'de sessie stopt' : `alle ${n} sessies stoppen`;
      if (linked.length) {
        // One question for the whole sheet: are the todos its tasks hang on done too?
        const what = await askTick(`Werkblad "${sheet.name}" sluiten?`, `${tasks} en ${sessions}. ${linked.length === 1 ? 'Eén taak hangt' : `${linked.length} taken hangen`} aan een todo: ook afvinken in Todoist?`);
        if (!what) return;
        if (what === 'tick') {
          for (const g of linked) {
            if (!(await finishGroup(g))) { await w.settle(); return; }       // Todoist said no: the rest stays as it is
            w.celebrate('task', g.id, g.name);
          }
          groups = groups.filter(g => !linked.includes(g));
        }
      } else if (!groups.every(untouched)) {
        if (!(await prompts().confirm(`Werkblad "${sheet.name}" sluiten?`, 'Sluit werkblad', `${tasks} en ${sessions}. Je todo's blijven open.`))) return;
      }
      // Like a tab of a file: the sheet beside it comes into view.
      // (in the window it stands in: the sheet beside it there)
      const win = w.board.winOf(sheet.id);
      const here = sheetsFor(w.sheetsHere(), win, w.board.isOpen('2'));
      const at = here.findIndex(s => s.id === sheet.id);
      const beside = at < 0 ? undefined : here[at + 1] ?? here[at - 1];
      const inView = w.store.activeSheet(sheet.folder, win) === sheet.id;
      for (const g of groups) await endGroup(g);
      if (inView) w.store.setActiveSheet(sheet.folder, beside ? beside.id : null, win);
      w.store.removeSheet(sheet.id);
      await w.settle();
      if (inView && beside) await w.showSheet(beside.id);
    },

    /** The second window: a loose window of the editor with the same board, for the sheets put there (a second screen). */
    'werkplek.openSecondWindow': async () => { w.board.open(true, '2'); await w.refresh(); },

    /** A sheet (with the sheets beside it) to the second window; it opens when it was closed. */
    'werkplek.openInNewWindow': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad open je in het 2e venster?');
      if (!sheet) return;
      setWin(w.store, sheet.id, '2');
      if (!w.board.isOpen('2')) { w.board.open(true, '2'); await new Promise(r => setTimeout(r, 400)); }
      await w.settle();
      await w.showSheet(sheet.id);
    },

    /** A sheet of the second window back to the main window. */
    'werkplek.toMainWindow': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad gaat terug naar het hoofdvenster?');
      if (!sheet) return;
      setWin(w.store, sheet.id, 'main');
      await w.settle();
      await w.showSheet(sheet.id);
    },

    /** The same as dragging a task in the side bar, for the keyboard. */
    'werkplek.moveToSheet': async target => {
      const group = await groupOf(target, 'Welke taak verplaats je?');
      if (!group) return;
      const fresh = { label: '＋ Nieuw werkblad', id: null as string | null };
      const others = w.sheetsHere().filter(s => s.id !== group.sheetId).map(s => ({ label: s.name, id: s.id as string | null }));
      const choice = await prompts().pick([...others, fresh], 'Naar welk werkblad?');
      if (!choice) return;
      await w.moveTask(group.id, choice.id, null);
    },

    'werkplek.rename': async target => {
      if (target?.key) {
        const group = openGroups().find(g => g.sessions.some(s => s.key === target.key));
        const session = group?.sessions.find(s => s.key === target.key);
        if (!group || !session) return;
        const name = (await prompts().input('Naam van de sessie', session.name))?.trim();
        if (name) w.store.updateGroup(group.id, g => { const s = g.sessions.find(x => x.key === target.key); if (s) s.name = name; });
        return;
      }
      const group = await groupOf(target, 'Welke groep hernoem je?');
      if (!group) return;
      if (group.todoId) { void vscode.window.showInformationMessage('De naam van deze groep volgt de taak in Todoist.'); return; }
      const name = (await prompts().input('Naam van de groep', group.name))?.trim();
      if (name) w.store.updateGroup(group.id, g => { g.name = name; });
    },

    /**
     * The link button of a task: hang it on a todo (today's first, then every other open todo in Todoist), on
     * another one, or on none. A task that hangs on a todo asks, when it closes, whether the todo is done too.
     */
    'werkplek.linkTodo': async target => {
      const group = await groupOf(target, 'Welke taak koppel je aan een todo?');
      if (!group) return;
      const taken = new Set(openGroups().filter(g => g.id !== group.id).map(g => g.todoId));
      const today = (w.tasks() ?? []).filter(t => !taken.has(t.id));
      const seen = new Set(today.map(t => t.id));
      const rest = ((await w.openTodos()) ?? []).filter(t => !taken.has(t.id) && !seen.has(t.id));
      if (!today.length && !rest.length && !group.todoId) { void vscode.window.showInformationMessage('Er is geen open todo zonder taak.'); return; }
      type Item = { label: string; id: string | null; title: string; description?: string; kind?: vscode.QuickPickItemKind };
      const row = (t: { id: string; title: string }): Item => ({ label: t.title, id: t.id, title: t.title, description: t.id === group.todoId ? 'nu gekoppeld' : undefined });
      const line = (label: string): Item => ({ label, id: null, title: '', kind: vscode.QuickPickItemKind.Separator });
      const items: Item[] = [];
      if (group.todoId) items.push({ label: 'Loskoppelen', id: null, title: '', description: 'de taak hangt dan aan geen todo' });
      if (today.length) items.push(line('Vandaag'), ...today.map(row));
      if (rest.length) items.push(line('Alle andere todo\u2019s'), ...rest.map(row));
      const choice = await prompts().pick(items, 'Aan welke todo koppel je deze taak? Typ om te zoeken.');
      if (!choice || choice.kind === vscode.QuickPickItemKind.Separator) return;
      if (choice.id === null) { w.store.updateGroup(group.id, g => { g.todoId = null; }); return; }
      const id = choice.id;
      w.store.updateGroup(group.id, g => { g.todoId = id; g.name = choice.title; });
    },

    /** Colours the group only. Todoist is never touched. */
    'werkplek.markDone': async target => {
      const group = await groupOf(target, 'Welke groep is klaar?');
      if (group) w.store.updateGroup(group.id, g => { g.doneMarked = true; });
    },
    /**
     * Finishing a task: its todo is ticked off in Todoist, its sessions stop and it closes. The owner is asked
     * first. From the board that is step 'ask' (then the round is an undo for ten seconds) and step 'do'.
     */
    'werkplek.finishTask': async target => {
      const group = await groupOf(target, 'Welke taak rond je af?');
      if (!group) return;
      if (target?.step !== 'do') {
        const n = group.sessions.length;
        const what = [group.todoId ? 'de todo wordt afgevinkt in Todoist' : '', n ? (n === 1 ? 'de sessie stopt' : `alle ${n} sessies stoppen`) : '', 'de taak sluit'].filter(Boolean);
        const detail = `${what.join(', ').replace(/^./, c => c.toUpperCase())}.${target?.step === 'ask' ? ' Daarna heb je nog 10 seconden om het terug te draaien.' : ''}`;
        if (!(await prompts().confirm(`"${group.name}" afronden?`, 'Rond af', detail))) return;
        // The party comes with the yes (taking it back within the ten seconds keeps the points: no punishment).
        w.celebrate('task', group.id, group.name);
        if (target?.step === 'ask') { w.board.finishing(group.id); return; }
      }
      if (await finishGroup(group)) await w.settle();
    },
    /** Cmd+E on the board: the side bar opens or closes. The page and the editor may both see the key: it counts once. */
    'werkplek.toggleSide': async () => {
      if (!once('e')) return;
      w.board.toggleSide();
    },
    /** Cmd+1 … Cmd+8: the sheet with that number on the board (side-bar order); Cmd+9 the last one. */
    'werkplek.showSheetNr': async target => {
      const nr = Number((target as { nr?: unknown } | undefined)?.nr);
      const sheets = w.lastState().sheets;
      if (!Number.isInteger(nr) || nr < 1 || nr > 9 || !sheets.length) return;
      const sheet = nr === 9 ? sheets[sheets.length - 1] : sheets[nr - 1];
      if (sheet) await w.showSheet(sheet.id);
    },
    'werkplek.unmarkDone': async target => {
      const group = await groupOf(target, 'Welke groep is niet klaar?');
      if (group) w.store.updateGroup(group.id, g => { g.doneMarked = false; g.tickedOffAt = null; });
    },

    'werkplek.stopSession': async target => {
      const key = target?.key;
      const group = openGroups().find(g => g.sessions.some(s => s.key === key));
      const session = group?.sessions.find(s => s.key === key);
      w.board.note(`stopSession ${key ?? ''} ${session ? 'gevonden' : 'niet gevonden'}`);
      if (!key || !group || !session) return;
      const last = group.sessions.length === 1;
      // Started by accident: an agent nobody typed in yet. There is nothing to lose, so no question.
      const untouched = session.kind !== 'shell' && w.store.reports().get(key)?.used === false;
      // The last session of a task that hangs on a todo: is the todo done too?
      if (last && !untouched && asksTick(group)) {
        const what = await askTick(`"${group.name}" sluiten?`, 'De sessie stopt en de taak sluit. Deze taak hangt aan een todo: ook afvinken in Todoist?');
        if (!what) return;
        if (what === 'tick') {
          if (await finishGroup(group)) { w.celebrate('task', group.id, group.name); await w.settle(); }
          return;
        }
      } else if (!untouched && !(await prompts().confirm('Sessie stoppen?', 'Stop sessie', last ? 'De sessie stopt en de taak sluit (je todo blijft open).' : 'De sessie stopt en verdwijnt uit de groep.'))) return;
      w.board.views.detachSession(key);
      await w.tmux.stop(key);
      // The last session takes its task along: an empty column means nothing. The task keeps the session, so it can be opened again.
      if (last) {
        w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); });
        await w.settle();
        return;
      }
      const at = group.sessions.findIndex(s => s.key === key);
      const next = group.sessions[at + 1] ?? group.sessions[at - 1];
      w.store.updateGroup(group.id, g => { g.sessions = g.sessions.filter(s => s.key !== key); });
      w.store.clearReport(key);
      // The tab that takes its place gets the keyboard, so closing goes on from there.
      if (next) await w.showGroup(group.id, next.key);
    },

    /**
     * Cmd+W on the board: the session that has the keyboard closes, like its cross. A selected task without
     * any session goes itself. Without either nothing happens: the board itself stays.
     */
    'werkplek.closeActiveSession': async () => {
      if (!once('w')) return;
      const group = selectedGroup();
      if (group && group.sessions.length === 0) {
        w.board.note(`closeActiveSession lege taak ${group.id}`);
        w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); });
        await w.settle();
        return;
      }
      const focused = w.board.focusedKey();
      const key = group ? (group.sessions.find(s => s.key === focused) ?? frontOf(group))?.key ?? null : focused;
      w.board.note(`closeActiveSession ${key ?? '(geen sessie met het toetsenbord)'}`);
      if (key) await vscode.commands.executeCommand('werkplek.stopSession', { key });
    },

    /** Cmd+T on the board: a new session as a tab in the selected task. Without a selected task: a loose session on the open sheet. */
    'werkplek.addSessionHere': async () => {
      if (!once('t')) return;
      const group = selectedGroup();
      w.board.note(`addSessionHere ${group?.id ?? '(geen taak gekozen)'}`);
      if (!group) { await vscode.commands.executeCommand('werkplek.newGroup'); return; }
      const session = await addSessionTo(group.id, false);
      if (session) await w.showGroup(group.id, session.key);
    },

    /** The only way a group ends: the owner closes it. Its record stays, so its conversations can be found again. */
    'werkplek.closeGroup': async target => {
      const group = await groupOf(target, 'Welke groep sluit je?');
      if (!group) return;
      const n = group.sessions.length;
      if (asksTick(group)) {
        const what = await askTick(`"${group.name}" sluiten?`, `Deze taak hangt aan een todo. Ook afvinken in Todoist? ${n === 1 ? 'De sessie stopt' : `Alle ${n} sessies stoppen`}.`);
        if (!what) return;
        if (what === 'tick') { if (await finishGroup(group)) w.celebrate('task', group.id, group.name); }
        else await endGroup(group);
        await w.settle();
        return;
      }
      if (!untouched(group) && !(await prompts().confirm(`Groep sluiten? Alle ${n} sessies stoppen.`, 'Sluit groep'))) return;
      await endGroup(group);
      await w.settle();
    },

    'werkplek.reopenClosed': async () => {
      const closed = w.store.groups().filter(g => g.closed && g.sessions.length > 0)
        .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
      if (!closed.length) { void vscode.window.showInformationMessage('Er zijn geen gesloten groepen.'); return; }
      const choice = await prompts().pick(closed.map(g => ({ label: g.name, description: (g.closedAt ?? '').slice(0, 10), id: g.id })), 'Welke gesloten groep open je weer?');
      if (!choice) return;
      w.store.updateGroup(choice.id, g => { g.closed = false; g.closedAt = null; });
      await w.showGroup(choice.id);
    },

    /** A conversation that was started somewhere else: it opens here by resuming it. */
    'werkplek.attachExisting': async target => {
      const group = await groupOf(target, 'Aan welke groep koppel je de sessie?');
      if (!group) return;
      const id = (await prompts().input('Id van de sessie (van Claude of Codex). Sluit deze sessie eerst op de oude plek.'))?.trim();
      if (!id) return;
      if (!PLAIN_ID.test(id)) { void vscode.window.showErrorMessage('Dat is geen geldig sessie-id.'); return; }
      const session = await addSessionTo(group.id, true, s => s.kind !== 'shell', id);
      if (!session) return;
      w.store.markUsed(session.key, id);        // there is a conversation: open it with resume
      await w.showGroup(group.id, session.key);
    },
  };

  // A second click on the same thing while the first is still asking its questions is ignored: it would
  // cancel the first question and leave half-made groups behind.
  const busy = new Set<string>();
  for (const [id, handler] of Object.entries(commands)) {
    ctx.subscriptions.push(vscode.commands.registerCommand(id, async (target: Target) => {
      const what = `${id}:${target?.id ?? target?.key ?? ''}`;
      if (busy.has(what)) return;
      busy.add(what);
      try { await handler(target); } finally { busy.delete(what); await w.refresh(); }
    }));
  }
}
